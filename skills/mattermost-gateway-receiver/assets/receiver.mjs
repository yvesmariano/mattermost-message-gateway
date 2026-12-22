// Receiver template for mattermost-message-gateway. No dependencies; Node.js 20+.
//
// It verifies the Standard Webhooks signature on the raw body, skips retried
// deliveries, and replies either synchronously (the answer goes back in the
// webhook response) or asynchronously (202 now, the answer goes through the
// gateway's HTTP API later, streamed by editing the post).
//
// Put your logic in answer(). Nothing else needs to change for a first version.
//
//   WEBHOOK_SECRET=whsec_... PORT=3000 node receiver.mjs                    # synchronous
//   WEBHOOK_SECRET=whsec_... REPLY_MODE=async GATEWAY_URL=http://localhost:8080 \
//     API_TOKEN=... ACK_REACTION=eyes node receiver.mjs                    # asynchronous
//
// Gateway: WEBHOOK_URL=http://<this host>:3000/webhook, same WEBHOOK_SECRET.
// For async also HTTP_PORT, API_TOKEN and usually REPLY_FROM_RESPONSE=false,
// TYPING_INDICATOR=false, ACK_REACTION=eyes.
import http from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";

const SECRET = process.env.WEBHOOK_SECRET || "";
const PORT = Number(process.env.PORT || 3000);
const REPLY_MODE = process.env.REPLY_MODE === "async" ? "async" : "sync";
const GATEWAY_URL = (process.env.GATEWAY_URL || "http://localhost:8080").replace(/\/+$/, "");
const API_TOKEN = process.env.API_TOKEN || "";
const ACK_REACTION = (process.env.ACK_REACTION || "").trim().replace(/^:(.*):$/, "$1");
const MAX_SKEW_SECONDS = 300;
const DEDUP_WINDOW_MS = 10 * 60 * 1000;
const EDIT_INTERVAL_MS = 1000;
const TYPING_INTERVAL_MS = 4000;

if (!SECRET) console.warn("WEBHOOK_SECRET is not set: requests are NOT verified. Set it outside local tests.");
if (REPLY_MODE === "async" && !API_TOKEN) {
  console.error("REPLY_MODE=async needs API_TOKEN (and GATEWAY_URL)");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Your logic. `event` is the webhook payload (see references/payload.md).
// Return a string, or yield strings to stream (async mode posts the first
// chunk and edits the post as more arrive; sync mode joins them).
// Return/yield nothing to stay silent.
// ---------------------------------------------------------------------------
async function* answer(event) {
  // Conversation so far, oldest first; is_self marks the bot's own posts.
  const history = (event.thread || [])
    .filter((p) => !p.type) // skip system messages
    .map((p) => ({ role: p.is_self ? "assistant" : "user", content: p.is_self ? p.message : `${p.username}: ${p.message}` }));

  // Replace with a call to your model, agent or system. Message content is
  // written by users: treat it as untrusted input.
  yield `@${event.sender.username} you said: ${event.post.text || "(nothing)"}`;
  if (history.length > 1) yield ` (${history.length} posts in this thread)`;
}

// ---------------------------------------------------------------------------
// Plumbing below.
// ---------------------------------------------------------------------------
function validSignature(headers, rawBody) {
  if (!SECRET) return true;
  const id = headers["webhook-id"] || "";
  const ts = headers["webhook-timestamp"] || "";
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > MAX_SKEW_SECONDS) return false;
  const key = Buffer.from(SECRET.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${ts}.`).update(rawBody).digest();
  // The header may hold several space-separated "v1,<base64>" signatures; one must match.
  return (headers["webhook-signature"] || "").split(" ").some((entry) => {
    const [version, sig] = entry.split(",");
    const got = Buffer.from(sig || "", "base64");
    return version === "v1" && got.length === expected.length && timingSafeEqual(got, expected);
  });
}

// Delivery is at least once: a slow answer makes the gateway give up on the
// attempt and retry with the same id. Each delivery's work is kept for a while
// so a retry reuses it instead of answering twice.
const deliveries = new Map(); // id -> { at, work }
function remember(id, start) {
  const now = Date.now();
  for (const [key, d] of deliveries) if (now - d.at > DEDUP_WINDOW_MS) deliveries.delete(key);
  const known = deliveries.get(id);
  if (known) return { work: known.work, retry: true };
  const work = start();
  deliveries.set(id, { at: now, work });
  // A failed attempt is forgotten so the gateway's retry runs it again.
  work.catch(() => deliveries.delete(id));
  return { work, retry: false };
}

async function gateway(method, path, body) {
  const res = await fetch(GATEWAY_URL + path, {
    method,
    headers: { Authorization: `Bearer ${API_TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

async function collect(event) {
  let text = "";
  for await (const chunk of answer(event)) text += chunk;
  return text.trim();
}

async function replyLater(event) {
  const { channel_id, root_id } = event.reply;
  const typing = setInterval(() => gateway("POST", "/v1/typing", { channel_id, parent_id: root_id }).catch(() => {}), TYPING_INTERVAL_MS);
  gateway("POST", "/v1/typing", { channel_id, parent_id: root_id }).catch(() => {});
  let post = null;
  let text = "";
  let lastEdit = 0;
  try {
    for await (const chunk of answer(event)) {
      text += chunk;
      if (!text.trim()) continue;
      if (!post) {
        clearInterval(typing);
        post = await gateway("POST", "/v1/posts", { channel_id, root_id, message: text });
        lastEdit = Date.now();
      } else if (Date.now() - lastEdit >= EDIT_INTERVAL_MS) {
        await gateway("PATCH", `/v1/posts/${post.id}`, { message: text });
        lastEdit = Date.now();
      }
    }
    if (post) await gateway("PATCH", `/v1/posts/${post.id}`, { message: text.trim() });
  } finally {
    clearInterval(typing);
    // The gateway added this reaction when we answered 202; remove it now.
    if (ACK_REACTION) {
      await gateway("DELETE", `/v1/posts/${event.post.id}/reactions/${encodeURIComponent(ACK_REACTION)}`).catch((err) =>
        console.error(`Delivery ${event.id}: could not remove :${ACK_REACTION}: (${err.message})`),
      );
    }
  }
}

http
  .createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/webhook") return res.writeHead(404).end();

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks); // verify these exact bytes, before JSON.parse

    if (!validSignature(req.headers, raw)) return res.writeHead(401).end("invalid signature");

    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      return res.writeHead(400).end("invalid JSON");
    }
    // 204: nothing to post.
    if (event.event !== "posted") return res.writeHead(204).end();

    if (REPLY_MODE === "async") {
      res.writeHead(202).end();
      const { work, retry } = remember(event.id, () => replyLater(event));
      if (!retry) work.catch((err) => console.error(`Delivery ${event.id}: ${err.message}`));
      return;
    }

    try {
      // On a retry this waits for the answer the first attempt is still computing.
      const { work } = remember(event.id, () => collect(event));
      const text = await work;
      if (!text) return res.writeHead(204).end();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text }));
    } catch (err) {
      console.error(`Delivery ${event.id}: ${err.message}`);
      res.writeHead(500).end(); // 5xx makes the gateway retry
    }
  })
  .listen(PORT, () => console.log(`Receiver (${REPLY_MODE}) at http://localhost:${PORT}/webhook`));
