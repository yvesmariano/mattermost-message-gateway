# Development

## Setup

```bash
npm install
npm test          # unit tests
npm run test:e2e  # end-to-end tests
```

Node.js 20 or newer. The only runtime dependency is [`ws`](https://github.com/websockets/ws); everything else uses Node built-ins (`fetch`, `node:http`, `node:crypto`, `node:test`).

## Project layout

```
src/
  index.js        startup: config, account lookup, wiring, signal handling
  config.js       loadConfig(env): parsing, defaults, validation
  mattermost.js   MattermostClient: REST helpers and the event WebSocket
  errors.js       MattermostError (carries the HTTP status)
  emoji.js        normalizeEmojiName(): validates reaction names
  thread.js       createThreadFormatter(): the entries of `thread`; formatFile()
  users.js        resolveUsernames(): ALLOWED_USERS to ids at startup; publicUser() for the API
  gateway.js      createGateway(): filters, payload, typing, synchronous reply
  webhook.js      createWebhook(): Standard Webhooks signing, timeout, retries; sign(), decodeSecret()
  http.js         createApiServer(): the optional HTTP API
  log.js          makeLogger(level), silentLogger
examples/
  echo-receiver.js        synchronous receiver
  streaming-receiver.js   asynchronous, streamed receiver
skills/                   agent skills (setup, HTTP API, receiver) and their scripts
e2e/
  helpers.js                 fake Mattermost (REST + WebSocket), process helpers
  echo.test.js               synchronous replies with the echo receiver
  streaming.test.js          HTTP API, 👀 reaction, delayed streamed replies
  api.test.js                HTTP API: delete, upload, ephemeral, direct channels, users
  threads-and-users.test.js  FOLLOW_THREADS and ALLOWED_USERS
  include-thread.test.js     INCLUDE_THREAD=replies with an in-process receiver
  ack-mode.test.js           ACK_MODE=no_reply with a receiver that answers an empty 200
  skills.test.js             the scripts and receiver template bundled in skills/
test/
  config.test.js    configuration parsing and validation
  gateway.test.js   filtering, payload shape, replies
  webhook.test.js   headers, signature (incl. the spec's test vector), retries, timeout
  http.test.js      API routes, auth, validation, error mapping
  users.test.js     username resolution
docs/               this documentation
```

See [Architecture](architecture.md) for how the modules interact.

## Design rules

- **The gateway stays agnostic.** No model SDKs, no bot-specific behavior, no business logic. Anything that decides *what* to answer belongs in the receiver.
- **All configuration through `loadConfig(env)`.** Modules receive values as arguments; only `config.js` reads environment variables, and only `index.js` calls it with `process.env`.
- **Dependencies are injected.** `createGateway`, `createWebhook` and `createApiServer` take their collaborators (client, webhook, `fetch`, `sleep`, logger) as parameters, which is what makes them testable without a network.
- **Few dependencies.** Prefer Node built-ins. A new package needs a strong reason.
- **ES modules**, `async`/`await`, no build step.

## Tests

```bash
npm test                              # unit tests
npm run test:e2e                      # end-to-end tests
npm run test:all                      # both
node --test test/gateway.test.js      # one file
node --test --test-name-pattern=TRIGGER test/*.test.js
```

None of the tests reach the internet.

### Unit tests (`test/`)

- `gateway.test.js` uses a fake Mattermost client and a fake webhook.
- `webhook.test.js` injects a fake `fetch` and a `sleep` that records delays instead of waiting.
- `http.test.js` starts the real API server on a random loopback port with a fake client.

None of them import `mattermost.js`, so the unit tests do not need the `ws` package to be installed.

### End-to-end tests (`e2e/`)

These run the real thing: `src/index.js` and the example receivers start as separate Node processes, talking to a fake Mattermost server over real HTTP and WebSocket connections on free local ports. They cover what unit tests cannot: process startup and configuration, the WebSocket handshake, signatures checked by an actual receiver, the HTTP API, reactions and timing.

- `helpers.js` provides `startFakeMattermost()`, which records every post, edit, reaction and typing signal and lets a test send messages as users (`userPost`), and `startGateway()` / `startProcess()`, which run scripts with a clean environment (your `.env` is never read).
- Like the real server, the fake sends the account's own posts back over the WebSocket, so loop protection is exercised too.
- To check that something did *not* happen, the tests send a mention afterwards as a marker and wait for its reply; by then the earlier message has been handled.
- A full run takes about 10 seconds. They need `npm install` (for `ws`).

### Manual check against a real server

1. Run the [echo receiver](../examples/echo-receiver.js) and the gateway against a test Mattermost server ([Getting started](getting-started.md)).
2. Mention the account in a channel, send it a direct message, and reply inside a thread.
3. For API changes, repeat with the [streaming receiver](../examples/streaming-receiver.js).

## Common changes

### Adding a configuration variable

1. Parse and validate it in `src/config.js`, with a default.
2. Use it where needed, passed in through `config` or as an argument.
3. Add it, commented out with its default, to `.env.example`.
4. Document it in [Configuration](configuration.md).
5. Cover the default and an invalid value in `test/config.test.js`, and the behavior in the module's tests.

### Changing the payload

The payload is a public contract, versioned by its `version` field.

- **Adding a field** is backward compatible. Keep `version` as is, document the field in [Webhook payload](webhook-payload.md), and assert it in `gateway.test.js`.
- **Renaming, removing or changing the meaning of a field** is a breaking change. Increment `PAYLOAD_VERSION` in `src/gateway.js` and call it out in the release notes.

### Adding an API route

Add an entry to the `routes` array in `src/http.js` with `method`, a `path` regular expression and a `handle(req, match, url)` function that returns `[status, body]` (`url` is the parsed request URL, for query parameters). Throw `HttpError` for client errors. Routes require `API_TOKEN` unless they set `auth: false`. Add tests to `http.test.js` and document the route in [Replying](replying.md).

## Commit and pull request checklist

- `npm test` and `npm run test:e2e` pass.
- User-facing changes are reflected in `docs/`, the README, `.env.example` and, when they touch configuration, the payload or the API, `skills/`.
- No secrets in code, tests, examples or logs.
