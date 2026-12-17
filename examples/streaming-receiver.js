// Example receiver that replies asynchronously and streams the answer by
// editing the post as text arrives. Replace generateReply() with your model,
// agent or business logic.
//
// It answers the webhook at once with 202 Accepted, then waits REPLY_DELAY_MS
// (default 5000) while showing "typing..." before replying, to make it visible
// that the reply is not tied to the webhook call. Set REPLY_DELAY_MS=0 to
// turn it off.
//
// If ACK_REACTION is set (the same value as in the gateway), the gateway marks
// the message with that emoji on 202, and this receiver removes it once the
// reply is finished.
//
// Gateway:  HTTP_PORT=8080 API_TOKEN=... ACK_REACTION=eyes TYPING_INDICATOR=false
// Receiver: WEBHOOK_SECRET=whsec_... API_TOKEN=... GATEWAY_URL=http://localhost:8080 PORT=3000 \
//           ACK_REACTION=eyes REPLY_DELAY_MS=5000 node examples/streaming-receiver.js
import http from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";

const SECRET = process.env.WEBHOOK_SECRET || "";
const API_TOKEN = process.env.API_TOKEN;
const GATEWAY_URL = (process.env.GATEWAY_URL || "http://localhost:8080").replace(/\/+$/, "");
const PORT = Number(process.env.PORT || 3000);
const REPLY_DELAY_MS = Number(process.env.REPLY_DELAY_MS ?? 5000);
const ACK_REACTION = (process.env.ACK_REACTION || "").trim().replace(/^:(.*):$/, "$1");
const EDIT_INTERVAL_MS = 1000;
const TYPING_INTERVAL_MS = 4000;
const DEDUP_WINDOW_MS = 10 * 60 * 1000;

if (!API_TOKEN) {
  console.error("API_TOKEN is required");
  process.exit(1);
}
if (!Number.isInteger(REPLY_DELAY_MS) || REPLY_DELAY_MS < 0) {
  console.error("REPLY_DELAY_MS must be an integer >= 0");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Replace this with your model. It yields the answer in chunks.
async function* generateReply(event) {
  const words = `You said: ${event.post.text || "(nothing)"}`.split(" ");
  for (const word of words) {
    await sleep(300);
    yield word + " ";
  }
}

// Standard Webhooks verification (https://www.standardwebhooks.com/). The
// official "standardwebhooks" package does the same in one call.
function isValidSignature(headers, rawBody) {
  if (!SECRET) return true;
  const id = headers["webhook-id"] || "";
  const ts = headers["webhook-timestamp"] || "";
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const key = Buffer.from(SECRET.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${ts}.`).update(rawBody).digest();
  // The header may hold several space-separated "v1,<base64>" signatures; one must match.
  return (headers["webhook-signature"] || "").split(" ").some((entry) => {
    const [version, sig] = entry.split(",");
    const got = Buffer.from(sig || "", "base64");
    return version === "v1" && got.length === expected.length && timingSafeEqual(got, expected);
  });
}

async function gateway(method, path, body) {
  const res = await fetch(GATEWAY_URL + path, {
    method,
    headers: { Authorization: `Bearer ${API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

async function handle(event) {
  try {
    await reply(event);
  } finally {
    // The gateway added this reaction when we answered 202; the work is done.
    if (ACK_REACTION) {
      await gateway("DELETE", `/v1/posts/${event.post.id}/reactions/${encodeURIComponent(ACK_REACTION)}`).catch((err) =>
        console.error(`Delivery ${event.id}: could not remove :${ACK_REACTION}: (${err.message})`),
      );
    }
  }
}

async function reply(event) {
  const { channel_id, root_id } = event.reply;
  const typing = { channel_id, parent_id: root_id };
  await gateway("POST", "/v1/typing", typing);

  // Simulated thinking time. Mattermost hides "typing..." after a few
  // seconds, so it is renewed until the reply starts.
  const replyAt = Date.now() + REPLY_DELAY_MS;
  while (Date.now() < replyAt) {
    await sleep(Math.min(TYPING_INTERVAL_MS, replyAt - Date.now()));
    if (Date.now() < replyAt) await gateway("POST", "/v1/typing", typing);
  }

  let text = "";
  let post = null;
  let lastEdit = 0;
  for await (const chunk of generateReply(event)) {
    text += chunk;
    if (!post) {
      post = await gateway("POST", "/v1/posts", { channel_id, root_id, message: text });
      lastEdit = Date.now();
    } else if (Date.now() - lastEdit >= EDIT_INTERVAL_MS) {
      await gateway("PATCH", `/v1/posts/${post.id}`, { message: text });
      lastEdit = Date.now();
    }
  }
  if (post) await gateway("PATCH", `/v1/posts/${post.id}`, { message: text.trim() });
  console.log(`Delivery ${event.id}: reply ${post?.id ?? "(empty)"} finished`);
}

// Delivery ids seen recently, so a retried delivery is not answered twice.
const seen = new Map();
function firstTime(id) {
  const now = Date.now();
  for (const [key, at] of seen) if (now - at > DEDUP_WINDOW_MS) seen.delete(key);
  if (seen.has(id)) return false;
  seen.set(id, now);
  return true;
}

http
  .createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/webhook") return res.writeHead(404).end();

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);

    if (!isValidSignature(req.headers, raw)) {
      return res.writeHead(401).end("invalid signature");
    }

    // 202 Accepted: answer right away; the reply goes through the gateway API.
    res.writeHead(202).end();

    const event = JSON.parse(raw);
    if (event.event !== "posted" || !firstTime(event.id)) return;
    console.log(`Delivery ${event.id}: received from @${event.sender.username}, replying in ${REPLY_DELAY_MS} ms`);
    handle(event).catch((err) => console.error(`Delivery ${event.id}: ${err.message}`));
  })
  .listen(PORT, () =>
    console.log(`Streaming receiver at http://localhost:${PORT}/webhook (reply delay ${REPLY_DELAY_MS} ms)`),
  );
