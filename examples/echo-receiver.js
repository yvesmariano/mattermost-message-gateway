// Example receiver: verifies the signature and echoes the message back.
// Use it to test the gateway before wiring up your AI or bot.
//
//   WEBHOOK_SECRET=whsec_... PORT=3000 node examples/echo-receiver.js
//
// In the gateway: WEBHOOK_URL=http://localhost:3000/webhook
import http from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";

const secret = process.env.WEBHOOK_SECRET || "";
const port = Number(process.env.PORT || 3000);
const MAX_SKEW_SECONDS = 300;

// Standard Webhooks verification (https://www.standardwebhooks.com/). The
// official "standardwebhooks" package does the same in one call; this version
// has no dependencies.
function validSignature(headers, body) {
  if (!secret) return true;
  const id = headers["webhook-id"] || "";
  const ts = headers["webhook-timestamp"] || "";
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > MAX_SKEW_SECONDS) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest();
  // The header may hold several space-separated "v1,<base64>" signatures; one must match.
  return (headers["webhook-signature"] || "").split(" ").some((entry) => {
    const [version, sig] = entry.split(",");
    const got = Buffer.from(sig || "", "base64");
    return version === "v1" && got.length === expected.length && timingSafeEqual(got, expected);
  });
}

http
  .createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/webhook") return res.writeHead(404).end();

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString();

    if (!validSignature(req.headers, body)) return res.writeHead(401).end("invalid signature");

    const event = JSON.parse(body);
    console.log(`${event.event} ${event.id}`, event.post?.text ?? "");

    if (event.event !== "posted") return res.writeHead(204).end();

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: `@${event.sender.username} said: ${event.post.text || "(empty)"}` }));
  })
  .listen(port, () => console.log(`Echo receiver at http://localhost:${port}/webhook`));
