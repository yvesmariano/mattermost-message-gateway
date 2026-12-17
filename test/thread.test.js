import { test } from "node:test";
import assert from "node:assert/strict";
import { createThreadFormatter, keepRootAndLatest } from "../src/thread.js";

test("keepRootAndLatest never drops the root", () => {
  const posts = ["root", "a", "b", "c"];
  assert.deepEqual(keepRootAndLatest(posts, 10), posts);
  assert.deepEqual(keepRootAndLatest(posts, 4), posts);
  assert.deepEqual(keepRootAndLatest(posts, 2), ["root", "c"]);
  assert.deepEqual(keepRootAndLatest(posts, 1), ["root"]);
});

test("looks each username up once and falls back to the id", async () => {
  const lookups = [];
  const client = {
    async getUser(id) {
      lookups.push(id);
      if (id === "gone") throw new Error("not found");
      return { username: "maria" };
    },
  };
  const format = createThreadFormatter({ client, me: { id: "bot", username: "assistant" } });
  const post = (userId) => ({ id: "p", user_id: userId, create_at: 1 });

  const out = await format([post("u1"), post("bot"), post("u1"), post("gone")]);
  assert.deepEqual(
    out.map((p) => [p.username, p.is_self]),
    [["maria", false], ["assistant", true], ["maria", false], ["gone", false]],
  );
  assert.deepEqual(lookups, ["u1", "gone"]);
});
