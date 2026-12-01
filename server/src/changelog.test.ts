/**
 * The server changelog GET /api/version carries: the newest entry is SERVER_VERSION, which
 * package.json repeats, and every entry has the shape the app reads.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SERVER_CHANGELOG, SERVER_VERSION } from "./changelog.js";

const PACKAGE_JSON = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");

test("the newest entry is the server's version, and package.json says the same", () => {
  assert.equal(SERVER_CHANGELOG[0]?.version, SERVER_VERSION);
  assert.equal(JSON.parse(readFileSync(PACKAGE_JSON, "utf8")).version, SERVER_VERSION);
});

test("every entry has a version, an ISO date and at least one note", () => {
  for (const entry of SERVER_CHANGELOG) {
    assert.match(entry.version, /^\d+\.\d+\.\d+$/);
    assert.match(entry.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(entry.notes.length > 0, entry.version);
    for (const note of entry.notes) assert.notEqual(note.trim(), "", entry.version);
  }
});
