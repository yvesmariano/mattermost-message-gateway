// Starts the API on a free local port with a fake Mattermost client.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApiServer } from "../src/http.js";
import { createThreadFormatter } from "../src/thread.js";
import { MattermostError } from "../src/errors.js";
import { silentLogger as log } from "../src/log.js";

const client = {
  connected: true,
  calls: [],
  async createPost(p) {
    this.calls.push(["create", p]);
    if (p.channelId === "forbidden") throw new MattermostError("no permission", 403);
    if (p.channelId === "broken") throw new Error("Mattermost is down");
    return { id: "post1", channel_id: p.channelId, message: p.message };
  },
  async patchPost(id, p) {
    this.calls.push(["patch", id, p]);
    return { id, message: p.message };
  },
  async addReaction(postId, emojiName) {
    this.calls.push(["react", postId, emojiName]);
    return { post_id: postId, emoji_name: emojiName };
  },
  async removeReaction(postId, emojiName) {
    this.calls.push(["unreact", postId, emojiName]);
  },
  typing(channelId, parentId) {
    this.calls.push(["typing", channelId, parentId]);
  },
  async getThread(postId) {
    this.calls.push(["thread", postId]);
    if (postId === "missing") throw new MattermostError("no such post", 404);
    const post = (id, rootId, userId, createAt) => ({
      id,
      root_id: rootId,
      channel_id: "c1",
      user_id: userId,
      message: `message ${id}`,
      create_at: createAt,
      ...(id === "root1" && {
        file_ids: ["file1"],
        metadata: { files: [{ id: "file1", name: "image.png", extension: "png", mime_type: "image/png", size: 6 }] },
      }),
    });
    return [
      post("root1", "", "u1", 1),
      post("reply1", "root1", "bot", 2),
      post("reply2", "root1", "u1", 3),
      post("reply3", "root1", "u1", 4),
    ];
  },
  async getUser(userId) {
    if (userId === "missing") throw new MattermostError("no such user", 404);
    return {
      id: userId,
      username: "maria",
      email: "maria@example.com",
      auth_service: "",
      first_name: "Maria",
      last_name: "Silva",
      nickname: "",
      is_bot: false,
      delete_at: 0,
      locale: "pt-BR",
      roles: "system_user",
    };
  },
  async getUserByUsername(username) {
    this.calls.push(["username", username]);
    if (username !== "assistant") throw new MattermostError("no such user", 404);
    return { id: "bot", username: "assistant", email: "", nickname: "Helper", is_bot: true, delete_at: 0 };
  },
  async deletePost(postId) {
    this.calls.push(["delete", postId]);
    if (postId === "notmine") throw new MattermostError("no permission", 403);
  },
  async createEphemeralPost(p) {
    this.calls.push(["ephemeral", p]);
    if (p.channelId === "forbidden") throw new MattermostError("missing create_post_ephemeral", 403);
    return { id: "eph1", channel_id: p.channelId, message: p.message };
  },
  async createDirectChannel(userId) {
    this.calls.push(["direct", userId]);
    return { id: "dm1", type: "D", name: `bot__${userId}` };
  },
  async uploadFile({ channelId, filename, body, contentLength }) {
    const chunks = [];
    for await (const c of body) chunks.push(c);
    const data = Buffer.concat(chunks);
    this.calls.push(["upload", { channelId, filename, contentLength, data }]);
    if (channelId === "forbidden") throw new MattermostError("no upload_file permission", 403);
    return { id: "up1", user_id: "bot", post_id: "", name: filename, extension: "txt", mime_type: "text/plain", size: data.length, create_at: 1 };
  },
  async getFile(fileId) {
    this.calls.push(["file", fileId]);
    if (fileId === "missing") throw new MattermostError("no such file", 404);
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    return {
      body: new Response(bytes).body,
      contentType: "image/png",
      contentLength: String(bytes.length),
      contentDisposition: 'attachment;filename="image.png"',
    };
  },
};

const formatThread = createThreadFormatter({ client, me: { id: "bot", username: "assistant" } });

let server;
let base;

before(async () => {
  server = createApiServer({ client, apiToken: "secret", formatThread, threadMaxPosts: 3, maxUploadBytes: 16, log });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

const auth = { Authorization: "Bearer secret", "Content-Type": "application/json" };
const req = (path, init = {}) => fetch(base + path, init);
const json = (method, body, headers = auth) => ({ method, headers, body: JSON.stringify(body) });

test("healthz needs no token and reflects the WebSocket state", async () => {
  let res = await req("/healthz");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok", websocket: true });

  client.connected = false;
  res = await req("/healthz");
  assert.equal(res.status, 503);
  client.connected = true;
});

test("rejects a missing or wrong token", async () => {
  let res = await req("/v1/posts", json("POST", { channel_id: "c1", message: "hi" }, {}));
  assert.equal(res.status, 401);
  res = await req("/v1/posts", json("POST", { channel_id: "c1", message: "hi" }, { Authorization: "Bearer x" }));
  assert.equal(res.status, 401);
});

test("POST /v1/posts creates the post", async () => {
  client.calls = [];
  const res = await req("/v1/posts", json("POST", { channel_id: "c1", message: "hi", root_id: "r1", props: { a: 1 } }));
  assert.equal(res.status, 201);
  assert.equal((await res.json()).id, "post1");
  assert.deepEqual(client.calls, [
    ["create", { channelId: "c1", message: "hi", rootId: "r1", props: { a: 1 }, fileIds: undefined }],
  ]);
});

test("validates the body", async () => {
  let res = await req("/v1/posts", json("POST", { channel_id: "c1" }));
  assert.equal(res.status, 400);
  res = await req("/v1/posts", { method: "POST", headers: auth, body: "not json" });
  assert.equal(res.status, 400);
  res = await req("/v1/posts", json("POST", { channel_id: "c1", message: "hi", props: [] }));
  assert.equal(res.status, 400);
});

test("passes Mattermost 4xx through and returns 502 for other errors", async () => {
  let res = await req("/v1/posts", json("POST", { channel_id: "forbidden", message: "hi" }));
  assert.equal(res.status, 403);
  res = await req("/v1/posts", json("POST", { channel_id: "broken", message: "hi" }));
  assert.equal(res.status, 502);
});

test("PATCH /v1/posts/:id updates the message", async () => {
  client.calls = [];
  const res = await req("/v1/posts/abc123", json("PATCH", { message: "part 2" }));
  assert.equal(res.status, 200);
  assert.deepEqual(client.calls, [["patch", "abc123", { message: "part 2", props: undefined }]]);

  const empty = await req("/v1/posts/abc123", json("PATCH", {}));
  assert.equal(empty.status, 400);
});

test("POST /v1/typing shows typing", async () => {
  client.calls = [];
  const res = await req("/v1/typing", json("POST", { channel_id: "c1", parent_id: "r1" }));
  assert.equal(res.status, 204);
  assert.deepEqual(client.calls, [["typing", "c1", "r1"]]);
});

test("unknown route and method", async () => {
  assert.equal((await req("/nothing", { headers: auth })).status, 404);
  assert.equal((await req("/v1/posts", { headers: auth })).status, 405);
});

test("adds and removes reactions", async () => {
  client.calls = [];
  let res = await req("/v1/posts/abc123/reactions", json("POST", { emoji_name: ":eyes:" }));
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { post_id: "abc123", emoji_name: "eyes" });

  res = await req("/v1/posts/abc123/reactions/%2B1", { method: "DELETE", headers: auth });
  assert.equal(res.status, 204);
  assert.deepEqual(client.calls, [
    ["react", "abc123", "eyes"],
    ["unreact", "abc123", "+1"],
  ]);
});

test("rejects invalid emoji names", async () => {
  let res = await req("/v1/posts/abc123/reactions", json("POST", { emoji_name: "no spaces" }));
  assert.equal(res.status, 400);
  res = await req("/v1/posts/abc123/reactions", json("POST", {}));
  assert.equal(res.status, 400);
  res = await req("/v1/posts/abc123/reactions/%E0%A4%A", { method: "DELETE", headers: auth });
  assert.equal(res.status, 400);
});

test("GET /v1/posts/:id/thread returns the root and the latest replies", async () => {
  client.calls = [];
  const res = await req("/v1/posts/reply1/thread", { headers: auth });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.thread_id, "root1");
  assert.equal(body.channel_id, "c1");
  assert.deepEqual(body.thread.map((p) => p.id), ["root1", "reply2", "reply3"]);
  assert.deepEqual(body.thread[0], {
    id: "root1",
    user_id: "u1",
    username: "maria",
    message: "message root1",
    create_at: 1,
    is_self: false,
    type: "",
    file_ids: ["file1"],
    files: [{ id: "file1", name: "image.png", extension: "png", mime_type: "image/png", size: 6 }],
  });
  assert.deepEqual([body.thread[1].file_ids, body.thread[1].files], [[], []]);
  assert.deepEqual(client.calls, [["thread", "reply1"]]);
});

test("GET /v1/posts/:id/thread needs the token and passes 404 through", async () => {
  assert.equal((await req("/v1/posts/root1/thread")).status, 401);
  assert.equal((await req("/v1/posts/missing/thread", { headers: auth })).status, 404);
});

test("GET /v1/files/:id streams the file with its type and name", async () => {
  client.calls = [];
  const res = await req("/v1/files/file1", { headers: auth });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("content-length"), "6");
  assert.equal(res.headers.get("content-disposition"), 'attachment;filename="image.png"');
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
  assert.deepEqual(client.calls, [["file", "file1"]]);
});

test("GET /v1/files/:id needs the token and passes 404 through", async () => {
  assert.equal((await req("/v1/files/file1")).status, 401);
  const res = await req("/v1/files/missing", { headers: auth });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "no such file" });
  assert.equal((await req("/v1/files/file1", { method: "POST", headers: auth })).status, 405);
});

test("DELETE /v1/posts/:id deletes the post and passes 403 through", async () => {
  client.calls = [];
  const res = await req("/v1/posts/abc123", { method: "DELETE", headers: auth });
  assert.equal(res.status, 204);
  assert.deepEqual(client.calls, [["delete", "abc123"]]);

  assert.equal((await req("/v1/posts/notmine", { method: "DELETE", headers: auth })).status, 403);
  assert.equal((await req("/v1/posts/abc123", { method: "DELETE" })).status, 401);
});

test("POST /v1/posts/ephemeral posts to one user", async () => {
  client.calls = [];
  const res = await req("/v1/posts/ephemeral", json("POST", { user_id: "u1", channel_id: "c1", message: "only you", root_id: "r1" }));
  assert.equal(res.status, 201);
  assert.equal((await res.json()).id, "eph1");
  assert.deepEqual(client.calls, [
    ["ephemeral", { userId: "u1", channelId: "c1", message: "only you", rootId: "r1", props: undefined }],
  ]);

  assert.equal((await req("/v1/posts/ephemeral", json("POST", { channel_id: "c1", message: "x" }))).status, 400);
  assert.equal((await req("/v1/posts/ephemeral", json("POST", { user_id: "u1", channel_id: "c1" }))).status, 400);
  assert.equal(
    (await req("/v1/posts/ephemeral", json("POST", { user_id: "u1", channel_id: "forbidden", message: "x" }))).status,
    403,
  );
  assert.equal((await req("/v1/posts/ephemeral", { headers: auth })).status, 405);
});

test("POST /v1/channels/direct opens the direct channel with a user", async () => {
  client.calls = [];
  const res = await req("/v1/channels/direct", json("POST", { user_id: "u1" }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: "dm1", type: "D", name: "bot__u1" });
  assert.deepEqual(client.calls, [["direct", "u1"]]);

  assert.equal((await req("/v1/channels/direct", json("POST", {}))).status, 400);
  assert.equal((await req("/v1/channels/direct", json("POST", { user_id: "u1" }, {}))).status, 401);
});

test("GET /v1/users/:id returns only public fields", async () => {
  const res = await req("/v1/users/u1", { headers: auth });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    id: "u1",
    username: "maria",
    first_name: "Maria",
    last_name: "Silva",
    nickname: "",
    display_name: "Maria Silva",
    is_bot: false,
    deactivated: false,
    locale: "pt-BR",
  });
  assert.equal((await req("/v1/users/missing", { headers: auth })).status, 404);
  assert.equal((await req("/v1/users/u1")).status, 401);
});

test("GET /v1/users/username/:username normalizes the name", async () => {
  client.calls = [];
  const res = await req("/v1/users/username/%40Assistant", { headers: auth });
  assert.equal(res.status, 200);
  const user = await res.json();
  assert.equal(user.display_name, "Helper");
  assert.equal(user.is_bot, true);
  assert.equal("email" in user, false);
  assert.deepEqual(client.calls, [["username", "assistant"]]);

  assert.equal((await req("/v1/users/username/nobody", { headers: auth })).status, 404);
  assert.equal((await req("/v1/users/username/no%20spaces", { headers: auth })).status, 400);
  assert.equal((await req("/v1/users/username/%E0%A4%A", { headers: auth })).status, 400);
});

const upload = (query, body, headers = {}) =>
  req(`/v1/files${query}`, { method: "POST", headers: { Authorization: "Bearer secret", ...headers }, body, duplex: "half" });

test("POST /v1/files streams the body to Mattermost and returns the file info", async () => {
  client.calls = [];
  const res = await upload("?channel_id=c1&filename=notes.txt", "hello world");
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { id: "up1", name: "notes.txt", extension: "txt", mime_type: "text/plain", size: 11 });
  assert.deepEqual(client.calls, [
    ["upload", { channelId: "c1", filename: "notes.txt", contentLength: 11, data: Buffer.from("hello world") }],
  ]);
});

test("POST /v1/files accepts a chunked body", async () => {
  client.calls = [];
  async function* chunks() {
    yield Buffer.from("abc");
    yield Buffer.from("def");
  }
  const res = await upload("?channel_id=c1&filename=a.txt", chunks());
  assert.equal(res.status, 201);
  const [[, call]] = client.calls;
  assert.equal(call.contentLength, null);
  assert.deepEqual(call.data, Buffer.from("abcdef"));
});

test("POST /v1/files validates the request", async () => {
  assert.equal((await upload("?filename=a.txt", "x")).status, 400);
  assert.equal((await upload("?channel_id=c1", "x")).status, 400);
  assert.equal((await upload("?channel_id=c1&filename=a.txt", "")).status, 400);
  const multipart = await upload("?channel_id=c1&filename=a.txt", "x", { "Content-Type": "multipart/form-data; boundary=b" });
  assert.equal(multipart.status, 415);
  assert.equal((await req("/v1/files?channel_id=c1&filename=a.txt", { method: "POST", body: "x" })).status, 401);
  assert.equal((await upload("?channel_id=forbidden&filename=a.txt", "x")).status, 403);
});

test("POST /v1/files enforces the size limit with and without Content-Length", async () => {
  client.calls = [];
  const declared = await upload("?channel_id=c1&filename=big.bin", "x".repeat(17));
  assert.equal(declared.status, 413);
  assert.match((await declared.json()).error, /larger than 16 bytes/);

  async function* chunks() {
    yield Buffer.from("x".repeat(10));
    yield Buffer.from("x".repeat(10));
  }
  const streamed = await upload("?channel_id=c1&filename=big.bin", chunks());
  assert.equal(streamed.status, 413);
  assert.deepEqual(client.calls, []);
});
