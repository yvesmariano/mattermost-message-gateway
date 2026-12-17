# Replying

There are two ways to send a message back to Mattermost:

| | Synchronous | Asynchronous |
|---|---|---|
| How | Return `{"text": "..."}` from the webhook | Return `202`, then call the gateway's HTTP API |
| Setup | Nothing (on by default) | `HTTP_PORT` and `API_TOKEN` |
| Good for | Fast answers, commands, lookups | LLM answers, long jobs, streaming, several messages |
| Limit | Must answer within `WEBHOOK_TIMEOUT_MS` | None |

Both can be used together: answer some events synchronously and others through the API.

## Synchronous replies

Return `200` with a JSON body:

```json
{
  "text": "The deploy finished at 2 PM.",
  "root_id": "p1...",
  "props": { "card": "More details here" },
  "file_ids": []
}
```

| Field | Required | Description |
|---|---|---|
| `text` | yes | Message to post. Markdown is rendered by Mattermost. Blank text posts nothing. |
| `root_id` | no | Thread to reply in. Defaults to `reply.root_id` from the payload. Send `""` to post at the top level of the channel. |
| `props` | no | Mattermost post properties (for example `attachments` for message attachments) |
| `file_ids` | no | Ids of files already uploaded to Mattermost |

The reply always goes to the channel the message came from. To post somewhere else, use the API.

Nothing is posted when:

- the response is `202` or `204`, has an empty body, is not JSON, or has no `text`
- `REPLY_FROM_RESPONSE=false`

While the gateway waits for the response, Mattermost shows "*account* is typing..." in the thread (unless `TYPING_INDICATOR=false`).

If posting the reply fails (for example, the account was removed from the channel), the error is logged and `ERROR_REPLY` is posted if set.

## Asynchronous replies

Turn on the API:

```bash
HTTP_PORT=8080
API_TOKEN=<long random string>
```

Then have the webhook answer `202 Accepted` right away and do the work in the background. Use the payload's `reply` object to know where to post.

### Status codes for the webhook response

| Status | Meaning to the gateway |
|---|---|
| `200` with `{"text": ...}` | Synchronous reply: post it now |
| `202` | "Accepted, I will reply later." With `ACK_REACTION` set, the gateway reacts to the message with that emoji. |
| `204` (or `200` without `text`) | Nothing to post. No reaction, unless `ACK_MODE` is `no_reply` or `delivered`. Use it for events you decide to ignore. |

### Acknowledgement reaction

With `ACK_REACTION=eyes`, every message the webhook accepts with `202` gets a 👀 reaction from the account, so the person knows it was seen before the reply arrives. The gateway adds it right after receiving the `202`; removing it is up to your service, usually once the reply is finished:

```bash
curl -X DELETE http://localhost:8080/v1/posts/$POST_ID/reactions/eyes -H "Authorization: Bearer $API_TOKEN"
```

`$POST_ID` is `post.id` from the payload. Leaving the reaction in place is fine too, or you can swap it for ✅ (`white_check_mark`).

`ACK_MODE` decides which answers get the reaction:

| `ACK_MODE` | Reacts to |
|---|---|
| `accepted` (default) | `202` only |
| `no_reply` | Any `2xx` the gateway posted no reply for: `202`, `204`, or a `200` without `text`. Use it for receivers that accept with an empty `200`. |
| `delivered` | Every successful delivery, synchronous replies included, as a "seen" mark |

A failed delivery never gets the reaction.

### Authentication

Every route except `/healthz` requires:

```
Authorization: Bearer <API_TOKEN>
```

Requests and responses are JSON, except file downloads. Request bodies are limited to 1 MiB.

### `POST /v1/posts`

Creates a post as the gateway's account.

```bash
curl -X POST http://localhost:8080/v1/posts \
  -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"channel_id": "c1...", "root_id": "p1...", "message": "Working on it..."}'
```

| Field | Required | Description |
|---|---|---|
| `channel_id` | yes | Target channel |
| `message` | yes | Text (Markdown) |
| `root_id` | no | Thread to post in |
| `props` | no | Post properties (object) |
| `file_ids` | no | Uploaded file ids (array of strings) |

Returns `201` with the Mattermost post object. Keep its `id` to edit the post later.

The account can post anywhere it has permission, not only in channels that sent events.

### `GET /v1/posts/:id/thread`

Returns the thread a post belongs to. `:id` can be the root or any reply, for example `post.id` from the payload. Use it to see what was said after the event was delivered.

```bash
curl http://localhost:8080/v1/posts/p1.../thread -H "Authorization: Bearer $API_TOKEN"
```

```json
{
  "thread_id": "p1...",
  "channel_id": "c1...",
  "thread": [
    { "id": "p1...", "user_id": "u1...", "username": "maria", "message": "@assistant status?", "create_at": 1760000000000, "is_self": false, "type": "", "file_ids": [], "files": [] },
    { "id": "p2...", "user_id": "u9...", "username": "assistant", "message": "All green.", "create_at": 1760000005000, "is_self": true, "type": "", "file_ids": [], "files": [] }
  ]
}
```

`thread` is in chronological order and its entries are the same as in the [webhook payload](webhook-payload.md). A post without replies returns only itself. When the thread is longer than `THREAD_MAX_POSTS`, you get the root and the most recent replies. `INCLUDE_THREAD` has no effect on this route.

The account can read any thread it has permission to see, not only threads that sent events, so anyone holding `API_TOKEN` can too.

### `GET /v1/files/:id`

Downloads an attachment. `:id` is an `id` from `post.files` in the payload, or from `files` in any `thread` entry.

```bash
curl http://localhost:8080/v1/files/f1... -H "Authorization: Bearer $API_TOKEN" -o image.png
```

Returns `200` with the file's bytes, streamed from Mattermost as they arrive, not buffered. `Content-Type`, `Content-Length` and `Content-Disposition` (which carries the file name) are passed through from Mattermost. Use `post.files[].size` to decide before downloading whether a file is worth fetching.

The account can download any file it has permission to see, which means files in channels it is a member of, so anyone holding `API_TOKEN` can too. If the connection to Mattermost fails halfway through, the response is cut short; compare the bytes received with `size` if that matters to you.

### `PATCH /v1/posts/:id`

Changes the text or properties of a post the account can edit (normally its own).

```bash
curl -X PATCH http://localhost:8080/v1/posts/x9... \
  -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"message": "Working on it... done."}'
```

| Field | Required | Description |
|---|---|---|
| `message` | one of the two | New text. It replaces the old text. |
| `props` | one of the two | New properties (object) |

Returns `200` with the updated post.

### `POST /v1/posts/:id/reactions`

Adds a reaction from the account to a post.

```json
{ "emoji_name": "white_check_mark" }
```

The name may include colons (`:white_check_mark:`). Custom emoji work too. Returns `201` with the Mattermost reaction object.

### `DELETE /v1/posts/:id/reactions/:emoji_name`

Removes the account's reaction. Names with `+` must be URL-encoded (`%2B1` for `+1`). Returns `204`.

### `POST /v1/typing`

Shows "*account* is typing..." for a few seconds. Call it every 3 to 5 seconds to keep it visible.

```json
{ "channel_id": "c1...", "parent_id": "p1..." }
```

`parent_id` is the thread root. Leave it out to show the indicator in the channel. Returns `204`. If the WebSocket is disconnected at that moment, the call still returns `204` and nothing is shown.

### `GET /healthz`

No authentication. Returns `200 {"status":"ok","websocket":true}` while the WebSocket is connected, `503 {"status":"disconnected","websocket":false}` otherwise.

### Errors

Errors return JSON: `{"error": "message"}`.

| Status | Cause |
|---|---|
| `400` | Missing or invalid field, or the body is not a JSON object |
| `401` | Missing or wrong `API_TOKEN` |
| `403`, `404`, other `4xx` | Returned by Mattermost and passed through (for example, the account is not a member of the channel, or the post does not exist) |
| `404` | Unknown route |
| `405` | Known route, wrong method |
| `413` | Body larger than 1 MiB |
| `502` | Mattermost failed or could not be reached |

## Streaming pattern

To make an LLM answer appear progressively:

1. Answer the webhook with `202` (with `ACK_REACTION` set, the message gets 👀).
2. Call `POST /v1/typing` while the first tokens are being generated.
3. When the first chunk is ready, `POST /v1/posts` with it and keep the returned `id`.
4. As more text arrives, `PATCH /v1/posts/:id` with the **full text so far**. Throttle edits to about one per second; every edit is a write on the Mattermost server and a push to every client watching the channel.
5. Send a final `PATCH` with the complete text.
6. Remove the acknowledgement reaction, if you use one.

[`examples/streaming-receiver.js`](../examples/streaming-receiver.js) implements exactly this, with a placeholder generator you replace with your model. See [Integration examples](integrations.md).

## Sending several messages

Call `POST /v1/posts` once per message. Posts in the same thread appear in the order the calls complete, so wait for each call before sending the next.
