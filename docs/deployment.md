# Deployment

The gateway is a single long-running Node.js process. It needs outbound access to the Mattermost server and to the webhook. It opens a port only when `HTTP_PORT` is set.

## Rules that apply everywhere

- **Run exactly one instance per account.** Every instance with the same token receives every event, so two instances answer every message twice. Do not scale it horizontally; for more throughput, scale the receiver instead.
- **Several bots:** run one instance per account, each with its own `MATTERMOST_TOKEN` and, usually, its own `WEBHOOK_URL`.
- **Restart on failure.** The gateway exits when the configuration is invalid or the first `GET /users/me` fails. Once running, it reconnects the WebSocket by itself.
- **Logs** go to stdout (`debug`, `info`) and stderr (`warn`, `error`), one line per entry, prefixed with an ISO timestamp and the level.

## Docker

The image is based on `node:22-alpine`, installs only production dependencies and runs as the unprivileged `node` user.

```bash
docker build -t mattermost-gateway .
docker run -d --name mm-gateway --restart unless-stopped --env-file .env mattermost-gateway
```

With the HTTP API:

```bash
docker run -d --name mm-gateway --restart unless-stopped --env-file .env \
  -e HTTP_PORT=8080 -p 127.0.0.1:8080:8080 mattermost-gateway
```

`--env-file` takes values literally: write `WEBHOOK_HEADERS={"X-Api-Key":"abc"}` without surrounding quotes.

Inside a container, `localhost` is the container itself. A receiver running on the host is reachable at `host.docker.internal` (Docker Desktop) or at the host's IP on the Docker bridge, not at `localhost`.

## Docker Compose

Gateway and receiver on the same private network, with the API not published to the host:

```yaml
services:
  gateway:
    build: .
    restart: unless-stopped
    env_file: .env
    environment:
      WEBHOOK_URL: http://assistant:3000/webhook
      HTTP_PORT: "8080"
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/healthz"]
      interval: 30s
      timeout: 5s
      retries: 3

  assistant:
    build: ./assistant
    restart: unless-stopped
    environment:
      GATEWAY_URL: http://gateway:8080
      WEBHOOK_SECRET: ${WEBHOOK_SECRET}
      API_TOKEN: ${API_TOKEN}
```

The health check fails while the WebSocket is disconnected, so `docker ps` shows the gateway as unhealthy during a Mattermost outage.

## systemd

```ini
# /etc/systemd/system/mattermost-gateway.service
[Unit]
Description=Mattermost Message Gateway
After=network-online.target
Wants=network-online.target

[Service]
User=mmgateway
WorkingDirectory=/opt/mattermost-message-gateway
EnvironmentFile=/opt/mattermost-message-gateway/.env
ExecStart=/usr/bin/node src/index.js
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo useradd --system --no-create-home mmgateway
sudo chown mmgateway: /opt/mattermost-message-gateway/.env && sudo chmod 600 /opt/mattermost-message-gateway/.env
sudo systemctl daemon-reload
sudo systemctl enable --now mattermost-gateway
journalctl -u mattermost-gateway -f
```

`EnvironmentFile` strips surrounding quotes. Quote JSON values with single quotes: `WEBHOOK_HEADERS='{"X-Api-Key":"abc"}'`.

## Platforms (Railway, Fly.io, Render and similar)

1. Point the service at the repository; the platform builds the `Dockerfile`.
2. Set the environment variables in the platform's dashboard. Do not upload `.env`.
3. Choose the service type:
   - Without the API: a **worker** or **background** service, with no public port.
   - With the API: a **web** service, with `HTTP_PORT` set to the port the platform expects (often provided as `PORT`; set `HTTP_PORT` to the same value) and `/healthz` as the health check.
4. Set the instance count to **1** and turn off autoscaling.

Serverless platforms that stop idle processes (Cloudflare Workers, AWS Lambda, Vercel functions) cannot hold the WebSocket open, so they do not fit the gateway itself. They work fine as the receiver. See [Integration examples](integrations.md#serverless-functions).

## Exposing the HTTP API

The API can post as the account, so treat it like the Mattermost token:

- Keep it on a private network or bind it to `127.0.0.1` (`HTTP_HOST=127.0.0.1`) when the receiver runs on the same host.
- If it must cross the internet, put it behind a TLS-terminating reverse proxy. The gateway itself only speaks plain HTTP.

See [Security](security.md) for the full list.

## Health checks and monitoring

| Signal | Meaning |
|---|---|
| `GET /healthz` returns `200` | The WebSocket is connected |
| `GET /healthz` returns `503` | The WebSocket is down and the gateway is reconnecting |
| `WARN WebSocket closed (...)` log lines | A reconnect is in progress. Frequent ones point at a proxy or network problem. |
| `ERROR Delivery ... failed` log lines | The webhook could not be reached or rejected the event, after all retries |
| `WARN ...; retrying in ... ms` log lines | The webhook is slow or failing; deliveries are being retried |

Without the API there is no port to probe. Alert on the error log lines, or watch that the process stays up.

## Upgrades and token rotation

The gateway reads its configuration once, at startup. To change a variable or rotate a token, update it and restart the process. Events posted during the restart are not delivered (see [Architecture](architecture.md#known-limitations)), so restart during quiet hours when that matters.

To rotate the Mattermost token without downtime for the account: create the new token in **Integrations > Bot Accounts**, update the variable, restart the gateway, then revoke the old token.
