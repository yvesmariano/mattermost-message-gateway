---
name: mattermost-gateway-setup
description: Install, configure, deploy and troubleshoot mattermost-message-gateway, the service that forwards Mattermost messages to an HTTP webhook and posts replies back. Covers creating the bot account and token, writing .env, choosing settings for a use case (mention bot, DM-only bot, streaming LLM replies, channel listener, n8n or Standard Webhooks receivers), checking the setup, running it with Docker, Compose, systemd or a PaaS, and diagnosing "the bot does not answer", "it answers twice", reconnect loops, 401/403/timeouts and missing 👀 reactions. Use this whenever the user wants to connect a bot, assistant or automation to Mattermost through this gateway, edit its environment variables, or figure out why it misbehaves, even if they only say "my Mattermost bot stopped replying".
---

# Setting up and running mattermost-message-gateway

The gateway is a single long-running Node.js process. It listens to the Mattermost WebSocket as one account, filters messages, POSTs each one as signed JSON to `WEBHOOK_URL`, and posts the reply that comes back (or one sent later through its HTTP API). It contains no AI or bot logic; whatever answers lives behind the webhook. To write that receiving service, use the `mattermost-gateway-receiver` skill.

All of its configuration is environment variables, validated at startup. The full reference lives in the checkout: read `docs/configuration.md` when you need a variable not covered here, `docs/deployment.md` for production setups, and `docs/troubleshooting.md` for anything beyond the quick checks below. Those docs are the source of truth; this skill is the route through them.

Paths to `scripts/` below are relative to this skill's directory. Both scripts need Node.js 20+ and no packages.

## Handle secrets with care

`.env` holds the Mattermost token, which can read and post everything the account can. While working:

- Do not `cat`, `grep` or otherwise print `.env`, and do not repeat token values in chat, commands, commit messages or files other than `.env`. To see what is configured, run `scripts/check-setup.mjs`, which prints secrets only as "set" / "not set".
- Generate secrets with `scripts/set-env.mjs --generate`, which writes them straight into the file without showing them.
- Ask the user to paste `MATTERMOST_TOKEN` into `.env` themselves (or into their platform's secret settings) instead of sending it to you. Passing it as a command argument would also leave it in shell history.
- `.env` must never be committed. It is in `.gitignore`; keep it that way and `chmod 600` it (`set-env.mjs` does this).

## First-time setup

Work through these in order and check each one before moving on; most "it does not answer" reports come from a skipped step.

**1. Get the code.** Find an existing checkout (a directory whose `package.json` has `"name": "mattermost-message-gateway"`) or clone it, then `npm install`. It needs Node.js 20+ (or only Docker).

**2. Prepare the Mattermost account** (done by the user in the Mattermost UI; walk them through it):
1. System Console > Integrations > Bot Accounts: turn on bot account creation.
2. Integrations > Bot Accounts > Add Bot Account. The Member role is enough. Copy the token; it is shown once. If token creation fails, enable personal access tokens in System Console > Integrations > Integration Management.
3. Add the bot to a team, then `/invite @botname` in each channel it should hear. A new bot is in no team, so nobody can mention it until this is done.

A bot account is better than a person's token: a user token exposes that person's DMs and private channels to the gateway.

**3. Create `.env`.**

```bash
cp .env.example .env
node <skill>/scripts/set-env.mjs .env MATTERMOST_URL=https://chat.example.com WEBHOOK_URL=http://localhost:3000/webhook
node <skill>/scripts/set-env.mjs .env --generate WEBHOOK_SECRET
```

Then the user puts the token into `MATTERMOST_TOKEN=` in `.env`. The receiver needs the same `WEBHOOK_SECRET`; tell the user to copy it to the receiver's configuration themselves (or have the receiver read the same env file) rather than echoing it.

**4. Pick the settings for the use case** (next section) and apply them with `set-env.mjs`.

**5. Check.** `node <skill>/scripts/check-setup.mjs --repo <checkout>` validates the configuration with the gateway's own rules, verifies the token and team membership, checks `ALLOWED_USERS`, probes the webhook host, and warns about risky combinations. Fix every FAIL; read every WARN to the user. Add `--offline` to skip the network checks, `--env-file` to check another file.

**6. Try it with the echo receiver** before wiring the real service:

```bash
# terminal 1 (reads the secret from .env without printing it)
node --env-file=.env examples/echo-receiver.js
# terminal 2
npm run dev
```

The gateway should log `Logged in as @botname ...` and `WebSocket connected`. Then `@botname hello` in a channel the bot is in should come back as `@you said: hello`. For an asynchronous setup, `examples/streaming-receiver.js` needs `API_TOKEN` and `GATEWAY_URL` too (see `docs/integrations.md`).

## Choosing settings for a use case

The defaults already make a mention-and-DM assistant with synchronous replies. Change only what the use case needs:

| Use case | Settings |
|---|---|
| Assistant for mentions and DMs (default) | Nothing extra. Consider `ERROR_REPLY=Sorry, I can't answer right now.` |
| Slow answers / LLM streaming | `HTTP_PORT=8080`, `--generate API_TOKEN`, `REPLY_FROM_RESPONSE=false`, `TYPING_INDICATOR=false`, `ACK_REACTION=eyes`, `WEBHOOK_TIMEOUT_MS=5000`. The receiver answers `202` and posts through the API. |
| DM-only bot | `TRIGGER=direct` |
| Mentions only, never DMs without a mention | `TRIGGER=mention` |
| Require a mention on every message, even in threads | `FOLLOW_THREADS=false` |
| Only some people may use it | `ALLOWED_USERS=joao,maria` (must exist, or startup fails) or `ALLOWED_USER_IDS` |
| Only some channels / teams | `ALLOWED_CHANNEL_IDS`, `ALLOWED_TEAM_IDS` |
| Listen to every message in a few channels (moderation, archiving) | `TRIGGER=all`, `ALLOWED_CHANNEL_IDS=...`, `REPLY_FROM_RESPONSE=false`, `TYPING_INDICATOR=false` |
| Receiver checks a static header (n8n, Zapier) | `WEBHOOK_HEADERS={"X-Api-Key":"..."}` |
| Standard Webhooks receiver that answers an empty `200` | `WEBHOOK_SECRET`, `ACK_REACTION=eyes`, `ACK_MODE=no_reply`, plus the API settings for replies |
| Reactions and edits as events too | `FORWARD_EVENTS=posted,post_edited,post_deleted,reaction_added,reaction_removed` |
| Conversation history on top-level posts too | `INCLUDE_THREAD=true` |
| Receiver uploads files through the API | API settings; `API_MAX_UPLOAD_BYTES` caps each file (default `104857600`, 100 MiB) |
| Receiver sends ephemeral messages (`POST /v1/posts/ephemeral`) | API settings, plus a Mattermost admin grants `create_post_ephemeral` (no role has it by default): `mmctl permissions add system_user create_post_ephemeral` |

Keep `IGNORE_BOTS=true` and `IGNORE_SELF=true` unless the receiver has its own stop condition; otherwise two bots can answer each other forever. Every other variable, with defaults and accepted values, is in `docs/configuration.md`.

The gateway reads its configuration once. After changing `.env`, restart it.

## Deploying

Rules that apply on every platform; explain them to the user because breaking them causes the most confusing bugs:

- **Exactly one instance per token.** Every instance with the same token gets every event, so two instances answer every message twice. No horizontal scaling, no autoscaling, replica count 1. Scale the receiver instead.
- **Restart on failure** (`--restart unless-stopped`, `Restart=always`, the platform's policy). The gateway exits on bad configuration or when the first login fails; once running it reconnects by itself.
- **The HTTP API acts as the bot:** it can post, delete, upload, open DMs with anyone and look up users. Keep it off unless replies go through it; otherwise bind it to `127.0.0.1` or a private network, and put TLS in front if it must cross the internet.
- **Docker networking:** inside a container `localhost` is the container. A receiver on the host is `host.docker.internal` (Docker Desktop) or the bridge IP; in Compose, use the service name.
- **Serverless platforms cannot host the gateway** (they cannot hold the WebSocket), but they are fine for the receiver.

Quick start with Docker:

```bash
docker build -t mattermost-gateway .
docker run -d --name mm-gateway --restart unless-stopped --env-file .env mattermost-gateway
```

`--env-file` takes values literally (no quotes around JSON); systemd's `EnvironmentFile` needs single quotes around JSON values. For Compose (gateway and receiver on one private network with a health check), systemd units and PaaS settings, follow `docs/deployment.md`. Health check: `GET /healthz` on the API port, `200` when the WebSocket is connected and `503` while it reconnects.

## Troubleshooting

Start from the gateway's log; it tells you which half is broken. Each forwarded message logs `Forwarding post <id> from @user (<reason>) delivery <id>`.

**No `Forwarding post` line: the gateway dropped the message.** Filtered messages are dropped silently, so check in this order:
1. Is the bot in the team and the channel? (`check-setup.mjs` reports the teams.)
2. Was it written by a bot or integration (`IGNORE_BOTS`), or is it a system message?
3. Is the author or channel outside an allow-list (`ALLOWED_USERS`, `ALLOWED_CHANNEL_IDS`, ...)? The startup line `Only forwarding messages from ...` shows an active user list.
4. Does `TRIGGER` match? With the default, a channel message needs a mention of the exact username shown in `Logged in as @...` (`@assistant2` does not mention `@assistant`), unless it is a reply in a followed thread.
5. Is the WebSocket connected (`WebSocket connected` after the last `WebSocket closed`, or `/healthz`)?

**`Forwarding post` logged but no reply:**

| Log | Cause and fix |
|---|---|
| `Webhook unreachable: fetch failed` | Receiver down, wrong port, or `localhost` inside Docker |
| `timed out after ... ms` | Receiver too slow: answer faster, raise `WEBHOOK_TIMEOUT_MS`, or switch to `202` + API |
| `Webhook returned HTTP 401/403` | Secret mismatch, signature checked on parsed instead of raw body, clock skew over 5 min, or missing `WEBHOOK_HEADERS` |
| `Webhook returned HTTP 404` | Wrong path (n8n: use the Production URL, workflow active) |
| `Mattermost POST /posts -> 403` | The bot cannot post in that channel |
| no error | Response lacks `{"text": ...}`, `REPLY_FROM_RESPONSE=false`, or the receiver answered `202`/`204` and its own async reply failed |

`LOG_LEVEL=debug` logs the status of every successful delivery.

**Other symptoms:**
- *Answers twice:* a second instance with the same token (old container, a forgotten terminal, replicas > 1), or a retry because the receiver exceeded the timeout (log shows `retrying in ...`); the receiver should deduplicate on `X-Gateway-Delivery`.
- *Answers everything in a thread:* that is `FOLLOW_THREADS`; set it to `false` or have the receiver answer `204` to replies it should skip.
- *Reconnect loop (`WebSocket closed (1006)`):* a reverse proxy not passing `Upgrade`/`Connection` on `/api/v4/websocket`, a load balancer idle timeout under 60 s, or a token revoked while running (restart to see the error).
- *No 👀:* `ACK_REACTION` unset, the receiver answered `200` while `ACK_MODE=accepted`, the delivery failed, or the bot cannot react there. If it never goes away, removing it is the receiver's job.
- *`403` from `POST /v1/posts/ephemeral`:* the bot lacks `create_post_ephemeral`; see the use-case table above.
- *Won't start:* `Invalid configuration` lists every problem; `GET /users/me -> 401` is a bad token; `ALLOWED_USERS: user not found` is a typo or a user the bot cannot see.

For anything not listed, read `docs/troubleshooting.md`.
