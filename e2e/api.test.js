// HTTP API routes beyond replying: delete, upload, ephemeral posts, direct
// channels and user lookup, against the real gateway and the fake Mattermost.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startFakeMattermost, startGateway, freePort, USERS } from "./helpers.js";

const API_TOKEN = "e2e-api-token";
const CHANNEL = "townsquare0000000000000001";
const MAX_UPLOAD = 1024;
let mm, gw, apiUrl;

const auth = { Authorization: `Bearer ${API_TOKEN}` };
const api = (path, init = {}) => fetch(apiUrl + path, { ...init, headers: { ...auth, ...init.headers } });
const postJson = (path, body) =>
  api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

before(async () => {
  mm = await startFakeMattermost();
  const [apiPort, hookPort] = [await freePort(), await freePort()];
  apiUrl = `http://127.0.0.1:${apiPort}`;
  gw = await startGateway(mm, {
    // Nothing listens here; these tests only use the API.
    WEBHOOK_URL: `http://127.0.0.1:${hookPort}/webhook`,
    HTTP_PORT: String(apiPort),
    HTTP_HOST: "127.0.0.1",
    API_TOKEN,
    API_MAX_UPLOAD_BYTES: String(MAX_UPLOAD),
  });
});

after(async () => {
  await gw?.stop();
  await mm?.close();
});

test("deletes a post it created", async () => {
  const created = await postJson("/v1/posts", { channel_id: CHANNEL, message: "temporary" });
  const { id } = await created.json();

  const res = await api(`/v1/posts/${id}`, { method: "DELETE" });
  assert.equal(res.status, 204);
  assert.deepEqual(mm.state.deleted.map((d) => d.id), [id]);

  const missing = await api("/v1/posts/nosuchpost000000000000001", { method: "DELETE" });
  assert.equal(missing.status, 404);
});

test("uploads a file byte for byte and attaches it to a post", async () => {
  const data = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x0a]);
  const res = await api(`/v1/files?channel_id=${CHANNEL}&filename=report.pdf`, { method: "POST", body: data });
  assert.equal(res.status, 201);
  const file = await res.json();
  assert.deepEqual(Object.keys(file), ["id", "name", "extension", "mime_type", "size"]);
  assert.equal(file.name, "report.pdf");
  assert.equal(file.size, data.length);

  const [stored] = mm.state.uploads;
  assert.equal(stored.channel_id, CHANNEL);
  assert.equal(stored.content_type, "application/octet-stream", "sent as a raw body, not multipart");
  assert.equal(stored.content_length, String(data.length));
  assert.deepEqual(stored.data, data);

  const posted = await postJson("/v1/posts", { channel_id: CHANNEL, message: "the report", file_ids: [file.id] });
  assert.equal(posted.status, 201);
  assert.deepEqual(mm.state.posts.at(-1).file_ids, [file.id]);

  const download = await api(`/v1/files/${file.id}`);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), data);
});

// With Content-Length the gateway refuses before calling Mattermost; a chunked
// body is cut off once it goes over the limit, so nothing is stored either way.
test("refuses uploads over API_MAX_UPLOAD_BYTES", async () => {
  const before = mm.state.uploads.length;
  const res = await api(`/v1/files?channel_id=${CHANNEL}&filename=big.bin`, {
    method: "POST",
    body: Buffer.alloc(MAX_UPLOAD + 1),
  });
  assert.equal(res.status, 413);

  async function* chunks() {
    for (let i = 0; i < 4; i++) yield Buffer.alloc(MAX_UPLOAD / 2);
  }
  const chunked = await api(`/v1/files?channel_id=${CHANNEL}&filename=big.bin`, { method: "POST", body: chunks(), duplex: "half" });
  assert.equal(chunked.status, 413);
  assert.equal(mm.state.uploads.length, before);
});

test("posts an ephemeral message for one user", async () => {
  const res = await postJson("/v1/posts/ephemeral", { user_id: USERS.maria.id, channel_id: CHANNEL, message: "only you see this" });
  assert.equal(res.status, 201);
  assert.ok((await res.json()).id);
  const [sent] = mm.state.ephemeral;
  assert.equal(sent.user_id, USERS.maria.id);
  assert.deepEqual(
    { channel_id: sent.post.channel_id, message: sent.post.message, root_id: sent.post.root_id },
    { channel_id: CHANNEL, message: "only you see this", root_id: "" },
  );
});

test("opens a direct channel between the account and a user, then posts in it", async () => {
  const res = await postJson("/v1/channels/direct", { user_id: USERS.joao.id });
  assert.equal(res.status, 200);
  const channel = await res.json();
  assert.equal(channel.type, "D");
  assert.equal(channel.name, [mm.me.id, USERS.joao.id].sort().join("__"), "the gateway added its own id");

  const posted = await postJson("/v1/posts", { channel_id: channel.id, message: "hello in private" });
  assert.equal(posted.status, 201);
});

test("looks up users by id and username without private fields", async () => {
  const byId = await api(`/v1/users/${USERS.maria.id}`);
  assert.equal(byId.status, 200);
  const maria = await byId.json();
  assert.equal(maria.username, "maria");
  assert.equal(maria.display_name, "Maria");
  assert.equal("email" in maria, false);

  const byName = await api("/v1/users/username/@joao");
  assert.equal(byName.status, 200);
  assert.equal((await byName.json()).id, USERS.joao.id);

  assert.equal((await api("/v1/users/username/ghost")).status, 404);
  assert.equal((await fetch(`${apiUrl}/v1/users/${USERS.maria.id}`)).status, 401);
});
