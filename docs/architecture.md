# Architecture

## Components

```mermaid
flowchart TB
    subgraph Gateway process
        IDX[index.js<br/>startup and shutdown]
        CFG[config.js<br/>env parsing and validation]
        MMC[mattermost.js<br/>REST + WebSocket client]
        GW[gateway.js<br/>filters, payload, sync reply]
        WH[webhook.js<br/>signing, timeout, retries]
        API[http.js<br/>optional HTTP API]
    end
    MM[(Mattermost)]
    SVC[Your service]

    IDX --> CFG
    IDX --> MMC
    IDX --> GW
    IDX --> API
    MM <-- WebSocket --> MMC
    MMC -- events --> GW
    GW --> WH
    WH -- POST --> SVC
    GW -- createPost --> MMC
    SVC -- /v1/* --> API
    API --> MMC
    MMC -- REST --> MM
```

| Module | Responsibility |
|---|---|
| `src/index.js` | Loads the config, resolves the account (`GET /users/me`), wires the modules together, handles `SIGINT`/`SIGTERM` |
| `src/config.js` | Reads every environment variable, applies defaults, reports all invalid values at once |
| `src/mattermost.js` | REST calls (API v4) and the event WebSocket, with keepalive pings and automatic reconnection |
| `src/gateway.js` | Decides which events are forwarded, builds the payload, shows "typing...", posts the synchronous reply or the acknowledgement reaction |
| `src/webhook.js` | Sends one payload to the webhook: HMAC signature, per-attempt timeout, retries with backoff |
| `src/http.js` | The optional API for asynchronous replies, post edits and deletes, ephemeral posts, thread reads, file downloads and uploads, reactions, typing, direct channels, user lookups and health checks |
| `src/errors.js` | `MattermostError`, which carries the HTTP status of a failed Mattermost call |
| `src/emoji.js` | Validates and normalizes emoji names for reactions |
| `src/thread.js` | Formats the posts in `thread`, for the payload and the API |
| `src/users.js` | Resolves `ALLOWED_USERS` usernames to ids at startup |
| `src/log.js` | Leveled logger that writes timestamped lines to stdout and stderr |

## Event flow

### A mention with a synchronous reply

```mermaid
sequenceDiagram
    participant U as User
    participant MM as Mattermost
    participant GW as Gateway
    participant S as Your service

    U->>MM: "@assistant what's the status?"
    MM-->>GW: WebSocket event "posted"
    GW->>GW: filters (self, bots, system, channel, team, user, TRIGGER)
    GW->>MM: user_typing (repeated every 4 s)
    GW->>S: POST WEBHOOK_URL (signed JSON)
    S-->>GW: 200 {"text": "All green."}
    GW->>MM: POST /api/v4/posts (in the thread)
    MM-->>U: "All green."
```

### An asynchronous, streamed reply

```mermaid
sequenceDiagram
    participant MM as Mattermost
    participant GW as Gateway
    participant S as Your service

    MM-->>GW: WebSocket event "posted"
    GW->>S: POST WEBHOOK_URL
    S-->>GW: 202 Accepted
    GW->>MM: add reaction :eyes: (ACK_REACTION)
    S->>GW: POST /v1/typing
    S->>GW: POST /v1/posts {"message": "Thinking..."}
    GW->>MM: create post
    GW-->>S: 201 {"id": "x9..."}
    loop as text arrives
        S->>GW: PATCH /v1/posts/x9... {"message": "..."}
        GW->>MM: patch post
    end
    S->>GW: DELETE /v1/posts/{post}/reactions/eyes
    GW->>MM: remove reaction
```

## Filtering pipeline

Each `posted` event passes these checks in order. The first one that fails drops the event silently.

1. The post parses and has an id.
2. `IGNORE_SELF`: the author is not the gateway's own account.
3. `IGNORE_SYSTEM_MESSAGES`: the post has no `type` (join/leave and other system messages have one).
4. `IGNORE_BOTS`: the post does not have `props.from_bot` or `props.from_webhook` set to `"true"`.
5. `IGNORED_USER_IDS`: the author is not listed. `ALLOWED_USERS` / `ALLOWED_USER_IDS`: if set, the author is listed.
6. `ALLOWED_CHANNEL_IDS`: if set, the channel is listed.
7. `ALLOWED_TEAM_IDS`: if set and the channel belongs to a team, the team is listed. Direct and group messages have no team and skip this check.
8. `TRIGGER`: the message is a mention, a direct message, or anything, depending on the value.
9. `FOLLOW_THREADS`: a reply that failed step 8 is still forwarded if its thread is followed, that is, the account was mentioned in it or has posted in it.

A message counts as a mention when the event's `mentions` list contains the account id, or when the text contains `@username` as a whole word (case-insensitive; `@assistant-2` and `@assistants` do not match `@assistant`).

Events other than `posted` skip the pipeline entirely and are forwarded as Mattermost sent them, when they are listed in `FORWARD_EVENTS`.

## Following threads

With `FOLLOW_THREADS=true` (the default), a conversation that starts with a mention can continue without one. The gateway keeps a map of thread ids to "followed or not":

- A mention marks the thread as followed.
- A post by the account itself (a synchronous reply, an API reply, anything) marks its thread as followed. Its posts arrive on the WebSocket like everyone else's.
- A reply in a thread that is not in the map triggers one `GET /posts/{root}/thread`. The thread counts as followed if the account posted in it or was mentioned in it. The answer, yes or no, is stored, so later replies cost nothing. A failed lookup is not stored and is retried on the next reply.

The lookup is what makes it work after a restart: the map starts empty, but threads the account took part in are recognized from their history.

## Connection handling

- The WebSocket authenticates twice: with the `Authorization` header on the upgrade request, and with an `authentication_challenge` message after it opens. The second one covers proxies that strip headers.
- A ping goes out every 30 seconds to keep idle connections alive through proxies and load balancers.
- When the connection closes, the client reconnects after 1 s, then 2 s, 4 s, and so on, up to 60 s between attempts. The delay resets after a successful connection.
- Events emitted while disconnected are not replayed. See [Known limitations](#known-limitations).

## Design decisions

**WebSocket instead of outgoing webhooks.** Mattermost outgoing webhooks only fire in public channels, only on a trigger word at the start of a message, and never in direct messages or private channels. The WebSocket sees everything the account can see, works the same on Mattermost Cloud and self-hosted servers, and needs no inbound port.

**A standalone process instead of a Mattermost plugin.** A plugin runs inside the server, but it requires a self-hosted server, admin rights and a Go build pipeline. The gateway runs anywhere a container runs and is configured without touching the server.

**Two ways to reply.** A synchronous reply in the webhook response is the simplest contract and fits fast answers. LLM answers are often slower than a reasonable webhook timeout, and they read better when streamed, so the optional HTTP API lets the receiver answer later and edit the post as text arrives.

**At-least-once delivery.** A delivery that times out is retried, even though the receiver may still be processing the first attempt. Every attempt carries the same delivery id so the receiver can deduplicate. This favors not losing messages over never repeating them.

**No state.** The gateway keeps nothing on disk. Restarting it is safe, at the cost of the limitations below.

## Known limitations

- **Missed events:** events emitted while the WebSocket is disconnected are lost. The gateway does not fetch them after reconnecting.
- **In-memory retries:** deliveries in flight or waiting for a retry are lost when the process stops. Shutdown does not wait for them.
- **No concurrency limit:** every event is delivered as soon as it arrives. A burst of messages means a burst of webhook calls.
- **Attachments:** only metadata is forwarded. The receiver downloads contents through the HTTP API (`GET /v1/files/:id`), which needs `HTTP_PORT` and `API_TOKEN`.
- **One account per process:** run one instance per bot account.
- **Username cache:** usernames used in `thread` are cached for the life of the process, so a renamed user keeps the old name until a restart.
- **Followed threads:** the gateway remembers up to 10,000 threads. Older ones are forgotten and checked again with one REST call if they become active.
