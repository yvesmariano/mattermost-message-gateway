// Delivers events to the webhook: HMAC signature, timeout and retries.
import { createHmac } from "node:crypto";

const RETRYABLE_STATUS = new Set([408, 425, 429]);
const USER_AGENT = "mattermost-message-gateway/0.1";

// Signature sent in X-Gateway-Signature: "sha256=" + HMAC-SHA256(secret, "<timestamp>.<body>").
export function sign(secret, timestamp, body) {
  return "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export function createWebhook({
  url,
  secret = null,
  headers = {},
  timeoutMs = 30_000,
  maxRetries = 3,
  retryDelayMs = 1_000,
  log,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  async function attemptOnce(payload, body, attempt) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const h = {
      ...headers,
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
      "X-Gateway-Event": payload.event,
      "X-Gateway-Delivery": payload.id,
      "X-Gateway-Attempt": String(attempt + 1),
      "X-Gateway-Timestamp": timestamp,
    };
    if (secret) h["X-Gateway-Signature"] = sign(secret, timestamp, body);
    return fetchImpl(url, {
      method: "POST",
      headers: h,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  // Delivers the payload. Returns { status, body }, where body is the parsed
  // JSON response (or null), and throws if every attempt fails.
  async function deliver(payload) {
    const body = JSON.stringify(payload);
    for (let attempt = 0; ; attempt++) {
      let error;
      let waitMs = retryDelayMs * 2 ** attempt;
      try {
        const res = await attemptOnce(payload, body, attempt);
        if (res.ok) return { status: res.status, body: await readJson(res) };
        const text = await res.text().catch(() => "");
        error = new Error(`Webhook returned HTTP ${res.status}: ${text.slice(0, 200)}`);
        error.status = res.status;
        error.retryable = res.status >= 500 || RETRYABLE_STATUS.has(res.status);
        const retryAfter = Number(res.headers.get("retry-after"));
        if (retryAfter > 0) waitMs = retryAfter * 1000;
      } catch (err) {
        // Network error or timeout.
        error = new Error(`Webhook unreachable: ${err.name === "TimeoutError" ? `timed out after ${timeoutMs} ms` : err.message}`);
        error.retryable = true;
      }
      if (!error.retryable || attempt >= maxRetries) throw error;
      log.warn(`${error.message}; retrying in ${waitMs} ms (${attempt + 1}/${maxRetries}) delivery ${payload.id}`);
      await sleep(waitMs);
    }
  }

  return { deliver };
}

async function readJson(res) {
  if (res.status === 204) return null;
  const text = await res.text().catch(() => "");
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
