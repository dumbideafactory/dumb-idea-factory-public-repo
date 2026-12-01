/**
 * Which tracker the operator's tools talk to (track-admin.mjs, track-preflight.mjs and,
 * through it, track-watch.mjs). There is no built-in server: a tool that guessed one would
 * act on somebody else's tracker. In order, the server is
 *
 *   --base <url> or --local (this computer), else TRACK_BASE in the environment,
 *   else TRACK_BASE in server/.env.
 *
 * With none of them a tool stops with exit code 2 and NO_SERVER; with both --base and --local
 * it stops the same way with TWO_SERVERS. Before it acts it prints serverLine() on stderr, so
 * the operator sees the server, and why that one, every time.
 *
 * Plain Node, no dependencies.
 */
import { readFileSync } from "node:fs";

/** What --local stands for: the server as `npm run dev` (or `npm start`) runs it on this computer. */
export const LOCAL_BASE = "http://localhost:8787";

/** server/.env: where the tools also read TRACK_ADMIN_KEY. */
export const ENV_FILE = new URL("../../.env", import.meta.url);

/**
 * Something typed that a tool cannot act on: the tools print its message and end with exit
 * code 2. The tools use this one class so that chooseServer can throw it.
 */
export class UsageError extends Error {}

/** What a tool says when nothing names a server. */
export const NO_SERVER =
  "No server named. Name one with --base <url> (or --local for this computer), or with TRACK_BASE in the environment or in server/.env.";

/** What a tool says when --base and --local are both given. */
export const TWO_SERVERS = "--base and --local name two servers: give one.";

/** How the line that names the server begins, so that a tool that reads another's errors can leave it out. */
export const SERVER_LINE_START = "Server: ";

/**
 * A setting from a .env file (by default server/.env): `NAME=value`, `export NAME=value`,
 * quoted or not, a trailing ` # comment` dropped. "" when the file or the setting is missing.
 * Where the file sets it twice, the last one counts, as it does for the server (dotenv).
 */
export function envFileValue(name, file = ENV_FILE) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return "";
  }
  const line = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*)$`);
  let value = "";
  for (const row of text.split(/\r?\n/)) {
    const m = line.exec(row);
    if (!m) continue;
    const raw = m[1].trim();
    const quoted = /^(["'])(.*)\1/.exec(raw);
    value = (quoted ? quoted[2] : raw.replace(/\s+#.*$/, "")).trim();
  }
  return value;
}

/** The settings of the run that the tools read as the server does (src/livePlan.ts, src/livePublic.ts). */
export const RUN_SETTINGS = [
  "TRACK_PLAN_FILE",
  "TRACK_PLAN_ROUTE",
  "TRACK_DEPART",
  "TRACK_PLAN_HOURS",
  "TRACK_STOPS",
  "TRACK_SHOW_DEPARTURE",
  "TRACK_SHOW_STOPS",
  "TRACK_STOP_DETAIL",
  "TRACK_SHOW_SPEED",
];

/**
 * The run's settings on this computer, as an environment the server's own code reads: each
 * from the environment when it is there (as the server's start-up leaves it, even when empty),
 * else from server/.env. Nothing else of the environment is copied.
 */
export function runSettingsHere(env = process.env, file = ENV_FILE) {
  const out = {};
  for (const name of RUN_SETTINGS) {
    const value = env[name] !== undefined ? env[name] : envFileValue(name, file);
    if (value !== "") out[name] = value;
  }
  return out;
}

/**
 * The server named by the options or by TRACK_BASE: { base, from }, trailing slashes taken
 * off, `from` saying which of the four named it. null when none does. An empty TRACK_BASE
 * names nothing, so the next place is asked. A UsageError (TWO_SERVERS) when both --base and
 * --local are given.
 */
export function chooseServer({ base = null, local = false } = {}, env = process.env, file = ENV_FILE) {
  const named = (url, from) => ({ base: String(url).trim().replace(/\/+$/, ""), from });
  if (base !== null && base !== undefined) {
    // Both is a slip, not a choice, so neither wins: a printed fix that ends in --base, run
    // with --local added to try it on this computer, must not act on the --base server.
    if (local) throw new UsageError(TWO_SERVERS);
    return named(base, "--base");
  }
  if (local) return named(LOCAL_BASE, "--local");
  const fromEnv = String(env.TRACK_BASE ?? "").trim();
  if (fromEnv !== "") return named(fromEnv, "TRACK_BASE in the environment");
  const fromFile = envFileValue("TRACK_BASE", file);
  if (fromFile !== "") return named(fromFile, "TRACK_BASE in server/.env");
  return null;
}

/** The line a tool prints on stderr before it acts: the server, and what named it. */
export function serverLine({ base, from }) {
  return `${SERVER_LINE_START}${base} (from ${from})`;
}
