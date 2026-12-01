#!/usr/bin/env node
/**
 * Watches the live tracker during the run and raises the alarm. Leave it running on a
 * computer that stays awake:
 *
 *   node server/scripts/track-watch.mjs --expect expect.json --log watch.ndjson --archive watch-archive
 *
 * Read-only: GET requests and the admin command "status" (through track-admin.mjs, which
 * reads the admin key; without a key only the public page is watched). What it says goes to
 * this computer's screen: always the console and the terminal bell, and where the programs are
 * there (on a Mac) a notification and speech. Beyond that, only where the operator asked: one
 * message per alert to the address in TRACK_ALERT_HOOK, and, only if --text-to is given and
 * that number was tried out by hand with --test-alert, one text message per alert through the
 * Messages app.
 *
 * The server is chosen as track-admin.mjs chooses it (lib/track-server.mjs): there is no
 * default. The rules and thresholds are in lib/track-rules.mjs. Plain Node, no dependencies.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { announce, newWatchMemory, planDue, stateLine, watchStep } from "./lib/track-rules.mjs";
import { envFileValue, serverLine } from "./lib/track-server.mjs";
import { UsageError, get, getJson, isMain, localPageFiles, pageUrl, parseCommon, readStatus, run, serverOf, sha } from "./track-preflight.mjs";

const STATUS_EVERY = 3; // polls: 60 s
const FILES_EVERY = 30; // polls: 10 min

const USAGE = `Live tracker watch (read-only)

  node server/scripts/track-watch.mjs [options]

  Keep this computer awake while it watches (on a Mac: caffeinate -i node server/scripts/...).

  --expect <file>    the same file track-preflight.mjs takes
  --log <file>       append one JSON line per poll and per announcement
  --archive <dir>    save feed.json and path.json there every 10 min
  --control <url>    an address this computer can always reach, asked only after the feed fails,
                     to tell the server from this computer's connection (or TRACK_WATCH_CONTROL in
                     the environment, else in server/.env). Without one that cannot be told.
  --no-bell          do not ring the terminal bell
  --text-to <number> also send alerts as a text message (Messages app on a Mac); needs --test-alert first
  --test-alert       try the alarm once: the bell, the notification and speech where this computer
                     has them, the hook when TRACK_ALERT_HOOK is set, and with --text-to a test text.
                     Run by hand.
  --poll-s <n>       seconds between polls (default 20; status every 3 polls, page files every 30)
  --polls <n>        stop after so many polls (default: never)
  --base, --local    as in track-admin.mjs: the server to watch. Without them TRACK_BASE (in the
                     environment, else in server/.env) names it; there is no default

A warning is shown. An alert is shown, rings the terminal bell and is repeated every 15 minutes
while it lasts. On a Mac it is also spoken and shown as a notification. With TRACK_ALERT_HOOK set
(in the environment, else in server/.env) it is also posted there: a chat channel's incoming hook,
for example.
`;

// ───────────────────────────── the network, in pieces that can be tested ─────────────────────────────

/** Is there internet here? Asked only after the feed failed, and only at the operator's own address. */
export async function controlAnswers(url, getter = get) {
  const r = await getter(url, 10_000);
  return r.ok === true;
}

/**
 * The address asked when the feed fails: --control, else TRACK_WATCH_CONTROL in the environment,
 * else in server/.env. null: none, and then the watcher cannot tell the server from this
 * computer's connection. There is no default: nobody else's server is asked.
 */
export function controlAddress(opts, env = process.env, file) {
  const given = opts["--control"] ?? (env.TRACK_WATCH_CONTROL !== undefined ? env.TRACK_WATCH_CONTROL : envFileValue("TRACK_WATCH_CONTROL", file));
  const url = String(given ?? "").trim();
  if (url === "") return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("not http");
  } catch {
    throw new UsageError("the control address (--control or TRACK_WATCH_CONTROL) must be an http or https URL");
  }
  return url;
}

/**
 * The whole path: the server hands out a few thousand points at a time, which is less than the
 * drive has. null when there is none to be had; what came before a failure is better than nothing.
 */
export async function wholePath(base, io = { getJson }) {
  let epoch = null;
  let pts = [];
  for (let asked = 0; asked < 20; asked++) {
    const r = await io.getJson(`${base}/track/path.json?from=${pts.length}`, 30_000);
    if (!r.ok || !Array.isArray(r.body?.pts)) break;
    if (epoch !== null && r.body.epoch !== epoch) pts = []; // another path: from the start
    const again = epoch !== null && r.body.epoch !== epoch;
    epoch = r.body.epoch;
    if (again) continue;
    if (r.body.pts.length === 0) break;
    pts = pts.concat(r.body.pts);
  }
  return epoch === null ? null : { epoch, from: 0, pts };
}

/** True for a reply that really is the tracker's feed, and not some page in between. */
export function looksLikeFeed(body) {
  return typeof body === "object" && body !== null && body.v === 1 && typeof body.state === "string" && typeof body.now === "number";
}

/** One look at the feed, and at the control address if that failed ("none" when there is no address to ask). */
export async function pollFeed(base, control, io = { getJson, controlAnswers }) {
  const r = await io.getJson(`${base}/track/feed.json`, 15_000);
  if (r.ok && looksLikeFeed(r.body)) return { feed: { ...r, ok: true }, control: null };
  const error = r.error ?? "the answer is not the feed";
  return { feed: { ...r, ok: false, error }, control: control ? await io.controlAnswers(control) : "none" };
}

/** Every page file with its fingerprint; names as in this checkout. All at once, so that hanging ones cost one timeout. */
export function pollFiles(base, names, getter = get) {
  return Promise.all(
    names.map(async (name) => {
      const r = await getter(pageUrl(base, name), 10_000);
      return { name, sha: r.ok ? sha(r.bytes) : null, error: r.error };
    })
  );
}

/** The names to watch. The licence texts beside the map library are no part of the page. */
export function watchedNames(files = localPageFiles()) {
  return files.map((f) => f.name).filter((name) => !name.endsWith(".txt"));
}

const IO = { pollFeed, getJson, readStatus, pollFiles };

/**
 * Everything poll number `n` reads, as the input of watchStep (but for `expect`), and `noKey`.
 * While the feed fails nothing else is asked: a server that takes connections and never
 * answers would hold each request to its timeout, and the alarm waits for all of them.
 * With the watcher's memory (`mem`), plan.json (where the plan ends) is read when `planDue`
 * says: at first, and when the feed's plan tag changes.
 */
export async function look({ base, control, names, n, blankSince, filesDue, mem = null }, io = IO) {
  const { feed, control: controlOk } = await io.pollFeed(base, control);
  // The time the feed was seen to answer or fail, not the time the rest came in.
  const input = { now: Date.now(), feed, control: controlOk };
  if (!feed.ok) return { input, noKey: null };
  // A page that has just gone blank is explained by the status, so that is asked at once.
  const blank = feed.body.state === "paused" || feed.body.state === "off";
  const slow = n % STATUS_EVERY === 0;
  const [health, s, files, plan] = await Promise.all([
    slow ? io.getJson(`${base}/track/health`, 15_000) : undefined,
    slow || (blank && blankSince === null) ? io.readStatus(base, 20_000) : undefined,
    filesDue || n % FILES_EVERY === 0 ? io.pollFiles(base, names) : undefined,
    mem !== null && planDue(mem, feed.body) ? io.getJson(`${base}/track/plan.json`, 15_000) : undefined,
  ]);
  if (health) input.health = health;
  if (s?.status) input.status = s.status;
  else if (s && !s.noKey) input.statusError = s.error;
  if (files) input.files = files;
  if (plan?.ok) input.plan = plan.body;
  return { input, noKey: s ? s.noKey : null };
}

// ───────────────────────────── the alarm ─────────────────────────────

/** This file is written by --test-alert alone, and holds the number that was tried out. */
export function textOkFile() {
  return join(homedir(), ".track-watch-text-ok");
}

/** A number the Messages app can take, as typed: digits with an optional leading +. */
export function cleanNumber(text) {
  const n = text.replace(/[\s().-]/g, "");
  return /^\+?\d{10,15}$/.test(n) ? n : null;
}

/** True only for the very number that was tried out by hand. */
export function textAllowed(number) {
  if (!number) return false;
  try {
    return readFileSync(textOkFile(), "utf8").trim() === number;
  } catch {
    return false;
  }
}

/** One AppleScript; the words go in as arguments, never as part of the script. */
function applescript(lines, args) {
  return run("osascript", ["-e", "on run argv", ...lines.flatMap((l) => ["-e", l]), "-e", "end run", ...args]);
}

const showOnScreen = (title, text) => applescript(["display notification (item 2 of argv) with title (item 1 of argv)"], [title, text]);
const speak = (text) => run("say", [`Tracker. ${text}`], 60_000);
const sendText = (number, text) =>
  applescript(
    ['tell application "Messages"', "send (item 2 of argv) to participant (item 1 of argv) of (1st account whose service type = iMessage)", "end tell"],
    [number, text]
  );
/** The terminal bell on `stream`, where somebody may hear it: only when it is a terminal. */
export function bellOn(stream) {
  return () => {
    if (stream.isTTY) stream.write("\x07");
  };
}
const ring = bellOn(process.stderr);

/**
 * TRACK_ALERT_HOOK: the address that loud messages are also posted to, from the environment,
 * else from server/.env. https, or http to this computer (the message names the server and the
 * run). null when it is not set.
 */
export function alertHook(env = process.env, file) {
  const raw = env.TRACK_ALERT_HOOK !== undefined ? env.TRACK_ALERT_HOOK : envFileValue("TRACK_ALERT_HOOK", file);
  const url = String(raw ?? "").trim();
  if (url === "") return null;
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new UsageError("TRACK_ALERT_HOOK must be an https address (or http to this computer)");
  }
  const here = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && here)) throw new UsageError("TRACK_ALERT_HOOK must be an https address (or http to this computer)");
  return url;
}

/**
 * POST one message to the hook, 10 s at most. Never throws: { ok, status, error }. The error
 * names no address: a chat hook's address is a secret of its own.
 */
export async function postHook(url, body, timeoutMs = 10_000) {
  try {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    await res.arrayBuffer().catch(() => null);
    return { ok: res.status >= 200 && res.status < 300, status: res.status, error: res.status >= 200 && res.status < 300 ? null : `HTTP ${res.status}` };
  } catch (e) {
    const error = e?.name === "TimeoutError" ? `no answer in ${timeoutMs / 1000} s` : String(e?.cause?.code ?? "the request failed");
    return { ok: false, status: null, error };
  }
}

/** The body posted to the hook. "text" and "content" are what the common chat hooks read. */
export function hookBody(m, base, at) {
  const title = m.level === "ALERT" ? "Tracker ALERT" : m.level === "CLEAR" ? "Tracker: all clear" : "Tracker warning";
  const text = `${title}: ${m.text}`;
  return { text, content: text, level: m.level, fix: m.fix ?? null, base, at: new Date(at).toISOString() };
}

const ALARM_IO = { showOnScreen, speak, sendText, ring, postHook };
/** What is said once when a program of the alarm is not on this computer. */
const NOT_HERE = {
  osascript: "no desktop notification on this computer: alerts are shown here and ring the bell",
  say: "no speech on this computer: alerts are shown here and ring the bell",
};

/**
 * Announcements one after the other, so that two spoken lines never overlap; a failure is only
 * reported. Always the console (the caller prints) and, when loud (an alert, or the all clear of
 * one), the terminal bell unless `bell` is false. Where present: the notification and the
 * speech; a program that is not there is said once and not tried again. `hook` { url, base }:
 * each loud message that is not a repeat is posted there, as the text message is sent.
 */
export function makeAlarm({ number = null, hook = null, bell = true, log = console.error, io = ALARM_IO } = {}) {
  let queue = Promise.resolve();
  const gone = new Set();
  const attempt = async (what, program, job) => {
    if (gone.has(program)) return;
    const r = await job();
    if (r.code === 0) return;
    if (r.missing && NOT_HERE[program]) {
      gone.add(program);
      log(NOT_HERE[program]);
    } else log(`${what} failed: ${r.err.trim().split("\n")[0]}`);
  };
  return {
    raise(m, at = Date.now()) {
      queue = queue
        .then(async () => {
          const loud = m.level === "ALERT" || (m.level === "CLEAR" && m.was === "ALERT");
          const title = m.level === "ALERT" ? "Tracker ALERT" : m.level === "CLEAR" ? "Tracker: all clear" : "Tracker warning";
          if (loud && bell) io.ring();
          await attempt("notification", "osascript", () => io.showOnScreen(title, m.text));
          if (loud) await attempt("speech", "say", () => io.speak(m.text));
          if (loud && !m.repeat && hook) {
            const r = await io.postHook(hook.url, hookBody(m, hook.base, at));
            if (!r.ok) log(`alert hook failed: ${r.error ?? `HTTP ${r.status}`} (the watch goes on)`);
          }
          if (loud && !m.repeat && textAllowed(number)) await attempt("text message", "osascript", () => io.sendText(number, `${title}: ${m.text}`));
        })
        .catch((e) => log(`alarm failed: ${e?.message ?? e}`));
      return queue;
    },
    idle: () => queue,
  };
}

/**
 * --test-alert: try the alarm, and with a number the text as well. The text is sent, and
 * the file that allows later ones is written, only for somebody at the keyboard who says so.
 */
export async function testAlert({ number, ask, hook = null, io = ALARM_IO, print = console.log }) {
  io.ring();
  print("bell: rung (heard only in a terminal)");
  for (const [what, job] of [
    ["notification", () => io.showOnScreen("Tracker ALERT", "This is a test.")],
    ["speech", () => io.speak("This is a test.")],
  ]) {
    const r = await job();
    print(`${what}: ${r.code === 0 ? "sent" : r.missing ? "not on this computer" : `failed, ${r.err.trim()}`}`);
  }
  if (hook) {
    const r = await io.postHook(hook.url, hookBody({ level: "ALERT", text: "This is a test.", fix: null }, hook.base, Date.now()));
    print(`hook: ${r.ok ? `taken (HTTP ${r.status})` : `NOT taken, ${r.error ?? `HTTP ${r.status}`}`}`);
    if (!r.ok && !number) return 1;
  }
  if (!number) return 0;
  if (!ask) throw new UsageError("--test-alert with --text-to has to be run by hand, in a terminal");
  if ((await ask(`Send a test text message to ${number} now? (yes/no) `)).trim().toLowerCase() !== "yes") {
    print("No text was sent.");
    return 1;
  }
  const r = await io.sendText(number, "Tracker: this is a test of the alert text.");
  if (r.code !== 0) {
    print(`text message: failed, ${r.err.trim()}`);
    return 1;
  }
  if ((await ask("Did it arrive on that phone? (yes/no) ")).trim().toLowerCase() !== "yes") {
    print("Text alerts stay off.");
    return 1;
  }
  writeFileSync(textOkFile(), `${number}\n`);
  print(`Text alerts to ${number} are on when --text-to is given. To switch them off: rm ${textOkFile()}`);
  return 0;
}

// ───────────────────────────── main ─────────────────────────────

const clock = (t) => new Date(t).toLocaleTimeString("en-US", { hour12: false });

function positive(text, name) {
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`${name} must be a number above 0`);
  return n;
}

async function watch({ base, flags, expect, opts, number, hook }) {
  const control = controlAddress(opts);
  const pollMs = positive(opts["--poll-s"] ?? "20", "--poll-s") * 1000;
  const polls = opts["--polls"] ? positive(opts["--polls"], "--polls") : Infinity;
  const names = watchedNames();
  const alarm = makeAlarm({ number, hook: hook ? { url: hook, base } : null, bell: opts["--no-bell"] !== true });
  const archive = opts["--archive"];
  if (archive) mkdirSync(archive, { recursive: true });

  const log = (entry) => {
    if (!opts["--log"]) return;
    try {
      appendFileSync(opts["--log"], `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`);
    } catch (e) {
      console.error(`cannot write the log: ${e.message}`);
    }
  };

  let mem = newWatchMemory(expect);
  let said = {};
  let findings = [];
  let publicOnly = false;
  let filesDue = false;
  let hourly = Date.now();
  console.log(`Watching ${base}${number && !textAllowed(number) ? "   (NO text messages: run --test-alert first)" : ""}`);
  if (!control) console.log("no control address (--control or TRACK_WATCH_CONTROL): when the feed fails, this watcher cannot tell whether the server or this computer's connection is the cause");

  const tick = async (n) => {
    const startedAt = Date.now();
    const { input, noKey } = await look({ base, control, names, n, blankSince: mem.blankSince, filesDue, mem });
    const { feed, control: controlOk } = input;
    if (noKey !== null) {
      if (noKey && !publicOnly) console.log("no admin key here: watching the public page only");
      publicOnly = noKey;
    }
    // A file that could not be had is asked for again at the next poll.
    if (input.files) filesDue = input.files.some((f) => f.sha === null);
    ({ mem, findings } = watchStep(mem, { ...input, expect, flags }));
    const told = announce(said, findings, input.now);
    said = told.said;
    log({ kind: "poll", feed: feed.ok ? feed.body.state : feed.error, ms: feed.ms, control: controlOk ?? undefined, health: input.health?.status, status: input.status ? "ok" : input.statusError, open: findings.map((f) => f.key) });
    for (const m of told.messages) {
      const line = `${m.repeat ? "still: " : ""}${m.text}`;
      console.log(`${clock(input.now)}  ${m.level.padEnd(6)}${line}${m.fix ? `\n                -> ${m.fix}` : ""}`);
      log({ kind: "say", ...m });
      void alarm.raise({ ...m, text: line }, input.now);
    }
    if (n === 0 || input.now - hourly >= 3600_000) {
      hourly = input.now;
      const line = stateLine(mem, findings);
      console.log(`${clock(input.now)}  ${line}`);
      log({ kind: "state", line });
    }
    if (archive && feed.ok && n % FILES_EVERY === 0) {
      const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, "-");
      writeFileSync(join(archive, `${stamp}-feed.json`), JSON.stringify(feed.body));
      const path = await wholePath(base);
      if (path) writeFileSync(join(archive, `${stamp}-path.json`), JSON.stringify(path));
    }
  };

  for (let n = 0; n < polls; n++) {
    const t0 = Date.now();
    try {
      await tick(n);
    } catch (e) {
      // Whatever it is, the watch goes on.
      console.error(`${clock(Date.now())}  poll failed: ${e?.message ?? e}`);
      log({ kind: "error", error: String(e?.message ?? e) });
    }
    const wait = pollMs - (Date.now() - t0);
    if (wait > 0 && n + 1 < polls) await new Promise((r) => setTimeout(r, wait));
  }
  await alarm.idle();
  return 0;
}

async function main() {
  const parsed = parseCommon(process.argv.slice(2), {
    "--log": "value",
    "--archive": "value",
    "--control": "value",
    "--no-bell": "flag",
    "--text-to": "value",
    "--test-alert": "flag",
    "--poll-s": "value",
    "--polls": "value",
  });
  const { opts } = parsed;
  if (opts["--help"]) {
    console.log(USAGE);
    return 0;
  }
  const number = opts["--text-to"] ? cleanNumber(opts["--text-to"]) : null;
  if (opts["--text-to"] && !number) throw new UsageError("--text-to must be a phone number such as +13125550123");
  const hook = alertHook();
  // --test-alert tries this computer's alarm and asks no server, so it needs none.
  if (!opts["--test-alert"]) {
    const server = serverOf(opts);
    console.error(serverLine(server));
    return watch({ ...parsed, base: server.base, flags: server.flags, number, hook });
  }

  const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  try {
    // The test message names no server: none is asked.
    return await testAlert({ number, ask: rl ? (q) => rl.question(q) : null, hook: hook ? { url: hook, base: null } : null });
  } finally {
    rl?.close();
  }
}

if (isMain(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(e instanceof UsageError ? `${e.message} (try --help)` : `track-watch failed: ${e?.message ?? e}`);
      process.exitCode = 2;
    }
  );
}
