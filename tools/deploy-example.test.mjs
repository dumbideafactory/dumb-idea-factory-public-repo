/**
 * Holds deploy/render.example.yaml to the server: every setting the server reads is named in
 * it, it names no setting the server does not read, it holds no value of anyone's, and its
 * health check is never a tracker path. Run: node --test "tools/**\/*.test.mjs"
 *
 * The settings are found in the server's code (server/src, tests and test helpers left out):
 * process.env.NAME, env.NAME, and a name in quotes handed to one of the small helpers that
 * read a setting by its name.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLE = join(ROOT, "deploy", "render.example.yaml");
const SERVER_SETTINGS = join(ROOT, "server", ".env.example");
/** Read by the operator's tools on their own computer, never by the server. */
const TOOLS_ONLY = new Set(["TRACK_BASE"]);

function serverSources(dir = join(ROOT, "server", "src")) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "testing") out.push(...serverSources(full));
    } else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Every setting the server reads, with a file where it is read. */
function serverSettings() {
  const found = new Map();
  const add = (name, file) => {
    if (!found.has(name)) found.set(name, relative(ROOT, file));
  };
  for (const file of serverSources()) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/\bprocess\.env\.([A-Z][A-Z0-9_]*)\b/g)) add(m[1], file);
    for (const m of text.matchAll(/\benv\??\.([A-Z][A-Z0-9_]*)\b/g)) add(m[1], file);
    // Helpers that take the setting's name: num("CB_..."), envNum("WEATHER_..."),
    // setting(env, "TRACK_..."), yes("TRACK_..."), choice("TRACK_...").
    for (const m of text.matchAll(/\b(?:num|envNum|setting|yes|choice)\(\s*(?:env,\s*)?"([A-Z][A-Z0-9_]*)"/g)) add(m[1], file);
    // The plan settings are read from one list (livePlan.ts, PLAN_SETTINGS).
    const list = /PLAN_SETTINGS\s*=\s*\[([^\]]*)\]/.exec(text);
    if (list) for (const m of list[1].matchAll(/"([A-Z][A-Z0-9_]*)"/g)) add(m[1], file);
  }
  return found;
}

const example = readFileSync(EXAMPLE, "utf8");
const settings = serverSettings();

test("the server's settings were found (the patterns still work)", () => {
  for (const name of ["API_ACCESS_KEY", "TRACK_ADMIN_KEY", "DATA_DIR", "NODE_ENV", "PORT", "TRACK_DEPART", "TRACK_SHOW_SPEED", "WEATHER_FORECAST_CACHE_CELLS", "CB_ROUTE_MILES"]) {
    assert.ok(settings.has(name), name);
  }
  assert.ok(settings.size > 100, `only ${settings.size} found`);
});

test("every setting the server reads is named in the example", () => {
  const missing = [...settings.entries()].filter(([name]) => !new RegExp(`\\b${name}\\b`).test(example)).map(([name, file]) => `${name} (${file})`);
  assert.deepEqual(missing, [], "add these to deploy/render.example.yaml, by name only");
});

test("the example names no setting the server does not read", () => {
  const named = new Set([...example.matchAll(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9]\b|\bPORT\b/g)].map((m) => m[0]));
  const unknown = [...named].filter((n) => !settings.has(n) && !TOOLS_ONLY.has(n));
  assert.deepEqual(unknown, []);
});

test("it holds no value of anyone's: only NODE_ENV and DATA_DIR have one, the rest are sync: false", () => {
  const entries = [...example.matchAll(/^\s*- key: ([A-Z0-9_]+)\n\s*(value|sync): (.*)$/gm)].map((m) => [m[1], m[2], m[3].trim()]);
  assert.ok(entries.length >= 20, `only ${entries.length} entries`);
  const withValue = entries.filter(([, kind]) => kind === "value");
  assert.deepEqual(withValue.map(([k, , v]) => `${k}=${v}`), ["NODE_ENV=production", "DATA_DIR=/var/data"]);
  for (const [key, kind, v] of entries) if (kind === "sync") assert.equal(v, "false", key);
  assert.equal((example.match(/^\s*- key: /gm) ?? []).length, entries.length, "every entry is one of the two kinds");
});

test("every entry it asks a deployer to fill (sync: false) is explained in server/.env.example", () => {
  const asked = [...example.matchAll(/^\s*- key: ([A-Z0-9_]+)\n\s*sync: false$/gm)].map((m) => m[1]);
  assert.ok(asked.length >= 15, `only ${asked.length} entries`);
  const template = readFileSync(SERVER_SETTINGS, "utf8");
  // Explained: the name is set there (NAME=...), or shown commented out (# NAME=...), below a comment.
  const missing = asked.filter((name) => !new RegExp(`^#?[ \\t]*${name}=`, "m").test(template));
  assert.deepEqual(missing, [], "add these to server/.env.example, each with a line or two on what it does");
});

test("the disk is where DATA_DIR points", () => {
  const mount = /^\s*mountPath: (\S+)$/m.exec(example)?.[1];
  assert.equal(mount, "/var/data");
  assert.match(example, /- key: DATA_DIR\n\s*value: \/var\/data\n/);
});

test("the health check is the plain one, never a tracker path", () => {
  const path = /^\s*healthCheckPath: (\S+)$/m.exec(example)?.[1];
  assert.equal(path, "/api/health");
});

test("its first line says it is an example to copy", () => {
  assert.match(example.split("\n")[0], /^# AN EXAMPLE TO COPY, NOT A BLUEPRINT THIS REPOSITORY APPLIES\.$/);
});
