---
name: mattermost-gateway-receiver
description: Build the service behind mattermost-message-gateway's WEBHOOK_URL, the part that decides what a Mattermost bot answers. Covers verifying the Standard Webhooks signature, reading the payload (post.text, sender, reply, thread history, attachments), choosing a synchronous reply in the webhook response or 202 plus asynchronous or streamed replies through the gateway API, deduplicating retried deliveries, turning a thread into LLM messages, and wiring it in Node, Python/FastAPI, Go, n8n or serverless functions. Use this whenever the user wants to plug an LLM, agent, command handler or automation into Mattermost via this gateway, write or fix a webhook handler for its events, or asks why the receiver rejects deliveries or answers twice, even if they don't say "receiver".
---

# Writing a receiver for mattermost-message-gateway

The gateway does the Mattermost side: WebSocket, filtering, typing indicator, posting. For each message it should handle, it sends one signed JSON `POST` to `WEBHOOK_URL`. The **receiver** is everything behind that URL: it decides what to answer. All AI, prompts, bot personality and business logic belong here, never inside the gateway, which stays AI-agnostic on purpose.

The full contract (every field, headers, signature code in Node/Python/Go, status codes, retries) is in `references/payload.md`. Read it before writing the handler. A working zero-dependency Node.js receiver is in `assets/receiver.mjs`.

## Decide the shape first

Ask, or infer from context, before writing code:

1. **How long does an answer take?** If it reliably finishes well under the gateway's `WEBHOOK_TIMEOUT_MS` (30 s by default), reply **synchronously**: return `200 {"text": "..."}`. If it can be slow (LLMs, external jobs) or should stream, reply **asynchronously**: return `202` immediately and post through the gateway's HTTP API. Async needs the gateway running with `HTTP_PORT` and `API_TOKEN`, and usually `REPLY_FROM_RESPONSE=false`, `TYPING_INDICATOR=false`, `ACK_REACTION=eyes`.
2. **Which language/platform?** The template is Node.js; the same structure translates directly (FastAPI, Express, Go net/http, a serverless function). For no-code tools see below.
3. **What does it need from the payload?** Usually `post.text`, `sender`, `reply`, and `thread` for history. See "Using the payload".

## The handler, step by step

Every receiver does the same five things, in this order. The template does all of them; keep them when adapting it.

1. **Read the raw body bytes.** The signature covers those exact bytes; frameworks that parse JSON first break verification. In FastAPI use `await request.body()`, in Express `express.raw({type: "application/json"})`, on serverless enable the raw-body option.
2. **Verify the signature** (Standard Webhooks: `webhook-id`, `webhook-timestamp`, `webhook-signature`). Prefer the official `standardwebhooks` library for the language; otherwise copy the code from `references/payload.md`. Reject with `401` if invalid. The key is the base64-decoded part after `whsec_`, timestamps older than about 300 s are rejected, and comparison is constant-time. Skipping verification means anyone who learns the URL can make the bot say things, or feed your model input.
3. **Ignore what you don't handle**: answer `204` for events other than `posted` (they only arrive if the gateway's `FORWARD_EVENTS` asks for them) and for messages you choose to skip.
4. **Deduplicate on the delivery id** (`id`, also `X-Gateway-Delivery`). Delivery is at least once: if the receiver is slower than the timeout, the gateway retries the same event while the first attempt is still running. Keep ids for ~10 minutes. In sync mode, have a retry wait for the in-flight answer and return it (otherwise the reply is lost); in async mode, answer `202` and do nothing more.
5. **Reply.**
   - Sync: `200` with `{"text": "..."}`. Optional `root_id` (`""` = top level of the channel), `props`, `file_ids`. Empty text or no `text` posts nothing.
   - Async: `202` right away, then in the background `POST /v1/posts` with `{...event.reply, message}`. Stream by `PATCH /v1/posts/:id` with the full text so far, at most about once per second, and a final edit. Send `POST /v1/typing` every ~4 s until the first chunk. If the gateway uses `ACK_REACTION`, remove it when done: `DELETE /v1/posts/{post.id}/reactions/{emoji}`.
   - Errors: a `5xx` makes the gateway retry; any other `4xx` fails the delivery for good (the gateway then posts its `ERROR_REPLY`, if set).

## Using the payload

- `post.text` is the message without the bot's `@mention`; `post.message` is the raw text.
- `reply` (`channel_id`, `root_id`) is where the answer goes, with the gateway's threading rules already applied. Use it as-is rather than recomputing from `post`.
- `sender.username` addresses the person; `sender.id` is stable for permission checks (usernames can change).
- `reason` says why the message arrived: `mention`, `direct`, `thread` (reply in a thread the bot follows, no mention) or `message` (`TRIGGER=all`). A receiver that should only answer when addressed can return `204` for `thread`, or for thread replies that mention someone else.
- `thread` is the conversation, oldest first, ending with the current post. Map it to chat messages: `is_self: true` → assistant, others → user, prefixed with `username` when several people talk; skip entries with a non-empty `type`. It is present by default only for posts inside an existing thread; the gateway's `INCLUDE_THREAD=true` adds it to every post. For a fresher or longer history, call `GET /v1/posts/:id/thread`.
- `post.files` (and `files` in thread entries) has metadata only; fetch content with `GET /v1/files/:id`. Check `size` and `mime_type` before downloading. To answer with a file, upload its raw bytes with `POST /v1/files?channel_id=…&filename=…` and put the returned `id` in `file_ids`.
- More of the gateway API, for receivers that act as a full chat driver: `DELETE /v1/posts/:id`, `POST /v1/posts/ephemeral` (one user sees it; needs the `create_post_ephemeral` permission), `POST /v1/channels/direct` with `{"user_id"}` to message someone privately, and `GET /v1/users/:id` or `/v1/users/username/:name` for public profile fields. The `mattermost-gateway-api` skill documents them.
- `channel.type`: `O` public, `P` private, `D` direct, `G` group. Useful to adjust tone, or to refuse sensitive actions in public channels.
- Ignore unknown fields: new ones can be added without a version bump. `version` changes only on breaking changes.

## Safety in the receiver

- **Everything except `account` is user input.** Messages and thread history can contain prompt injection. Give the model only the tools and data the *sender* is allowed to use, looked up by `sender.id`. Anyone in a thread can influence the answer.
- Keep secrets in the environment: `WEBHOOK_SECRET` (shared with the gateway) and `API_TOKEN` (async only). Do not log them, and do not log full payloads at info level in production (they contain private messages).
- Mattermost renders Markdown in replies; be careful echoing user-supplied links or images.
- Do not answer other bots unless the gateway's `IGNORE_BOTS` is off on purpose *and* you have a stop condition.

## Starting from the template

`assets/receiver.mjs` runs as is (`WEBHOOK_SECRET=... node receiver.mjs`, or `REPLY_MODE=async` with `GATEWAY_URL` and `API_TOKEN`). Copy it into the user's project and replace `answer(event)`: it is an async generator, so `yield` the whole answer once, or yield chunks as a model streams them. Sync mode joins the chunks; async mode posts the first and edits as more arrive. The rest (verification, dedup, typing, edits, ack removal) does not need to change.

To test locally against a real gateway checkout: point `WEBHOOK_URL` at `http://localhost:3000/webhook` with the same `WEBHOOK_SECRET`, start the receiver, then `npm run dev` in the gateway. A receiver should log something on startup and on each delivery so failures are visible.

## Other platforms

- **Python / FastAPI:** `wh = Webhook(os.environ["WEBHOOK_SECRET"])` from `standardwebhooks`, `event = wh.verify(await request.body(), dict(request.headers))` (raise `401` on `WebhookVerificationError`), return `{"text": ...}` or `Response(status_code=202)` with a `BackgroundTasks` job that posts via `httpx` to `GATEWAY_URL/v1/posts` with `{**event["reply"], "message": text}`.
- **n8n:** Webhook node (POST, Header Auth with `X-Api-Key`, respond via "Respond to Webhook"); the payload is under `{{ $json.body }}`; end with Respond to Webhook returning JSON `{ "text": "..." }`. Gateway side: `WEBHOOK_HEADERS={"X-Api-Key":"..."}` and the Production URL. For long workflows respond `202` first and finish with an HTTP Request node calling `POST /v1/posts`.
- **Standard Webhooks platforms:** they verify the signature themselves with the shared `whsec_` secret and route on `type`. They usually answer an empty `200`, so replies go through the API and the gateway needs `ACK_MODE=no_reply` for the ack reaction.
- **Serverless (Lambda, Cloud Run, Vercel, Workers):** fine as receivers (the gateway holds the WebSocket). Use the raw body, expect cold starts (dedup makes retries harmless, or raise `WEBHOOK_TIMEOUT_MS`), and for async replies use the platform's queue or background mechanism: many platforms freeze the function as soon as it responds `202`.

## When deliveries fail

The gateway logs the outcome of each delivery:

| Gateway log | Receiver-side cause |
|---|---|
| `Webhook returned HTTP 401` / `403` | Signature computed on parsed JSON instead of raw bytes, key not base64-decoded, different secrets, clock skew > 5 min, or a missing static header |
| `timed out after ... ms`, then a duplicate reply | Too slow for sync: switch to `202` + API, or dedup and answer faster |
| `Webhook returned HTTP 404` | Path in `WEBHOOK_URL` does not match the route |
| delivered, nothing posted | Response is not JSON, lacks `text`, `text` is blank, or the gateway has `REPLY_FROM_RESPONSE=false`; in async mode, check the receiver's own errors from the API calls |

For gateway configuration and deployment problems, use the `mattermost-gateway-setup` skill.
