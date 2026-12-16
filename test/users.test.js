import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveUsernames } from "../src/users.js";

function fakeClient(users) {
  return {
    asked: null,
    async getUsersByUsernames(names) {
      this.asked = names;
      return users.filter((u) => names.includes(u.username.toLowerCase()));
    },
  };
}

const users = [
  { id: "id-joao", username: "joao" },
  { id: "id-maria", username: "Maria" },
];

test("turns usernames into ids, in order", async () => {
  const client = fakeClient(users);
  assert.deepEqual(await resolveUsernames(client, ["maria", "joao"]), ["id-maria", "id-joao"]);
  assert.deepEqual(client.asked, ["maria", "joao"]);
});

test("fails listing every unknown username", async () => {
  await assert.rejects(resolveUsernames(fakeClient(users), ["joao", "jaoo", "ana"]), /user not found: @jaoo, @ana/);
});

test("an empty list makes no request", async () => {
  const client = fakeClient(users);
  assert.deepEqual(await resolveUsernames(client, []), []);
  assert.equal(client.asked, null);
});
