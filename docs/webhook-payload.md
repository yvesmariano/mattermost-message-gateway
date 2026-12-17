# Webhook payload

Every forwarded event is one `POST WEBHOOK_URL` with a JSON body and `Content-Type: application/json`.

## Envelope

Every payload starts with the same fields:

| Field | Type | Description |
|---|---|---|
| `version` | number | Payload format version. Currently `1`. It changes only on breaking changes; new fields can appear without a version bump. |
| `id` | string (UUID) | Delivery id. The same on every retry of this delivery. |
| `event` | string | Mattermost WebSocket event name, e.g. `posted` |
| `type` | string | Same as `event`. Present for [Standard Webhooks](https://www.standardwebhooks.com/) receivers, which route on `type`. |
| `timestamp` | number | When the gateway built the payload, in milliseconds since the epoch |
| `account` | object | The account the gateway runs as: `{ "id", "username" }` |

## `posted` events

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
    "id": "p1...",
    "root_id": "",
    "thread_id": "p1...",
    "channel_id": "c1...",
    "user_id": "u1...",
    "message": "@assistant what's the deploy status?",
    "text": "what's the deploy status?",
    "type": "",
    "create_at": 1765900000000,
    "props": {},
    "file_ids": ["f1..."],
    "files": [
      { "id": "f1...", "name": "log.txt", "extension": "txt", "mime_type": "text/plain", "size": 2048 }
    ]
  },
  "channel": {
    "id": "c1...",
    "type": "O",
    "name": "town-square",
    "display_name": "Town Square",
    "team_id": "t1..."
  },
  "sender": { "id": "u1...", "username": "maria" },
  "reply": { "channel_id": "c1...", "root_id": "p1..." },
  "thread": [
    {
      "id": "p1...",
      "user_id": "u1...",
      "username": "maria",
      "message": "@assistant what's the deploy status?",
      "create_at": 1765900000000,
      "is_self": false,
      "type": "",
      "file_ids": ["f1..."],
      "files": [
        { "id": "f1...", "name": "log.txt", "extension": "txt", "mime_type": "text/plain", "size": 2048 }
      ]
    }
  ]
}
```

| Field | Type | Description |
|---|---|---|
| `reason` | string | Why it was forwarded: `mention`, `thread` (a reply without a mention in a thread the account follows; see `FOLLOW_THREADS`), `direct` (a direct message without a mention) or `message` (only with `TRIGGER=all`). A mention inside a direct message is `mention`. |
| `post.id` | string | Post id |
| `post.root_id` | string | Root post id if the post is a thread reply, otherwise `""` |
| `post.thread_id` | string | Root of the thread: `root_id`, or the post's own id when it is a root |
| `post.channel_id` | string | Channel id |
| `post.user_id` | string | Author id |
| `post.message` | string | The text exactly as written |
| `post.text` | string | The text with the account's `@mention` removed and trimmed (equal to `message` when `STRIP_MENTION=false`) |
| `post.type` | string | Mattermost post type. `""` for normal messages. |
| `post.create_at` | number | Creation time, in milliseconds since the epoch |
| `post.props` | object | Post properties as Mattermost sent them |
| `post.file_ids` | string[] | Attachment ids |
| `post.files` | object[] | Attachment metadata: `id`, `name`, `extension`, `mime_type`, `size` (bytes). Contents are not included; download them with [`GET /v1/files/:id`](replying.md#get-v1filesid). |
| `channel.type` | string | `O` public, `P` private, `D` direct, `G` group |
| `channel.name` | string | Channel handle. For direct messages, Mattermost uses `<userid>__<userid>`. |
| `channel.display_name` | string | Channel display name (may be empty for direct messages) |
| `channel.team_id` | string | Team id, `""` for direct and group messages |
| `sender.username` | string | Author username, without the `@` |
| `reply` | object | Where a reply belongs, with `REPLY_IN_THREAD` already applied. Send it as-is to `POST /v1/posts`. |
| `thread` | object[] | Present when the post is inside an existing thread (`INCLUDE_THREAD=replies`, the default), on every post with `INCLUDE_THREAD=true`, never with `false`. The thread in chronological order, at most `THREAD_MAX_POSTS` posts, ending with the current post. `is_self` marks posts by the gateway's account. Each entry has `file_ids` and `files` in the same format as `post.files`, so attachments sent earlier in the thread can be downloaded too. For a post that is not in a thread, it holds only that post. Empty if loading the thread failed. |

Fields your receiver does not recognize should be ignored: new ones may be added in later releases.

### Building an LLM conversation from `thread`

`thread` maps directly onto chat-style message lists: posts with `is_self: true` are the assistant's turns and the rest are user turns. Prefix user turns with the username when several people talk in the same thread, and skip posts with a non-empty `type` (system messages) if you enabled them.

## Other events

Events other than `posted`, when listed in `FORWARD_EVENTS`, are forwarded unfiltered with the Mattermost data as-is:

```json
{
  "version": 1,
  "id": "…",
  "event": "reaction_added",
  "type": "reaction_added",
  "timestamp": 1765900000000,
  "account": { "id": "…", "username": "assistant" },
  "data": { "reaction": "{\"user_id\":\"…\",\"post_id\":\"…\",\"emoji_name\":\"+1\"}" },
  "broadcast": { "channel_id": "…", "team_id": "", "user_id": "" }
}
```

As in the Mattermost WebSocket API, some values inside `data` are JSON-encoded strings (for example `data.post` and `data.reaction`) and need a second parse. No typing indicator is shown and no reply is posted for these events.

## Headers

| Header | Example | Description |
|---|---|---|
| `Content-Type` | `application/json` | |
| `User-Agent` | `mattermost-message-gateway/0.1` | |
| `X-Gateway-Event` | `posted` | Same as `event` |
| `X-Gateway-Delivery` | `9b2c0e8e-…` | Same as `id` |
| `X-Gateway-Attempt` | `1` | Attempt number, starting at 1 |
| `webhook-id` | `9b2c0e8e-…` | Same as `id`; unchanged on retries |
| `webhook-timestamp` | `1765900000` | Unix time in **seconds** when this attempt was sent |
| `webhook-signature` | `v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=` | Only when `WEBHOOK_SECRET` is set |

Headers from `WEBHOOK_HEADERS` are added too. Use them for your own names (such as `Authorization` or `X-Api-Key`), not to replace the headers above.

## Signature

Deliveries are signed following the [Standard Webhooks](https://www.standardwebhooks.com/) specification, so any receiver that supports it (for example code using the official `standardwebhooks` libraries) verifies them without custom code.

`WEBHOOK_SECRET` must be `whsec_` followed by 24 to 64 random bytes in base64. Generate one with:

```bash
echo "whsec_$(openssl rand -base64 32)"
```

The signing key is the base64-decoded part after `whsec_`, not the text of the secret. The signature is:

```
webhook-signature = "v1," + base64(HMAC_SHA256(key, webhook-id + "." + webhook-timestamp + "." + raw_body))
```

### With the official libraries

The libraries check the signature and the timestamp, and return the parsed payload. They take the secret exactly as configured, `whsec_` included.

Node.js (`npm install standardwebhooks`):

```js
import { Webhook } from "standardwebhooks";

const wh = new Webhook(process.env.WEBHOOK_SECRET);
const payload = wh.verify(rawBody, headers); // throws if the signature is invalid or stale
```

Python (`pip install standardwebhooks`):

```python
from standardwebhooks.webhooks import Webhook

wh = Webhook(os.environ["WEBHOOK_SECRET"])
payload = wh.verify(raw_body, headers)  # raises if the signature is invalid or stale
```

Libraries for Go, Ruby, PHP, Java, C#, Rust and others are listed at [standardwebhooks.com](https://www.standardwebhooks.com/).

### By hand

1. Read the raw request body as bytes, **before** parsing JSON. Re-serializing the parsed object produces different bytes and a different signature.
2. Reject timestamps more than a few minutes away from your clock (300 seconds is a sensible window). This stops replays of captured requests.
3. Decode the key from the base64 after `whsec_` and compute the HMAC of `webhook-id`, `webhook-timestamp` and the raw body, joined by `.`.
4. `webhook-signature` may hold several space-separated `v1,<base64>` values. Accept the request when one of them matches, compared in constant time.

The timestamp is refreshed on every attempt, so a retry carries the same `webhook-id` with a new timestamp and a new signature.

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

## Delivery and retries

| Receiver outcome | Gateway behavior |
|---|---|
| `2xx` | Delivered. The body is read as a [synchronous reply](replying.md#synchronous-replies). |
| `5xx`, `408`, `425`, `429` | Retried |
| Network error, DNS failure, connection refused | Retried |
| No response within `WEBHOOK_TIMEOUT_MS` | Retried |
| Any other `4xx` | Not retried. Fails immediately. |

Retries happen up to `WEBHOOK_MAX_RETRIES` times after the first attempt. The wait before retry *n* is `WEBHOOK_RETRY_DELAY_MS × 2^(n-1)`: with the defaults, 1 s, 2 s, then 4 s. A `429` or `503` with a numeric `Retry-After` header (in seconds) uses that value instead.

When every attempt fails, the gateway logs an error and, if `ERROR_REPLY` is set, posts it in the thread.

### Idempotency

Delivery is **at least once**. If your service takes longer than the timeout, the gateway gives up on that attempt and sends the same event again while the first one may still be running. To avoid answering twice:

- respond within the timeout (for slow work, return `202` right away and [reply through the API](replying.md#asynchronous-replies)), and
- remember recently seen `X-Gateway-Delivery` ids and skip repeats. A few minutes of memory is enough.

## Responding

| You return | Result |
|---|---|
| `200` with `{"text": "..."}` | The text is posted (see [Replying](replying.md)) |
| `200` with any other JSON, non-JSON or an empty body | Nothing is posted |
| `202` | Nothing is posted now; you will reply through the API. With `ACK_REACTION` set, the message gets that reaction (other `2xx` too, depending on `ACK_MODE`). |
| `204` | Nothing is posted |
| `4xx` (other than `408`, `425`, `429`) | Delivery fails without retries |
| `5xx` | Retried |
