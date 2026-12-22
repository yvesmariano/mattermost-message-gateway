# Mattermost Message Gateway

**English** · [Português](README.pt-BR.md)

[![skills.sh](https://skills.sh/b/yvesmariano/mattermost-message-gateway)](https://skills.sh/yvesmariano/mattermost-message-gateway)

A small gateway that listens to Mattermost over WebSocket, picks the messages you care about, and delivers each one as JSON to an HTTP webhook. Whatever sits behind that webhook decides what to do: call an LLM, query an internal system, open a ticket. The gateway knows nothing about any of that.

- **AI-agnostic:** no provider SDKs. Anything that accepts a POST works: your own API, n8n, Make, Zapier, a serverless function, an agent framework.
- **Bot-agnostic:** works with any Mattermost bot account or user token. The mention name comes from the account itself, not from the code.
- **Configured entirely through environment variables**, validated at startup.
- **Two ways to reply:** return the answer in the webhook response, or post and stream it later through a small HTTP API.
- **Production basics included:** HMAC-signed deliveries, retries with backoff, automatic reconnection, health check, Docker image.
- **One runtime dependency** (`ws`), Node.js 20+.

## How it works

```
                     WebSocket (events)
 Mattermost ─────────────────────────────▶ Gateway ──signed JSON POST──▶ WEBHOOK_URL
     ▲                                        │                               │
     │             synchronous reply          │◀──── 200 {"text": "..."} ─────┘
     └────────────── REST /posts ◀────────────┤
     ▲                                        │
     │             asynchronous reply         │◀──── POST /v1/posts ─── your service (later)
     └────────────── REST /posts ◀────────────┘      (optional API, HTTP_PORT)
```

1. Someone mentions the account in a channel, sends it a direct message, or replies in a thread where it was already mentioned.
2. The gateway filters the event, builds a payload, signs it and POSTs it to `WEBHOOK_URL`, showing "typing..." while it waits.
3. Your service answers with `{"text": "..."}` and the gateway posts it in the thread. Or it answers `202 Accepted`, the gateway marks the message with 👀, and the service posts later through the API.

## Quick start

```bash
git clone <repository-url> && cd mattermost-message-gateway
npm install
cp .env.example .env   # set MATTERMOST_URL, MATTERMOST_TOKEN, WEBHOOK_URL, WEBHOOK_SECRET
                       # (WEBHOOK_SECRET: echo "whsec_$(openssl rand -base64 32)")

# terminal 1: a test receiver that verifies the signature and echoes messages back
WEBHOOK_SECRET=<same as .env> npm run example:echo

# terminal 2: the gateway (with WEBHOOK_URL=http://localhost:3000/webhook in .env)
npm run dev
```

Then write `@youraccount hello` in a channel the account belongs to. The full walkthrough, including creating the bot account, is in [Getting started](docs/getting-started.md).

## What your webhook receives

```json
{
  "version": 1,
  "id": "9b2c0e8e-6f0a-4c39-9a57-3f1f6c1d2b7a",
  "event": "posted",
  "type": "posted",
  "reason": "mention",
  "post": { "id": "p1...", "thread_id": "p1...", "message": "@assistant status?", "text": "status?", "...": "..." },
  "channel": { "id": "c1...", "type": "O", "name": "town-square", "team_id": "t1..." },
  "sender": { "id": "u1...", "username": "maria" },
  "reply": { "channel_id": "c1...", "root_id": "p1..." },
  "thread": [ "... optional conversation history ..." ]
}
```

Reply with:

```json
{ "text": "All systems green." }
```

Full schema, headers and signature verification: [Webhook payload](docs/webhook-payload.md). Asynchronous replies and streaming: [Replying](docs/replying.md).

## Essential configuration

| Variable | Description |
|---|---|
| `MATTERMOST_URL` | Server address, e.g. `https://chat.example.com` (required) |
| `MATTERMOST_TOKEN` | Bot account token or personal access token (required) |
| `WEBHOOK_URL` | Where events are delivered (required) |
| `WEBHOOK_SECRET` | Signs every delivery following [Standard Webhooks](https://www.standardwebhooks.com/) (recommended). Format `whsec_…`: `echo "whsec_$(openssl rand -base64 32)"` |
| `TRIGGER` | `mention`, `direct`, `mention_or_direct` (default) or `all` |
| `FOLLOW_THREADS` | Keep answering in threads where the account was mentioned (default `true`) |
| `ALLOWED_USERS` | Only answer these usernames, e.g. `joao,maria` (default: everyone) |
| `INCLUDE_THREAD` | Thread history in the payload: `replies` (default, posts inside a thread), `true` or `false` |
| `HTTP_PORT`, `API_TOKEN` | Turn on the HTTP API for asynchronous replies, reading threads, file downloads and uploads, direct messages and user lookup |
| `ACK_REACTION` | Emoji added to the message when the webhook answers `202`, e.g. `eyes` (`ACK_MODE` widens it to other `2xx`) |

There are 33 variables in total. All of them, with recipes for common setups, are in [Configuration](docs/configuration.md).

## Documentation

| | |
|---|---|
| [Getting started](docs/getting-started.md) | From zero to a working reply |
| [Architecture](docs/architecture.md) | Components, event flow, design decisions, limitations |
| [Configuration](docs/configuration.md) | Every environment variable, plus recipes |
| [Webhook payload](docs/webhook-payload.md) | Schema, headers, signatures, retries, idempotency |
| [Replying](docs/replying.md) | Synchronous replies and the HTTP API reference |
| [Integration examples](docs/integrations.md) | Node.js, Python (FastAPI), n8n, serverless |
| [Deployment](docs/deployment.md) | Docker, Compose, systemd, PaaS, health checks |
| [Security](docs/security.md) | Secrets, least privilege, signatures, prompt injection |
| [Troubleshooting](docs/troubleshooting.md) | No reply, double replies, reconnect loops |
| [Development](docs/development.md) | Code layout, tests, conventions |

## Agent skills

[`skills/`](skills/README.md) holds three skills for AI coding agents such as Claude Code: one to set up and troubleshoot the gateway, one to post and read messages through its HTTP API, and one to write the receiver behind the webhook. Install them with the [skills.sh](https://skills.sh/yvesmariano/mattermost-message-gateway) CLI:

```bash
npx skills add yvesmariano/mattermost-message-gateway
```

## License

[MIT](LICENSE)
