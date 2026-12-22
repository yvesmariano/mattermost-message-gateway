#!/usr/bin/env node
// Sets variables in a .env file in place, keeping comments and order, and
// generates secrets without ever printing them. No dependencies; Node.js 20+.
//
//   node set-env.mjs <env-file> NAME=value [NAME=value ...]
//   node set-env.mjs <env-file> --generate WEBHOOK_SECRET --generate API_TOKEN
//   node set-env.mjs <env-file> --unset NAME
//
// A commented-out line such as "# TRIGGER=mention" is replaced in place, so
// .env stays laid out like .env.example. Unknown names are appended.
// --generate makes WEBHOOK_SECRET a Standard Webhooks secret (whsec_ + 32
// random bytes in base64) and any other name a 64-character hex token. It
// refuses to replace a value that is already set unless --force is given.
// Output lists the names changed, never their values.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    generate: { type: "string", multiple: true, default: [] },
    unset: { type: "string", multiple: true, default: [] },
    force: { type: "boolean", default: false },
  },
});

const [file, ...assignments] = positionals;
if (!file) {
  console.error("Usage: node set-env.mjs <env-file> [NAME=value ...] [--generate NAME] [--unset NAME] [--force]");
  process.exit(1);
}

const NAME = /^[A-Z_][A-Z0-9_]*$/;
const updates = new Map();
for (const a of assignments) {
  const i = a.indexOf("=");
  const name = i > 0 ? a.slice(0, i) : "";
  if (!NAME.test(name)) {
    console.error(`Not a NAME=value assignment: ${a.split("=")[0]}=...`);
    process.exit(1);
  }
  const value = a.slice(i + 1);
  if (/[\r\n]/.test(value)) {
    console.error(`${name}: values cannot contain line breaks`);
    process.exit(1);
  }
  updates.set(name, value);
}

let lines = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/) : [];
if (lines.length && lines.at(-1) === "") lines.pop();

const activeIndex = (name) => lines.findIndex((l) => new RegExp(`^\\s*(export\\s+)?${name}\\s*=`).test(l));
const commentedIndex = (name) => lines.findIndex((l) => new RegExp(`^\\s*#\\s*${name}\\s*=`).test(l));
const currentValue = (name) => {
  const i = activeIndex(name);
  return i === -1 ? "" : lines[i].replace(/^[^=]*=/, "").trim();
};

for (const name of values.generate) {
  if (!NAME.test(name)) {
    console.error(`Invalid variable name: ${name}`);
    process.exit(1);
  }
  if (currentValue(name) && !values.force) {
    console.error(`${name} already has a value; not replacing it (use --force to rotate it, then restart the gateway and update the receiver).`);
    process.exit(1);
  }
  const secret = name === "WEBHOOK_SECRET" ? `whsec_${randomBytes(32).toString("base64")}` : randomBytes(32).toString("hex");
  updates.set(name, secret);
}

const changed = [];
for (const [name, value] of updates) {
  const entry = `${name}=${value}`;
  let i = activeIndex(name);
  if (i === -1) i = commentedIndex(name);
  if (i === -1) lines.push(entry);
  else lines[i] = entry;
  changed.push(name);
}

for (const name of values.unset) {
  const i = activeIndex(name);
  if (i !== -1) {
    lines[i] = `# ${lines[i].replace(/=.*/, "=")}`;
    changed.push(`${name} (unset)`);
  }
}

writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
try {
  chmodSync(file, 0o600);
} catch {
  // Not fatal on filesystems without POSIX permissions.
}
console.log(changed.length ? `Updated ${file}: ${changed.join(", ")}` : `No changes to ${file}`);
