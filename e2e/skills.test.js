// The scripts and the receiver template bundled with the agent skills in
// skills/, run against the real gateway and the fake Mattermost server.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, copyFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, startFakeMattermost, startGateway, startProcess, freePort, waitFor } from "./helpers.js";
import { loadConfig } from "../src/config.js";

const API_SCRIPT = join(ROOT, "skills/mattermost-gateway-api/scripts/gateway-api.mjs");
const CHECK_SCRIPT = join(ROOT, "skills/mattermost-gateway-setup/scripts/check-setup.mjs");
const SET_ENV_SCRIPT = join(ROOT, "skills/mattermost-gateway-setup/scripts/set-env.mjs");
const TEMPLATE = "skills/mattermost-gateway-receiver/assets/receiver.mjs";

// Obviously fake 32 bytes, in the Standard Webhooks secret format.
const SECRET = "whsec_" + Buffer.from("fake-e2e-webhook-secret-32-bytes").toString("base64");
const API_TOKEN = "e2e-skills-api-token";
const CHANNEL = "townsquare0000000000000001";

// Runs a script with only the given environment and returns its result, even
// when it exits with an error.
function run(script, args, { env = {}, input, cwd = ROOT } = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [script, ...args], { cwd, env: { PATH: process.env.PATH, ...env } }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, stdout, stderr }),
    );
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

function signedRequest(url, payload) {
  const body = JSON.stringify(payload);
  const id = payload.id;
  const ts = Math.floor(Date.now() / 1000).toString();
  const key = Buffer.from(SECRET.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` },
    body,
  });
}

describe("mattermost-gateway-api script", () => {
  let mm, gw, env, dir;

  before(async () => {
    mm = await startFakeMattermost();
    const [apiPort, hookPort] = [await freePort(), await freePort()];
    gw = await startGateway(mm, {
      // Nothing listens here; these tests only use the API.
      WEBHOOK_URL: `http://127.0.0.1:${hookPort}/webhook`,
      HTTP_PORT: String(apiPort),
      HTTP_HOST: "127.0.0.1",
      API_TOKEN,
    });
    env = { GATEWAY_URL: `http://127.0.0.1:${apiPort}`, API_TOKEN };
    dir = mkdtempSync(join(tmpdir(), "gateway-api-"));
  });

  after(async () => {
    await gw?.stop();
    await mm?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("health needs no token", async () => {
    const r = await run(API_SCRIPT, ["health"], { env: { GATEWAY_URL: env.GATEWAY_URL } });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { http_status: 200, status: "ok", websocket: true });
  });

  test("post, post from stdin, edit, react and unreact", async () => {
    const posted = await run(API_SCRIPT, ["post", "--channel", CHANNEL, "--message", "Deploy started"], { env });
    assert.equal(posted.code, 0, posted.stderr);
    const { id } = JSON.parse(posted.stdout);
    assert.ok(mm.state.posts.some((p) => p.id === id && p.message === "Deploy started"));

    const markdown = "Line with `code` and $HOME\n- item\n";
    const reply = await run(API_SCRIPT, ["post", "--channel", CHANNEL, "--root", id, "--message", "-"], { env, input: markdown });
    assert.equal(reply.code, 0, reply.stderr);
    const replyPost = mm.state.posts.find((p) => p.id === JSON.parse(reply.stdout).id);
    assert.deepEqual([replyPost.root_id, replyPost.message], [id, "Line with `code` and $HOME\n- item"]);

    const edited = await run(API_SCRIPT, ["edit", id, "--message", "Deploy finished"], { env });
    assert.equal(edited.code, 0, edited.stderr);
    assert.ok(mm.state.patches.some((p) => p.id === id && p.message === "Deploy finished"));

    assert.equal((await run(API_SCRIPT, ["react", id, ":white_check_mark:"], { env })).code, 0);
    assert.ok(mm.state.reactionsAdded.some((r) => r.post_id === id && r.emoji_name === "white_check_mark"));
    assert.equal((await run(API_SCRIPT, ["unreact", id, "+1"], { env })).code, 0);
    assert.ok(mm.state.reactionsRemoved.some((r) => r.post_id === id && r.emoji_name === "+1"));

    assert.equal((await run(API_SCRIPT, ["typing", "--channel", CHANNEL, "--parent", id], { env })).code, 0);
  });

  test("thread as JSON and as text", async () => {
    const root = mm.userPost({ message: "is the build green?" });
    mm.userPost({ message: "yes", user: { id: "joaoid0000000000000000000b" }, rootId: root.id });

    const json = await run(API_SCRIPT, ["thread", root.id], { env });
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).thread.map((p) => p.message), ["is the build green?", "yes"]);

    const text = await run(API_SCRIPT, ["thread", root.id, "--text"], { env });
    assert.match(text.stdout, /maria: is the build green\?\n.*joao: yes\n$/);
  });

  test("download saves the file and refuses to overwrite it", async () => {
    const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    mm.state.files.set("file00000000000000000000002", { name: "chart.png", mimeType: "image/png", data });

    const first = await run(API_SCRIPT, ["download", "file00000000000000000000002"], { env, cwd: dir });
    assert.equal(first.code, 0, first.stderr);
    const out = JSON.parse(first.stdout);
    assert.equal(out.path, join(dir, "chart.png"));
    assert.equal(out.complete, true);
    assert.deepEqual(readFileSync(out.path), data);

    const again = await run(API_SCRIPT, ["download", "file00000000000000000000002"], { env, cwd: dir });
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already exists/);
  });

  test("upload, post with the file, then delete the post", async () => {
    const path = join(dir, "notes.txt");
    writeFileSync(path, "release notes\n");

    const uploaded = await run(API_SCRIPT, ["upload", path, "--channel", CHANNEL, "--name", "release.txt"], { env });
    assert.equal(uploaded.code, 0, uploaded.stderr);
    const file = JSON.parse(uploaded.stdout);
    assert.equal(file.name, "release.txt");
    assert.equal(file.size, 14);
    assert.deepEqual(mm.state.uploads.at(-1).data, Buffer.from("release notes\n"));

    const posted = await run(API_SCRIPT, ["post", "--channel", CHANNEL, "--message", "notes", "--file-ids", file.id], { env });
    assert.equal(posted.code, 0, posted.stderr);
    const { id } = JSON.parse(posted.stdout);

    const deleted = await run(API_SCRIPT, ["delete", id], { env });
    assert.equal(deleted.code, 0, deleted.stderr);
    assert.ok(mm.state.deleted.some((d) => d.id === id));
  });

  test("user, dm and ephemeral", async () => {
    const user = await run(API_SCRIPT, ["user", "@maria"], { env });
    assert.equal(user.code, 0, user.stderr);
    const maria = JSON.parse(user.stdout);
    assert.equal(maria.username, "maria");
    assert.equal("email" in maria, false);

    const dm = await run(API_SCRIPT, ["dm", "@maria"], { env });
    assert.equal(dm.code, 0, dm.stderr);
    assert.equal(JSON.parse(dm.stdout).name, [mm.me.id, maria.id].sort().join("__"));

    const eph = await run(API_SCRIPT, ["ephemeral", "--channel", CHANNEL, "--user", maria.id, "--message", "only you"], { env });
    assert.equal(eph.code, 0, eph.stderr);
    assert.ok(mm.state.ephemeral.some((e) => e.user_id === maria.id && e.post.message === "only you"));

    const ghost = await run(API_SCRIPT, ["user", "@ghost"], { env });
    assert.equal(ghost.code, 1);
    assert.match(ghost.stderr, /404/);
  });

  test("errors exit 1 and never print the token", async () => {
    const wrong = await run(API_SCRIPT, ["post", "--channel", CHANNEL, "--message", "x"], {
      env: { ...env, API_TOKEN: "wrong-token-value" },
    });
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /401/);
    assert.ok(!(wrong.stdout + wrong.stderr).includes("wrong-token-value"));

    const missing = await run(API_SCRIPT, ["post", "--channel", CHANNEL], { env });
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /--message/);
  });
});

describe("mattermost-gateway-receiver template", () => {
  test("synchronous: answers in the webhook response", async () => {
    const mm = await startFakeMattermost();
    const port = await freePort();
    const receiver = startProcess(TEMPLATE, { PORT: String(port), WEBHOOK_SECRET: SECRET }, "Receiver (sync) at");
    await receiver.ready();
    const gw = await startGateway(mm, { WEBHOOK_URL: `http://127.0.0.1:${port}/webhook`, WEBHOOK_SECRET: SECRET });
    try {
      const post = mm.userPost({ message: "@assistant ping" });
      const [reply] = await waitFor(() => mm.postsIn(post.id).length && mm.postsIn(post.id), { message: "the reply" });
      assert.equal(reply.message, "@maria you said: ping");

      // A retried delivery gets the same answer, and a bad signature is refused.
      const url = `http://127.0.0.1:${port}/webhook`;
      const payload = { id: randomUUID(), event: "posted", post: { id: "p", text: "hi" }, sender: { username: "joao" }, reply: {} };
      const [a, b] = await Promise.all([signedRequest(url, payload), signedRequest(url, payload)]);
      assert.deepEqual([await a.json(), await b.json()], [{ text: "@joao you said: hi" }, { text: "@joao you said: hi" }]);
      const forged = await fetch(url, { method: "POST", headers: { "webhook-id": "x", "webhook-timestamp": "1", "webhook-signature": "v1,AAAA" }, body: "{}" });
      assert.equal(forged.status, 401);
    } finally {
      await gw.stop();
      await receiver.stop();
      await mm.close();
    }
  });

  test("asynchronous: 202, reply through the API, 👀 removed", async () => {
    const mm = await startFakeMattermost();
    const [port, apiPort] = [await freePort(), await freePort()];
    const receiver = startProcess(
      TEMPLATE,
      {
        PORT: String(port),
        WEBHOOK_SECRET: SECRET,
        REPLY_MODE: "async",
        GATEWAY_URL: `http://127.0.0.1:${apiPort}`,
        API_TOKEN,
        ACK_REACTION: "eyes",
      },
      "Receiver (async) at",
    );
    await receiver.ready();
    const gw = await startGateway(mm, {
      WEBHOOK_URL: `http://127.0.0.1:${port}/webhook`,
      WEBHOOK_SECRET: SECRET,
      HTTP_PORT: String(apiPort),
      HTTP_HOST: "127.0.0.1",
      API_TOKEN,
      REPLY_FROM_RESPONSE: "false",
      TYPING_INDICATOR: "false",
      ACK_REACTION: "eyes",
    });
    try {
      const post = mm.userPost({ message: "@assistant later please" });
      await waitFor(() => mm.state.reactionsRemoved.find((r) => r.post_id === post.id), { message: "the 👀 to be removed" });
      assert.ok(mm.state.reactionsAdded.some((r) => r.post_id === post.id && r.emoji_name === "eyes"));
      const [reply] = mm.postsIn(post.id);
      const final = mm.state.patches.filter((p) => p.id === reply.id).at(-1)?.message ?? reply.message;
      assert.equal(final, "@maria you said: later please");
    } finally {
      await gw.stop();
      await receiver.stop();
      await mm.close();
    }
  });
});

describe("mattermost-gateway-setup scripts", () => {
  let dir;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "gateway-setup-"));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("set-env fills .env from .env.example and generates secrets without printing them", async () => {
    const file = join(dir, ".env");
    copyFileSync(join(ROOT, ".env.example"), file);

    const set = await run(SET_ENV_SCRIPT, [file, "TRIGGER=direct", "MATTERMOST_TOKEN=fake-token", "--generate", "WEBHOOK_SECRET", "--generate", "API_TOKEN"]);
    assert.equal(set.code, 0, set.stderr);
    assert.match(set.stdout, /TRIGGER, MATTERMOST_TOKEN, WEBHOOK_SECRET, API_TOKEN/);

    const text = readFileSync(file, "utf8");
    const value = (name) => text.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1];
    assert.equal(value("TRIGGER"), "direct", "the commented-out line was replaced in place");
    assert.equal(text.match(/TRIGGER=/g).length, 1);
    assert.match(value("API_TOKEN"), /^[0-9a-f]{64}$/);
    assert.ok(!set.stdout.includes(value("WEBHOOK_SECRET")) && !set.stdout.includes(value("API_TOKEN")));
    assert.equal(statSync(file).mode & 0o777, 0o600);

    const env = Object.fromEntries([...text.matchAll(/^([A-Z_]+)=(.*)$/gm)].map((m) => [m[1], m[2]]));
    assert.equal(loadConfig(env).webhookSecret, value("WEBHOOK_SECRET"), "the generated secret is accepted by the gateway");

    const again = await run(SET_ENV_SCRIPT, [file, "--generate", "WEBHOOK_SECRET"]);
    assert.equal(again.code, 1, "an existing secret is not replaced without --force");
  });

  test("check-setup validates, checks the token and hides secrets", async () => {
    const mm = await startFakeMattermost();
    try {
      const file = join(dir, "ok.env");
      writeFileSync(file, [
        `MATTERMOST_URL=${mm.url}`,
        `MATTERMOST_TOKEN=${mm.token}`,
        "WEBHOOK_URL=http://127.0.0.1:9/hook/with-a-secret-path",
        `WEBHOOK_SECRET=${SECRET}`,
        "ALLOWED_USERS=maria",
        "",
      ].join("\n"));
      const ok = await run(CHECK_SCRIPT, ["--repo", ROOT, "--env-file", file]);
      assert.equal(ok.code, 0, ok.stdout + ok.stderr);
      assert.match(ok.stdout, /Token works: logged in as @assistant/);
      assert.match(ok.stdout, /1 team\(s\): engineering/);
      assert.match(ok.stdout, /Every ALLOWED_USERS username exists/);
      for (const secret of [mm.token, SECRET, "with-a-secret-path"]) assert.ok(!ok.stdout.includes(secret), "no secret is printed");

      const bad = join(dir, "bad.env");
      writeFileSync(bad, `MATTERMOST_URL=${mm.url}\nMATTERMOST_TOKEN=revoked\nWEBHOOK_URL=http://127.0.0.1:9/\nALLOWED_USERS=nobody\n`);
      const rejected = await run(CHECK_SCRIPT, ["--repo", ROOT, "--env-file", bad]);
      assert.equal(rejected.code, 1);
      assert.match(rejected.stdout, /rejected the token/);

      const invalid = join(dir, "invalid.env");
      writeFileSync(invalid, "TRIGGER=always\n");
      const r = await run(CHECK_SCRIPT, ["--repo", ROOT, "--env-file", invalid, "--offline"]);
      assert.equal(r.code, 1);
      assert.match(r.stdout, /MATTERMOST_TOKEN is required/);
      assert.match(r.stdout, /TRIGGER must be one of/);
    } finally {
      await mm.close();
    }
  });
});
