# Getting started

This guide connects the gateway to a Mattermost server and uses the bundled echo receiver to answer mentions. You need Node.js 20 or newer and admin access to a Mattermost server (or someone who has it).

## 1. Create a bot account

1. In **System Console > Integrations > Bot Accounts**, turn on **Enable Bot Account Creation**.
2. In the main menu, open **Integrations > Bot Accounts > Add Bot Account**.
3. Choose a username (for example `assistant`), then create the account. The **Member** role is enough.
4. Copy the access token. Mattermost shows it only once.
   - If creating the token fails, turn on **System Console > Integrations > Integration Management > Enable Personal Access Tokens**.

A personal access token from a regular user works too. The gateway does not depend on the account being a bot.

## 2. Add the account to a team and channels

A new bot account belongs to no team, so nobody can mention it in a channel yet.

1. Add it to a team: **Main menu > Manage members** (or **System Console > User Management > Teams**).
2. In each channel it should listen to, run `/invite @assistant`.

Check the result with the token:

```bash
curl -s -H "Authorization: Bearer $MATTERMOST_TOKEN" https://chat.example.com/api/v4/users/me/teams
```

An empty list (`[]`) means the account is in no team yet.

## 3. Install and configure

```bash
git clone <repository-url> mattermost-message-gateway
cd mattermost-message-gateway
npm install
cp .env.example .env
```

Edit `.env`:

```bash
MATTERMOST_URL=https://chat.example.com
MATTERMOST_TOKEN=<the token from step 1>
WEBHOOK_URL=http://localhost:3000/webhook
WEBHOOK_SECRET=<any long random string, e.g. from `openssl rand -hex 24`>
```

## 4. Run the echo receiver and the gateway

Terminal 1, the receiver (it verifies the signature and echoes the text back):

```bash
WEBHOOK_SECRET=<same secret as in .env> npm run example:echo
```

Terminal 2, the gateway:

```bash
npm run dev
```

You should see:

```
INFO Logged in as @assistant (...); trigger=mention_or_direct; events=posted; webhook=http://localhost:3000
INFO Connecting to WebSocket wss://chat.example.com/api/v4/websocket
INFO WebSocket connected
```

## 5. Try it

In a channel the account belongs to, write:

```
@assistant hello
```

The gateway logs `Forwarding post ...`, the receiver logs the event, and a reply appears in the thread:

```
@yourname said: hello
```

Direct messages to the account work without a mention.

## Next steps

- Point `WEBHOOK_URL` at your own service. See [Integration examples](integrations.md).
- For slow or streamed replies, turn on the HTTP API. See [Replying](replying.md).
- Tune what gets forwarded. See [Configuration](configuration.md).
