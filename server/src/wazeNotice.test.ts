/**
 * The warning that goes with Waze reports reads the same wherever it appears: WAZE_NOTICE at
 * the head of the Waze code (providers/traffic.ts), which the start-up log prints when Waze is
 * switched on and configured (api.integration.test.ts checks that), and the comment that opens
 * the Waze block of server/.env.example.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WAZE_NOTICE } from "./providers/traffic.js";

const ENV_EXAMPLE = join(dirname(fileURLToPath(import.meta.url)), "..", ".env.example");

/** The comment that opens the Waze block of .env.example, as one line of text: the "# " lines
 *  after the block's "# --- Waze" heading, up to the first line that is not one. */
function wazeBlockHead(): string {
  const lines = readFileSync(ENV_EXAMPLE, "utf8").split(/\r?\n/);
  const heading = lines.findIndex((line) => line.startsWith("# --- Waze"));
  assert.ok(heading >= 0, ".env.example has no Waze block");
  const words: string[] = [];
  for (const line of lines.slice(heading + 1)) {
    if (!line.startsWith("# ")) break;
    words.push(line.slice(2).trim());
  }
  return words.join(" ");
}

test("the warning opens with the words the project settled on", () => {
  const required =
    "Waze reports come from a third-party reseller of Waze data, not from Waze. " +
    "They are not licensed or endorsed by Waze. " +
    "Switching them on uses your own account with that reseller, at your own risk, under its " +
    "terms and Waze's; you are responsible for following them. ";
  assert.ok(WAZE_NOTICE.startsWith(required), WAZE_NOTICE);
});

test("the warning then says what the server keeps on disk, how long it stays and how to delete it", () => {
  const rest = WAZE_NOTICE.slice(WAZE_NOTICE.indexOf("following them. ") + "following them. ".length);
  for (const part of [
    "DATA_DIR",
    "aircraft-heat.json",
    "route-stats.json",
    "route-trends.json",
    "until you delete them",
    "stop the server",
  ])
    assert.ok(rest.includes(part), part);
});

test(".env.example opens its Waze block with the same words, word for word", () => {
  assert.equal(wazeBlockHead(), WAZE_NOTICE);
});
