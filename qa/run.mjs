import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import dns from "node:dns/promises";
import { isBlockedHost, shouldBlockTopLevelNavigation, targetAllows } from "./network-policy.mjs";
import { validateRequest } from "./request-schema.mjs";
import { safeUrl, scrubMessage } from "./redact.mjs";
import { createHash } from "node:crypto";
import { chromium } from "playwright-core";
import { pageErrorIssues, classifyEdgeCollisions } from "./diagnostic-policy.mjs";
import { settlePageImages } from "./page-settle.mjs";

const ROOT = process.cwd();
const OUT = path.join(ROOT, "out");
const MAX_PROBE_BYTES = 5 * 1024 * 1024;
const requestPath = process.argv[2] || "qa-request.json";
const targets = JSON.parse(fs.readFileSync(path.join(ROOT, "qa/targets.json"), "utf8"));
const request = JSON.parse(fs.readFileSync(path.resolve(ROOT, requestPath), "utf8"));

let outputPrepared = false;
function fail(message) {
  if (outputPrepared) {
    const payload = { ok: false, error: String(message), generatedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(OUT, "fatal.json"), JSON.stringify(payload, null, 2));
    fs.writeFileSync(path.join(OUT, "summary.md"), `# Visual QA failed\n\n${String(message)}\n`);
  }
  console.error(message);
  process.exit(2);
}

const hostSafetyCache = new Map();

async function hostResolvesSafely(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isBlockedHost(host)) return false;
  if (net.isIP(host)) return true;

  if (!hostSafetyCache.has(host)) {
    hostSafetyCache.set(host, (async () => {
      try {
        const records = await dns.lookup(host, { all: true, verbatim: true });
        return records.length > 0 && records.every(record => !isBlockedHost(record.address));
      } catch {
        return false;
      }
    })());
  }
  return hostSafetyCache.get(host);
}


function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function gitBlobSha(bytes) {
  const header = Buffer.from(`blob ${bytes.length}\0`, "utf8");
  return createHash("sha1").update(header).update(bytes).digest("hex");
}

async function readProbeBytes(response, probePath) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_PROBE_BYTES) {
    fail(`Deployment probe ${probePath} is too large (${declared} bytes; max ${MAX_PROBE_BYTES}).`);
  }

  if (!response.body?.getReader) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_PROBE_BYTES) {
      fail(`Deployment probe ${probePath} exceeded the ${MAX_PROBE_BYTES}-byte limit.`);
    }
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_PROBE_BYTES) {
      await reader.cancel().catch(() => {});
      fail(`Deployment probe ${probePath} exceeded the ${MAX_PROBE_BYTES}-byte limit.`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

async function waitForDeploymentProbes(target, probes) {
  if (!probes?.length) return null;

  const startedAt = Date.now();
  const deadline = startedAt + 150000;
  let lastState = "not checked";

  while (Date.now() < deadline) {
    let allMatch = true;
    const checked = [];

    for (const probe of probes) {
      const probeUrl = new URL(probe.path, target.baseUrl);
      if (!targetAllows(target, probeUrl.toString())) {
        fail("Deployment probe URL is outside the target allowlist.");
      }
      probeUrl.searchParams.set("_qa", String(Date.now()));

      try {
        const response = await fetch(probeUrl, {
          method: "GET",
          redirect: "error",
          headers: {
            "Cache-Control": "no-cache",
            "Pragma": "no-cache"
          },
          signal: AbortSignal.timeout(6000)
        });
        if (!response.ok) {
          allMatch = false;
          checked.push({ path: probe.path, status: response.status, match: false });
          continue;
        }
        const bytes = await readProbeBytes(response, probe.path);
        const actual = gitBlobSha(bytes);
        const match = actual === probe.gitBlobSha;
        allMatch &&= match;
        checked.push({ path: probe.path, status: response.status, match });
      } catch {
        allMatch = false;
        checked.push({ path: probe.path, status: null, match: false });
      }
    }

    lastState = checked.map(item => `${item.path}:${item.status ?? "ERR"}:${item.match ? "match" : "stale"}`).join(", ");
    if (allMatch) {
      return {
        verified: true,
        waitedMs: Date.now() - startedAt,
        probes: checked.map(item => ({ path: item.path, status: item.status }))
      };
    }

    await sleep(2000);
  }

  fail(`Timed out waiting for requested public UI bytes (${lastState}).`);
}

try {
  validateRequest(request, targets);
} catch (error) {
  fail(error.message);
}

const target = targets[request.target];
const base = new URL(target.baseUrl);
const url = new URL(request.path, base);
if (!targetAllows(target, url.toString())) fail("Resolved target URL is outside the allowlist.");

const deployment = await waitForDeploymentProbes(target, request.deploymentProbes || null);
// Preserve earlier evidence until inputs and deployed bytes are validated.
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
outputPrepared = true;

async function journeyHealth(page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    const body = document.body;
    const brokenImages = [...document.images]
      .filter(img => img.complete && img.naturalWidth === 0 &&
        img.getBoundingClientRect().width > 0 && img.getBoundingClientRect().height > 0)
      .slice(0, 20)
      .map(img => ({
        node: img.id ? "#" + img.id : img.className ? "img." + String(img.className).trim().split(/\s+/).slice(0, 2).join(".") : "img",
        src: img.currentSrc ? new URL(img.currentSrc, location.href).pathname : ""
      }));
    return {
      horizontalOverflowPx: Math.max(0, Math.max(root.scrollWidth, body?.scrollWidth || 0) - innerWidth),
      brokenImages
    };
  });
}

async function runJourneys(page, viewportName, targetUrl) {
  const journeys = [];
  if (!request.journeys?.length) return journeys;
  const viewportSlug = viewportName.replace(/[^A-Za-z0-9_-]/g, "-");
  const waitMs = request.waitMs ?? 700;

  for (const journey of request.journeys) {
    const result = { name: journey.name, steps: [], ok: true };
    await page.goto(targetUrl.toString(), { waitUntil: "domcontentloaded", timeout: 20000 });
    await page.waitForLoadState("load", { timeout: 8000 }).catch(() => {});
    const initialAssets = await settlePageImages(page);
    if (!initialAssets.ready) {
      result.ok = false;
      result.steps.push({ index: 0, error: initialAssets.reason });
      journeys.push(result);
      continue;
    }
    if (waitMs) await page.waitForTimeout(waitMs);

    for (let i = 0; i < journey.steps.length; i++) {
      const step = journey.steps[i];
      const locator = page.locator(step.selector).first();
      const stepResult = {
        index: i + 1,
        action: step.action,
        selector: step.selector,
        label: step.label || null,
        screenshot: null,
        focusScreenshot: null,
        health: null,
        error: null
      };

      try {
        if (!(await locator.count())) throw new Error("selector not found");
        await locator.scrollIntoViewIfNeeded();
        if (step.action === "click") {
          await locator.click({ timeout: 6000 });
          await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
        } else if (step.action === "hover") {
          await locator.hover({ timeout: 6000 });
        } else if (step.action === "focus") {
          await locator.focus({ timeout: 6000 });
        } else if (step.action === "dispatch") {
          await locator.dispatchEvent(step.event);
        } else if (step.action === "select") {
          await locator.selectOption(step.value, { timeout: 6000 });
        }
        const assets = await settlePageImages(page, 1400);
        if (!assets.ready) throw new Error(assets.reason);
        await page.waitForTimeout(250);

        const stepSlug = String(i + 1).padStart(2, "0");
        const file = `journey-${viewportSlug}-${journey.name}-${stepSlug}.jpg`;
        await page.screenshot({
          path: path.join(OUT, file),
          type: "jpeg",
          quality: 86,
          fullPage: false,
          scale: "css"
        });
        stepResult.screenshot = file;

        if (journey.captureSelector) {
          const capture = page.locator(journey.captureSelector).first();
          if (!(await capture.count())) throw new Error("captureSelector not found");
          await capture.scrollIntoViewIfNeeded().catch(() => {});
          const focusFile = `journey-focus-${viewportSlug}-${journey.name}-${stepSlug}.jpg`;
          await capture.screenshot({
            path: path.join(OUT, focusFile),
            type: "jpeg",
            quality: 88,
            scale: "css"
          });
          stepResult.focusScreenshot = focusFile;
        }

        stepResult.health = await journeyHealth(page);
        if (stepResult.health.horizontalOverflowPx > 2) {
          throw new Error(`horizontal overflow after step: ${stepResult.health.horizontalOverflowPx}px`);
        }
        if (stepResult.health.brokenImages.length) {
          throw new Error(`broken visible images after step: ${stepResult.health.brokenImages.length}`);
        }
      } catch (error) {
        result.ok = false;
        stepResult.error = scrubMessage(error?.message || error);
      }

      result.steps.push(stepResult);
      if (!result.ok) break;
    }
    journeys.push(result);
  }
  return journeys;
}

const executablePath = process.env.CHROME_BIN || "/usr/bin/google-chrome";
if (!fs.existsSync(executablePath)) fail(`Chrome not found at ${executablePath}`);

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ["--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check"]
});

const report = {
  ok: true,
  request: {
    requestId: request.requestId,
    target: request.target,
    path: request.path,
    selector: request.selector || null,
    viewports: request.viewports,
    fullPage: request.fullPage === true,
    waitMs: request.waitMs ?? 700,
    deploymentProbes: request.deploymentProbes || null,
    journeys: request.journeys || null
  },
  deployment,
  generatedAt: new Date().toISOString(),
  browser: await browser.version(),
  results: []
};

try {
  for (const viewportName of request.viewports) {
    const viewport = target.viewports[viewportName];
    const consoleEvents = [];
    const pageErrors = [];
    const failedRequests = [];
    const badResponses = [];
    const networkHosts = new Set();

    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      screen: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: 1,
      hasTouch: viewport.width <= 500,
      locale: "en-US",
      timezoneId: "America/Chicago",
      colorScheme: "dark",
      reducedMotion: "reduce",
      serviceWorkers: "block",
      acceptDownloads: false
    });

    const page = await context.newPage();
    page.setDefaultTimeout(6000);

    await context.route("**/*", async route => {
      const requestObject = route.request();
      const reqUrl = requestObject.url();
      try {
        const parsed = new URL(reqUrl);
        if (parsed.protocol === "data:" || parsed.protocol === "blob:") {
          await route.continue();
          return;
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          await route.abort("blockedbyclient");
          return;
        }
        if (!["GET", "HEAD"].includes(requestObject.method())) {
          await route.abort("blockedbyclient");
          return;
        }
        if (shouldBlockTopLevelNavigation(requestObject, reqUrl, target, targetAllows)) {
          await route.abort("blockedbyclient");
          return;
        }
        if (!(await hostResolvesSafely(parsed.hostname))) {
          await route.abort("blockedbyclient");
          return;
        }
        networkHosts.add(parsed.hostname.toLowerCase());
      } catch {
        await route.abort("blockedbyclient");
        return;
      }
      await route.continue();
    });

    page.on("console", msg => {
      if (msg.type() === "error" || msg.type() === "warning") {
        const message = scrubMessage(msg.text());
        if (message.includes("ERR_BLOCKED_BY_CLIENT") ||
            message.includes("Service Worker registration blocked by Playwright")) return;
        consoleEvents.push({ type: msg.type(), message });
      }
    });
    page.on("pageerror", error => pageErrors.push(scrubMessage(error?.message || error)));
    page.on("requestfailed", req => {
      let hostAllowed = false;
      try { hostAllowed = target.allowedHosts.includes(new URL(req.url()).hostname.toLowerCase()); } catch {}
      if (hostAllowed) failedRequests.push({ url: safeUrl(req.url()), reason: scrubMessage(req.failure()?.errorText || "failed") });
    });
    page.on("response", response => {
      if (response.status() < 400) return;
      let hostAllowed = false;
      try { hostAllowed = target.allowedHosts.includes(new URL(response.url()).hostname.toLowerCase()); } catch {}
      if (hostAllowed) badResponses.push({ url: safeUrl(response.url()), status: response.status() });
    });

    const response = await page.goto(url.toString(), { waitUntil: "domcontentloaded", timeout: 20000 });
    await page.waitForLoadState("load", { timeout: 8000 }).catch(() => {});

    const navigationStatus = response?.status() ?? null;
    const initialTitle = await page.title().catch(() => "");
    const criticalIssues = [];
    if (navigationStatus != null && navigationStatus >= 400) criticalIssues.push(`navigation HTTP ${navigationStatus}`);
    if (/^just a moment/i.test(initialTitle.trim())) criticalIssues.push("bot/interstitial challenge detected");

    if (!targetAllows(target, page.url())) {
      await context.close();
      fail(`Final navigation left the allowlist: ${safeUrl(page.url())}`);
    }

    const assets = await settlePageImages(page);
    if (!assets.ready) criticalIssues.push(assets.reason);

    const waitMs = request.waitMs ?? 700;
    if (waitMs) await page.waitForTimeout(waitMs);

    const slug = viewportName.replace(/[^A-Za-z0-9_-]/g, "-");
    const viewportFile = `viewport-${slug}.jpg`;
    // Capture the natural initial viewport before any focus-selector scrolling.
    await page.screenshot({
      path: path.join(OUT, viewportFile),
      type: "jpeg",
      quality: 86,
      fullPage: false,
      scale: "css"
    });

    let focus = null;
    if (request.selector) {
      const locator = page.locator(request.selector).first();
      if (await locator.count()) {
        await locator.scrollIntoViewIfNeeded().catch(() => {});
        await locator.evaluate(async el => {
          const images = [
            ...(el instanceof HTMLImageElement ? [el] : []),
            ...el.querySelectorAll("img")
          ].filter(img => !img.complete);
          if (!images.length) return;
          await Promise.race([
            Promise.all(images.map(img => new Promise(resolve => {
              img.addEventListener("load", resolve, { once: true });
              img.addEventListener("error", resolve, { once: true });
            }))),
            new Promise(resolve => setTimeout(resolve, 1200))
          ]);
        }).catch(() => {});
        await page.waitForTimeout(200);
        focus = locator;
      }
    }

    const diagnostics = await page.evaluate(({ selector }) => {
      const selectorHint = el => {
        if (!(el instanceof Element)) return "";
        if (el.id) return `#${CSS.escape(el.id)}`;
        const cls = [...el.classList].slice(0, 2).map(v => `.${CSS.escape(v)}`).join("");
        return `${el.tagName.toLowerCase()}${cls}`;
      };
      // Exclude contained scroll rails, never the page or unrelated collisions.
      const scrollContainerFor = child => {
        for (let parent = child.parentElement; parent && parent !== document.documentElement; parent = parent.parentElement) {
          const over = getComputedStyle(parent).overflowX;
          if (over !== "auto" && over !== "scroll") continue;
          if (parent.scrollWidth <= parent.clientWidth + 2) continue;
          const bounds = parent.getBoundingClientRect();
          if (bounds.width <= 2 || bounds.left < -2 || bounds.right > innerWidth + 2) continue;
          return parent;
        }
        return null;
      };
      const root = document.documentElement;
      const body = document.body;
      const all = [...document.querySelectorAll("body *")];
      const clipped = [];
      const clippingRisks = [];
      const edgeCollisions = [];
      const tinyInteractive = [];
      const upscaledImages = [];
      const missingAltImages = [];

      for (const el of all) {
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 1 || rect.height <= 1) continue;

        const overflowX = style.overflowX;
        const overflowY = style.overflowY;
        const hiddenX = overflowX === "hidden" || overflowX === "clip";
        const hiddenY = overflowY === "hidden" || overflowY === "clip";
        const clippedX = hiddenX && el.scrollWidth > el.clientWidth + 2;
        const clippedY = hiddenY && el.scrollHeight > el.clientHeight + 2;
        if (clippedX || clippedY) {
          const entry = {
            node: selectorHint(el),
            client: [Math.round(el.clientWidth), Math.round(el.clientHeight)],
            scroll: [Math.round(el.scrollWidth), Math.round(el.scrollHeight)],
            delta: [
              Math.max(0, Math.round(el.scrollWidth - el.clientWidth)),
              Math.max(0, Math.round(el.scrollHeight - el.clientHeight))
            ],
            overflow: [overflowX, overflowY]
          };
          if (clipped.length < 20) clipped.push(entry);

          const classText = typeof el.className === "string" ? el.className : "";
          const semanticContent = el.matches("article,button,a,li,[role='article'],[role='button'],[role='link']");
          const contentClass = /(?:^|[-_\s])(card|game|tile|panel|item|content|copy|footer)(?:$|[-_\s])/i.test(classText);
          const meaningfulDelta = entry.delta[0] > 4 || entry.delta[1] > 4;
          if (clippingRisks.length < 20 && meaningfulDelta && (semanticContent || contentClass)) {
            clippingRisks.push(entry);
          }
        }

        if (edgeCollisions.length < 100 && rect.left < innerWidth && rect.right > 0 && (rect.left < -2 || rect.right > innerWidth + 2)) {
          const scrollParent = scrollContainerFor(el);
          edgeCollisions.push({
            node: selectorHint(el),
            left: Math.round(rect.left),
            right: Math.round(rect.right),
            width: Math.round(rect.width),
            intentionalHorizontalScroll: Boolean(scrollParent)
          });
        }

        if (tinyInteractive.length < 20 && el.matches("a,button,input,select,textarea,[role='button'],[role='link']") && rect.width < 24 && rect.height < 24) {
          tinyInteractive.push({
            node: selectorHint(el),
            size: [Math.round(rect.width), Math.round(rect.height)]
          });
        }

        if (el instanceof HTMLImageElement) {
          if (missingAltImages.length < 20 && !el.hasAttribute("alt")) {
            missingAltImages.push({ node: selectorHint(el) });
          }
          if (upscaledImages.length < 20 && el.naturalWidth > 0 && el.naturalHeight > 0) {
            const scaleX = rect.width / el.naturalWidth;
            const scaleY = rect.height / el.naturalHeight;
            const scale = Math.max(scaleX, scaleY);
            if (scale > 1.75) {
              upscaledImages.push({
                node: selectorHint(el),
                natural: [el.naturalWidth, el.naturalHeight],
                rendered: [Math.round(rect.width), Math.round(rect.height)],
                scale: Number(scale.toFixed(2))
              });
            }
          }
        }
      }

      const brokenImages = [...document.images]
        .filter(img => img.complete && img.naturalWidth === 0 && img.getBoundingClientRect().width > 0 && img.getBoundingClientRect().height > 0)
        .slice(0, 20)
        .map(img => ({ node: selectorHint(img), src: img.currentSrc ? new URL(img.currentSrc, location.href).pathname : "" }));

      let focusRect = null;
      let focusTree = [];
      if (selector) {
        const el = document.querySelector(selector);
        if (el) {
          const r = el.getBoundingClientRect();
          focusRect = {
            top: Math.round(r.top),
            left: Math.round(r.left),
            right: Math.round(r.right),
            bottom: Math.round(r.bottom),
            width: Math.round(r.width),
            height: Math.round(r.height)
          };
          focusTree = [el, ...el.querySelectorAll("*")].slice(0, 100).map(node => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return {
              node: selectorHint(node),
              rect: [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)],
              client: [Math.round(node.clientWidth), Math.round(node.clientHeight)],
              scroll: [Math.round(node.scrollWidth), Math.round(node.scrollHeight)],
              display: style.display,
              position: style.position,
              overflow: [style.overflowX, style.overflowY],
              gridColumn: style.gridColumn,
              gridRow: style.gridRow,
              height: style.height,
              minHeight: style.minHeight,
              maxHeight: style.maxHeight
            };
          });
        }
      }

      return {
        viewport: [innerWidth, innerHeight],
        document: {
          scrollWidth: Math.max(root.scrollWidth, body?.scrollWidth || 0),
          scrollHeight: Math.max(root.scrollHeight, body?.scrollHeight || 0)
        },
        horizontalOverflowPx: Math.max(0, Math.max(root.scrollWidth, body?.scrollWidth || 0) - innerWidth),
        clipped,
        clippingRisks,
        edgeCollisions,
        tinyInteractive,
        upscaledImages,
        missingAltImages,
        brokenImages,
        focusRect,
        focusTree
      };
    }, { selector: request.selector || null });

    let focusFile = null;
    if (focus) {
      focusFile = `focus-${slug}.jpg`;
      await focus.screenshot({
        path: path.join(OUT, focusFile),
        type: "jpeg",
        quality: 88,
        scale: "css"
      }).catch(() => { focusFile = null; });
    }

    let fullPageFile = null;
    if (request.fullPage === true) {
      fullPageFile = `full-${slug}.jpg`;
      await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
      await page.waitForTimeout(100);
      await page.screenshot({
        path: path.join(OUT, fullPageFile),
        type: "jpeg",
        quality: 80,
        fullPage: true,
        scale: "css"
      });
    }

    const edgeClass = classifyEdgeCollisions(diagnostics.edgeCollisions);
    diagnostics.edgeCollisions = edgeClass.actionable.slice(0, 20);
    diagnostics.intentionalScrollChildren = edgeClass.intentionalScrollChildren;
    criticalIssues.push(...pageErrorIssues(pageErrors));
    const warnings = [...criticalIssues];
    if (diagnostics.horizontalOverflowPx > 2) warnings.push(`horizontal overflow: ${diagnostics.horizontalOverflowPx}px`);
    if (diagnostics.edgeCollisions.length) warnings.push(`viewport edge collisions: ${diagnostics.edgeCollisions.length}`);
    if (diagnostics.brokenImages.length) warnings.push(`broken visible images: ${diagnostics.brokenImages.length}`);
    if (diagnostics.clippingRisks.length) warnings.push(`content clipping risks: ${diagnostics.clippingRisks.length}`);
    if (diagnostics.tinyInteractive.length) warnings.push(`tiny interactive targets: ${diagnostics.tinyInteractive.length}`);
    if (diagnostics.upscaledImages.length) {
      const sample = diagnostics.upscaledImages.slice(0, 3).map(item =>
        `${item.node} ${item.natural.join("x")}→${item.rendered.join("x")} @${item.scale}x`
      ).join(", ");
      warnings.push(`heavily upscaled images: ${diagnostics.upscaledImages.length}${sample ? ` [${sample}]` : ""}`);
    }
    if (diagnostics.missingAltImages.length) warnings.push(`visible images missing alt attributes: ${diagnostics.missingAltImages.length}`);
    if (consoleEvents.some(e => e.type === "error")) warnings.push(`console errors: ${consoleEvents.filter(e => e.type === "error").length}`);
    if (failedRequests.length) warnings.push(`failed first-party requests: ${failedRequests.length}`);
    if (badResponses.length) warnings.push(`first-party HTTP 4xx/5xx responses: ${badResponses.length}`);
    if (request.selector && !focus) warnings.push("focus selector not found");

    const journeys = await runJourneys(page, viewportName, url);
    for (const journey of journeys) {
      if (!journey.ok) {
        const failed = journey.steps.find(step => step.error);
        criticalIssues.push(`journey ${journey.name} failed at step ${failed?.index ?? "?"}: ${failed?.error || "unknown error"}`);
      }
    }
    // Journeys can raise new page errors; re-classify with the updated count.
    for (const issue of pageErrorIssues(pageErrors)) {
      if (!criticalIssues.includes(issue)) { criticalIssues.push(issue); warnings.push(issue); }
    }

    report.results.push({
      viewport: viewportName,
      size: viewport,
      status: navigationStatus,
      finalUrl: safeUrl(page.url()),
      title: await page.title(),
      files: { viewport: viewportFile, focus: focusFile, fullPage: fullPageFile },
      diagnostics,
      journeys,
      console: consoleEvents.slice(0, 20),
      pageErrors: pageErrors.slice(0, 20),
      failedRequests: failedRequests.slice(0, 20),
      badResponses: badResponses.slice(0, 20),
      networkHosts: [...networkHosts].sort().slice(0, 80),
      criticalIssues,
      warnings: warnings.concat(journeys.filter(journey => !journey.ok).map(journey => `journey failed: ${journey.name}`))
    });

    if (criticalIssues.length) report.ok = false;
    await context.close();
  }
} catch (error) {
  report.ok = false;
  report.error = scrubMessage(error?.stack || error);
} finally {
  await browser.close();
}

fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));

const warningCount = report.results.reduce((sum, result) => sum + result.warnings.length, 0);
const lines = [
  "# Visual QA",
  "",
  `- Request: \`${report.request.requestId}\``,
  `- Target: \`${report.request.target}${report.request.path}\``,
  `- Browser: \`${report.browser}\``,
  report.deployment ? `- Deployment freshness: **verified against ${report.deployment.probes.length} public asset probe(s)** (waited ${report.deployment.waitedMs} ms)` : "- Deployment freshness: not requested",
  `- Viewports rendered: **${report.results.length}**`,
  `- Diagnostic warnings: **${warningCount}**`,
  ""
];

for (const result of report.results) {
  lines.push(`## ${result.viewport} — ${result.size.width}×${result.size.height}`);
  lines.push(`- Screenshot: \`${result.files.viewport}\``);
  if (result.files.focus) lines.push(`- Focus screenshot: \`${result.files.focus}\``);
  if (result.files.fullPage) lines.push(`- Full page: \`${result.files.fullPage}\``);
  if (result.journeys?.length) {
    const stepCount = result.journeys.reduce((sum, journey) => sum + journey.steps.length, 0);
    const passed = result.journeys.filter(journey => journey.ok).length;
    lines.push(`- Interaction journeys: ${passed}/${result.journeys.length} passed; ${stepCount} step screenshot(s)`);
  }
  lines.push(`- HTTP status: ${result.status ?? "unknown"}`);
  lines.push(`- Horizontal overflow: ${result.diagnostics.horizontalOverflowPx}px`);
  lines.push(`- Broken visible images: ${result.diagnostics.brokenImages.length}`);
  lines.push(`- Clipping candidates: ${result.diagnostics.clipped.length}`);
  lines.push(`- Content clipping risks: ${result.diagnostics.clippingRisks.length}`);
  lines.push(`- Edge collisions: ${result.diagnostics.edgeCollisions.length} (intentional horizontal-scroll children excluded: ${result.diagnostics.intentionalScrollChildren || 0})`);
  lines.push(`- Tiny interactive targets: ${result.diagnostics.tinyInteractive.length}`);
  lines.push(`- Heavily upscaled images: ${result.diagnostics.upscaledImages.length}`);
  lines.push(`- Visible images missing alt: ${result.diagnostics.missingAltImages.length}`);
  lines.push(`- Network hosts: ${result.networkHosts.length ? result.networkHosts.join(", ") : "none"}`);
  if (result.warnings.length) lines.push(`- Warnings: ${result.warnings.join("; ")}`);
  lines.push("");
}

lines.push("Automated diagnostics are hints. Visual verification requires inspecting the screenshots.");
fs.writeFileSync(path.join(OUT, "summary.md"), lines.join("\n") + "\n");

console.log(`Rendered ${report.results.length} viewport(s); ${warningCount} diagnostic warning(s).`);
for (const result of report.results) {
  if (result.warnings.length) {
    console.warn(`[${result.viewport}] ${result.warnings.join("; ")}`);
  }
}
if (!report.ok) {
  console.error(report.error || "Visual QA failed.");
  process.exit(2);
}
