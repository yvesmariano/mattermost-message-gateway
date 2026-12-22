# Configuration

Every setting is an environment variable. With `npm run dev`, they are read from `.env` (copy [`.env.example`](../.env.example) to start). In production, set them however your platform provides environment variables.

The gateway validates everything at startup. If any value is missing or invalid, it exits with status 1 and lists every problem at once:

```
Invalid configuration:
- MATTERMOST_TOKEN is required
- TRIGGER must be one of: mention, direct, mention_or_direct, all (got: always)
```

## Value formats

| Type | Accepted values |
|---|---|
| Boolean | `true`, `yes`, `on`, `1` / `false`, `no`, `off`, `0` (case-insensitive) |
| Integer | Whole numbers, at or above the minimum noted below |
| List | Comma-separated, spaces and empty items ignored: `a, b,,c` → `a`, `b`, `c` |
| URL | Must start with `http://` or `https://`. Trailing slashes are removed. |

An empty variable counts as unset, so it takes the default.

## Mattermost

| Variable | Default | Description |
|---|---|---|
| `MATTERMOST_URL` | **required** | Server address, e.g. `https://chat.example.com`. The WebSocket URL is derived from it (`wss://.../api/v4/websocket`). |
| `MATTERMOST_TOKEN` | **required** | Bot account token or personal access token. The gateway acts as this account for everything: listening, posting and the HTTP API. |

## Webhook delivery

| Variable | Default | Description |
|---|---|---|
| `WEBHOOK_URL` | **required** | Where events are POSTed. Only its origin is written to the logs. |
| `WEBHOOK_SECRET` | — | Signs every delivery following [Standard Webhooks](https://www.standardwebhooks.com/) (`webhook-signature` header). Must be `whsec_` followed by 24 to 64 random bytes in base64: `echo "whsec_$(openssl rand -base64 32)"`. Strongly recommended. See [Signature](webhook-payload.md#signature). |
| `WEBHOOK_HEADERS` | — | Extra request headers as a JSON object of strings: `{"Authorization":"Bearer xyz"}` |
| `WEBHOOK_TIMEOUT_MS` | `30000` | Timeout for each attempt, in milliseconds (minimum 1) |
| `WEBHOOK_MAX_RETRIES` | `3` | Retries after the first attempt. `0` turns retries off. |
| `WEBHOOK_RETRY_DELAY_MS` | `1000` | Delay before the first retry. It doubles on each retry. |

See [Webhook payload](webhook-payload.md#delivery-and-retries) for what is retried.

## Event selection

| Variable | Default | Description |
|---|---|---|
| `FORWARD_EVENTS` | `posted` | WebSocket events to forward. `*` forwards every event, including noisy ones such as `typing` and `status_change`. |
| `TRIGGER` | `mention_or_direct` | Which `posted` events are forwarded: `mention`, `direct`, `mention_or_direct` or `all` |
| `STRIP_MENTION` | `true` | Removes `@username` of the account from `post.text`. `post.message` always keeps the original. |
| `IGNORE_SELF` | `true` | Drops posts by the gateway's own account |
| `IGNORE_BOTS` | `true` | Drops posts by bots and incoming webhooks. Keep this on unless you know two bots will not answer each other forever. |
| `IGNORE_SYSTEM_MESSAGES` | `true` | Drops join/leave, header changes and other system posts |
| `ALLOWED_TEAM_IDS` | all | Only these teams. Direct and group messages have no team and are not affected. |
| `ALLOWED_CHANNEL_IDS` | all | Only these channels. Applies to direct message channels too. |
| `ALLOWED_USERS` | everyone | Only forward posts by these users, by username (`joao,maria`; `@` optional). Resolved to ids at startup: the gateway refuses to start if a username does not exist. |
| `ALLOWED_USER_IDS` | everyone | Same, by user id. Combined with `ALLOWED_USERS`. Ids keep working if a user changes username. |
| `IGNORED_USER_IDS` | — | Never forward posts by these users |
| `FOLLOW_THREADS` | `true` | Once the account is mentioned in a thread, or posts in it, every later reply in that thread is forwarded without a mention (`reason: "thread"`). Applies to `TRIGGER=mention` and `mention_or_direct`. |
| `INCLUDE_THREAD` | `replies` | Adds the thread history as `thread` to the payload. `replies`: only when the post is inside an existing thread, so a mention in a conversation already under way brings the whole conversation. `true`: every post (a top-level post gets a `thread` holding only itself). `false`: never. Costs one extra REST call per reply in a thread. |
| `THREAD_MAX_POSTS` | `50` | Most posts of a thread to return (minimum 1). The payload keeps the most recent ones; [`GET /v1/posts/:id/thread`](replying.md#get-v1postsidthread) keeps the root and the most recent replies. |

### TRIGGER values

| Value | Channel message with mention | Reply in a followed thread, no mention | Other channel message | Direct message |
|---|---|---|---|---|
| `mention` | forwarded | forwarded (with `FOLLOW_THREADS`) | — | forwarded only with a mention |
| `direct` | — | — | — | forwarded |
| `mention_or_direct` | forwarded | forwarded (with `FOLLOW_THREADS`) | — | forwarded |
| `all` | forwarded | forwarded | forwarded | forwarded |

A *followed thread* is one where the account was mentioned or has posted. The gateway remembers these while it runs. For a thread it has not seen since startup, it loads the thread once from Mattermost to check, and remembers the answer.

Group messages (`channel.type = "G"`) behave like channel messages.

Filters only apply to `posted`. Other events in `FORWARD_EVENTS` are forwarded unfiltered.

## Replies

| Variable | Default | Description |
|---|---|---|
| `REPLY_FROM_RESPONSE` | `true` | Posts the `text` the webhook returns. Turn it off if replies only go through the HTTP API. |
| `REPLY_IN_THREAD` | `true` | Replies in the message's thread. When off, a top-level message is answered at the top level of the channel; a message inside a thread is still answered in that thread. |
| `TYPING_INDICATOR` | `true` | Shows "typing..." while waiting for the webhook |
| `ERROR_REPLY` | — | Posted in the thread when the delivery fails for good, or when the synchronous reply cannot be posted. Unset means nothing is posted. |
| `ACK_REACTION` | — | Emoji name (`eyes`, `hourglass`, `white_check_mark`; colons optional) added as a reaction to the message when the webhook answers `202 Accepted` (see `ACK_MODE`), to show it is being worked on. The account needs permission to react in the channel. |
| `ACK_MODE` | `accepted` | When `ACK_REACTION` is added. `accepted`: only on `202`. `no_reply`: on any `2xx` the gateway posted no reply for (`202`, `204`, a `200` without `text`), for receivers that accept with an empty `200`. `delivered`: on every successful delivery, replies included. Never on a failed delivery. |

## HTTP API

| Variable | Default | Description |
|---|---|---|
| `HTTP_PORT` | off | Turns on the API on this port. `0` picks a random free port (useful in tests). |
| `HTTP_HOST` | `0.0.0.0` | Address to bind. Use `127.0.0.1` when the receiver runs on the same host. |
| `API_TOKEN` | — | Bearer token the API requires. Mandatory when `HTTP_PORT` is set. |
| `API_MAX_UPLOAD_BYTES` | `104857600` (100 MiB) | Largest file `POST /v1/files` accepts, in bytes. Larger uploads get `413`. Mattermost's own **Maximum File Size** still applies. |

## Logging

| Variable | Default | Description |
|---|---|---|
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

## Recipes

### Assistant that answers mentions and DMs (default)

```bash
MATTERMOST_URL=https://chat.example.com
MATTERMOST_TOKEN=...
WEBHOOK_URL=https://assistant.internal/webhook
WEBHOOK_SECRET=whsec_...
ERROR_REPLY=Sorry, I can't answer right now. Please try again in a moment.
```

### LLM with streamed replies

The webhook returns `202` immediately, the gateway marks the message with 👀, and the service posts and edits the reply through the API.

```bash
WEBHOOK_URL=https://assistant.internal/webhook
WEBHOOK_TIMEOUT_MS=5000
REPLY_FROM_RESPONSE=false
TYPING_INDICATOR=false
HTTP_PORT=8080
API_TOKEN=...
ACK_REACTION=eyes
```

### Channel listener (every message in a few channels)

For moderation, analytics or archiving. Nothing is posted back.

```bash
TRIGGER=all
ALLOWED_CHANNEL_IDS=abc123...,def456...
REPLY_FROM_RESPONSE=false
TYPING_INDICATOR=false
```

### Only a few people can use it

Messages from everyone else are ignored silently, including in threads the account follows.

```bash
ALLOWED_USERS=joao,maria,ana
```

### DM-only bot

```bash
TRIGGER=direct
```

### Standard Webhooks receivers

Deliveries already follow [Standard Webhooks](https://www.standardwebhooks.com/), so such receivers need no adapter. Give the receiver the same `whsec_` secret. The payload's `type` field (equal to `event`, e.g. `posted`) is what they route and filter on. See [Standard Webhooks receivers](integrations.md#standard-webhooks-receivers) for a full setup.

```bash
WEBHOOK_URL=https://receiver.example.com/hooks/abc123
WEBHOOK_SECRET=whsec_...
# Many of them accept with an empty 200 instead of 202:
ACK_REACTION=eyes
ACK_MODE=no_reply
```

### Webhook protected by a header instead of a signature

For receivers such as n8n or Zapier that check a static header.

```bash
WEBHOOK_HEADERS={"X-Api-Key":"..."}
```

### Event stream (reactions and edits too)

```bash
FORWARD_EVENTS=posted,post_edited,post_deleted,reaction_added,reaction_removed
```
