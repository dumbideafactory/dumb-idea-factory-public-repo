/**
 * Holds render.yaml, the Blueprint of the "Deploy to Render" button, to its rules: the plain
 * health check, the disk where DATA_DIR points, no automatic deploys, no value of anyone's,
 * and only settings the server reads. Every team that pressed the button runs this file, so a
 * mistake here reaches all of them. Run: node --test "tools/**\/*.test.mjs"
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUTTON = readFileSync(join(ROOT, "render.yaml"), "utf8");
const EXAMPLE = readFileSync(join(ROOT, "deploy", "render.example.yaml"), "utf8");

/** The entries under envVars: [name, kind, value], kind being value, sync or generateValue. */
const entries = [...BUTTON.matchAll(/^\s*- key: ([A-Z0-9_]+)\n\s*(value|sync|generateValue): (.*)$/gm)].map((m) => [m[1], m[2], m[3].trim()]);

test("every entry is one of the three kinds", () => {
  assert.ok(entries.length >= 4, `only ${entries.length} entries`);
  assert.equal((BUTTON.match(/^\s*- key: /gm) ?? []).length, entries.length);
});

test("only NODE_ENV and DATA_DIR have a value, and it is the example's", () => {
  const withValue = entries.filter(([, kind]) => kind === "value").map(([k, , v]) => `${k}=${v}`);
  assert.deepEqual(withValue, ["NODE_ENV=production", "DATA_DIR=/var/data"]);
});

test("Render makes the operator key, and nothing else", () => {
  const generated = entries.filter(([, kind]) => kind === "generateValue");
  assert.deepEqual(generated, [["TRACK_ADMIN_KEY", "generateValue", "true"]]);
});

test("the upload key is asked for, never made by Render (Traccar Client needs letters and digits)", () => {
  assert.deepEqual(entries.find(([k]) => k === "TRACK_INGEST_KEY"), ["TRACK_INGEST_KEY", "sync", "false"]);
});

test("every setting it names is one the example names, so one the server reads", () => {
  for (const [name] of entries) assert.match(EXAMPLE, new RegExp(`- key: ${name}\\n`), name);
});

test("the disk is where DATA_DIR points", () => {
  assert.equal(/^\s*mountPath: (\S+)$/m.exec(BUTTON)?.[1], "/var/data");
});

test("the health check is the plain one, never a tracker path", () => {
  assert.equal(/^\s*healthCheckPath: (\S+)$/m.exec(BUTTON)?.[1], "/api/health");
});

test("nothing deploys by itself: a merge here must never restart a team's server mid-run", () => {
  assert.match(BUTTON, /^\s*autoDeployTrigger: "off"$/m);
});

test("one service, from the server folder, on a plan that can have a disk", () => {
  assert.equal((BUTTON.match(/^\s*- type: /gm) ?? []).length, 1);
  assert.match(BUTTON, /^\s*rootDir: server$/m);
  assert.match(BUTTON, /^\s*plan: starter$/m);
});
