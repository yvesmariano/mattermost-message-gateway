# Documentation

Mattermost Message Gateway listens to a Mattermost server over WebSocket and delivers selected events, as signed JSON, to an HTTP webhook of your choice. Your service replies either in the webhook response or later through a small HTTP API.

## Guides

| Page | Read it when you want to... |
|---|---|
| [Getting started](getting-started.md) | Connect the gateway to a Mattermost server and see a reply in under ten minutes |
| [Architecture](architecture.md) | Understand the components, the event flow and the design decisions |
| [Configuration](configuration.md) | Look up every environment variable, with ready-made recipes |
| [Webhook payload](webhook-payload.md) | Build the receiving side: payload schema, headers, signatures, retries |
| [Replying](replying.md) | Send messages back: synchronous replies and the HTTP API reference |
| [Integration examples](integrations.md) | Copy a working receiver in Node.js, Python or n8n |
| [Deployment](deployment.md) | Run it in production: Docker, Compose, systemd, PaaS, health checks |
| [Security](security.md) | Handle tokens, verify signatures and protect the API |
| [Troubleshooting](troubleshooting.md) | Find out why a message got no reply, or why a reply was posted twice |
| [Development](development.md) | Change the code: module map, tests, conventions |
| [Agent skills](../skills/README.md) | Let an AI coding agent set up the gateway, use its API or write a receiver |

## At a glance

```mermaid
flowchart LR
    MM[Mattermost] -- WebSocket events --> GW[Gateway]
    GW -- signed JSON POST --> WH[Your webhook]
    WH -- "200 {text}" --> GW
    WH -. "later: POST /v1/posts" .-> GW
    GW -- REST /api/v4/posts --> MM
```

- **AI-agnostic:** the gateway has no model or provider code. The receiver decides what to answer.
- **Bot-agnostic:** any bot account or user token works. The mention name comes from the account itself.
- **Environment-only configuration:** every setting is an environment variable, validated at startup.
