// Request schema. Every rule here is a public-repo safety boundary: keep fields
// and limits closed, and never add URL, header, cookie or tracing escape hatches.
const fail = message => { throw new Error(message); };

export function validateRequest(request, targets) {
  if (!request || typeof request !== "object" || Array.isArray(request)) fail("Request must be a JSON object.");
  const allowedKeys = new Set(["requestId", "target", "path", "selector", "viewports", "fullPage", "waitMs", "deploymentProbes", "journeys"]);
  for (const key of Object.keys(request)) {
    if (!allowedKeys.has(key)) fail(`Unsupported request field: ${key}`);
  }

  if (typeof request.requestId !== "string" || !/^[A-Za-z0-9._-]{1,80}$/.test(request.requestId)) {
    fail("requestId must be 1-80 safe filename characters.");
  }
  if (typeof request.target !== "string" || !Object.hasOwn(targets, request.target)) fail("Unknown target.");
  if (typeof request.path !== "string" || request.path.length < 1 || request.path.length > 300) fail("Invalid path.");
  if (!request.path.startsWith("/") || request.path.startsWith("//")) fail("Path must be root-relative and cannot be protocol-relative.");
  if (/[?#\\\u0000-\u001f]/.test(request.path) || request.path.includes("://")) {
    fail("Path cannot contain a query string, fragment, backslash, control character, or protocol.");
  }
  if (request.selector != null && (typeof request.selector !== "string" || request.selector.length < 1 || request.selector.length > 220)) {
    fail("selector must be 1-220 characters when supplied.");
  }
  if (request.journeys != null) {
    if (!Array.isArray(request.journeys) || request.journeys.length < 1 || request.journeys.length > 20) {
      fail("journeys must contain 1-20 interaction journeys when supplied.");
    }
    let totalSteps = 0;
    const journeyNames = new Set();
    for (const journey of request.journeys) {
      if (!journey || typeof journey !== "object" || Array.isArray(journey)) fail("Each journey must be an object.");
      if (Object.keys(journey).some(key => !["name", "steps", "captureSelector"].includes(key))) fail("Unsupported journey field.");
      if (typeof journey.name !== "string" || !/^[A-Za-z0-9._-]{1,60}$/.test(journey.name)) {
        fail("Journey names must be 1-60 safe filename characters.");
      }
      if (journeyNames.has(journey.name)) fail("Journey names must be unique.");
      journeyNames.add(journey.name);
      if (journey.captureSelector != null &&
          (typeof journey.captureSelector !== "string" || journey.captureSelector.length < 1 || journey.captureSelector.length > 220)) {
        fail("captureSelector must be 1-220 characters when supplied.");
      }
      if (!Array.isArray(journey.steps) || journey.steps.length < 1 || journey.steps.length > 30) {
        fail("Each journey must contain 1-30 steps.");
      }
      totalSteps += journey.steps.length;
      for (const step of journey.steps) {
        if (!step || typeof step !== "object" || Array.isArray(step)) fail("Each journey step must be an object.");
        if (Object.keys(step).some(key => !["action", "selector", "label", "event", "value"].includes(key))) fail("Unsupported journey step field.");
        if (!["click", "hover", "focus", "dispatch", "select"].includes(step.action)) {
          fail("Journey step action must be click, hover, focus, dispatch, or select.");
        }
        if (step.action === "dispatch") {
          if (!["error", "load", "input", "change"].includes(step.event)) {
            fail("Dispatch journey steps require an allowlisted event: error, load, input, or change.");
          }
        } else if (step.event != null) {
          fail("Journey step event is only valid for dispatch actions.");
        }
        if (step.action === "select") {
          if (typeof step.value !== "string" || step.value.length < 1 || step.value.length > 120) {
            fail("Select journey steps require a 1-120 character value.");
          }
        } else if (step.value != null) {
          fail("Journey step value is only valid for select actions.");
        }
        if (typeof step.selector !== "string" || step.selector.length < 1 || step.selector.length > 220) {
          fail("Journey step selector must be 1-220 characters.");
        }
        if (step.label != null && (typeof step.label !== "string" || step.label.length < 1 || step.label.length > 80)) {
          fail("Journey step label must be 1-80 characters when supplied.");
        }
      }
    }
    if (totalSteps > 100) fail("A request may contain at most 100 total journey steps.");
  }
  if (!Array.isArray(request.viewports) || request.viewports.length < 1 || request.viewports.length > 8) {
    fail("viewports must contain 1-8 configured viewport names.");
  }
  if (new Set(request.viewports).size !== request.viewports.length) fail("viewports cannot contain duplicates.");
  const target = targets[request.target];
  if (request.deploymentProbes != null) {
    if (!Array.isArray(request.deploymentProbes) || request.deploymentProbes.length < 1 || request.deploymentProbes.length > 4) {
      fail("deploymentProbes must contain 1-4 public asset probes.");
    }
    for (const probe of request.deploymentProbes) {
      if (!probe || typeof probe !== "object" || Array.isArray(probe)) fail("Each deployment probe must be an object.");
      const keys = Object.keys(probe);
      if (keys.some(key => !["path", "gitBlobSha"].includes(key))) fail("Unsupported deployment probe field.");
      if (typeof probe.path !== "string" || !probe.path.startsWith("/") || probe.path.startsWith("//") ||
          probe.path.length > 300 || /[?#\\\u0000-\u001f]/.test(probe.path) || probe.path.includes("://")) {
        fail("Deployment probe path must be a plain root-relative public path.");
      }
      if (typeof probe.gitBlobSha !== "string" || !/^[0-9a-f]{40}$/.test(probe.gitBlobSha)) {
        fail("Deployment probe gitBlobSha must be exactly 40 lowercase hex characters.");
      }
    }
  }
  if (target.requireDeploymentProbes && !request.deploymentProbes?.length) {
    fail("This target requires deploymentProbes so QA cannot render stale UI bytes.");
  }
  for (const viewportName of request.viewports) {
    if (typeof viewportName !== "string" || !Object.hasOwn(target.viewports, viewportName)) fail(`Unknown viewport: ${viewportName}`);
  }
  if (request.fullPage != null && typeof request.fullPage !== "boolean") fail("fullPage must be boolean.");
  if (request.waitMs != null && (!Number.isInteger(request.waitMs) || request.waitMs < 0 || request.waitMs > 2500)) {
    fail("waitMs must be an integer from 0 to 2500.");
  }
}
