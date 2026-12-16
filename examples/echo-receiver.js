// Example receiver: verifies the signature and echoes the message back.
// Use it to test the gateway before wiring up your AI or bot.
//
//   WEBHOOK_SECRET=change-me PORT=3000 node examples/echo-receiver.js
//
// In the gateway: WEBHOOK_URL=http://localhost:3000/webhook
import http from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";

const secret = process.env.WEBHOOK_SECRET || "";
const port = Number(process.env.PORT || 3000);
const MAX_SKEW_SECONDS = 300;

function validSignature(req, body) {
  if (!secret) return true;
  const ts = req.headers["x-gateway-timestamp"] || "";
  const got = Buffer.from(req.headers["x-gateway-signature"] || "");
  const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex"));
  const fresh = Math.abs(Date.now() / 1000 - Number(ts)) <= MAX_SKEW_SECONDS;
  return fresh && got.length === expected.length && timingSafeEqual(got, expected);
}

http
  .createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/webhook") return res.writeHead(404).end();

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString();

    if (!validSignature(req, body)) return res.writeHead(401).end("invalid signature");

    const event = JSON.parse(body);
    console.log(`${event.event} ${event.id}`, event.post?.text ?? "");

    if (event.event !== "posted") return res.writeHead(204).end();

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: `@${event.sender.username} said: ${event.post.text || "(empty)"}` }));
  })
  .listen(port, () => console.log(`Echo receiver at http://localhost:${port}/webhook`));
