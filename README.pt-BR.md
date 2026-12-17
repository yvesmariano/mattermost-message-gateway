# Mattermost Message Gateway

[English](README.md) · **Português**

> A documentação completa, em inglês, está na pasta [`docs/`](docs/README.md).

Um gateway que fica conectado ao Mattermost pelo WebSocket, escolhe as mensagens que interessam e entrega cada uma, como JSON, a um webhook HTTP. O serviço que recebe o webhook decide o que fazer: chamar um modelo de IA, consultar um sistema, abrir um chamado. O gateway não sabe nada disso.

- **Agnóstico de IA:** não tem SDK de nenhum provedor. Qualquer coisa que receba um POST serve: uma API sua, n8n, Make, Zapier, uma função serverless, um agente.
- **Agnóstico de bot:** funciona com qualquer conta de bot ou usuário do Mattermost. O nome que dispara as menções vem da própria conta (`/users/me`), não do código.
- **Tudo por variável de ambiente:** nada de configuração no código.

## Fluxo

```
                     WebSocket (eventos)
 Mattermost ─────────────────────────────▶ Gateway ──POST JSON assinado──▶ WEBHOOK_URL
     ▲                                        │                                 │
     │            resposta síncrona           │◀──── 200 {"text": "..."} ───────┘
     └────────────── REST /posts ◀────────────┤
     ▲                                        │
     │            resposta assíncrona         │◀──── POST /v1/posts ─── seu serviço (depois)
     └────────────── REST /posts ◀────────────┘      (API opcional, HTTP_PORT)
```

1. O gateway recebe o evento `posted` pelo WebSocket.
2. Aplica os filtros: o próprio usuário, bots, mensagens de sistema, canais, times, usuários e o `TRIGGER`.
3. Monta o payload, assina com HMAC e faz o POST no `WEBHOOK_URL`, mostrando "digitando..." no Mattermost enquanto espera.
4. O serviço de destino pode responder de duas formas:
   - **Síncrona:** devolve `{"text": "..."}` no corpo da resposta e o gateway publica.
   - **Assíncrona:** responde `202 Accepted` na hora e publica depois pela API HTTP do gateway. Com `ACK_REACTION=eyes`, o gateway marca a mensagem com 👀 enquanto isso. É o melhor caminho para respostas de IA que demoram ou que saem aos poucos.

## Payload enviado ao webhook

`POST WEBHOOK_URL` com `Content-Type: application/json`.

Para mensagens (`event: "posted"`):

```json
{
  "version": 1,
  "id": "9b2c0e8e-6f0a-4c39-9a57-3f1f6c1d2b7a",
  "event": "posted",
  "timestamp": 1765900000000,
  "account": { "id": "abc...", "username": "assistente" },
  "reason": "mention",
  "post": {
    "id": "p1...",
    "root_id": "",
    "thread_id": "p1...",
    "channel_id": "c1...",
    "user_id": "u1...",
    "message": "@assistente qual o status do deploy?",
    "text": "qual o status do deploy?",
    "type": "",
    "create_at": 1765900000000,
    "props": {},
    "file_ids": [],
    "files": []
  },
  "channel": { "id": "c1...", "type": "O", "name": "geral", "display_name": "Geral", "team_id": "t1..." },
  "sender": { "id": "u1...", "username": "maria" },
  "reply": { "channel_id": "c1...", "root_id": "p1..." },
  "thread": [
    { "id": "p1...", "user_id": "u1...", "username": "maria", "message": "...", "create_at": 1765900000000, "is_self": false, "type": "" }
  ]
}
```

| Campo | O que é |
|---|---|
| `id` | Id único da entrega. É o mesmo em todas as tentativas: use para não processar duas vezes. |
| `account` | A conta do Mattermost que o gateway usa |
| `reason` | `mention`, `thread` (resposta sem menção numa thread que o bot segue), `direct` (DM sem menção) ou `message` (com `TRIGGER=all`) |
| `post.message` | Texto original |
| `post.text` | Texto sem a `@menção` da conta (com `STRIP_MENTION=true`) |
| `post.thread_id` | Id da raiz da thread (o próprio post, se ele for a raiz) |
| `channel.type` | `O` público, `P` privado, `D` direta, `G` grupo |
| `post.files` | Metadados dos anexos (id, nome, tipo, tamanho). O conteúdo não é enviado. |
| `reply` | Onde responder, já com `REPLY_IN_THREAD` aplicado. Basta repassar para `POST /v1/posts`. |
| `thread` | Histórico da thread (últimos `THREAD_MAX_POSTS`). Por padrão vem quando o post é resposta numa thread existente; com `INCLUDE_THREAD=true`, em todo post |

Outros eventos listados em `FORWARD_EVENTS` (ex.: `reaction_added`, `post_edited`) chegam como o Mattermost os envia, sem filtros:

```json
{ "version": 1, "id": "...", "event": "reaction_added", "timestamp": 0, "account": {}, "data": {}, "broadcast": {} }
```

### Cabeçalhos

| Cabeçalho | Valor |
|---|---|
| `X-Gateway-Event` | Nome do evento |
| `X-Gateway-Delivery` | Mesmo valor de `id` |
| `X-Gateway-Attempt` | `1`, `2`, ... |
| `X-Gateway-Timestamp` | Segundos desde 1970, no momento do envio |
| `X-Gateway-Signature` | `sha256=<hex>`, só com `WEBHOOK_SECRET` |

Mais os de `WEBHOOK_HEADERS`, por exemplo um `Authorization` exigido pelo seu serviço.

### Conferir a assinatura

A assinatura é `HMAC-SHA256(WEBHOOK_SECRET, "<X-Gateway-Timestamp>.<corpo cru>")` em hexadecimal, com o prefixo `sha256=`. Calcule sobre o corpo **exatamente como chegou**, antes de fazer o parse do JSON, e recuse timestamps muito antigos para evitar replay.

Node.js:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function valid(secret, timestamp, rawBody, signature) {
  const expected = "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const fresh = Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
  return fresh && signature?.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}
```

Python:

```python
import hmac, hashlib, time

def valid(secret: str, timestamp: str, raw_body: bytes, signature: str) -> bool:
    expected = "sha256=" + hmac.new(secret.encode(), f"{timestamp}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return abs(time.time() - int(timestamp)) < 300 and hmac.compare_digest(expected, signature or "")
```

### Entregas e novas tentativas

- **2xx:** entregue.
- **5xx, 408, 425, 429, erro de rede ou timeout:** tenta de novo até `WEBHOOK_MAX_RETRIES` vezes. A espera dobra a cada vez (`WEBHOOK_RETRY_DELAY_MS`, 2×, 4×...). No 429 vale o `Retry-After`, se vier.
- **Outros 4xx:** desiste na hora.

Se o seu serviço demorar mais que `WEBHOOK_TIMEOUT_MS`, o gateway tenta de novo, mesmo que o primeiro processamento ainda esteja em andamento. Por isso, deduplique pelo `X-Gateway-Delivery`, ou responda logo e publique depois pela API.

Quando todas as tentativas falham, o gateway registra o erro no log e publica `ERROR_REPLY` na thread, se essa variável estiver definida.

## Responder

### Síncrona: no corpo da resposta do webhook

```json
{ "text": "O deploy terminou às 14h.", "props": {}, "root_id": "opcional", "file_ids": [] }
```

Só `text` é obrigatório. A resposta vai para `reply.root_id`, a menos que você mande `root_id`. Corpo vazio, `202`, `204`, ou um JSON sem `text`: nada é publicado. O `202` avisa que a resposta virá depois pela API (e dispara o `ACK_REACTION`); o `204` diz que não há nada a responder.

### Assíncrona: pela API do gateway

Defina `HTTP_PORT` e `API_TOKEN`. Toda chamada leva `Authorization: Bearer <API_TOKEN>`.

| Método e rota | Corpo | Faz |
|---|---|---|
| `POST /v1/posts` | `channel_id`, `message`, `root_id`?, `props`?, `file_ids`? | Publica. Devolve `201` com o post criado (inclui `id`). |
| `PATCH /v1/posts/:id` | `message`? e/ou `props`? | Edita um post. Serve para respostas em streaming. |
| `POST /v1/posts/:id/reactions` | `emoji_name` | Reage ao post (ex.: tirar o 👀 e pôr ✅) |
| `DELETE /v1/posts/:id/reactions/:emoji_name` | — | Remove a reação da conta |
| `POST /v1/typing` | `channel_id`, `parent_id`? | Mostra "digitando..." por alguns segundos |
| `GET /healthz` | — | `200` com o WebSocket conectado, `503` sem. Não pede token. |

Erros 4xx do Mattermost (ex.: conta fora do canal) voltam com o mesmo código. Os demais voltam como `502`.

Exemplo de resposta em streaming:

```bash
# 1. publica a primeira parte, usando o "reply" do payload
curl -s -X POST http://gateway:8080/v1/posts \
  -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"channel_id":"c1...","root_id":"p1...","message":"Pensando..."}'
# => {"id":"x9...", ...}

# 2. vai atualizando o mesmo post conforme o texto chega
curl -s -X PATCH http://gateway:8080/v1/posts/x9... \
  -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"message":"O deploy terminou às 14h."}'
```

Com a resposta assíncrona, deixe o webhook responder rápido (`202`) e use `TYPING_INDICATOR=false` ou `POST /v1/typing` para controlar o "digitando...".

## Variáveis de ambiente

| Variável | Padrão | Descrição |
|---|---|---|
| `MATTERMOST_URL` | **obrigatória** | Ex.: `https://chat.suaempresa.com.br` |
| `MATTERMOST_TOKEN` | **obrigatória** | Token de conta de bot ou token pessoal |
| `WEBHOOK_URL` | **obrigatória** | Destino dos eventos |
| `WEBHOOK_SECRET` | — | Ativa a assinatura HMAC |
| `WEBHOOK_HEADERS` | — | Cabeçalhos extras em JSON: `{"Authorization":"Bearer xyz"}` |
| `WEBHOOK_TIMEOUT_MS` | `30000` | Tempo máximo de cada tentativa |
| `WEBHOOK_MAX_RETRIES` | `3` | Novas tentativas depois da primeira (`0` desliga) |
| `WEBHOOK_RETRY_DELAY_MS` | `1000` | Primeira espera; dobra a cada tentativa |
| `FORWARD_EVENTS` | `posted` | Eventos do WebSocket a encaminhar, separados por vírgula. `*` encaminha todos. |
| `TRIGGER` | `mention_or_direct` | Quais mensagens seguem: `mention`, `direct`, `mention_or_direct` ou `all` |
| `STRIP_MENTION` | `true` | Tira a `@menção` da conta em `post.text` |
| `IGNORE_SELF` | `true` | Ignora mensagens da própria conta |
| `IGNORE_BOTS` | `true` | Ignora mensagens de bots e de webhooks (evita loops) |
| `IGNORE_SYSTEM_MESSAGES` | `true` | Ignora entradas e saídas de canal e outras mensagens de sistema |
| `ALLOWED_TEAM_IDS` | todos | Só times listados. DMs e grupos não têm time e não passam por esse filtro. |
| `ALLOWED_CHANNEL_IDS` | todos | Só canais listados (vale também para DMs) |
| `ALLOWED_USERS` | todos | Só responde a estes usuários, pelo nome (`joao,maria`; `@` opcional). Conferidos ao iniciar: o gateway não sobe se algum nome não existir. |
| `ALLOWED_USER_IDS` | todos | O mesmo, por id. Soma com `ALLOWED_USERS`. |
| `IGNORED_USER_IDS` | — | Usuários cujas mensagens nunca seguem |
| `FOLLOW_THREADS` | `true` | Depois de mencionado numa thread (ou de postar nela), responde às mensagens seguintes da thread sem precisar de nova menção |
| `INCLUDE_THREAD` | `replies` | Envia o histórico da thread em `thread`. `replies`: só para posts dentro de uma thread existente (uma menção no meio da conversa leva a conversa toda). `true`: em todo post. `false`: nunca. |
| `THREAD_MAX_POSTS` | `50` | Quantos posts da thread, no máximo |
| `REPLY_FROM_RESPONSE` | `true` | Publica o `text` devolvido pelo webhook |
| `REPLY_IN_THREAD` | `true` | Respostas na thread da mensagem (senão, no canal) |
| `TYPING_INDICATOR` | `true` | "digitando..." enquanto espera o webhook |
| `ERROR_REPLY` | — | Texto publicado quando a entrega falha de vez |
| `ACK_REACTION` | — | Emoji (ex.: `eyes`) que o gateway põe na mensagem quando o webhook responde `202` |
| `HTTP_PORT` | desligada | Liga a API HTTP nessa porta |
| `HTTP_HOST` | `0.0.0.0` | Interface da API |
| `API_TOKEN` | — | Obrigatória com `HTTP_PORT` |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` ou `error` |

Se alguma variável estiver inválida, o gateway não sobe e lista todos os problemas de uma vez.

## Rodar localmente

Requer Node.js 20 ou mais novo.

```bash
npm install
npm test

# terminal 1: receptor de eco, que responde repetindo a mensagem
WEBHOOK_SECRET=change-me npm run example:echo

# terminal 2: o gateway, com WEBHOOK_URL=http://localhost:3000/webhook e WEBHOOK_SECRET=change-me no .env
cp .env.example .env
npm run dev
```

No Mattermost, escreva `@suaconta oi` num canal em que a conta está. O eco deve aparecer na thread.

### Conta no Mattermost

Qualquer conta serve. Para uma conta de bot:

1. **System Console > Integrations > Bot Accounts**: ative **Enable Bot Account Creation**.
2. **Integrations > Bot Accounts > Add Bot Account**: crie a conta e guarde o token, que só aparece uma vez.
3. Adicione a conta aos times e canais (`/invite @suaconta`).

## Deploy

É um processo que fica sempre ligado. Só abre porta se `HTTP_PORT` estiver definida.

```bash
docker build -t mattermost-gateway .
docker run -d --restart unless-stopped --env-file .env -p 8080:8080 --name mm-gateway mattermost-gateway
```

Em Railway, Fly.io, Render e parecidos, aponte para o `Dockerfile` e cadastre as variáveis no painel. Sem a API, escolha o tipo "worker". Com a API, escolha "web" e use `/healthz` como health check.

- **Uma instância por conta.** Duas instâncias com o mesmo token entregam cada evento duas vezes.
- **Mais de uma conta (vários bots):** rode uma instância por conta, cada uma com seu `MATTERMOST_TOKEN` e seu `WEBHOOK_URL`.
- **API exposta:** coloque-a atrás de HTTPS (proxy reverso) ou deixe-a só na rede interna, onde o seu serviço a alcança.

## Limitações conhecidas

- **Eventos perdidos:** o que chega enquanto o WebSocket está desconectado não é recuperado depois da reconexão.
- **Fila em memória:** as entregas que estão em andamento ou aguardando nova tentativa se perdem se o processo reiniciar. Também não há limite de concorrência.
- **Anexos:** vão só os metadados. Para baixar o conteúdo, o serviço de destino precisa de um token próprio do Mattermost (`GET /api/v4/files/{id}`).

## Estrutura

```
src/
  index.js        inicia tudo
  config.js       lê e valida as variáveis de ambiente
  mattermost.js   cliente REST + WebSocket (reconecta sozinho)
  errors.js       erro com status HTTP do Mattermost
  emoji.js        valida nomes de emoji das reações
  users.js        converte ALLOWED_USERS em ids ao iniciar
  gateway.js      filtra eventos, monta o payload, publica a resposta síncrona
  webhook.js      entrega: assinatura, timeout, novas tentativas
  http.js         API opcional para respostas assíncronas
  log.js          logger
examples/
  echo-receiver.js   receptor de teste que confere a assinatura
test/                testes sem acesso à internet
```

## Licença

[MIT](LICENSE)
