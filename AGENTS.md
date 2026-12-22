# AGENTS.md

Guidance for AI coding agents working in this repository. Human contributors will find the same material, in more depth, in [docs/development.md](docs/development.md).

## What this project is

A gateway between Mattermost and an HTTP webhook. It listens to the Mattermost event WebSocket, filters messages, POSTs them as signed JSON to `WEBHOOK_URL`, and posts replies back (from the webhook response, or later through its own HTTP API).

**It must stay AI-agnostic and bot-agnostic.** Do not add model SDKs, prompts, bot personalities or business logic to `src/`. Anything that decides *what* to answer belongs in the receiver behind the webhook. Example receivers live in `examples/` (and the receiver template in `skills/`) and are the only places where "reply logic" appears.

## Commands

```bash
npm install          # once; installs the only dependency, ws
npm test             # unit tests (test/), no network, ~1 s
npm run test:e2e     # end-to-end tests (e2e/), real processes on local ports, ~10 s
npm run test:all     # both
npm run dev          # run the gateway with .env
```

Run `npm run test:all` before considering a change done. Node.js 20+, ES modules, no build step, no linter configured: match the existing style (2 spaces, double quotes, semicolons).

## Layout

| Path | Contents |
|---|---|
| `src/index.js` | Startup and wiring. The only place that reads `process.env` (through `loadConfig`). |
| `src/config.js` | `loadConfig(env)`: every environment variable, its default and its validation |
| `src/mattermost.js` | REST + WebSocket client (reconnects by itself) |
| `src/gateway.js` | Filters, payload building, typing indicator, synchronous reply, ack reaction, thread following |
| `src/webhook.js` | Delivery: HMAC signature, timeout, retries |
| `src/http.js` | Optional HTTP API (`/v1/posts`, threads, files, reactions, typing, direct channels, users, `/healthz`) |
| `src/thread.js` | Format of `thread` entries, shared by the payload and the API |
| `src/users.js`, `src/emoji.js`, `src/errors.js`, `src/log.js` | Small helpers |
| `test/` | Unit tests with injected fakes |
| `e2e/` | End-to-end tests; `e2e/helpers.js` has a fake Mattermost server |
| `examples/` | Echo (synchronous) and streaming (asynchronous) receivers |
| `skills/` | Agent skills (setup, HTTP API, receiver) with their scripts; see `skills/README.md` |
| `docs/` | User documentation; start at `docs/README.md` |

## Rules

- **Configuration only through environment variables**, parsed and validated in `src/config.js`. Modules receive values as arguments; they never read `process.env`.
- **Inject dependencies.** `createGateway`, `createWebhook` and `createApiServer` take their collaborators (client, webhook, `fetch`, `sleep`, logger) as parameters. Keep it that way so unit tests need no network.
- **Unit tests must not import `src/mattermost.js`** (it loads `ws`). Use fakes.
- **No new runtime dependencies** without a strong reason. Prefer Node built-ins.
- **English everywhere**: code, comments, log messages, errors, tests, docs. The one exception is `README.pt-BR.md`.
- **Never log secrets.** Tokens and `WEBHOOK_SECRET` must not appear in logs; `WEBHOOK_URL` is logged by origin only.
- **Filtered-out events are dropped silently.** Do not add log noise per ignored message at `info` level.

## Keep these in sync

A change is not finished until everything it touches is updated.

**New or changed environment variable:**
1. `src/config.js` (default and validation)
2. `.env.example` (commented out, with its default)
3. `docs/configuration.md` (table, and a recipe if useful)
4. `README.md` (the "Essential configuration" table if it is essential, and the variable count: "There are N variables in total")
5. `README.pt-BR.md` (its configuration table)
6. `test/config.test.js`, plus behavior tests in `test/` and, if user-visible end to end, `e2e/`

**Webhook payload (`src/gateway.js`):** it is a public, versioned contract. Adding a field is fine; document it in `docs/webhook-payload.md` and assert it in `test/gateway.test.js`. Renaming, removing or changing the meaning of a field is a breaking change: bump `PAYLOAD_VERSION` and say so in the commit message.

**HTTP API route (`src/http.js`):** add it to the `routes` array, test it in `test/http.test.js`, document it in `docs/replying.md` and in the API table of `README.pt-BR.md`.

**Behavior visible to users:** update the relevant page in `docs/` (usually `configuration.md`, `architecture.md` for the filtering pipeline, `troubleshooting.md`) and both READMEs.

**Example receivers:** they are documented in `docs/integrations.md` and exercised by `e2e/`. Keep their log lines (`Echo receiver at`, `Streaming receiver at`) stable; the e2e helpers wait for them.

**Agent skills (`skills/`):** they restate parts of `docs/` so they work when copied out of the repository. A new or changed environment variable, payload field or API route also goes into the matching skill: `mattermost-gateway-setup/SKILL.md` (settings, troubleshooting), `mattermost-gateway-receiver/references/payload.md` and `SKILL.md` (payload, responses), `mattermost-gateway-api/SKILL.md`, `references/api.md` and `scripts/gateway-api.mjs` (routes). `e2e/skills.test.js` runs their scripts and the receiver template (log line `Receiver (sync) at` / `Receiver (async) at`); keep it passing.

## Safety

- `.env` holds real tokens. Never commit it, print it, or copy its values into code, tests, examples, docs or commit messages. Tests and examples use obviously fake values.
- Do not put real server addresses, usernames or ids in the repository. Use `chat.example.com`, `assistant`, `maria`, `joao`.
- Commits are authored with the GitHub noreply address configured in this repository. Do not change `user.email`.
