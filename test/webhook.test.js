import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createWebhook, decodeSecret, sign } from "../src/webhook.js";
import { silentLogger as log } from "../src/log.js";

const payload = { id: "d1", event: "posted", type: "posted", post: { text: "hi" } };
// 32 obviously fake bytes, in the Standard Webhooks secret format.
const SECRET = "whsec_" + Buffer.from("fake-secret-for-unit-tests-only!").toString("base64");

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (r instanceof Error) throw r;
    return new Response(r.body ?? null, { status: r.status ?? 200, headers: r.headers });
  };
  fn.calls = calls;
  return fn;
}

function make(responses, opts = {}) {
  const fetchImpl = fakeFetch(responses);
  const sleeps = [];
  const webhook = createWebhook({
    url: "https://hooks.example.com/in",
    log,
    fetchImpl,
    sleep: async (ms) => sleeps.push(ms),
    ...opts,
  });
  return { webhook, fetchImpl, sleeps };
}

test("sends JSON with headers, a Standard Webhooks signature and extra headers", async () => {
  const { webhook, fetchImpl } = make([{ status: 200, body: '{"text":"hi"}' }], {
    secret: SECRET,
    headers: { Authorization: "Bearer abc" },
  });
  const res = await webhook.deliver(payload);
  assert.deepEqual(res, { status: 200, body: { text: "hi" } });

  const { init } = fetchImpl.calls[0];
  assert.equal(init.method, "POST");
  assert.equal(init.body, JSON.stringify(payload));
  const h = init.headers;
  assert.equal(h.Authorization, "Bearer abc");
  assert.equal(h["Content-Type"], "application/json");
  assert.equal(h["X-Gateway-Event"], "posted");
  assert.equal(h["X-Gateway-Delivery"], "d1");
  assert.equal(h["X-Gateway-Attempt"], "1");
  assert.equal(h["webhook-id"], "d1");
  assert.match(h["webhook-timestamp"], /^\d+$/);
  assert.ok(Math.abs(Number(h["webhook-timestamp"]) - Date.now() / 1000) < 5);

  // Verified independently of sign(): HMAC over "<id>.<timestamp>.<body>" with the decoded key.
  const key = Buffer.from(SECRET.slice("whsec_".length), "base64");
  const expected = createHmac("sha256", key).update(`d1.${h["webhook-timestamp"]}.${init.body}`).digest("base64");
  assert.equal(h["webhook-signature"], `v1,${expected}`);
  assert.equal(h["X-Gateway-Signature"], undefined);
  assert.equal(h["X-Gateway-Timestamp"], undefined);
});

test("sign matches the Standard Webhooks specification test vector", () => {
  const key = decodeSecret("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw");
  const body = '{"test": 2432232314}';
  assert.equal(sign(key, "msg_p5jXN8AQM9LWM0D4loKWxJek", "1614265330", body), "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
});

test("decodeSecret accepts whsec_ plus 24 to 64 bytes in base64, with or without padding", () => {
  const b64 = (n) => Buffer.alloc(n, 7).toString("base64");
  assert.equal(decodeSecret("whsec_" + b64(24)).length, 24);
  assert.equal(decodeSecret("whsec_" + b64(64)).length, 64);
  assert.equal(decodeSecret("whsec_" + b64(32).replace(/=+$/, "")).length, 32);
  assert.equal(decodeSecret(b64(32)), null); // no prefix
  assert.equal(decodeSecret("change-me"), null);
  assert.equal(decodeSecret("whsec_" + b64(23)), null); // too short
  assert.equal(decodeSecret("whsec_" + b64(65)), null); // too long
  assert.equal(decodeSecret("whsec_" + b64(32).slice(0, -2) + "!!"), null); // not base64
});

test("retries carry the same webhook-id with a fresh timestamp and signature", async () => {
  let now = 1_765_900_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const { webhook, fetchImpl } = make([{ status: 503 }, { status: 200 }], {
      secret: SECRET,
      sleep: async () => (now += 2000),
    });
    await webhook.deliver(payload);
    const [first, second] = fetchImpl.calls.map((c) => c.init.headers);
    assert.equal(first["webhook-id"], second["webhook-id"]);
    assert.equal(Number(second["webhook-timestamp"]) - Number(first["webhook-timestamp"]), 2);
    assert.notEqual(first["webhook-signature"], second["webhook-signature"]);
  } finally {
    Date.now = realNow;
  }
});

test("no signature without WEBHOOK_SECRET", async () => {
  const { webhook, fetchImpl } = make([{ status: 204 }]);
  assert.deepEqual(await webhook.deliver(payload), { status: 204, body: null });
  const h = fetchImpl.calls[0].init.headers;
  assert.equal(h["webhook-signature"], undefined);
  assert.equal(h["webhook-id"], "d1");
});

test("refuses a secret that is not in the whsec_ format", () => {
  assert.throws(() => make([], { secret: "change-me" }), /whsec_/);
});

test("logs the accepted status at debug level, with the attempt number", async () => {
  const lines = [];
  const capture = { ...log, debug: (msg) => lines.push(msg) };
  const { webhook } = make([{ status: 503 }, { status: 200 }], { log: capture, retryDelayMs: 0 });
  await webhook.deliver(payload);
  assert.deepEqual(lines, ["Delivery d1 accepted: HTTP 200 (attempt 2)"]);
});

test("a non-JSON body becomes null; the status is kept", async () => {
  const { webhook } = make([{ status: 202, body: "accepted" }]);
  assert.deepEqual(await webhook.deliver(payload), { status: 202, body: null });
});

test("retries on 5xx and network errors with exponential backoff", async () => {
  const { webhook, fetchImpl, sleeps } = make(
    [{ status: 503 }, new TypeError("fetch failed"), { status: 200, body: '{"text":"ok"}' }],
    { retryDelayMs: 100 },
  );
  assert.deepEqual(await webhook.deliver(payload), { status: 200, body: { text: "ok" } });
  assert.equal(fetchImpl.calls.length, 3);
  assert.deepEqual(sleeps, [100, 200]);
  assert.equal(fetchImpl.calls[2].init.headers["X-Gateway-Attempt"], "3");
});

test("honors Retry-After on 429", async () => {
  const { webhook, sleeps } = make([{ status: 429, headers: { "Retry-After": "7" } }, { status: 200 }]);
  await webhook.deliver(payload);
  assert.deepEqual(sleeps, [7000]);
});

test("does not retry on 4xx", async () => {
  const { webhook, fetchImpl } = make([{ status: 400, body: "bad payload" }]);
  await assert.rejects(webhook.deliver(payload), /HTTP 400: bad payload/);
  assert.equal(fetchImpl.calls.length, 1);
});

test("gives up after WEBHOOK_MAX_RETRIES", async () => {
  const { webhook, fetchImpl } = make([{ status: 500 }], { maxRetries: 2 });
  await assert.rejects(webhook.deliver(payload), /HTTP 500/);
  assert.equal(fetchImpl.calls.length, 3);
});

test("enforces the timeout", async () => {
  // AbortSignal.timeout's timer does not keep the process alive; this one does during the test.
  const keepAlive = setTimeout(() => {}, 5000);
  const webhook = createWebhook({
    url: "https://hooks.example.com/in",
    log,
    timeoutMs: 20,
    maxRetries: 0,
    fetchImpl: (_url, init) =>
      new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))),
  });
  await assert.rejects(webhook.deliver(payload), /timed out after 20 ms/);
  clearTimeout(keepAlive);
});
