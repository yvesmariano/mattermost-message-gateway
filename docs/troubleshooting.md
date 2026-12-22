# Troubleshooting

Start by reading the gateway's log. Each forwarded message produces a line like:

```
INFO Forwarding post p1... from @maria (mention) delivery 9b2c0e8e-...
```

If that line is missing, the gateway never forwarded the message: see [The gateway does not react to a message](#the-gateway-does-not-react-to-a-message). If it is there, the problem is in delivery or in the reply.

## The gateway does not start

**`Invalid configuration: ...`**
The message lists every variable that is missing or wrong. See [Configuration](configuration.md) for accepted values.

**`Mattermost GET /users/me -> 401 ...`**
The token is wrong, was revoked, or belongs to a deactivated account. Check it with:

```bash
curl -s -H "Authorization: Bearer $MATTERMOST_TOKEN" "$MATTERMOST_URL/api/v4/users/me"
```

If token creation itself failed, turn on **System Console > Integrations > Integration Management > Enable Personal Access Tokens**.

**`ALLOWED_USERS: user not found: @...`**
A username in `ALLOWED_USERS` does not exist, or the account is not allowed to see that user (for example, they share no team and the server restricts who can see whom). Fix the spelling, use `ALLOWED_USER_IDS` instead, or add the account to a team the user belongs to.

**`fetch failed` or `ENOTFOUND` on startup**
`MATTERMOST_URL` is not reachable from where the gateway runs: wrong address, DNS, firewall, or a proxy that requires configuration.

## The WebSocket keeps reconnecting

Log lines such as `WebSocket closed (1006); reconnecting in 2000 ms` that repeat:

- **Reverse proxy without WebSocket support.** The proxy in front of Mattermost must pass the `Upgrade` and `Connection` headers on `/api/v4/websocket`. Mattermost's own nginx configuration does this; custom setups often miss it.
- **Idle timeout on a load balancer.** The gateway pings every 30 seconds. A timeout shorter than that closes the connection. Raise it above 60 seconds.
- **Token revoked while running.** Every reconnect fails right away, often with `Unexpected server response: 401`. Restart the gateway to see the startup error.

## The gateway does not react to a message

Rejected messages are dropped without a log line. Go through the checks in the order the gateway applies them:

1. **Is the account in the team and the channel?** It only receives events from channels it belongs to. A new bot account is in no team:

   ```bash
   curl -s -H "Authorization: Bearer $MATTERMOST_TOKEN" "$MATTERMOST_URL/api/v4/users/me/teams"
   ```

   `[]` means no team. Add the account to a team, then `/invite @account` in the channel.
2. **Was the message written by a bot or an integration?** `IGNORE_BOTS=true` drops them.
3. **Is it a system message** (join, leave, header change)? `IGNORE_SYSTEM_MESSAGES=true` drops them.
4. **Is the author in `IGNORED_USER_IDS`, or missing from `ALLOWED_USERS` / `ALLOWED_USER_IDS`?** Is the channel or team outside `ALLOWED_CHANNEL_IDS` / `ALLOWED_TEAM_IDS`? The startup line `Only forwarding messages from ...` shows when an allow-list is active.
5. **Does `TRIGGER` match?** With the default `mention_or_direct`, a channel message must mention the account by its exact username, or be a reply in a thread where the account was mentioned or has posted (`FOLLOW_THREADS`). `@assistant2` does not mention `@assistant`. Check the username in the startup line: `Logged in as @...`.
6. **Is the WebSocket connected?** Look for `WebSocket connected` after the last `WebSocket closed`, or call `/healthz`.

## The message is forwarded but nothing comes back

Look for errors after the `Forwarding post` line.

**`Webhook unreachable: fetch failed`**
The gateway cannot connect to `WEBHOOK_URL`. Common causes: the receiver is not running, the port is wrong, or the gateway runs in Docker and the URL says `localhost` (which is the container itself; see [Deployment](deployment.md#docker)).

**`Webhook unreachable: timed out after 30000 ms`**
The receiver took too long. Answer faster, raise `WEBHOOK_TIMEOUT_MS`, or switch to [asynchronous replies](replying.md#asynchronous-replies).

**`Webhook returned HTTP 401` or `403`**
The receiver rejected the request. Check that both sides use the same `WEBHOOK_SECRET`, that the receiver verifies the [Standard Webhooks](webhook-payload.md#signature) signature (`webhook-*` headers, key decoded from the base64 after `whsec_`) on the **raw** body, that the clocks of both machines are in sync (signatures older than five minutes are usually rejected), or that `WEBHOOK_HEADERS` carries what the receiver expects.

**`Webhook returned HTTP 404`**
Wrong path in `WEBHOOK_URL`. For n8n, use the **Production URL** and make sure the workflow is active.

**No error, but no reply**
- The response has no `text` field, or `text` is blank. The body must be JSON like `{"text": "..."}`.
- `REPLY_FROM_RESPONSE=false` is set.
- The receiver answered `202` or `204` and was supposed to reply through the API: check the receiver's own logs.

With `LOG_LEVEL=debug`, every successful delivery logs the status the receiver answered with, for example `Delivery 9b2c0e8e-… accepted: HTTP 200 (attempt 1)`.

**`Delivery ... failed: Mattermost POST /posts -> 403`**
The webhook answered, but the account cannot post in that channel. Add it to the channel, or check the channel's posting restrictions (read-only channels, for example).

## The 👀 reaction does not show up

- `ACK_REACTION` is not set, or the webhook answered `200`/`204` instead of `202`. With the default `ACK_MODE=accepted`, only `202` triggers it; receivers that accept with an empty `200` need `ACK_MODE=no_reply`. `LOG_LEVEL=debug` shows the status each delivery got.
- The delivery failed. No mode reacts to a failed delivery.
- The log says `Could not add :eyes: to post ...`: the account cannot react in that channel (read-only channel, or reactions disabled), or the emoji name does not exist on the server.
- It shows up but never goes away: the receiver is responsible for removing it with `DELETE /v1/posts/:id/reactions/:emoji_name`.

## The reply is posted twice

- **Two gateway instances with the same token.** Check every place it might be running (an old container, a local terminal, a platform with more than one replica).
- **A retried delivery.** The receiver took longer than `WEBHOOK_TIMEOUT_MS`, so the gateway sent the event again. The log shows `retrying in ... ms`. Deduplicate on `X-Gateway-Delivery` and answer faster. See [Idempotency](webhook-payload.md#idempotency).

## The bot answers everything in a thread

That is `FOLLOW_THREADS` (on by default): once the account is mentioned in a thread, or posts in it, every reply there is forwarded. Set `FOLLOW_THREADS=false` to require a mention every time, or have the receiver ignore some replies (answer `204`) based on the payload, for example messages that mention another user.

## Two bots keep answering each other

`IGNORE_BOTS` was turned off. Turn it back on, or add a stop condition in the receiver.

## The HTTP API

| Response | Fix |
|---|---|
| Connection refused | `HTTP_PORT` is not set, or `HTTP_HOST` binds an address the client cannot reach |
| `401 Invalid token` | Send `Authorization: Bearer <API_TOKEN>` with the exact value |
| `400 channel_id is required (string)` | Send a JSON body with `Content-Type: application/json` and the required fields |
| `403` from `POST /v1/posts` | The account is not a member of the channel |
| `404` from `PATCH /v1/posts/:id` | The post does not exist or the account cannot see it |
| `403` from `DELETE /v1/posts/:id` | The post belongs to someone else and the account lacks `delete_others_posts`, or users may not delete their own posts on this server |
| `403` from `POST /v1/posts/ephemeral` | The account lacks the `create_post_ephemeral` permission, which no role has by default. See [Replying](replying.md#post-v1postsephemeral). |
| `413` from `POST /v1/files` | The file is larger than `API_MAX_UPLOAD_BYTES`, or than Mattermost's **Maximum File Size** |
| `415` from `POST /v1/files` | The upload was sent as `multipart/form-data` (for example `curl -F`). Send the raw bytes: `curl --data-binary @file` |
| `503` from `/healthz` | The WebSocket is disconnected; see [The WebSocket keeps reconnecting](#the-websocket-keeps-reconnecting) |

## "typing..." stays on or never shows

- Mattermost hides the indicator a few seconds after the last signal, and the gateway stops sending signals as soon as the webhook answers. It cannot stay on for long.
- It never shows when `TYPING_INDICATOR=false`, when the receiver answers immediately, or for events other than `posted`.
- In asynchronous mode, the receiver controls it with `POST /v1/typing`.

## Getting more detail

Set `LOG_LEVEL=debug` and reproduce the problem. Among other things, it logs the HTTP status of every successful delivery. To see exactly what the gateway sends, point `WEBHOOK_URL` at the [echo receiver](../examples/echo-receiver.js), which prints every event it receives.
