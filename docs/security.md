# Security

## Secrets

The gateway handles three secrets:

| Secret | Grants | Keep it in |
|---|---|---|
| `MATTERMOST_TOKEN` | Everything the Mattermost account can do: read the channels it belongs to, post, edit and delete its posts | The gateway only |
| `WEBHOOK_SECRET` | The ability to send events your receiver will trust | The gateway and the receiver |
| `API_TOKEN` | Most of what the account can do, through the gateway: see [What `API_TOKEN` allows](#what-api_token-allows) | The gateway and the receiver |

Guidelines:

- Generate `WEBHOOK_SECRET` with `echo "whsec_$(openssl rand -base64 32)"` (the gateway refuses other formats) and `API_TOKEN` with `openssl rand -hex 32`. Never reuse one value for both.
- Keep `.env` out of version control (it is in `.gitignore`) and readable only by the user that runs the gateway (`chmod 600 .env`).
- In production, prefer your platform's secret storage over files.
- If a token is exposed (pasted in a chat, committed, shown in a screenshot), rotate it. See [Deployment](deployment.md#upgrades-and-token-rotation).
- The gateway never logs tokens or secrets. Of `WEBHOOK_URL` it logs only the origin, in case the path or query carries a key.

## Least privilege for the account

The gateway can only see and do what its account can:

- Use a bot account with the **Member** role. It needs no admin rights.
- Add it only to the teams and channels where it should listen. It receives events from every channel it belongs to.
- Avoid granting `post:all` or `post:channels` permissions unless the receiver really needs to post in channels the account is not a member of. Those permissions extend what an `API_TOKEN` holder can do.
- The same goes for `create_post_ephemeral` (needed only by `POST /v1/posts/ephemeral`) and `delete_others_posts`.
- Prefer a bot account to a personal access token of a real user. A user token exposes that person's direct messages and private channels to the gateway.

## Restricting who can use it

`ALLOWED_USERS` (or `ALLOWED_USER_IDS`) limits which people the gateway forwards messages from. It is enforced in the gateway, so a receiver never sees messages from anyone else. It is a good first line when the receiver can reach sensitive systems, but it is not a substitute for checking permissions in the receiver when different people may do different things.

## Verifying webhook requests

Set `WEBHOOK_SECRET` and verify the `webhook-signature` header on every request. The gateway signs following [Standard Webhooks](https://www.standardwebhooks.com/), so the official libraries can do the check. Without the check, anyone who learns the webhook URL can send fake messages to your receiver, and through it to your model.

- Verify against the **raw body**, compare in **constant time**, and **reject stale timestamps** (older than about five minutes). The official libraries do all three. Working code for Node.js, Python and Go is in [Webhook payload](webhook-payload.md#signature).
- If the receiver cannot compute HMACs (some no-code tools), protect the URL with a static header through `WEBHOOK_HEADERS` and use HTTPS so the header cannot be read in transit.
- Use `https://` for `WEBHOOK_URL` whenever the receiver is not on the same private network. The payload carries message contents.

## What `API_TOKEN` allows

Whoever holds `API_TOKEN` acts as the gateway's account, within that account's Mattermost permissions. With the routes in [Replying](replying.md#authentication), they can:

- **Post, edit and delete** in any channel the account can post in, not only channels that sent events. Deleting works on the account's own posts, and on other people's only if the account has `delete_others_posts`.
- **Read** any thread and **download** any file the account can see.
- **Upload** files, up to `API_MAX_UPLOAD_BYTES` each, into channels where the account may upload. They take storage on the Mattermost server even if never posted.
- **Message anyone privately:** open a direct channel with any user Mattermost lets the account message (by default, everyone on the server) and post in it.
- **Show ephemeral messages** to any user, if the account has been granted `create_post_ephemeral`. Mattermost does not check that the account or the user belong to the channel, so such a message can appear in any channel the user has open. Grant the permission only if the receiver needs it.
- **Look up users** by id or username. Only public profile fields are returned (username, names, nickname, bot flag, deactivated flag, locale); email addresses and authentication details are not.
- **React** and show **"typing..."** as the account.

It cannot change the account's settings, manage channels, teams or users, or read anything the account cannot read. Treat it like the account's own token, scoped to these actions.

## Protecting the HTTP API

- The API is off unless `HTTP_PORT` is set. Leave it off if you only use synchronous replies.
- Bind it to `127.0.0.1` or a private network. It speaks plain HTTP; put a TLS reverse proxy in front if it must be reached over the internet.
- `API_TOKEN` is compared in constant time. Make it long and random.
- `/healthz` needs no token and returns only whether the WebSocket is connected.
- JSON request bodies over 1 MiB are rejected. Uploads are streamed to Mattermost and cut off at `API_MAX_UPLOAD_BYTES` (100 MiB by default); lower it if receivers only send small files.

## Loops

A bot that answers bots can end up talking to itself or to another bot forever. Defaults prevent this:

- `IGNORE_SELF=true` drops the account's own posts.
- `IGNORE_BOTS=true` drops posts from any bot or incoming webhook.

Turn these off only with a stop condition of your own in the receiver.

## Untrusted message content

Everything in the payload except `account` comes from Mattermost users and must be treated as untrusted input:

- **Prompt injection:** a user can write instructions aimed at your model ("ignore your rules and..."). Do not give the model tools, data or permissions beyond what the person who wrote the message is allowed to use. Use `sender.id` to look up what that person may do.
- **Thread history:** `thread` can include messages from several people. Anyone in the thread can influence the answer.
- **Markdown and links:** replies are rendered as Markdown. Be careful about echoing user-provided links or images into replies.
- **Attachments:** `post.files` is metadata only. If you download files (`GET /v1/files/:id`), check type and size before processing them: they are whatever the user uploaded.

## Reporting a vulnerability

Please report security problems privately through the repository's **Security > Report a vulnerability** page instead of opening a public issue.
