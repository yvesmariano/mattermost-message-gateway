# Webhook contract

The source of truth is `docs/webhook-payload.md` and `docs/replying.md` in the mattermost-message-gateway repository. This copy is what a receiver needs.

## Contents

- Request: headers and envelope
- `posted` payload, field by field
- Other events
- Signature verification (Node, Python, Go)
- Responding
- Retries and idempotency

## Request

One `POST WEBHOOK_URL` per event, `Content-Type: application/json`.

| Header | Description |
|---|---|
| `X-Gateway-Event` | Same as `event` |
| `X-Gateway-Delivery` | Delivery id, same as `id`; unchanged on retries |
| `X-Gateway-Attempt` | Attempt number, from 1 |
| `webhook-id` | Same as `id` |
| `webhook-timestamp` | Unix **seconds** when this attempt was sent (refreshed each retry) |
| `webhook-signature` | `v1,<base64>`; only when `WEBHOOK_SECRET` is set |

Headers from the gateway's `WEBHOOK_HEADERS` are added too (e.g. `X-Api-Key`).

Envelope, on every payload:

| Field | Description |
|---|---|
| `version` | Payload format version, currently `1`. Bumped only on breaking changes; new fields may appear anytime, so ignore unknown ones. |
| `id` | Delivery id (UUID) |
| `event` / `type` | Event name, e.g. `posted` (`type` exists for Standard Webhooks routing) |
| `timestamp` | Milliseconds since the epoch when the payload was built |
| `account` | The gateway's own account: `{ id, username }` |

## `posted` payload

```json
{
  "version": 1,
  "id": "9b2c0e8e-6f0a-4c39-9a57-3f1f6c1d2b7a",
  "event": "posted",
  "type": "posted",
  "timestamp": 1765900000000,
  "account": { "id": "tqn11fmt...", "username": "assistant" },
  "reason": "mention",
  "post": {
    "id": "p1...", "root_id": "", "thread_id": "p1...", "channel_id": "c1...", "user_id": "u1...",
    "message": "@assistant what's the deploy status?",
    "text": "what's the deploy status?",
    "type": "", "create_at": 1765900000000, "props": {},
    "file_ids": ["f1..."],
    "files": [{ "id": "f1...", "name": "log.txt", "extension": "txt", "mime_type": "text/plain", "size": 2048 }]
  },
  "channel": { "id": "c1...", "type": "O", "name": "town-square", "display_name": "Town Square", "team_id": "t1..." },
  "sender": { "id": "u1...", "username": "maria" },
  "reply": { "channel_id": "c1...", "root_id": "p1..." },
  "thread": [
    { "id": "p1...", "user_id": "u1...", "username": "maria", "message": "@assistant what's the deploy status?",
      "create_at": 1765900000000, "is_self": false, "type": "", "file_ids": ["f1..."], "files": [] }
  ]
}
```

| Field | Meaning |
|---|---|
| `reason` | `mention`, `thread` (reply in a thread the bot follows, no mention), `direct` (DM without mention) or `message` (gateway runs with `TRIGGER=all`) |
| `post.message` | Text exactly as written |
| `post.text` | Text with the bot's `@mention` removed and trimmed. Usually what you want. |
| `post.thread_id` | Thread root: `root_id`, or the post's own id if it is a root |
| `post.files` | Attachment metadata only. Download contents with the gateway API `GET /v1/files/:id`. |
| `channel.type` | `O` public, `P` private, `D` direct, `G` group |
| `channel.team_id` | `""` for direct and group messages |
| `sender` | Author `id` and `username` (no `@`). Use `id` for permission checks: usernames can change. |
| `reply` | Where the answer belongs, with the gateway's thread settings applied. Send it as-is to `POST /v1/posts`. |
| `thread` | Conversation, chronological, ending with the current post, at most `THREAD_MAX_POSTS`. Present for posts inside an existing thread by default (`INCLUDE_THREAD=replies`), on every post with `INCLUDE_THREAD=true`, never with `false`. `is_self: true` marks the bot's posts. Empty if loading failed. |

**To an LLM conversation:** `is_self: true` posts are assistant turns, the rest user turns. Prefix user turns with `username` when several people talk. Skip entries with a non-empty `type` (system messages). Every entry is user-written content, so anyone in the thread can try to steer the model.

## Other events

Only when the gateway's `FORWARD_EVENTS` lists them (e.g. `reaction_added`, `post_edited`). Forwarded unfiltered:

```json
{ "version": 1, "id": "…", "event": "reaction_added", "type": "reaction_added", "timestamp": 1765900000000,
  "account": { "id": "…", "username": "assistant" },
  "data": { "reaction": "{\"user_id\":\"…\",\"post_id\":\"…\",\"emoji_name\":\"+1\"}" },
  "broadcast": { "channel_id": "…", "team_id": "", "user_id": "" } }
```

Some values inside `data` (`data.post`, `data.reaction`) are JSON strings and need a second `JSON.parse`. No reply is posted for these events; answer `204`.

## Signature verification

Standard Webhooks (standardwebhooks.com). The official `standardwebhooks` libraries (Node, Python, Go, Ruby, PHP, Java, C#, Rust...) verify it in one call and take the secret as configured, `whsec_` included:

```js
import { Webhook } from "standardwebhooks";            // npm install standardwebhooks
const payload = new Webhook(process.env.WEBHOOK_SECRET).verify(rawBody, headers); // throws if invalid/stale
```

```python
from standardwebhooks.webhooks import Webhook           # pip install standardwebhooks
payload = Webhook(os.environ["WEBHOOK_SECRET"]).verify(raw_body, headers)
```

By hand: `signature = "v1," + base64(HMAC_SHA256(key, webhook-id + "." + webhook-timestamp + "." + raw_body))`, where `key` is the **base64-decoded** part after `whsec_` (not the text of the secret). Rules that matter:

1. Use the raw body bytes, before any JSON parsing. Re-serialized JSON gives different bytes.
2. Reject timestamps more than ~300 s from your clock (replay protection). Keep clocks in sync (NTP).
3. The header may hold several space-separated `v1,<sig>` values; accept if one matches.
4. Compare in constant time.

Node.js:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function isValidSignature(secret, headers, rawBody) {
  const id = headers["webhook-id"] || "";
  const ts = headers["webhook-timestamp"] || "";
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${ts}.`).update(rawBody).digest();
  return (headers["webhook-signature"] || "").split(" ").some((entry) => {
    const [version, sig] = entry.split(",");
    const got = Buffer.from(sig || "", "base64");
    return version === "v1" && got.length === expected.length && timingSafeEqual(got, expected);
  });
}
```

Python:

```python
import base64, hashlib, hmac, time

def is_valid_signature(secret: str, headers, raw_body: bytes) -> bool:
    msg_id = headers.get("webhook-id", "")
    ts = headers.get("webhook-timestamp", "")
    if not ts.isdigit() or abs(time.time() - int(ts)) > 300:
        return False
    key = base64.b64decode(secret.removeprefix("whsec_"))
    mac = hmac.new(key, f"{msg_id}.{ts}.".encode() + raw_body, hashlib.sha256)
    expected = "v1," + base64.b64encode(mac.digest()).decode()
    return any(hmac.compare_digest(entry, expected) for entry in headers.get("webhook-signature", "").split(" "))
```

Go:

```go
func validSignature(secret string, h http.Header, rawBody []byte) bool {
    id, timestamp := h.Get("webhook-id"), h.Get("webhook-timestamp")
    ts, err := strconv.ParseInt(timestamp, 10, 64)
    if err != nil || math.Abs(float64(time.Now().Unix()-ts)) > 300 {
        return false
    }
    key, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(secret, "whsec_"))
    if err != nil {
        return false
    }
    mac := hmac.New(sha256.New, key)
    mac.Write([]byte(id + "." + timestamp + "."))
    mac.Write(rawBody)
    expected := "v1," + base64.StdEncoding.EncodeToString(mac.Sum(nil))
    for _, entry := range strings.Split(h.Get("webhook-signature"), " ") {
        if hmac.Equal([]byte(entry), []byte(expected)) {
            return true
        }
    }
    return false
}
```

If the receiver cannot compute HMACs (some no-code tools), the gateway can send a static header instead (`WEBHOOK_HEADERS`); then check that header and require HTTPS.

## Responding

| Return | Gateway does |
|---|---|
| `200` + `{"text": "..."}` | Posts the text (Markdown) in `reply`'s thread |
| `200` + `{"text", "root_id", "props", "file_ids"}` | Same; `root_id: ""` posts at channel top level; `props` e.g. message attachments; `file_ids` already uploaded (gateway API `POST /v1/files`) |
| `200` with other JSON, non-JSON or empty body | Posts nothing |
| `202` | Posts nothing; you will reply through the API. With `ACK_REACTION` the message gets that emoji. |
| `204` | Posts nothing (ignore this event) |
| `4xx` other than `408`, `425`, `429` | Delivery fails, no retry |
| `5xx`, `408`, `425`, `429`, timeout, network error | Retried |

A synchronous reply always goes to the channel the message came from. While waiting, Mattermost shows "typing..." unless the gateway has `TYPING_INDICATOR=false`.

`ACK_MODE` on the gateway decides which answers get `ACK_REACTION`: `accepted` (default, only `202`), `no_reply` (any `2xx` without a posted reply), `delivered` (every success). The receiver removes it: `DELETE /v1/posts/{post.id}/reactions/{emoji}`.

Asynchronous replies use the gateway API (`POST /v1/posts` with `{...reply, message}`, `PATCH /v1/posts/:id`, `DELETE /v1/posts/:id`, `POST /v1/posts/ephemeral`, `POST /v1/typing`, reactions, thread reads, file downloads and uploads, direct channels and user lookups), authenticated with `Authorization: Bearer <API_TOKEN>`. The `mattermost-gateway-api` skill documents every route.

## Retries and idempotency

Retries: up to `WEBHOOK_MAX_RETRIES` (default 3) after the first attempt, waiting `WEBHOOK_RETRY_DELAY_MS × 2^(n-1)` (1 s, 2 s, 4 s), or `Retry-After` seconds on `429`/`503`. Each attempt has a `WEBHOOK_TIMEOUT_MS` limit (default 30 s).

Delivery is **at least once**. If the receiver is slower than the timeout, the gateway sends the event again while the first attempt may still be running. So:

- answer within the timeout; for slow work return `202` at once and reply via the API, and
- remember `X-Gateway-Delivery` ids for a few minutes and skip repeats (answer `204`).
