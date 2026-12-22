# Mattermost Message Gateway

[English](README.md) · **Português**

[![skills.sh](https://skills.sh/b/yvesmariano/mattermost-message-gateway)](https://skills.sh/yvesmariano/mattermost-message-gateway)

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
  "type": "posted",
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
    { "id": "p1...", "user_id": "u1...", "username": "maria", "message": "...", "create_at": 1765900000000, "is_self": false, "type": "", "file_ids": [], "files": [] }
  ]
}
```

| Campo | O que é |
|---|---|
| `id` | Id único da entrega. É o mesmo em todas as tentativas: use para não processar duas vezes. |
| `type` | Igual a `event`. Existe para receptores [Standard Webhooks](https://www.standardwebhooks.com/), que roteiam por `type`. |
| `account` | A conta do Mattermost que o gateway usa |
| `reason` | `mention`, `thread` (resposta sem menção numa thread que o bot segue), `direct` (DM sem menção) ou `message` (com `TRIGGER=all`) |
| `post.message` | Texto original |
| `post.text` | Texto sem a `@menção` da conta (com `STRIP_MENTION=true`) |
| `post.thread_id` | Id da raiz da thread (o próprio post, se ele for a raiz) |
| `channel.type` | `O` público, `P` privado, `D` direta, `G` grupo |
| `post.files` | Metadados dos anexos (id, nome, tipo, tamanho). O conteúdo não é enviado; baixe com `GET /v1/files/:id`. |
| `reply` | Onde responder, já com `REPLY_IN_THREAD` aplicado. Basta repassar para `POST /v1/posts`. |
| `thread` | Histórico da thread (últimos `THREAD_MAX_POSTS`). Por padrão vem quando o post é resposta numa thread existente; com `INCLUDE_THREAD=true`, em todo post. Cada entrada traz `file_ids` e `files` (anexos daquela mensagem). |

Outros eventos listados em `FORWARD_EVENTS` (ex.: `reaction_added`, `post_edited`) chegam como o Mattermost os envia, sem filtros:

```json
{ "version": 1, "id": "...", "event": "reaction_added", "type": "reaction_added", "timestamp": 0, "account": {}, "data": {}, "broadcast": {} }
```

### Cabeçalhos

| Cabeçalho | Valor |
|---|---|
| `X-Gateway-Event` | Nome do evento |
| `X-Gateway-Delivery` | Mesmo valor de `id` |
| `X-Gateway-Attempt` | `1`, `2`, ... |
| `webhook-id` | Mesmo valor de `id` |
| `webhook-timestamp` | Segundos desde 1970, no momento do envio |
| `webhook-signature` | `v1,<base64>`, só com `WEBHOOK_SECRET` |

Mais os de `WEBHOOK_HEADERS`, por exemplo um `Authorization` exigido pelo seu serviço.

### Conferir a assinatura

A assinatura segue o padrão [Standard Webhooks](https://www.standardwebhooks.com/). Receptores que já o suportam conferem sozinhos, e as bibliotecas oficiais `standardwebhooks` fazem a conferência numa linha.

O `WEBHOOK_SECRET` precisa ser `whsec_` seguido de 24 a 64 bytes aleatórios em base64. O gateway não sobe com outro formato. Para gerar:

```bash
echo "whsec_$(openssl rand -base64 32)"
```

A chave do HMAC é o base64 depois de `whsec_`, decodificado. A assinatura é `v1,` seguido de `base64(HMAC-SHA256(chave, "<webhook-id>.<webhook-timestamp>.<corpo cru>"))`. Calcule sobre o corpo **exatamente como chegou**, antes de fazer o parse do JSON, e recuse timestamps muito antigos para evitar replay.

Node.js, com a biblioteca oficial (`npm install standardwebhooks`):

```js
import { Webhook } from "standardwebhooks";

const payload = new Webhook(process.env.WEBHOOK_SECRET).verify(rawBody, headers); // lança erro se for inválida ou antiga
```

Python, sem dependências:

```python
import base64, hashlib, hmac, time

def valid(secret: str, headers, raw_body: bytes) -> bool:
    msg_id, ts = headers.get("webhook-id", ""), headers.get("webhook-timestamp", "")
    if not ts.isdigit() or abs(time.time() - int(ts)) > 300:
        return False
    key = base64.b64decode(secret.removeprefix("whsec_"))
    mac = hmac.new(key, f"{msg_id}.{ts}.".encode() + raw_body, hashlib.sha256)
    expected = "v1," + base64.b64encode(mac.digest()).decode()
    return any(hmac.compare_digest(e, expected) for e in headers.get("webhook-signature", "").split(" "))
```

Mais exemplos (Go, e Node.js sem dependências) em [docs/webhook-payload.md](docs/webhook-payload.md#signature).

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

Só `text` é obrigatório. A resposta vai para `reply.root_id`, a menos que você mande `root_id`. Corpo vazio, `202`, `204`, ou um JSON sem `text`: nada é publicado. O `202` avisa que a resposta virá depois pela API (e dispara o `ACK_REACTION`); o `204` diz que não há nada a responder. Com `ACK_MODE=no_reply`, o `ACK_REACTION` vale para qualquer `2xx` sem resposta, e com `ACK_MODE=delivered`, para toda entrega bem-sucedida.

### Assíncrona: pela API do gateway

Defina `HTTP_PORT` e `API_TOKEN`. Toda chamada leva `Authorization: Bearer <API_TOKEN>`.

| Método e rota | Corpo | Faz |
|---|---|---|
| `POST /v1/posts` | `channel_id`, `message`, `root_id`?, `props`?, `file_ids`? | Publica. Devolve `201` com o post criado (inclui `id`). |
| `GET /v1/posts/:id/thread` | — | Devolve a thread do post (raiz ou resposta): `thread_id`, `channel_id` e `thread`, no mesmo formato do payload. Se passar de `THREAD_MAX_POSTS`, vêm a raiz e as respostas mais recentes. |
| `GET /v1/files/:id` | — | Baixa um anexo (`id` vindo de `post.files` ou de `files` em qualquer entrada de `thread`). Devolve os bytes do arquivo com `Content-Type` e `Content-Disposition` do Mattermost. |
| `POST /v1/files?channel_id=…&filename=…` | bytes do arquivo (não multipart) | Envia um arquivo e devolve `201` com `id`, `name`, `extension`, `mime_type` e `size`. Use o `id` em `file_ids`. Limite: `API_MAX_UPLOAD_BYTES`. |
| `PATCH /v1/posts/:id` | `message`? e/ou `props`? | Edita um post. Serve para respostas em streaming. |
| `DELETE /v1/posts/:id` | — | Apaga um post (os da própria conta, por padrão). Devolve `204`. |
| `POST /v1/posts/ephemeral` | `user_id`, `channel_id`, `message`, `root_id`?, `props`? | Publica uma mensagem que só `user_id` vê. Exige a permissão `create_post_ephemeral`, que nenhum papel tem por padrão (`mmctl permissions add system_user create_post_ephemeral`); sem ela, `403`. |
| `POST /v1/posts/:id/reactions` | `emoji_name` | Reage ao post (ex.: tirar o 👀 e pôr ✅) |
| `DELETE /v1/posts/:id/reactions/:emoji_name` | — | Remove a reação da conta |
| `POST /v1/typing` | `channel_id`, `parent_id`? | Mostra "digitando..." por alguns segundos |
| `POST /v1/channels/direct` | `user_id` | Abre (ou devolve, se já existir) o canal direto entre a conta e o usuário. Devolve `200` com o canal; publique nele com `POST /v1/posts`. |
| `GET /v1/users/:id` | — | Dados públicos do usuário: `id`, `username`, `first_name`, `last_name`, `nickname`, `display_name`, `is_bot`, `deactivated`, `locale`. O e-mail nunca é repassado. |
| `GET /v1/users/username/:username` | — | O mesmo, pelo nome de usuário (com ou sem `@`) |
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
| `WEBHOOK_SECRET` | — | Assina cada entrega no padrão Standard Webhooks. Formato `whsec_…`: `echo "whsec_$(openssl rand -base64 32)"` |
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
| `THREAD_MAX_POSTS` | `50` | Quantos posts da thread, no máximo (no payload e em `GET /v1/posts/:id/thread`) |
| `REPLY_FROM_RESPONSE` | `true` | Publica o `text` devolvido pelo webhook |
| `REPLY_IN_THREAD` | `true` | Respostas na thread da mensagem (senão, no canal) |
| `TYPING_INDICATOR` | `true` | "digitando..." enquanto espera o webhook |
| `ERROR_REPLY` | — | Texto publicado quando a entrega falha de vez |
| `ACK_REACTION` | — | Emoji (ex.: `eyes`) que o gateway põe na mensagem quando o webhook responde `202` |
| `ACK_MODE` | `accepted` | Quando o `ACK_REACTION` é aplicado. `accepted`: só no `202`. `no_reply`: em qualquer `2xx` sem resposta publicada pelo gateway (`202`, `204`, `200` sem `text`), para receptores que aceitam com `200` vazio. `delivered`: em toda entrega bem-sucedida, mesmo com resposta. Nunca numa entrega que falhou. |
| `HTTP_PORT` | desligada | Liga a API HTTP nessa porta |
| `HTTP_HOST` | `0.0.0.0` | Interface da API |
| `API_TOKEN` | — | Obrigatória com `HTTP_PORT` |
| `API_MAX_UPLOAD_BYTES` | `104857600` (100 MiB) | Tamanho máximo de arquivo em `POST /v1/files`, em bytes |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` ou `error` |

Se alguma variável estiver inválida, o gateway não sobe e lista todos os problemas de uma vez.

## Rodar localmente

Requer Node.js 20 ou mais novo.

```bash
npm install
npm test

# terminal 1: receptor de eco, que responde repetindo a mensagem
WEBHOOK_SECRET=whsec_bG9jYWwtZGVtby1zZWNyZXQtZG8tbm90LXVzZS1pdCE= npm run example:echo

# terminal 2: o gateway, com WEBHOOK_URL=http://localhost:3000/webhook e o mesmo WEBHOOK_SECRET no .env
# (segredo de demonstração, público; gere o seu para qualquer outro uso)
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
- **Anexos:** o payload leva só os metadados. O conteúdo é baixado pela API do gateway (`GET /v1/files/:id`), que precisa de `HTTP_PORT` e `API_TOKEN`.

## Estrutura

```
src/
  index.js        inicia tudo
  config.js       lê e valida as variáveis de ambiente
  mattermost.js   cliente REST + WebSocket (reconecta sozinho)
  errors.js       erro com status HTTP do Mattermost
  emoji.js        valida nomes de emoji das reações
  thread.js       formato de `thread`, no payload e na API
  users.js        converte ALLOWED_USERS em ids ao iniciar; campos públicos de usuário na API
  gateway.js      filtra eventos, monta o payload, publica a resposta síncrona
  webhook.js      entrega: assinatura, timeout, novas tentativas
  http.js         API opcional: respostas assíncronas, arquivos, canais diretos, usuários
  log.js          logger
examples/
  echo-receiver.js   receptor de teste que confere a assinatura
skills/              skills para agentes de IA (instalação, API HTTP, receptor)
test/                testes sem acesso à internet
```

## Skills para agentes de IA

A pasta [`skills/`](skills/README.md) traz três skills para agentes como o Claude Code:

| Skill | Para quê |
|---|---|
| `mattermost-gateway-setup` | Instalar, configurar, publicar e diagnosticar o gateway. Inclui scripts que conferem a configuração sem mostrar segredos e geram segredos direto no `.env`. |
| `mattermost-gateway-api` | Publicar, responder, editar, ler threads, baixar anexos e reagir pela API HTTP, com um cliente de linha de comando. |
| `mattermost-gateway-receiver` | Escrever o serviço atrás do `WEBHOOK_URL`: assinatura, payload, resposta síncrona ou assíncrona, deduplicação. Inclui um modelo de receptor sem dependências. |

Para instalar com o CLI do [skills.sh](https://skills.sh/yvesmariano/mattermost-message-gateway):

```bash
npx skills add yvesmariano/mattermost-message-gateway                                   # escolhe as skills e o agente
npx skills add yvesmariano/mattermost-message-gateway --skill mattermost-gateway-api   # só uma
npx skills add yvesmariano/mattermost-message-gateway -g                               # para o seu usuário, em todos os projetos
```

Também dá para copiar ou criar um link da pasta da skill em `.claude/skills/` (no projeto) ou `~/.claude/skills/` (para o seu usuário).

## Licença

[MIT](LICENSE)
