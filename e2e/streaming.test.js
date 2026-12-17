// Asynchronous replies: the real gateway with its HTTP API and the streaming
// receiver, including the 👀 acknowledgement reaction and the reply delay.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startFakeMattermost, startGateway, startProcess, freePort, waitFor } from "./helpers.js";

// Obviously fake 32 bytes, in the Standard Webhooks secret format.
const SECRET = "whsec_" + Buffer.from("fake-e2e-webhook-secret-32-bytes").toString("base64");
const API_TOKEN = "e2e-api-token";
const REPLY_DELAY_MS = 1000;
let mm, receiver, gw, apiUrl;

before(async () => {
  mm = await startFakeMattermost();
  const [receiverPort, apiPort] = [await freePort(), await freePort()];
  apiUrl = `http://127.0.0.1:${apiPort}`;
  receiver = startProcess(
    "examples/streaming-receiver.js",
    {
      PORT: String(receiverPort),
      WEBHOOK_SECRET: SECRET,
      API_TOKEN,
      GATEWAY_URL: apiUrl,
      ACK_REACTION: "eyes",
      REPLY_DELAY_MS: String(REPLY_DELAY_MS),
    },
    "Streaming receiver at",
  );
  await receiver.ready();
  gw = await startGateway(mm, {
    WEBHOOK_URL: `http://127.0.0.1:${receiverPort}/webhook`,
    WEBHOOK_SECRET: SECRET,
    HTTP_PORT: String(apiPort),
    HTTP_HOST: "127.0.0.1",
    API_TOKEN,
    ACK_REACTION: "eyes",
    TYPING_INDICATOR: "false",
  });
});

after(async () => {
  await gw?.stop();
  await receiver?.stop();
  await mm?.close();
});

test("👀, typing, a delayed streamed reply, then the 👀 is removed", async () => {
  const post = mm.userPost({ message: "@assistant one two three" });

  const removed = await waitFor(() => mm.state.reactionsRemoved.find((r) => r.post_id === post.id), {
    timeout: 15000,
    message: "the 👀 to be removed",
  });

  const added = mm.state.reactionsAdded.find((r) => r.post_id === post.id);
  assert.deepEqual(
    { user_id: added.user_id, emoji_name: added.emoji_name },
    { user_id: mm.me.id, emoji_name: "eyes" },
    "the gateway reacted with 👀 as the account",
  );
  assert.equal(removed.emoji_name, "eyes");

  const [reply] = mm.postsIn(post.id);
  assert.ok(reply, "a reply was created in the thread");
  assert.ok(reply.at - post.at >= REPLY_DELAY_MS - 50, `reply waited the delay (${reply.at - post.at} ms)`);
  assert.ok(added.at < reply.at, "👀 came before the reply");
  assert.ok(reply.at < removed.at, "👀 was removed after the reply");
  assert.ok(mm.state.typing.some((t) => t.parent_id === post.id), "typing was shown through the API");

  const edits = mm.state.patches.filter((p) => p.id === reply.id);
  assert.ok(edits.length >= 1, "the reply was edited as text arrived");
  assert.equal(edits.at(-1).message, "You said: one two three");
});

test("the API reports health and requires the token", async () => {
  const health = await fetch(`${apiUrl}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok", websocket: true });

  const anonymous = await fetch(`${apiUrl}/v1/posts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channel_id: "x", message: "x" }),
  });
  assert.equal(anonymous.status, 401);
});

test("the API posts and edits on behalf of the account", async () => {
  const headers = { Authorization: `Bearer ${API_TOKEN}`, "Content-Type": "application/json" };
  const created = await fetch(`${apiUrl}/v1/posts`, {
    method: "POST",
    headers,
    body: JSON.stringify({ channel_id: "townsquare0000000000000001", message: "Deploy started" }),
  });
  assert.equal(created.status, 201);
  const { id } = await created.json();

  const edited = await fetch(`${apiUrl}/v1/posts/${id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ message: "Deploy finished" }),
  });
  assert.equal(edited.status, 200);
  assert.ok(mm.state.patches.some((p) => p.id === id && p.message === "Deploy finished"));
});

test("the API returns the thread of any of its posts", async () => {
  const root = mm.userPost({ message: "no mention here" });
  const reply = mm.userPost({ message: "still none", user: { id: "joaoid0000000000000000000b" }, rootId: root.id });

  const res = await fetch(`${apiUrl}/v1/posts/${reply.id}/thread`, {
    headers: { Authorization: `Bearer ${API_TOKEN}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.thread_id, root.id);
  assert.deepEqual(
    body.thread.map((p) => [p.username, p.message]),
    [["maria", "no mention here"], ["joao", "still none"]],
  );
});

test("the API downloads an attachment byte for byte", async () => {
  const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
  mm.state.files.set("file00000000000000000000001", { name: "image.png", mimeType: "image/png", data });
  const headers = { Authorization: `Bearer ${API_TOKEN}` };

  const res = await fetch(`${apiUrl}/v1/files/file00000000000000000000001`, { headers });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("content-disposition"), 'attachment;filename="image.png"');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), data);

  const missing = await fetch(`${apiUrl}/v1/files/nosuchfile0000000000000001`, { headers });
  assert.equal(missing.status, 404);
});
