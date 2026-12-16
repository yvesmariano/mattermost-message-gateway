import { test } from "node:test";
import assert from "node:assert/strict";
import { createWebhook, sign } from "../src/webhook.js";
import { silentLogger as log } from "../src/log.js";

const payload = { id: "d1", event: "posted", post: { text: "hi" } };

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

test("sends JSON with headers, signature and extra headers", async () => {
  const { webhook, fetchImpl } = make([{ status: 200, body: '{"text":"hi"}' }], {
    secret: "s3cret",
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
  assert.equal(h["X-Gateway-Signature"], sign("s3cret", h["X-Gateway-Timestamp"], init.body));
});

test("no signature without WEBHOOK_SECRET", async () => {
  const { webhook, fetchImpl } = make([{ status: 204 }]);
  assert.deepEqual(await webhook.deliver(payload), { status: 204, body: null });
  assert.equal(fetchImpl.calls[0].init.headers["X-Gateway-Signature"], undefined);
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
