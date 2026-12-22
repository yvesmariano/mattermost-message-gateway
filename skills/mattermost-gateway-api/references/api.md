# HTTP API reference

The source of truth is `docs/replying.md` in the mattermost-message-gateway repository. This copy covers what is needed to call the API from code or with `curl`.

## Contents

- Authentication and limits
- `POST /v1/posts`
- `PATCH /v1/posts/:id`
- `DELETE /v1/posts/:id`
- `POST /v1/posts/ephemeral`
- `GET /v1/posts/:id/thread`
- `GET /v1/files/:id`
- `POST /v1/files`
- `POST /v1/posts/:id/reactions` and `DELETE /v1/posts/:id/reactions/:emoji_name`
- `POST /v1/typing`
- `POST /v1/channels/direct`
- `GET /v1/users/:id` and `GET /v1/users/username/:username`
- `GET /healthz`
- Errors

## Authentication and limits

Every route except `/healthz` requires `Authorization: Bearer <API_TOKEN>`. Bodies are JSON (`Content-Type: application/json`), at most 1 MiB, except uploads (raw bytes, up to the gateway's `API_MAX_UPLOAD_BYTES`, 100 MiB by default). Responses are JSON, except file downloads.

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
| `file_ids` | no | Ids of files already uploaded, e.g. with `POST /v1/files` (array of strings) |

Returns `201` with the Mattermost post object. Keep its `id` to edit later. The account can post anywhere it has permission, not only in channels that sent events. The payload's `reply` object can be spread into the body as-is: `{...event.reply, message}`.

## `PATCH /v1/posts/:id`

Changes a post the account can edit (normally its own). At least one of:

| Field | Description |
|---|---|
| `message` | New text; replaces the old text entirely |
| `props` | New properties (object) |

Returns `200` with the updated post.

## `DELETE /v1/posts/:id`

Deletes a post. Returns `204`. Own posts by default; others' need `delete_others_posts` (else `403`). Deleting a thread root deletes its replies.

## `POST /v1/posts/ephemeral`

A post only one user sees ("(Only visible to you)"); not stored, gone on reload, cannot be edited or deleted later.

```bash
curl -X POST "$GATEWAY_URL/v1/posts/ephemeral" \
  -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"user_id": "u1...", "channel_id": "c1...", "message": "Only you can see this."}'
```

| Field | Required | Description |
|---|---|---|
| `user_id` | yes | The only person who sees it |
| `channel_id` | yes | Channel to show it in |
| `message` | yes | Text (Markdown) |
| `root_id` | no | Thread to show it in |
| `props` | no | Post properties (object) |

Returns `201` with the post. Needs the system-wide Mattermost permission `create_post_ephemeral`, which no role has by default; without it, `403`. A system admin can grant it, e.g. `mmctl permissions add system_user create_post_ephemeral` (this grants it to every user).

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

## `POST /v1/files`

Uploads one file. The body is the raw bytes (not multipart, which gets `415`); `channel_id` (the channel it will be posted in) and `filename` go in the query string. Streamed to Mattermost, not buffered.

```bash
curl -X POST "$GATEWAY_URL/v1/files?channel_id=c1...&filename=report.pdf" \
  -H "Authorization: Bearer $API_TOKEN" --data-binary @report.pdf
```

Returns `201` with `{"id", "name", "extension", "mime_type", "size"}` (the shape of `post.files`). Pass `id` in `file_ids` of `POST /v1/posts` in the same channel. Files over `API_MAX_UPLOAD_BYTES`, or over Mattermost's maximum file size, get `413`. An empty body gets `400`.

## Reactions

`POST /v1/posts/:id/reactions` with `{"emoji_name": "white_check_mark"}` (colons allowed, custom emoji work). Returns `201`.

`DELETE /v1/posts/:id/reactions/:emoji_name` removes the account's own reaction. URL-encode the name (`%2B1` for `+1`). Returns `204`.

## `POST /v1/typing`

`{"channel_id": "c1...", "parent_id": "p1..."}`. `parent_id` (thread root) is optional. Shows "typing..." for a few seconds; repeat every 3 to 5 seconds. Returns `204`, even when the WebSocket is down (then nothing shows).

## `POST /v1/channels/direct`

`{"user_id": "u1..."}`: the direct channel between the account and that user, created if needed. The gateway adds its own id. Returns `200` with the Mattermost channel object; post in it with its `id` as `channel_id`.

## Users

`GET /v1/users/:id` and `GET /v1/users/username/:username` (leading `@` optional, URL-encoded as `%40`; case-insensitive). Return `200` with only:

```json
{ "id": "u1...", "username": "maria", "first_name": "Maria", "last_name": "Silva", "nickname": "", "display_name": "Maria Silva", "is_bot": false, "deactivated": false, "locale": "pt-BR" }
```

`display_name` is the full name, else the nickname, else the username. The email address and other private fields are never returned. Unknown user: `404`; invalid username: `400`.

## `GET /healthz`

No token. `200 {"status":"ok","websocket":true}` when connected, `503 {"status":"disconnected","websocket":false}` otherwise.

## Errors

Body: `{"error": "message"}`.

| Status | Cause |
|---|---|
| `400` | Missing or invalid field or query parameter, the body is not a JSON object, or an upload is empty |
| `401` | Missing or wrong `API_TOKEN` |
| `403`, `404`, other `4xx` | Passed through from Mattermost (not a channel member, post does not exist) |
| `404` | Unknown route |
| `405` | Known route, wrong method |
| `413` | JSON body over 1 MiB, or upload over `API_MAX_UPLOAD_BYTES` (or Mattermost's limit) |
| `415` | Upload sent as `multipart/form-data` |
| `502` | Mattermost failed or could not be reached |
