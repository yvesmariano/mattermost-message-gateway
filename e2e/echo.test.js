// Synchronous replies: the real gateway with the echo receiver.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startFakeMattermost, startGateway, startProcess, freePort, waitFor, sleep, USERS } from "./helpers.js";

// Obviously fake 32 bytes, in the Standard Webhooks secret format.
const SECRET = "whsec_" + Buffer.from("fake-e2e-webhook-secret-32-bytes").toString("base64");
const OTHER_SECRET = "whsec_" + Buffer.from("a-different-fake-e2e-secret-here").toString("base64");
let mm, echo, gw;

before(async () => {
  mm = await startFakeMattermost();
  const port = await freePort();
  echo = startProcess("examples/echo-receiver.js", { PORT: String(port), WEBHOOK_SECRET: SECRET }, "Echo receiver at");
  await echo.ready();
  gw = await startGateway(mm, { WEBHOOK_URL: `http://127.0.0.1:${port}/webhook`, WEBHOOK_SECRET: SECRET });
});

after(async () => {
  await gw?.stop();
  await echo?.stop();
  await mm?.close();
});

test("a mention gets the echo reply in its thread, with typing shown", async () => {
  const post = mm.userPost({ message: "@assistant hello there" });
  const [reply] = await waitFor(() => mm.postsIn(post.id).length && mm.postsIn(post.id), { message: "the reply" });
  assert.equal(reply.message, "@maria said: hello there");
  assert.equal(reply.channel_id, post.channel_id);
  assert.ok(mm.state.typing.some((t) => t.parent_id === post.id), "typing was shown in the thread");
});

test("messages without a mention, and the gateway's own replies, are not answered", async () => {
  const before = mm.state.posts.length;
  mm.userPost({ message: "just chatting, no mention" });
  // A mention right after acts as a marker: once it is answered, the first
  // message has been processed too.
  const marker = mm.userPost({ message: "@assistant marker" });
  await waitFor(() => mm.postsIn(marker.id).length, { message: "the marker reply" });
  await sleep(200); // let the echoed bot post come back over the WebSocket
  assert.equal(mm.state.posts.length, before + 1);
});

test("a direct message is answered without a mention", async () => {
  const dm = mm.userPost({ message: "hi in private", channelType: "D", user: USERS.joao });
  const [reply] = await waitFor(() => mm.postsIn(dm.id).length && mm.postsIn(dm.id), { message: "the DM reply" });
  assert.equal(reply.message, "@joao said: hi in private");
});

test("a receiver that rejects the signature gets no reply, and ERROR_REPLY is posted", async () => {
  const mm2 = await startFakeMattermost();
  const port = await freePort();
  const strict = startProcess("examples/echo-receiver.js", { PORT: String(port), WEBHOOK_SECRET: OTHER_SECRET }, "Echo receiver at");
  await strict.ready();
  const gw2 = await startGateway(mm2, {
    WEBHOOK_URL: `http://127.0.0.1:${port}/webhook`,
    WEBHOOK_SECRET: SECRET,
    ERROR_REPLY: "Sorry, something went wrong.",
  });
  try {
    const post = mm2.userPost({ message: "@assistant are you there?" });
    const [reply] = await waitFor(() => mm2.postsIn(post.id).length && mm2.postsIn(post.id), { message: "ERROR_REPLY" });
    assert.equal(reply.message, "Sorry, something went wrong.");
    assert.match(gw2.output, /Webhook returned HTTP 401/);
  } finally {
    await gw2.stop();
    await strict.stop();
    await mm2.close();
  }
});
