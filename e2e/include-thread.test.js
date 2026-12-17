// INCLUDE_THREAD default (replies): a mention inside an existing thread brings
// the whole conversation to the webhook. Uses an in-process receiver that
// records what it gets.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startFakeMattermost, startGateway, waitFor, USERS } from "./helpers.js";

let mm, gw, receiver;
const received = [];

before(async () => {
  mm = await startFakeMattermost();
  receiver = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    received.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(204).end();
  });
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
  gw = await startGateway(mm, { WEBHOOK_URL: `http://127.0.0.1:${receiver.address().port}/webhook` });
});

after(async () => {
  await gw?.stop();
  await new Promise((r) => receiver?.close(r));
  await mm?.close();
});

test("a mention in a thread already under way carries the whole thread", async () => {
  const root = mm.userPost({ message: "should we ship on friday?" });
  mm.userPost({ message: "only if the tests pass", rootId: root.id, user: USERS.joao });
  const mention = mm.userPost({ message: "@assistant what do you think?", rootId: root.id });

  await waitFor(() => received.find((p) => p.post?.id === mention.id), { message: "the delivery" });
  const payload = received.find((p) => p.post.id === mention.id);
  assert.equal(payload.reason, "mention");
  assert.deepEqual(
    payload.thread.map((t) => [t.username, t.message]),
    [
      ["maria", "should we ship on friday?"],
      ["joao", "only if the tests pass"],
      ["maria", "@assistant what do you think?"],
    ],
  );
});

test("a top-level mention has no thread to send", async () => {
  const post = mm.userPost({ message: "@assistant hello" });
  await waitFor(() => received.find((p) => p.post?.id === post.id), { message: "the delivery" });
  assert.equal(received.find((p) => p.post.id === post.id).thread, undefined);
});
