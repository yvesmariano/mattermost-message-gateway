// FOLLOW_THREADS and ALLOWED_USERS against the real gateway and echo receiver.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startFakeMattermost, startGateway, startProcess, freePort, waitFor, sleep, USERS } from "./helpers.js";

// Obviously fake 32 bytes, in the Standard Webhooks secret format.
const SECRET = "whsec_" + Buffer.from("fake-e2e-webhook-secret-32-bytes").toString("base64");
let mm, echo, gw, webhookUrl;

const repliesTo = (rootId) => mm.postsIn(rootId).map((p) => p.message);

// Sends a mention in its own thread and waits for its answer. Everything sent
// before it has been handled by then.
async function settle() {
  const marker = mm.userPost({ message: "@assistant marker" });
  await waitFor(() => mm.postsIn(marker.id).length, { message: "the marker reply" });
}

before(async () => {
  mm = await startFakeMattermost();
  const port = await freePort();
  webhookUrl = `http://127.0.0.1:${port}/webhook`;
  echo = startProcess("examples/echo-receiver.js", { PORT: String(port), WEBHOOK_SECRET: SECRET }, "Echo receiver at");
  await echo.ready();
  gw = await startGateway(mm, { WEBHOOK_URL: webhookUrl, WEBHOOK_SECRET: SECRET, ALLOWED_USERS: "@Maria" });
});

after(async () => {
  await gw?.stop();
  await echo?.stop();
  await mm?.close();
});

test("ALLOWED_USERS is resolved at startup", () => {
  assert.match(gw.output, /Only forwarding messages from 1 user\(s\): @maria/);
});

test("users outside ALLOWED_USERS are ignored", async () => {
  const fromJoao = mm.userPost({ message: "@assistant hi", user: USERS.joao });
  await settle();
  assert.deepEqual(repliesTo(fromJoao.id), []);
});

test("after a mention, the thread continues without one", async () => {
  const root = mm.userPost({ message: "@assistant first question" });
  await waitFor(() => repliesTo(root.id).length === 1, { message: "the first reply" });

  mm.userPost({ message: "a follow-up without mention", rootId: root.id });
  await waitFor(() => repliesTo(root.id).length === 2, { message: "the follow-up reply" });
  assert.deepEqual(repliesTo(root.id), ["@maria said: first question", "@maria said: a follow-up without mention"]);

  mm.userPost({ message: "joao chiming in", rootId: root.id, user: USERS.joao });
  await settle();
  assert.equal(repliesTo(root.id).length, 2, "joao is still not allowed inside the thread");
});

test("threads the account is not part of are left alone", async () => {
  const root = mm.userPost({ message: "people talking among themselves" });
  mm.userPost({ message: "still no bot here", rootId: root.id });
  await settle();
  assert.deepEqual(repliesTo(root.id), []);
});

test("a thread it answered before a restart is recognized from its history", async () => {
  mm.seedThread("oldthread0000000000000001", [
    { id: "oldthread0000000000000001", root_id: "", user_id: USERS.maria.id, message: "@assistant old question", create_at: 1 },
    { id: "oldreply00000000000000001", root_id: "oldthread0000000000000001", user_id: mm.me.id, message: "old answer", create_at: 2 },
  ]);
  mm.userPost({ message: "picking this up again", rootId: "oldthread0000000000000001" });
  await waitFor(() => repliesTo("oldthread0000000000000001").length, { message: "the reply in the old thread" });
  assert.deepEqual(repliesTo("oldthread0000000000000001"), ["@maria said: picking this up again"]);
});

test("an unknown username in ALLOWED_USERS stops the gateway at startup", async () => {
  const bad = startProcess(
    "src/index.js",
    { MATTERMOST_URL: mm.url, MATTERMOST_TOKEN: mm.token, WEBHOOK_URL: webhookUrl, ALLOWED_USERS: "maria,ghost" },
    "never printed",
  );
  const code = await Promise.race([bad.exited, sleep(5000).then(() => "still running")]);
  await bad.stop();
  assert.equal(code, 1);
  assert.match(bad.output, /ALLOWED_USERS: user not found: @ghost/);
});
