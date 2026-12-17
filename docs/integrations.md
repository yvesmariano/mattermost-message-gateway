# Integration examples

The gateway does not care what is behind the webhook. These examples show the receiving side in a few common setups. Each one has a placeholder where your model, agent or business logic goes.

## Bundled examples

Two runnable receivers live in [`examples/`](../examples). Neither has dependencies.

| File | What it shows |
|---|---|
| [`echo-receiver.js`](../examples/echo-receiver.js) | Signature check and a synchronous reply |
| [`streaming-receiver.js`](../examples/streaming-receiver.js) | Signature check, deduplication, asynchronous reply, typing indicator and streaming through post edits |

The commands below use a fixed demo secret so they can be copied as they are. It is public: generate your own for anything else with `echo "whsec_$(openssl rand -base64 32)"`.

### Echo (synchronous)

```bash
# .env: WEBHOOK_URL=http://localhost:3000/webhook, WEBHOOK_SECRET=whsec_bG9jYWwtZGVtby1zZWNyZXQtZG8tbm90LXVzZS1pdCE=
WEBHOOK_SECRET=whsec_bG9jYWwtZGVtby1zZWNyZXQtZG8tbm90LXVzZS1pdCE= npm run example:echo
npm run dev
```

### Streaming (asynchronous)

```bash
# .env:
#   WEBHOOK_URL=http://localhost:3000/webhook
#   WEBHOOK_SECRET=whsec_bG9jYWwtZGVtby1zZWNyZXQtZG8tbm90LXVzZS1pdCE=
#   HTTP_PORT=8080
#   API_TOKEN=another-secret
#   TYPING_INDICATOR=false
#   ACK_REACTION=eyes
WEBHOOK_SECRET=whsec_bG9jYWwtZGVtby1zZWNyZXQtZG8tbm90LXVzZS1pdCE= API_TOKEN=another-secret ACK_REACTION=eyes GATEWAY_URL=http://localhost:8080 npm run example:stream
npm run dev
```

The receiver answers the webhook at once with `202`, then waits `REPLY_DELAY_MS` (default `5000`) while showing "typing..." before it starts replying. The delay is there only to make it visible that the reply is independent of the webhook call; set `REPLY_DELAY_MS=0` to remove it. With `ACK_REACTION` set on both sides, the gateway adds 👀 to the message on `202` and the receiver removes it when the reply is finished.

To plug in a model, replace `generateReply(event)` in `streaming-receiver.js`. It is an async generator: `yield` each piece of text as your model produces it. The rest of the file (posting, throttled edits, deduplication) stays as is.

## Python (FastAPI), synchronous

Signatures follow [Standard Webhooks](https://www.standardwebhooks.com/), so the official library does the check.

```python
# pip install fastapi uvicorn standardwebhooks
# WEBHOOK_SECRET=whsec_... uvicorn app:app --port 3000
import os

from fastapi import FastAPI, HTTPException, Request, Response
from standardwebhooks.webhooks import Webhook, WebhookVerificationError

wh = Webhook(os.environ["WEBHOOK_SECRET"])
app = FastAPI()


async def verified_event(request: Request) -> dict:
    # Checks the signature and the timestamp on the raw body, then parses the JSON.
    try:
        return wh.verify(await request.body(), dict(request.headers))
    except WebhookVerificationError:
        raise HTTPException(status_code=401)


def generate_reply(event: dict) -> str:
    # Replace with your model, agent or business logic.
    history = event.get("thread", [])
    return f"You said: {event['post']['text']} ({len(history)} posts in the thread)"


@app.post("/webhook")
async def webhook(request: Request):
    event = await verified_event(request)
    if event["event"] != "posted":
        return Response(status_code=204)
    return {"text": generate_reply(event)}
```

For replies inside a thread, the payload already carries the conversation in `thread` (`INCLUDE_THREAD=replies`, the default). Set `INCLUDE_THREAD=true` to get it for top-level posts too.

## Python, asynchronous

Return `202 Accepted` at once and reply from a background task:

```python
# pip install fastapi uvicorn httpx
import httpx
from fastapi import BackgroundTasks

GATEWAY_URL = os.environ.get("GATEWAY_URL", "http://localhost:8080")
API_TOKEN = os.environ["API_TOKEN"]


async def reply_later(event: dict) -> None:
    text = generate_reply(event)  # may take as long as it needs
    async with httpx.AsyncClient(base_url=GATEWAY_URL, headers={"Authorization": f"Bearer {API_TOKEN}"}) as gw:
        r = await gw.post("/v1/posts", json={**event["reply"], "message": text})
        r.raise_for_status()


@app.post("/webhook")
async def webhook(request: Request, tasks: BackgroundTasks):
    event = await verified_event(request)
    if event["event"] != "posted":
        return Response(status_code=204)
    tasks.add_task(reply_later, event)
    return Response(status_code=202)  # with ACK_REACTION set, the gateway reacts with it
```

`event["reply"]` already holds `channel_id` and `root_id`, so it can be spread straight into the request.

## Standard Webhooks receivers

Any receiver that implements [Standard Webhooks](https://www.standardwebhooks.com/) accepts the gateway's deliveries as they are. No adapter is needed.

1. Generate a secret: `echo "whsec_$(openssl rand -base64 32)"`.
2. Configure the same secret on the receiver as the sender's signing secret.
3. Route or filter on the event type: the payload's `type` field, equal to `event` (e.g. `posted`). Receivers that let filters read the body can use fields such as `/post/text` or `/sender/username`.

Such receivers usually accept with an empty `2xx` and no reply text, so replies are asynchronous: the code behind the receiver posts them through the gateway's [HTTP API](replying.md#asynchronous-replies), with the payload's `reply` object as the destination. It needs `API_TOKEN` and must be able to reach `HTTP_PORT`.

```bash
WEBHOOK_URL=https://receiver.example.com/hooks/abc123
WEBHOOK_SECRET=whsec_...          # the same value as on the receiver
REPLY_FROM_RESPONSE=false
TYPING_INDICATOR=false
ACK_REACTION=eyes                 # marks the message when the receiver accepts it
ACK_MODE=no_reply                 # for receivers that accept with an empty 200, not 202
HTTP_PORT=8080
API_TOKEN=...
```

Retries carry the same `webhook-id` with a new timestamp and signature, so a receiver that deduplicates on it does not process a delivery twice.

## n8n

1. Add a **Webhook** node:
   - HTTP Method: `POST`
   - Authentication: **Header Auth**, with a credential whose name is `X-Api-Key` and whose value is a random string
   - Respond: **Using 'Respond to Webhook' Node**
2. Build the workflow. The payload is under `{{ $json.body }}`, for example `{{ $json.body.post.text }}` and `{{ $json.body.sender.username }}`.
3. End with a **Respond to Webhook** node:
   - Respond With: **JSON**
   - Response Body: `{ "text": "{{ $json.answer }}" }` (use the field your workflow produced)
4. Activate the workflow and copy its **Production URL**.

Gateway settings:

```bash
WEBHOOK_URL=https://n8n.example.com/webhook/mattermost
WEBHOOK_HEADERS={"X-Api-Key":"<the same random string>"}
```

For workflows that run longer than `WEBHOOK_TIMEOUT_MS`, respond with an empty `202` first (set the response code in **Respond to Webhook**) and add an **HTTP Request** node at the end that calls `POST /v1/posts` on the gateway (see [Replying](replying.md#asynchronous-replies)).

## Serverless functions

Platforms such as AWS Lambda, Cloud Run, Vercel or Cloudflare Workers work well as receivers: the gateway holds the WebSocket and the function only handles short HTTP requests. Keep these in mind:

- **Raw body:** verify the [signature](webhook-payload.md#signature) on the raw body. Some frameworks parse JSON before your code runs; look for the raw-body option.
- **Cold starts:** raise `WEBHOOK_TIMEOUT_MS` if the first request after a pause is slow, or deduplicate on `X-Gateway-Delivery` so retries are harmless.
- **Background work:** many platforms stop the function once it responds. For asynchronous replies, use the platform's background or queue mechanism instead of returning `202` and continuing in the same invocation.

## Choosing what to send to a model

The payload has more than a model needs. A typical prompt uses:

| Payload field | Use |
|---|---|
| `post.text` | The question, without the `@mention` |
| `sender.username` | Who is asking, to address them or to check permissions |
| `thread` | Conversation history: `is_self: true` posts are the assistant's turns |
| `channel.type`, `channel.display_name` | Context: a public channel or a private conversation |
| `post.files` | Whether the message has attachments worth downloading (with `GET /v1/files/:id`) |

Mattermost renders Markdown, so models can answer with lists, tables and code blocks.
