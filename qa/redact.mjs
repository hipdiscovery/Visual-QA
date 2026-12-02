// Report text may be shared: strip URL credentials/queries and common secret shapes.
export function safeUrl(raw) {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "[invalid-url]";
  }
}

export function scrubMessage(value) {
  let text = String(value || "");
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, match => safeUrl(match));
  text = text.replace(/\b(token|key|secret|authorization|password)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, "Bearer [redacted]");
  text = text.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/g, "[redacted-credential]");
  text = text.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted-jwt]");
  return text.slice(0, 240);
}
