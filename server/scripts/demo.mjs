#!/usr/bin/env node
/**
 * A demo of the live tracker that needs no key, no phone and no account.
 *
 *   npm run demo                      a drive across the country in about 20 minutes
 *   npm run demo -- --speedup 300     faster (300 times real time)
 *   npm run demo -- --leave-in 5      the car leaves 5 s after the start, not 2 minutes
 *   npm run demo -- --bridge          the drive comes in through the OwnTracks door
 *   npm run demo -- --ci              a fast drive, checked, for CI
 *
 * What it does, on this computer only:
 *   1. It starts the real server (src/index.ts) on 127.0.0.1 in development mode, with a data
 *      folder of its own that is deleted at the end. It reads no settings file (server/.env is
 *      left alone) and none of this shell's keys. The run is the sample plan, leaving two minutes
 *      from now, with everything on the public page shown (TRACK_SHOW_*). It makes up an
 *      operator key and an upload key for this run. Neither is printed: the operator key is put
 *      in a file in the demo's folder, for the operator page.
 *   2. It approves a made-up phone through the operator's endpoint, as an operator would.
 *   3. The phone drives the whole route: a drive from the simulator the tests use
 *      (src/liveEngineSim.ts), with a new driver at every planned stop, sent through the
 *      phones' upload route as the app sends it (the senders of replay-track.mjs).
 *   4. It says where the car is every few minutes, as the public page has it, until Ctrl-C.
 *
 * The clock. The tracker judges a drive by its times: 2,800 miles in twenty minutes would be
 * thrown out as impossible. So the drive keeps its own pace, and the demo's clock runs fast
 * instead (lib/demo-clock.mjs). The server runs on it (lib/demo-preload.mjs), the phone sends by
 * it, and the page takes its time from the server. It keeps to this computer's time until the car
 * leaves, so the countdown is real. While the car drives it runs --speedup times faster (by
 * default as fast as makes the drive last about 20 minutes): the page's clocks then jump at each
 * refresh. From the finish on it keeps to this computer's pace again.
 *
 * --bridge   The drive comes in through the OwnTracks door (src/liveBridge.ts): one position a
 *            request, as that app sends them. That app has no Start button and cannot say who
 *            drives, so the demo sets the start and each driver through the operator's endpoint,
 *            as the operator does for such a phone.
 * --ci       A fast drive, then the public feed must say "finished" after about the whole route,
 *            in the right order of drivers, within a time limit. Exit code 0 when it does; else 1,
 *            with what went wrong.
 *
 * It runs under tsx (npm run demo), which loads the simulator's TypeScript. No dependencies of
 * its own: Node's built-in modules and the server's code.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { clockSetting, demoClock } from "./lib/demo-clock.mjs";
import { deliver, deliverOwnTracks, uploadOf } from "./replay-track.mjs";

const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));
const PRELOAD = new URL("./lib/demo-preload.mjs", import.meta.url).href;

export const DEFAULT_PORT = 8787;
/** How long the drive takes at the default speed. */
const DRIVE_MS = 20 * 60_000;
/** The car leaves this long after the demo starts: time enough to open the page and see the countdown. */
const LEAVE_IN_S = 120;
/** The demo's clock runs fast for this long after the arrival: the finish is on the page well before. */
const AFTER_ARRIVAL_MS = 12 * 60_000;
/** The crew presses Stop this long after arriving (the app's own phone). */
const STOP_AFTER_S = 120;
/** A new driver takes the wheel this long into each planned stop. */
const HANDOVER_S = 120;
/** A line on where the car is, this often (the computer's time). */
const REPORT_MS = 2 * 60_000;
/** The server must answer within this long of starting. */
const START_LIMIT_MS = 60_000;
/**
 * Sending this far behind the demo's clock (the computer's time) is said once. The car then
 * shows as lost between messages; with the OwnTracks door, a driver set late starts late.
 */
const BEHIND_MS = 3000;

/** --ci: much faster, a shorter wait for the departure, a line every 10 s, and a limit on the whole. */
export const CI = { speedup: 2500, leaveInS: 10, reportMs: 10_000, limitMs: 5 * 60_000 };

/** The made-up phone and crew. */
export const PHONE_ID = "demo-car-phone-01";
export const DRIVERS = ["Avery", "Blake", "Casey"];
/** --bridge: how the made-up OwnTracks phone signs in (its user name) and names itself (its device). */
export const OWNTRACKS_PHONE = { user: "demo-car", device: "phone" };

const USAGE = `A demo of the live tracker: the real server on this computer, a made-up phone that drives
from New York to Los Angeles, and the public page to watch it on. No key, phone or account.

  npm run demo [-- options]

Options
  --port <n>       the port to serve on (default ${DEFAULT_PORT}); the page is http://127.0.0.1:<n>/track/
  --speedup <n>    the drive runs n times faster than real time (default: about 20 minutes in all)
  --leave-in <s>   the car leaves this many seconds after the start (default ${LEAVE_IN_S}; ${CI.leaveInS} with --ci)
  --bridge         send the drive through the OwnTracks door instead of the app's upload route
  --plan <file>    drive a plan of your own instead (docs/your-route.md), such as
                   data/team-plan.json; a path, or one relative to the server folder
  --ci             a fast drive, then check that the public feed says "finished" (exit code 0)
                   after about the whole route; exit code 1, with what went wrong, if not
  --help           this text

The server reads no settings file and none of this shell's keys. Its data is in a temporary
folder, deleted when the demo ends. Ctrl-C ends the demo.`;

export class UsageError extends Error {}

// ───────────────────────────── arguments ─────────────────────────────

export function parseArgs(argv) {
  const o = { port: DEFAULT_PORT, speedup: null, leaveInS: null, bridge: false, ci: false, help: false, plan: null };
  const value = (i, flag) => {
    if (argv[i + 1] === undefined) throw new UsageError(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--bridge") o.bridge = true;
    else if (a === "--ci") o.ci = true;
    else if (a === "--port") {
      const text = value(i++, a);
      const n = Number(text);
      if (!/^\d+$/.test(text) || n < 1 || n > 65535) throw new UsageError("--port must be a whole number from 1 to 65535");
      o.port = n;
    } else if (a === "--speedup") {
      const n = Number(value(i++, a));
      if (!Number.isFinite(n) || n < 1 || n > 100_000) throw new UsageError("--speedup must be a number from 1 to 100000");
      o.speedup = n;
    } else if (a === "--leave-in") {
      const n = Number(value(i++, a));
      if (!Number.isFinite(n) || n < 0 || n > 3600) throw new UsageError("--leave-in must be a number of seconds from 0 to 3600");
      o.leaveInS = n;
    } else if (a === "--plan") o.plan = value(i++, a);
    else throw new UsageError(`unknown option ${a}`);
  }
  return o;
}

// ───────────────────────────── the run's settings ─────────────────────────────

/** A time as TRACK_DEPART takes it: 2026-12-01T03:15:00Z. */
export function departSetting(t) {
  return new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Two keys made up for this run, different from each other, long enough for the server (32 characters or more). */
export function makeKeys() {
  return { operator: randomBytes(32).toString("hex"), upload: randomBytes(32).toString("hex") };
}

/** What of this shell the server is given: only what a process needs to run. No settings, no keys. */
const PASSED_ON = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "TZ"];

/**
 * The server's whole environment. `envFile` is an empty file for dotenv to read in place of
 * server/.env, so that nothing of a real run's settings comes in.
 */
export function serverEnv({ port, dataDir, envFile, depart, keys, clock, plan = null }, from = process.env) {
  const env = {};
  for (const name of PASSED_ON) if (typeof from[name] === "string") env[name] = from[name];
  return {
    ...env,
    NODE_ENV: "development",
    PORT: String(port),
    DATA_DIR: dataDir,
    DOTENV_CONFIG_PATH: envFile,
    TRACK_ADMIN_KEY: keys.operator,
    TRACK_INGEST_KEY: keys.upload,
    TRACK_DEPART: departSetting(depart),
    // Everything on the public page: the departure and its countdown, the stops in full, the speed.
    TRACK_SHOW_DEPARTURE: "true",
    TRACK_SHOW_STOPS: "always",
    TRACK_STOP_DETAIL: "exact",
    TRACK_SHOW_SPEED: "true",
    DEMO_CLOCK: clockSetting(clock),
    // --plan: a team's own plan file, as TRACK_PLAN_FILE takes it.
    ...(plan ? { TRACK_PLAN_FILE: plan } : {}),
  };
}

/** The speedup that makes the drive last about DRIVE_MS. */
export function defaultSpeedup(plan) {
  return Math.max(1, Math.round((plan.totalS * 1000) / DRIVE_MS));
}

// ───────────────────────────── the drive ─────────────────────────────

/**
 * The made-up drive (src/liveEngineSim.ts): the plan route from the departure to the hotel, the
 * planned stops taken for as long as planned, and at each of them the next driver of DRIVERS
 * taking the wheel. `bridge`: a phone with no Start button, a position every 10 s.
 */
export function makeDrive(simulateDrive, plan, { depart, bridge, ci }) {
  const route = plan.routes.find((r) => r.id === plan.planRoute) ?? plan.routes[0];
  const changes = route.stops.map((s, i) => ({ name: DRIVERS[(i + 1) % DRIVERS.length], mi: s.mi, afterS: HANDOVER_S }));
  return simulateDrive({
    plan,
    dev: PHONE_ID,
    driver: DRIVERS[0],
    changes,
    departT: depart,
    ...(bridge ? { pressT: null } : {}),
    // OwnTracks in its Move mode reports every 10 s, the app every 5 s. For CI, fewer fixes and
    // larger uploads, so that a slow computer keeps up with a much faster clock.
    fixEveryS: bridge ? (ci ? 30 : 10) : ci ? 10 : 5,
    flushS: ci ? 60 : 10,
    end: { stopPressAfterS: STOP_AFTER_S, tailS: AFTER_ARRIVAL_MS / 1000 - STOP_AFTER_S },
  });
}

/** One fix as OwnTracks sends it: whole seconds, speed in whole km/h, the course in degrees. */
export function ownTracksLocation(p) {
  const [t, lat, lon, mps, acc, hdg] = p;
  return {
    _type: "location",
    tst: Math.round(t / 1000),
    lat,
    lon,
    ...(acc !== null ? { acc: Math.round(acc) } : {}),
    ...(mps !== null ? { vel: Math.round(mps * 3.6) } : {}),
    ...(hdg !== null ? { cog: Math.round(hdg) } : {}),
    tid: "DC",
  };
}

/**
 * What is sent, and when (demo time), in order: [{ t, kind, ... }].
 *  - "upload": an upload of the app (body).
 *  - "position": one OwnTracks message (message).
 *  - "operator": an operator's change (body), for a phone that cannot make it itself: each new
 *    driver at the stops. (The first is named before the car leaves, with the start.)
 * At the same moment the operator's change goes first, so a position is never sent under the
 * driver before.
 */
export function schedule(drive, { bridge }) {
  if (!bridge) return drive.batches.map((b) => ({ t: b.sentAt, kind: "upload", body: { ...uploadOf(b), app: "demo" } }));
  const items = [
    ...drive.changes.map((c) => ({ t: c.t, kind: "operator", body: { action: "set", driver: c.name } })),
    ...drive.fixes.map((p) => ({ t: p[0], kind: "position", message: ownTracksLocation(p) })),
  ];
  const first = { operator: 0, position: 1 };
  return items.sort((a, b) => a.t - b.t || first[a.kind] - first[b.kind]);
}

// ───────────────────────────── words ─────────────────────────────

const ET = (() => {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "2-digit" });
  } catch {
    return null;
  }
})();

/** "Tue 3:27 AM ET": a moment as the page tells it. */
export function clockText(t) {
  if (!ET) return new Date(t).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  return `${ET.format(t).replace(/,/, "").replace(/\s/g, " ")} ET`;
}

/** "36 h 3 min", "12 min", "40 s". */
export function spanText(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

const milesText = (n) => Math.round(n).toLocaleString("en-US");

function aheadText(s) {
  if (!Number.isFinite(s) || Math.abs(s) < 60) return "on plan";
  return `${spanText(Math.abs(s) * 1000)} ${s > 0 ? "ahead of" : "behind"} plan`;
}

/** A line on where the car is, from the public feed. */
export function progressLine(feed) {
  const at = clockText(feed.now);
  if (feed.state === "pre") return `${at}  before the start${feed.plan?.depart ? `: the car leaves in ${spanText(feed.plan.depart - feed.now)}` : ""}`;
  const where = feed.mi && feed.route ? `mile ${milesText(feed.mi.done)} of ${milesText(feed.route.totalMi)}` : "no position yet";
  const near = feed.near ? `, ${feed.near}` : "";
  const bits = [];
  if (feed.state === "finished") {
    if (feed.start && feed.finish) bits.push(`in ${spanText(feed.finish - feed.start)}`);
  } else if (feed.driver?.name) bits.push(`${feed.driver.name} driving`);
  if (feed.time) bits.push(aheadText(feed.time.aheadS));
  return `${at}  ${feed.state}: ${where}${near}${bits.length > 0 ? `; ${bits.join(", ")}` : ""}`;
}

// ───────────────────────────── the check (--ci) ─────────────────────────────

/**
 * What is wrong with the public feed at the end of the drive: [] when nothing is. The run must be
 * finished, have started when the car left and finished when it arrived (within a few minutes),
 * cover the route (within 2%), and show the drivers' stretches in the order they drove.
 */
export function feedProblems(feed, drive) {
  if (!feed || typeof feed !== "object") return ["the public feed could not be read"];
  if (feed.state !== "finished") {
    const where = feed.mi ? ` at mile ${milesText(feed.mi.done)}` : "";
    return [`the public feed says "${feed.state}"${where}, not "finished"`];
  }
  const out = [];
  const total = drive.route.miles;
  const done = feed.mi?.done;
  if (!Number.isFinite(done) || Math.abs(done - total) > total * 0.02) {
    out.push(`the run covers ${Number.isFinite(done) ? milesText(done) : "no"} miles; the route is ${milesText(total)}`);
  }
  const near = (t, want) => Number.isFinite(t) && Math.abs(t - want) <= 5 * 60_000;
  if (!near(feed.start, drive.departT)) out.push(`the run started ${feed.start ? clockText(feed.start) : "never"}; the car left ${clockText(drive.departT)}`);
  if (!near(feed.finish, drive.arriveT)) out.push(`the run finished ${feed.finish ? clockText(feed.finish) : "never"}; the car arrived ${clockText(drive.arriveT)}`);
  const want = [DRIVERS[0], ...drive.changes.map((c) => c.name)];
  const got = Array.isArray(feed.legs) ? feed.legs.map((l) => l.name) : [];
  if (got.join(",") !== want.join(",")) out.push(`the stretches at the wheel are ${got.join(", ") || "none"}; the drive had ${want.join(", ")}`);
  return out;
}

// ───────────────────────────── the server ─────────────────────────────

/** Whether nothing on this computer listens on the port yet. */
export function portFree(port) {
  return new Promise((done) => {
    const probe = createServer();
    probe.once("error", () => done(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
  });
}

/** The last lines the server wrote, for when something goes wrong. */
function logTail(text, lines = 40) {
  return text.trimEnd().split("\n").slice(-lines).map((l) => `  | ${l}`).join("\n");
}

async function getJson(url, timeoutMs = 10_000) {
  const res = await fetch(url, { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function operator(base, key, body) {
  const res = await fetch(`${base}/api/track/admin`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-track-admin": key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const reply = await res.json().catch(() => null);
  if (res.status !== 200 || reply?.ok !== true) throw new Error(`the operator's ${body.action} was refused: HTTP ${res.status}${reply?.error ? `: ${reply.error}` : ""}`);
  return reply;
}

// ───────────────────────────── the demo ─────────────────────────────

/** Loads the server's TypeScript that the demo needs, which takes tsx (npm run demo). */
async function serverCode() {
  try {
    const sim = await import("../src/liveEngineSim.ts");
    const plan = await import("../src/livePlan.ts");
    return { simulateDrive: sim.simulateDrive, planFromEnv: plan.planFromEnv };
  } catch (e) {
    if (e?.code === "ERR_MODULE_NOT_FOUND" || e?.code === "ERR_UNKNOWN_FILE_EXTENSION") return null;
    throw e;
  }
}

/** The whole demo. Resolves to the exit code. `say` prints a line, `warn` a line on stderr. */
export async function main(argv = process.argv.slice(2), say = (line = "") => console.log(line), warn = (line) => console.error(line)) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    warn(`${e.message} (try --help)`);
    return 2;
  }
  if (o.help) {
    say(USAGE);
    return 0;
  }
  const code = await serverCode();
  if (!code) {
    warn('The demo runs under tsx, which loads the simulator\'s TypeScript: "npm run demo" in server/.');
    return 2;
  }
  if (!(await portFree(o.port))) {
    warn(`Port ${o.port} is in use on this computer (a server already running?). Give another with --port.`);
    return 1;
  }

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cannonballtracker-demo-")));
  // What the run shares with its helpers: the server, its log, and how the demo was stopped.
  const ctx = { o, say, warn, dir, stop: new AbortController(), signalled: false, child: null, log: "", exited: null };
  const onSignal = () => {
    ctx.signalled = true;
    ctx.stop.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const limit = o.ci ? setTimeout(() => ctx.stop.abort(new Error(`it did not end within ${spanText(CI.limitMs)}`)), CI.limitMs) : null;
  let result;
  try {
    result = await run(ctx, code);
  } finally {
    clearTimeout(limit);
    await stopServer(ctx.child);
    rmSync(dir, { recursive: true, force: true });
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  if (ctx.signalled) {
    say();
    say("Stopped. The demo's server is down and its data deleted.");
  }
  return result;
}

/** The demo between its start and its clean-up. Resolves to the exit code. */
async function run(ctx, code) {
  const { o, say, warn, dir, stop } = ctx;
  const fail = (text) => {
    warn(text);
    return 1;
  };
  const dataDir = join(dir, "data");
  const envFile = join(dir, "empty.env");
  const keyFile = join(dir, "operator-key.txt");
  mkdirSync(dataDir);
  writeFileSync(envFile, "");
  const keys = makeKeys();
  writeFileSync(keyFile, `${keys.operator}\n`, { mode: 0o600 });
  const leaveInS = o.leaveInS ?? (o.ci ? CI.leaveInS : LEAVE_IN_S);
  const depart = Math.ceil((Date.now() + leaveInS * 1000) / 1000) * 1000;
  const base = `http://127.0.0.1:${o.port}`;

  // The plan as the server makes it from the same settings, and the drive along it.
  const settings = { port: o.port, dataDir, envFile, depart, keys, clock: { at: depart, rate: 1, span: 0 }, plan: o.plan };
  const made = code.planFromEnv(serverEnv(settings), { serverDir: SERVER_DIR });
  if (!made.ok) return fail(`The sample plan could not be made:\n${made.problems.map((p) => `  ${p}`).join("\n")}`);
  const plan = made.plan;
  const speedup = o.speedup ?? (o.ci ? CI.speedup : defaultSpeedup(plan));
  const drive = makeDrive(code.simulateDrive, plan, { depart, bridge: o.bridge, ci: o.ci });
  // Fast from the departure until a minute after the drive's last message.
  const clockSpec = { at: depart, rate: speedup, span: drive.endT - depart + 60_000 };
  const clock = demoClock(clockSpec);
  const now = () => clock.now(Date.now());
  const items = schedule(drive, { bridge: o.bridge });

  say(
    o.plan
      ? `Live tracker demo: a made-up drive along ${plan.routes[0].name} (${plan.start.name} to ${plan.finish.name}), on this computer only.`
      : "Live tracker demo: a made-up drive from New York to Los Angeles, on this computer only."
  );
  say("Starting the server...");
  ctx.child = spawn(process.execPath, ["--import", "tsx", "--import", PRELOAD, "src/index.ts"], {
    cwd: SERVER_DIR,
    env: serverEnv({ ...settings, clock: clockSpec }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  // The last 64 KB of what the server says: plenty for the lines shown when something goes wrong.
  const keep = (d) => void (ctx.log = (ctx.log + String(d)).slice(-65_536));
  ctx.child.stdout.on("data", keep);
  ctx.child.stderr.on("data", keep);
  ctx.child.on("exit", (status, signal) => {
    ctx.exited = { status, signal };
    stop.abort(new Error("the server stopped"));
  });

  // Ready when the public feed answers.
  const deadline = Date.now() + START_LIMIT_MS;
  for (;;) {
    try {
      const r = await getJson(`${base}/track/feed.json`, 2000);
      if (r.status === 200 && r.body?.state) break;
    } catch {
      // not listening yet
    }
    if (stop.signal.aborted) return endedEarly(ctx);
    if (Date.now() > deadline) return fail(`The server did not answer within ${spanText(START_LIMIT_MS)}. Its last lines:\n${logTail(ctx.log)}`);
    await pause(200, stop);
  }

  // The phone says hello (which puts it on the operator's list), and the operator approves it.
  try {
    const id = await hello(o, base, keys, depart, now, plan);
    await operator(base, keys.operator, { action: "approve", id });
    // A phone with no Start button and no choice of driver: the operator sets the start (the
    // planned departure) and names the first driver before the car leaves, as the runbook says.
    // Named on the way instead, a driver set a moment late would leave the first stretch with
    // no name: the server dates the change when it arrives.
    if (o.bridge) await operator(base, keys.operator, { action: "set", start: depart, driver: DRIVERS[0] });
  } catch (e) {
    return stop.signal.aborted ? endedEarly(ctx) : fail(`The phone could not be set up: ${e.message}`);
  }

  say();
  say(`  Public page:    ${base}/track/`);
  say(`  Operator page:  ${base}/track/admin.html`);
  say(`                  (the key for this run is in ${keyFile})`);
  say();
  if (o.bridge) {
    say("The made-up OwnTracks phone is approved. That app has no Start button and cannot say who");
    say("drives, so the demo sets the start and each driver through the operator's endpoint.");
  } else say(`The made-up phone (${PHONE_ID}) is approved.`);
  const leaves = depart > Date.now() ? `in ${spanText(depart - Date.now())}` : "now";
  say(`The car leaves ${leaves}, at ${clockText(depart)}. Then the demo's clock runs ${speedup.toLocaleString("en-US")} times faster than real time:`);
  say(`${spanText(drive.arriveT - depart)} on the road in about ${spanText(clock.realAt(drive.arriveT) - depart)}.`);
  if (!o.ci) {
    say("The page takes its time from the server, so its clocks jump at each refresh while the car drives.");
    say("Ctrl-C ends the demo and deletes its data.");
  }
  say();

  // The drive, each message at its moment on the demo's clock, and a line on the car now and then.
  const every = o.ci ? CI.reportMs : REPORT_MS;
  let nextReport = clock.realAt(depart) + 5000;
  let behindSaid = false;
  let saidState = null;
  for (const item of items) {
    const wait = clock.realAt(item.t) - Date.now();
    if (wait > 0) await pause(wait, stop);
    if (stop.signal.aborted) return endedEarly(ctx);
    if (-wait > BEHIND_MS && !behindSaid) {
      behindSaid = true;
      say(`  (This computer is sending ${spanText(-wait)} behind the demo's clock: a lower --speedup keeps up.)`);
    }
    try {
      await send(item, base, keys);
    } catch (e) {
      return stop.signal.aborted ? endedEarly(ctx) : fail(`The drive stopped: ${e.message}`);
    }
    if (Date.now() >= nextReport && saidState !== "finished") {
      const feed = await publicFeed(base);
      if (feed) {
        say(`  ${progressLine(feed)}`);
        saidState = feed.state;
      }
      nextReport = Date.now() + every;
    }
  }

  // The car is at the hotel: the run must be finished on the public page.
  let feed = null;
  for (let i = 0; i < 30; i++) {
    feed = await publicFeed(base);
    if (feed?.state === "finished" || stop.signal.aborted) break;
    await pause(1000, stop);
  }
  if (stop.signal.aborted) return endedEarly(ctx);
  // The finish, unless the last line said it already.
  if (feed && (feed.state !== "finished" || saidState !== "finished")) say(`  ${progressLine(feed)}`);
  const problems = feedProblems(feed, drive);
  if (o.ci) {
    if (problems.length > 0) return fail(`The demo's check failed:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    say(`OK: the public feed says finished, ${milesText(feed.mi.done)} miles, ${feed.legs.length} stretches at the wheel.`);
    return 0;
  }
  if (problems.length > 0) say(`Not as it should be:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  say();
  say("The car is at the hotel. The page stays up until Ctrl-C.");
  await new Promise((done) => stop.signal.addEventListener("abort", done, { once: true }));
  return endedEarly(ctx);
}

/** Wait, or stop waiting when the demo stops. */
function pause(ms, stop) {
  return sleep(ms, undefined, { signal: stop.signal }).catch(() => {});
}

/** The public feed, or null. */
async function publicFeed(base) {
  const r = await getJson(`${base}/track/feed.json`).catch(() => null);
  return r?.status === 200 ? r.body : null;
}

/** The phone's first word, as each kind of phone says it; its device id. */
async function hello(o, base, keys, depart, now, plan) {
  if (!o.bridge) {
    // Stamped before the drive: a phone's messages count in the order it sent them.
    const body = { v: 1, dev: PHONE_ID, app: "demo", sentAt: Math.min(now(), depart - 1000), share: true, run: null, driver: null, pts: [], head: null };
    const r = await deliver(base, keys.upload, body);
    if (r.status !== 200 || r.reply?.ok !== true) throw new Error(`its first upload was refused: HTTP ${r.status}${r.reply?.error ? `: ${r.reply.error}` : ""}`);
    return PHONE_ID;
  }
  // OwnTracks: a ping, which says the phone is there and carries no position to keep.
  const ping = { _type: "location", t: "p", tst: Math.floor(now() / 1000), lat: plan.start.lat, lon: plan.start.lon, tid: "DC" };
  const r = await deliverOwnTracks(base, keys.upload, OWNTRACKS_PHONE, ping);
  if (r.status !== 200) throw new Error(`its first message was refused: HTTP ${r.status}${r.reply?.error ? `: ${r.reply.error}` : ""}`);
  const status = await operator(base, keys.operator, { action: "status" });
  const found = status.devices.find((d) => !d.approved && d.id.startsWith(`ot-${OWNTRACKS_PHONE.user}-`));
  if (!found) throw new Error("it is not on the operator's list");
  return found.id;
}

/** Send one item of the schedule; throws when it is refused. */
async function send(item, base, keys) {
  if (item.kind === "operator") return operator(base, keys.operator, item.body);
  if (item.kind === "position") {
    const r = await deliverOwnTracks(base, keys.upload, OWNTRACKS_PHONE, item.message);
    // "heard": the server has that position already. OwnTracks gives whole seconds, so a fix
    // taken as the car comes to rest can fall in the same second as the one before it.
    if (r.status !== 200 || (r.result !== "stored" && r.result !== "heard")) {
      throw new Error(`a position was refused: HTTP ${r.status}, ${r.result ?? r.reply?.error ?? "no result"}`);
    }
    return r;
  }
  const r = await deliver(base, keys.upload, item.body);
  if (r.status !== 200 || r.reply?.ok !== true) throw new Error(`an upload was refused: HTTP ${r.status}${r.reply?.error ? `: ${r.reply.error}` : ""}`);
  if (r.reply.pub === "unapproved" || r.reply.pub === "off") throw new Error(`the server says the phone is ${r.reply.pub}`);
  return r;
}

/**
 * The exit code of a demo that stopped before its end. Ctrl-C reaches the server as well, which
 * then stops with exit code 0, sometimes before the demo has heard of it: both are a clean stop
 * (0). The time limit of --ci, or a server that stopped any other way, is a failure (1).
 */
async function endedEarly(ctx) {
  const { stop, exited, warn } = ctx;
  // The server stopped cleanly: Ctrl-C, very likely, whose signal is on its way here too.
  if (!ctx.signalled && exited?.status === 0) await sleep(500);
  if (ctx.signalled) return 0;
  if (exited) {
    warn(`The server stopped (${exited.signal ?? `exit code ${exited.status}`}). Its last lines:\n${logTail(ctx.log)}`);
    return 1;
  }
  warn(`The demo stopped: ${stop.signal.reason?.message ?? "for no known reason"}.`);
  return 1;
}

/** Stop the server, and wait until it has gone: its files are deleted next. */
async function stopServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((done) => child.once("exit", done));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  await gone;
  clearTimeout(timer);
}

function isMain(url) {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(`The demo failed: ${e?.message ?? e}`);
      process.exitCode = 1;
    }
  );
}
