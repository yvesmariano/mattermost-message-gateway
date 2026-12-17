# Integration examples

The gateway does not care what is behind the webhook. These examples show the receiving side in a few common setups. Each one has a placeholder where your model, agent or business logic goes.

## Bundled examples

Two runnable receivers live in [`examples/`](../examples). Neither has dependencies.

| File | What it shows |
|---|---|
| [`echo-receiver.js`](../examples/echo-receiver.js) | Signature check and a synchronous reply |
| [`streaming-receiver.js`](../examples/streaming-receiver.js) | Signature check, deduplication, asynchronous reply, typing indicator and streaming through post edits |

### Echo (synchronous)

```bash
# .env: WEBHOOK_URL=http://localhost:3000/webhook, WEBHOOK_SECRET=change-me
WEBHOOK_SECRET=change-me npm run example:echo
npm run dev
```

### Streaming (asynchronous)

```bash
# .env:
#   WEBHOOK_URL=http://localhost:3000/webhook
#   WEBHOOK_SECRET=change-me
#   HTTP_PORT=8080
#   API_TOKEN=another-secret
#   TYPING_INDICATOR=false
#   ACK_REACTION=eyes
WEBHOOK_SECRET=change-me API_TOKEN=another-secret ACK_REACTION=eyes GATEWAY_URL=http://localhost:8080 npm run example:stream
npm run dev
```

The receiver answers the webhook at once with `202`, then waits `REPLY_DELAY_MS` (default `5000`) while showing "typing..." before it starts replying. The delay is there only to make it visible that the reply is independent of the webhook call; set `REPLY_DELAY_MS=0` to remove it. With `ACK_REACTION` set on both sides, the gateway adds 👀 to the message on `202` and the receiver removes it when the reply is finished.

To plug in a model, replace `generateReply(event)` in `streaming-receiver.js`. It is an async generator: `yield` each piece of text as your model produces it. The rest of the file (posting, throttled edits, deduplication) stays as is.

## Python (FastAPI), synchronous

```python
# pip install fastapi uvicorn
# WEBHOOK_SECRET=change-me uvicorn app:app --port 3000
import hashlib, hmac, json, os, time

from fastapi import FastAPI, HTTPException, Request, Response

SECRET = os.environ["WEBHOOK_SECRET"]
app = FastAPI()


def is_valid_signature(timestamp: str, raw_body: bytes, signature: str | None) -> bool:
    expected = "sha256=" + hmac.new(SECRET.encode(), timestamp.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    try:
        fresh = abs(time.time() - int(timestamp)) <= 300
    except ValueError:
        return False
    return fresh and hmac.compare_digest(expected, signature or "")


def generate_reply(event: dict) -> str:
    # Replace with your model, agent or business logic.
    history = event.get("thread", [])
    return f"You said: {event['post']['text']} ({len(history)} posts in the thread)"


@app.post("/webhook")
async def webhook(request: Request):
    raw = await request.body()
    if not is_valid_signature(
        request.headers.get("x-gateway-timestamp", ""), raw, request.headers.get("x-gateway-signature")
    ):
        raise HTTPException(status_code=401)

    event = json.loads(raw)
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
    raw = await request.body()
    # ... same signature check as above ...
    event = json.loads(raw)
    if event["event"] != "posted":
        return Response(status_code=204)
    tasks.add_task(reply_later, event)
    return Response(status_code=202)  # with ACK_REACTION set, the gateway reacts with it
```

`event["reply"]` already holds `channel_id` and `root_id`, so it can be spread straight into the request.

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

- **Raw body:** verify the signature on the raw body. Some frameworks parse JSON before your code runs; look for the raw-body option.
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
| `post.files` | Whether the message has attachments worth downloading |

Mattermost renders Markdown, so models can answer with lists, tables and code blocks.
