// Delivers events to the webhook: Standard Webhooks signature, timeout and retries.
// Signing follows https://www.standardwebhooks.com/, so receivers can verify
// with the official libraries or a few lines of HMAC code.
import { createHmac } from "node:crypto";

const RETRYABLE_STATUS = new Set([408, 425, 429]);
const USER_AGENT = "mattermost-message-gateway/0.1";
const SECRET_PREFIX = "whsec_";
const MIN_KEY_BYTES = 24;
const MAX_KEY_BYTES = 64;

// A secret is "whsec_" followed by 24 to 64 bytes in base64. Returns the key
// bytes, or null when the secret is not in that form.
export function decodeSecret(secret) {
  if (typeof secret !== "string" || !secret.startsWith(SECRET_PREFIX)) return null;
  const encoded = secret.slice(SECRET_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const key = Buffer.from(encoded, "base64");
  // Reject input that Node decodes leniently (stray characters, bad length).
  if (key.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) return null;
  return key.length >= MIN_KEY_BYTES && key.length <= MAX_KEY_BYTES ? key : null;
}

// webhook-signature: "v1," + base64(HMAC-SHA256(key, "<webhook-id>.<webhook-timestamp>.<body>")).
export function sign(key, id, timestamp, body) {
  return "v1," + createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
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
  const key = secret ? decodeSecret(secret) : null;
  if (secret && !key) throw new Error('Webhook secret must be "whsec_" followed by 24 to 64 bytes in base64');

  async function attemptOnce(payload, body, attempt) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const h = {
      ...headers,
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
      "X-Gateway-Event": payload.event,
      "X-Gateway-Delivery": payload.id,
      "X-Gateway-Attempt": String(attempt + 1),
      "webhook-id": payload.id,
      "webhook-timestamp": timestamp,
    };
    if (key) h["webhook-signature"] = sign(key, payload.id, timestamp, body);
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
        if (res.ok) {
          log.debug(`Delivery ${payload.id} accepted: HTTP ${res.status} (attempt ${attempt + 1})`);
          return { status: res.status, body: await readJson(res) };
        }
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
