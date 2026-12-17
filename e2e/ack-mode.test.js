// ACK_MODE=no_reply: a receiver that accepts with an empty 200 (as some
// relays do) still gets the message marked with ACK_REACTION.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startFakeMattermost, startGateway, waitFor, sleep } from "./helpers.js";

let mm, gw, receiver;
const received = [];

before(async () => {
  mm = await startFakeMattermost();
  receiver = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    received.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200).end();
  });
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
  gw = await startGateway(mm, {
    WEBHOOK_URL: `http://127.0.0.1:${receiver.address().port}/webhook`,
    ACK_REACTION: "eyes",
    ACK_MODE: "no_reply",
  });
});

after(async () => {
  await gw?.stop();
  await new Promise((r) => receiver?.close(r));
  await mm?.close();
});

test("an empty 200 marks the message with the reaction and posts nothing", async () => {
  const post = mm.userPost({ message: "@assistant are you there?" });

  const added = await waitFor(() => mm.state.reactionsAdded.find((r) => r.post_id === post.id), {
    message: "the acknowledgement reaction",
  });
  assert.equal(added.emoji_name, "eyes");
  assert.equal(added.user_id, mm.me.id);
  assert.ok(received.some((p) => p.post?.id === post.id), "the receiver got the message");

  await sleep(200);
  assert.deepEqual(mm.postsIn(post.id), [], "no reply was posted");
});
