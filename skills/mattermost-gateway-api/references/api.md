# HTTP API reference

The source of truth is `docs/replying.md` in the mattermost-message-gateway repository. This copy covers what is needed to call the API from code or with `curl`.

## Contents

- Authentication and limits
- `POST /v1/posts`
- `PATCH /v1/posts/:id`
- `GET /v1/posts/:id/thread`
- `GET /v1/files/:id`
- `POST /v1/posts/:id/reactions` and `DELETE /v1/posts/:id/reactions/:emoji_name`
- `POST /v1/typing`
- `GET /healthz`
- Errors

## Authentication and limits

Every route except `/healthz` requires `Authorization: Bearer <API_TOKEN>`. Bodies are JSON (`Content-Type: application/json`), at most 1 MiB. Responses are JSON, except file downloads.

The API is on only when the gateway runs with `HTTP_PORT` (and `API_TOKEN`). It speaks plain HTTP; across a network it should sit behind TLS.

## `POST /v1/posts`

Creates a post as the gateway's account.

```bash
curl -X POST "$GATEWAY_URL/v1/posts" \
  -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"channel_id": "c1...", "root_id": "p1...", "message": "Working on it..."}'
```

| Field | Required | Description |
|---|---|---|
| `channel_id` | yes | Target channel |
| `message` | yes | Text (Markdown) |
| `root_id` | no | Thread root to reply in |
| `props` | no | Mattermost post properties (object), e.g. `attachments` |
| `file_ids` | no | Ids of files already uploaded to Mattermost (array of strings) |

Returns `201` with the Mattermost post object. Keep its `id` to edit later. The account can post anywhere it has permission, not only in channels that sent events. The payload's `reply` object can be spread into the body as-is: `{...event.reply, message}`.

## `PATCH /v1/posts/:id`

Changes a post the account can edit (normally its own). At least one of:

| Field | Description |
|---|---|
| `message` | New text; replaces the old text entirely |
| `props` | New properties (object) |

Returns `200` with the updated post.

## `GET /v1/posts/:id/thread`

`:id` may be the root or any reply. Returns:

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

Chronological. `is_self` marks the gateway account's posts. `files` entries have `id`, `name`, `extension`, `mime_type`, `size` (bytes). A post without replies returns only itself. Threads longer than `THREAD_MAX_POSTS` keep the root and the most recent replies. A non-empty `type` is a Mattermost system message.

## `GET /v1/files/:id`

Streams the attachment's bytes. `Content-Type`, `Content-Length` and `Content-Disposition` (with the file name) are passed through from Mattermost. If the connection to Mattermost breaks mid-way the response is cut short; compare the bytes received with `size`.

```bash
curl "$GATEWAY_URL/v1/files/f1..." -H "Authorization: Bearer $API_TOKEN" -o file.bin
```

## Reactions

`POST /v1/posts/:id/reactions` with `{"emoji_name": "white_check_mark"}` (colons allowed, custom emoji work). Returns `201`.

`DELETE /v1/posts/:id/reactions/:emoji_name` removes the account's own reaction. URL-encode the name (`%2B1` for `+1`). Returns `204`.

## `POST /v1/typing`

`{"channel_id": "c1...", "parent_id": "p1..."}`. `parent_id` (thread root) is optional. Shows "typing..." for a few seconds; repeat every 3 to 5 seconds. Returns `204`, even when the WebSocket is down (then nothing shows).

## `GET /healthz`

No token. `200 {"status":"ok","websocket":true}` when connected, `503 {"status":"disconnected","websocket":false}` otherwise.

## Errors

Body: `{"error": "message"}`.

| Status | Cause |
|---|---|
| `400` | Missing or invalid field, or the body is not a JSON object |
| `401` | Missing or wrong `API_TOKEN` |
| `403`, `404`, other `4xx` | Passed through from Mattermost (not a channel member, post does not exist) |
| `404` | Unknown route |
| `405` | Known route, wrong method |
| `413` | Body over 1 MiB |
| `502` | Mattermost failed or could not be reached |
