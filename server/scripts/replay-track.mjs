#!/usr/bin/env node
/**
 * A drive, sent into a live tracker through the phones' own endpoint (POST /api/track/ingest)
 * the way the app's uplink sends it: to try the tracker, its page and the operator's tools end
 * to end without a phone (server 1.0.10).
 *
 *   node server/scripts/replay-track.mjs [--base http://localhost:8787] [drive options]
 *   node server/scripts/replay-track.mjs --log <fixes.ndjson> [--base ...]
 *
 * A drive (the default) follows the plan route of the plan this computer's settings make
 * (src/livePlan.ts, as the server makes it; or --plan) on the plan's own clock: a fix every
 * --every seconds, an upload every --flush seconds with the fixes since the one before and the
 * phone's health, Start pressed at the first fix. It lies in the past, ending now, and goes out at
 * once, as a phone sends what it held through a dead zone; --realtime sends it as it happens
 * instead, from now on. --log sends the batches of a stored log (one that "track-admin.mjs export"
 * downloaded) again, in order, as their phones sent them: to this computer only.
 *
 * A server on this computer takes it as it is. A deployed one is a rehearsal (replayRule in
 * lib/track-rules.mjs): over https, with its operator status read through track-admin.mjs, only
 * where it cannot be taken for the real run (no run on its page, no real phone on a run, well
 * before the real run, on the plan it runs, its public window closed or opened by hand, from
 * before the drive's Start, under a test banner), and only with its host name typed after
 * --confirm. Without the word nothing is sent: it says what would happen, how to clean up, and
 * what to type.
 *
 * Nothing a device sends is stored until it is approved; with a new device id the first run says
 * which command approves it. A phone's messages count in the order it sent them, so a second
 * drive with the same --dev must start after the first one ended (or use another --dev). Where the
 * server asks for a key, the upload key (TRACK_INGEST_KEY, when it has 32 characters or more) is
 * sent, else the app's key (API_ACCESS_KEY): from the environment when either is set there, else
 * from server/.env. It is never printed. Plain Node, no dependencies.
 *
 * The demo (demo.mjs) sends its drive with the senders here: deliver for the app's route,
 * deliverOwnTracks for the OwnTracks door, and uploadOf to turn a stored batch into an upload.
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serverModule } from "./lib/server-code.mjs";
import { replayRule, when } from "./lib/track-rules.mjs";
import { envFileValue, runSettingsHere } from "./lib/track-server.mjs";
import { readStatus } from "./track-preflight.mjs";

const DEFAULT_BASE = "http://localhost:8787";
const DEFAULT_DEV = "replay-track-device-01";
const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));
/** How often --realtime asks a deployed server again whether the drive may go on. */
const RECHECK_MS = 60_000;
const M_PER_MI = 1609.344;
/** Most fixes one upload carries (the ingest contract). */
const BATCH_MAX = 300;
/** An upload key shorter than this is ignored by the server (src/access.ts). */
const INGEST_KEY_MIN = 32;

const USAGE = `A drive, sent into a live tracker as the app sends it

  node server/scripts/replay-track.mjs [--base ${DEFAULT_BASE}] [drive options]
  node server/scripts/replay-track.mjs --log <fixes.ndjson> [--base ...]

A drive along the plan route of this computer's settings (default)
  --minutes <n>             how long it lasts (default 30); it ends now and is sent at once
  --realtime                send it as it happens instead, from now on
  --from-mile <mi>          where on the route it begins (default 0, the garage)
  --route <id>              a route of the plan, such as central (default: the plan route)
  --dev <id>                device id, 16 to 64 of A-Z a-z 0-9 _ - (default ${DEFAULT_DEV})
  --driver <name>           the first driver (default Joe)
  --change <name>@<minute>  a change of driver that many minutes in (repeatable)
  --background <a>-<b>      the app is in the background from minute a to minute b (repeatable)
  --stop                    press Stop at the end
  --hide                    switch Share live off at the end
  --every <s> --flush <s>   seconds between fixes and between uploads (default 5 and 10)
  --plan <file>             another plan file

A stored log
  --log <file>              send its batches again, in order, as their phones sent them (this
                            computer only: a log holds real phones' ids)

Options
  --base <url>              the tracker to send to (default ${DEFAULT_BASE}, this computer)
  --local                   the same as the default
  --confirm <host name>     a deployed server: its host name, as the word that it may be sent to.
                            Without it nothing is sent, and what would happen is said first

  A deployed server takes a made-up drive only over https, with its operator status read here
  (TRACK_ADMIN_KEY), with no run on its public page and no other phone on a run, not within 6
  hours before its real run or during it (unless it runs the sample plan), when this computer's
  settings make the plan it runs, and while its public window is closed for the whole drive, or
  open by hand from before the drive's Start under a banner that says it is a test. Its log then
  holds the made-up fixes until a reset; the commands that clean up are said before and after.

  Nothing is stored for a device until it is approved: "node server/scripts/track-admin.mjs approve <id> --local".
`;

class UsageError extends Error {}

// ───────────────────────────── arguments ─────────────────────────────

function parseArgs(argv) {
  const o = {
    base: DEFAULT_BASE,
    dev: DEFAULT_DEV,
    minutes: 30,
    realtime: false,
    fromMile: 0,
    route: null,
    driver: "Joe",
    changes: [],
    background: [],
    stop: false,
    hide: false,
    every: 5,
    flush: 10,
    plan: null,
    log: null,
    confirm: null,
    help: false,
  };
  const value = (i, flag) => {
    if (argv[i + 1] === undefined) throw new UsageError(`${flag} needs a value`);
    return argv[i + 1];
  };
  const number = (text, flag) => {
    const n = Number(text);
    if (text === "" || !Number.isFinite(n) || n < 0) throw new UsageError(`${flag} must be a number of 0 or more`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--local") o.base = DEFAULT_BASE;
    else if (a === "--realtime") o.realtime = true;
    else if (a === "--stop") o.stop = true;
    else if (a === "--hide") o.hide = true;
    else if (a === "--base") o.base = value(i++, a);
    else if (a === "--dev") o.dev = value(i++, a);
    else if (a === "--route") o.route = value(i++, a);
    else if (a === "--driver") o.driver = value(i++, a);
    else if (a === "--plan") o.plan = value(i++, a);
    else if (a === "--log") o.log = value(i++, a);
    else if (a === "--confirm") o.confirm = value(i++, a);
    else if (a === "--minutes") o.minutes = number(value(i++, a), a);
    else if (a === "--from-mile") o.fromMile = number(value(i++, a), a);
    else if (a === "--every") o.every = number(value(i++, a), a);
    else if (a === "--flush") o.flush = number(value(i++, a), a);
    else if (a === "--change") {
      const m = /^(.+)@(\d+(?:\.\d+)?)$/.exec(value(i++, a));
      if (!m) throw new UsageError("--change is <name>@<minute>, such as Sam@15");
      o.changes.push({ name: m[1], minute: Number(m[2]) });
    } else if (a === "--background") {
      const m = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/.exec(value(i++, a));
      if (!m || Number(m[2]) <= Number(m[1])) throw new UsageError("--background is <from>-<to> in minutes, such as 10-12");
      o.background.push({ from: Number(m[1]), to: Number(m[2]) });
    } else throw new UsageError(`unknown option ${a}`);
  }
  o.base = o.base.replace(/\/+$/, "");
  let url;
  try {
    url = new URL(o.base);
  } catch {
    throw new UsageError("--base must be a URL such as http://localhost:8787");
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new UsageError("--base must be an http or https URL");
  o.local = isHere(url);
  // Plain http carries the key in the clear: this computer only.
  if (!o.local && url.protocol !== "https:") throw new UsageError("plain http goes to a tracker on this computer only (localhost, 127.0.0.1 or [::1]); a deployed one is sent to over https");
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(o.dev)) throw new UsageError("--dev must be 16 to 64 of A-Z a-z 0-9 _ -");
  if (o.every < 1 || o.flush < o.every) throw new UsageError("--every must be 1 or more, and --flush at least --every");
  if (o.minutes <= 0) throw new UsageError("--minutes must be more than 0");
  return o;
}

/** This computer: what a made-up drive may always be sent to. */
function isHere(url) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/**
 * The key to upload with, never printed: TRACK_INGEST_KEY when it is long enough for the server
 * to take it, else API_ACCESS_KEY. From the environment when either name is set there (an empty
 * value too: that keeps a server/.env out), else from server/.env, with the same preference.
 */
function uploadKey() {
  const pick = (ingest, app) => (ingest.trim().length >= INGEST_KEY_MIN ? ingest.trim() : app.trim());
  const { TRACK_INGEST_KEY, API_ACCESS_KEY } = process.env;
  if (TRACK_INGEST_KEY !== undefined || API_ACCESS_KEY !== undefined) return pick(TRACK_INGEST_KEY ?? "", API_ACCESS_KEY ?? "");
  return pick(envFileValue("TRACK_INGEST_KEY"), envFileValue("API_ACCESS_KEY"));
}

// ───────────────────────────── the route ─────────────────────────────

/** y at x on a polyline of [x, y] knots, ascending in x; held at the ends. */
function along(knots, x, xi = 0, yi = 1) {
  if (x <= knots[0][xi]) return knots[0][yi];
  const last = knots[knots.length - 1];
  if (x >= last[xi]) return last[yi];
  let lo = 0;
  let hi = knots.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (knots[mid][xi] <= x) lo = mid;
    else hi = mid;
  }
  const a = knots[lo];
  const b = knots[hi];
  const f = b[xi] === a[xi] ? 0 : (x - a[xi]) / (b[xi] - a[xi]);
  return a[yi] + f * (b[yi] - a[yi]);
}

/** [lat, lon] at a road mile of a route. */
function positionAt(route, mile) {
  const knots = route.mi.map((m, i) => [m, route.line[i][0], route.line[i][1]]);
  return [along(knots, mile, 0, 2), along(knots, mile, 0, 1)];
}

function metres(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad;
  const dLon = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function bearing(a, b) {
  const rad = Math.PI / 180;
  const y = Math.sin((b[1] - a[1]) * rad) * Math.cos(b[0] * rad);
  const x = Math.cos(a[0] * rad) * Math.sin(b[0] * rad) - Math.sin(a[0] * rad) * Math.cos(b[0] * rad) * Math.cos((b[1] - a[1]) * rad);
  return ((Math.atan2(y, x) / rad) + 360) % 360;
}

const round = (x, digits) => Math.round(x * 10 ** digits) / 10 ** digits;

/**
 * The messages of one drive, oldest first, each with the moment it goes out. The car keeps to the
 * plan's moving clock from `fromMile` (no stops), as the app reports it: fixes, then uploads.
 */
export function planDrive(plan, o, departT) {
  const route = o.route ? plan.routes.find((r) => r.id === o.route) : (plan.routes.find((r) => r.id === plan.planRoute) ?? plan.routes[0]);
  if (!route) throw new UsageError(`no route "${o.route}" in the plan (it has ${plan.routes.map((r) => r.id).join(", ")})`);
  if (o.fromMile >= route.miles) throw new UsageError(`--from-mile is past the end of the ${route.id} route (${round(route.miles, 1)} mi)`);
  const s0 = along(route.moving, o.fromMile);
  const mileAt = (tau) => along(route.moving, s0 + tau, 1, 0);
  const inBackground = (t) => o.background.some((w) => t >= departT + w.from * 60_000 && t < departT + w.to * 60_000);
  const endT = departT + Math.round(o.minutes * 60_000);
  const fixes = [];
  for (let t = departT; t <= endT; t += o.every * 1000) {
    const tau = (t - departT) / 1000;
    const here = positionAt(route, mileAt(tau));
    const ahead = positionAt(route, mileAt(tau + 1));
    const mps = metres(here, ahead);
    fixes.push([t, round(here[0], 6), round(here[1], 6), round(mps, 2), 5, mps < 0.5 ? null : round(bearing(here, ahead), 1), inBackground(t) ? 1 : 0]);
  }
  // Drivers: the first one from the start, then each change at its minute.
  const legs = [{ name: o.driver, since: departT }, ...o.changes.map((c) => ({ name: c.name, since: departT + Math.round(c.minute * 60_000) }))]
    .filter((d) => d.since <= endT)
    .sort((a, b) => a.since - b.since);
  const driverAt = (t) => [...legs].reverse().find((d) => d.since <= t) ?? null;
  const run = { id: departT, active: true };
  const messages = [];
  let sentUpTo = -Infinity;
  const pending = [
    { t: departT, type: "start" },
    ...legs.map((d) => ({ t: d.since, type: "driver", name: d.name })),
  ];
  const health = (t, newest) => ({ fg: !inBackground(t), q: 0, bg: "always", awake: true, lastFixT: newest });
  for (let u = departT + o.flush * 1000; ; u += o.flush * 1000) {
    const at = Math.min(u, endT);
    const pts = fixes.filter((p) => p[0] > sentUpTo && p[0] <= at);
    const ev = pending.filter((e) => e.t > sentUpTo && e.t <= at);
    // The app sends a press or a change of driver at once; here it rides with the next upload.
    for (let i = 0; i < pts.length || (i === 0 && ev.length > 0); i += BATCH_MAX) {
      const chunk = pts.slice(i, i + BATCH_MAX);
      const newest = chunk.at(-1) ?? fixes.filter((p) => p[0] <= at).at(-1) ?? null;
      messages.push({
        at: at + 300,
        body: {
          v: 1,
          dev: o.dev,
          app: "replay",
          sentAt: at + 300,
          share: true,
          run,
          driver: driverAt(at),
          st: health(at, newest?.[0] ?? null),
          ...(i === 0 && ev.length > 0 ? { ev } : {}),
          pts: chunk,
          head: newest,
        },
      });
    }
    sentUpTo = at;
    if (at >= endT) break;
  }
  const last = fixes.at(-1);
  if (o.stop) {
    messages.push({
      at: endT + 2000,
      body: { v: 1, dev: o.dev, app: "replay", sentAt: endT + 2000, share: true, run: { ...run, active: false }, driver: driverAt(endT), st: health(endT, last[0]), ev: [{ t: endT + 2000, type: "stop" }], pts: [], head: last },
    });
  }
  if (o.hide) {
    messages.push({
      at: endT + 4000,
      body: { v: 1, dev: o.dev, app: "replay", sentAt: endT + 4000, share: false, run: o.stop ? { ...run, active: false } : run, driver: driverAt(endT), st: health(endT, last[0]), pts: [], head: null },
    });
  }
  const fromMi = o.fromMile;
  const toMi = mileAt((endT - departT) / 1000);
  return { route, fixes, messages, legs, fromMi, toMi, endT };
}

/**
 * The upload that brought a stored batch (a line of a stored log, or a batch the simulator made,
 * src/liveEngineSim.ts), as its phone sent it.
 */
export function uploadOf(b) {
  // A stored batch can hold one fix more than an upload may carry (the head rode along).
  const pts = b.pts.slice(0, BATCH_MAX);
  return {
    v: 1,
    dev: b.dev,
    sentAt: b.sentAt,
    share: b.share,
    run: b.run ?? null,
    driver: b.driver ?? null,
    ...(b.st ? { st: b.st } : {}),
    ...(Array.isArray(b.ev) && b.ev.length > 0 ? { ev: b.ev } : {}),
    pts,
    head: b.pts.at(-1) ?? null,
  };
}

/** The batches of a stored log as their phones sent them. */
export function logMessages(text) {
  const messages = [];
  let skipped = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let b;
    try {
      b = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (typeof b?.dev !== "string" || !Number.isFinite(b.sentAt) || typeof b.share !== "boolean" || !Array.isArray(b.pts)) {
      skipped++;
      continue;
    }
    messages.push({ at: null, body: uploadOf(b) });
  }
  return { messages, skipped };
}

// ───────────────────────────── sending ─────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Times one upload is offered before it is given up: a busy server is waited for, as the phone waits. */
const TRIES = 30;

/**
 * Offer one request until it is taken, as a phone does: on 429 (the server takes so many uploads
 * a second) or 503 it keeps what it sends, waits as long as the server asks (Retry-After, 1 s
 * without one) and sends the same again. `post` makes the request. `hopeless(reply)`: a 503 that
 * waiting cannot change, which is given up at once. { status, reply, waits, result }, `result`
 * being the X-Track-Result header (the doors for the GPS apps say there what became of it).
 */
async function offer(post, hopeless) {
  let waits = 0;
  for (;;) {
    const res = await post();
    let reply = null;
    try {
      reply = JSON.parse(await res.text());
    } catch {
      // not JSON
    }
    const done = (res.status !== 429 && res.status !== 503) || (res.status === 503 && hopeless(reply)) || waits + 1 >= TRIES;
    if (done) return { status: res.status, reply, waits, result: res.headers.get("x-track-result") };
    waits++;
    const asked = Number(res.headers.get("retry-after"));
    await sleep(Math.min(Number.isFinite(asked) && asked > 0 ? asked * 1000 : 1000, 10_000));
  }
}

/**
 * Send one upload as the app does (POST /api/track/ingest), offered again while the server asks
 * the phone to wait (offer). { status, reply, waits, result }. Also the demo's sender (demo.mjs).
 */
export function deliver(base, key, body) {
  const post = () =>
    fetch(`${base}/api/track/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { "x-api-key": key } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  // A server with no key says so, and goes on saying it until someone sets one: waiting would not help.
  return offer(post, (reply) => reply?.error === "ingest not configured");
}

/**
 * Send one message as OwnTracks does in its HTTP mode, through its door (POST
 * /api/track/owntracks, src/liveBridge.ts): signed in with the phone's user name and the upload
 * key, its user and device names in X-Limit-U and X-Limit-D. `phone` is { user, device };
 * `message` an OwnTracks message, such as { _type: "location", lat, lon, tst }. A message the
 * door asks it to keep (503) is sent again, as the app does (offer). A server with no upload key
 * cannot take one at all: given up at once. { status, reply, waits, result }: `result` says what
 * became of it (stored, heard, unapproved, ignored). Used by the demo (demo.mjs --bridge).
 */
export function deliverOwnTracks(base, key, phone, message) {
  const post = () =>
    fetch(`${base}/api/track/owntracks`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${phone.user}:${key}`).toString("base64")}`,
        "x-limit-u": phone.user,
        "x-limit-d": phone.device,
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(30_000),
    });
  return offer(post, (reply) => reply?.error === "bridge not configured");
}

/** What the command reads, sends and prints, and its clock, in one place (see main). */
const IO = { readStatus: (base) => readStatus(base), deliver, out: (line) => console.log(line), err: (line) => console.error(line), now: () => Date.now(), sleep };

function approveHint(dev, o) {
  return `device ${dev} is not approved there, so nothing it sends is stored. Approve it, then run this again:\n  node server/scripts/track-admin.mjs approve ${dev} ${o.local ? "--local" : `--base ${o.base}`}`;
}

/**
 * Send the messages in order, each when its moment comes with --realtime. `recheck` (a deployed
 * server, --realtime): asked every minute; text it answers stops the sending, and is said.
 */
async function sendAll(o, key, messages, recheck = null, io = IO) {
  let stored = 0;
  let events = 0;
  let waited = 0;
  let checked = io.now();
  const unapproved = new Set();
  for (const [i, m] of messages.entries()) {
    if (o.realtime && m.at !== null && m.at > io.now()) await io.sleep(m.at - io.now());
    if (recheck && io.now() - checked >= RECHECK_MS) {
      checked = io.now();
      const why = await recheck();
      if (why) {
        io.err(`Stopped after ${i} of ${messages.length} uploads: ${why}`);
        return 1;
      }
    }
    let r;
    try {
      r = await io.deliver(o.base, key, m.body);
      if (r.waits > 0) waited++;
    } catch (e) {
      io.err(`Could not reach ${o.base}: ${e?.cause?.code ?? e?.message ?? e} (${i} of ${messages.length} uploads sent)`);
      return 1;
    }
    if (r.status !== 200 || r.reply?.ok !== true) {
      io.err(`upload ${i + 1} of ${messages.length}: HTTP ${r.status}${r.reply?.error ? `: ${r.reply.error}` : ""}`);
      return 1;
    }
    if (r.reply.pub === "unapproved") unapproved.add(m.body.dev);
    else {
      stored += m.body.pts.length;
      events += m.body.ev?.length ?? 0;
    }
    if (r.reply.pub === "off") {
      io.err(`the tracker there is switched off ("track-admin.mjs enable ${o.local ? "--local" : `--base ${o.base}`}"), so nothing was stored`);
      return 1;
    }
    if (o.realtime && (i + 1) % 30 === 0) io.out(`  ${i + 1} of ${messages.length} uploads sent`);
  }
  io.out(
    `${messages.length} uploads answered 200${waited > 0 ? ` (${waited} sent again after the server asked them to wait, as a phone does)` : ""}; ` +
      `from approved phones ${stored} fixes and ${events} events (the server keeps each fix and event once)`
  );
  if (unapproved.size > 0) {
    for (const dev of unapproved) io.err(approveHint(dev, o));
    return 3;
  }
  return 0;
}

/**
 * The plan the drive follows: --plan, else the one this computer's settings make, as the server
 * makes it from the same settings (planFromEnv in src/livePlan.ts). { plan } or { problems }.
 */
async function drivePlan(o) {
  if (o.plan) return { plan: JSON.parse(readFileSync(o.plan, "utf8")) };
  const lp = await serverModule("livePlan.ts");
  const made = lp.planFromEnv(runSettingsHere(), { serverDir: SERVER_DIR });
  return made.ok ? { plan: made.plan } : { problems: made.problems };
}

/** What a deployed server's rule says for this drive, its operator status read again. */
async function deployedRule(o, drive, rev, argv, io) {
  const read = await io.readStatus(o.base);
  const span = { from: drive.fixes[0][0] - 60_000, until: Math.max(drive.endT, io.now()) + 60_000, start: drive.fixes[0][0] };
  return { rule: replayRule({ base: o.base, status: read.status, statusError: read.error, span, plan: rev, confirm: o.confirm, dev: o.dev, args: argv }), status: read.status, span };
}

/** What a rehearsal does there, and what puts the server back: said before the word, and after the drive. */
function rehearsalWords(o, drive, { rule, status, span }) {
  const host = new URL(o.base).hostname;
  const lines = [`This sends a made-up drive (${o.minutes} min of the ${drive.route.id} route, as ${o.dev}) to ${host}.`];
  if (rule.mode === "test") lines.push(`The public page there WILL show it, under the banner "${status.overrides.note}".`);
  else {
    const why = span.until < status.liveFrom ? `its public window opens only ${when(status.liveFrom)}` : `its public window closed ${when(status.liveUntil)}`;
    lines.push(`The public page there will NOT show it: ${why}. A preview link shows it.`);
  }
  lines.push("The log stored there will hold the made-up fixes until you run:", `  ${rule.after[0]}`, "then:", ...rule.after.slice(1).map((c) => `  ${c}`));
  lines.push('"status" must then show the default window, no banner, and no fixes.');
  return lines;
}

/**
 * The whole command, with what it reads and sends through `io` (the operator status, the uploads,
 * the two kinds of output, the clock), so that a test can give it a deployed server that is not
 * there, and drive --realtime without waiting. Resolves to the exit code.
 */
export async function main(argv, given = IO) {
  // What a test leaves out is the real thing.
  const io = { ...IO, ...given };
  const o = parseArgs(argv);
  if (o.help) {
    io.out(USAGE);
    return 0;
  }
  const key = uploadKey();
  if (o.log) {
    // A stored log goes to this computer only.
    if (!o.local) {
      const refused = replayRule({ base: o.base, log: true, dev: o.dev });
      io.err(`Nothing was sent: ${refused.why}`);
      return 1;
    }
    const { messages, skipped } = logMessages(readFileSync(o.log, "utf8"));
    const devices = new Set(messages.map((m) => m.body.dev));
    io.out(`Sending the ${messages.length} batches of ${o.log} (${devices.size} phone(s)${skipped ? `; ${skipped} unreadable lines left out` : ""}) to ${o.base}`);
    return sendAll(o, key, messages, null, io);
  }
  const made = await drivePlan(o);
  if (made.problems) {
    io.err(`This computer's settings make no plan to drive (node server/scripts/track-plan.mjs says more):\n${made.problems.map((p) => `  ${p}`).join("\n")}`);
    return 1;
  }
  const plan = made.plan;
  const now = io.now();
  const departT = o.realtime ? now + 2000 : now - Math.round(o.minutes * 60_000) - 5000;
  const drive = planDrive(plan, o, departT);
  // A deployed server: only under the rule, and only with its name typed as the word.
  let recheck = null;
  let after = null;
  if (!o.local) {
    const judged = await deployedRule(o, drive, plan.rev, argv, io);
    if (!judged.rule.ok) {
      if (judged.rule.type === undefined) {
        io.err(`Nothing was sent: ${judged.rule.why}`);
        return 1;
      }
      for (const line of rehearsalWords(o, drive, judged)) io.out(line);
      io.out(`If that is what you want, type exactly:\n  ${judged.rule.type}`);
      if (o.confirm !== null) io.err(`Nothing was sent: ${judged.rule.why}`);
      return 1;
    }
    after = rehearsalWords(o, drive, judged).slice(2);
    if (o.realtime) {
      recheck = async () => {
        const again = await deployedRule(o, drive, plan.rev, argv, io);
        return again.rule.ok ? null : again.rule.why;
      };
    }
  }
  // A first word from the phone, from before the drive, says whether it is approved there (and
  // registers it if it is new). Stamped before the drive: a phone's messages count in the order
  // it sent them, and a later stamp would make the whole drive older news.
  let first;
  try {
    first = await io.deliver(o.base, key, { v: 1, dev: o.dev, app: "replay", sentAt: departT - 1000, share: true, run: null, driver: null, pts: [], head: null });
  } catch (e) {
    io.err(`Could not reach ${o.base}: ${e?.cause?.code ?? e?.message ?? e}.${o.local ? ' Is the server running ("npm run dev" in server/)?' : ""}`);
    return 1;
  }
  if (first.status !== 200 || first.reply?.ok !== true) {
    const hint =
      first.status === 401
        ? " (the key here must match the server's: TRACK_INGEST_KEY or API_ACCESS_KEY)"
        : first.status === 503 && first.reply?.error === "ingest not configured"
          ? ' (the server has no key and is not in development mode: start it with "npm run dev", or set a key)'
          : "";
    io.err(`HTTP ${first.status}${first.reply?.error ? `: ${first.reply.error}` : ""}${hint}`);
    return 1;
  }
  if (first.reply.pub === "unapproved") {
    io.err(approveHint(o.dev, o));
    return 3;
  }
  const what = [
    "Start",
    `driver ${o.driver}`,
    ...o.changes.map((c) => `${c.name} from minute ${c.minute}`),
    ...o.background.map((w) => `app in the background from minute ${w.from} to ${w.to}`),
    ...(o.stop ? ["Stop"] : []),
    ...(o.hide ? ["Share live off"] : []),
  ];
  io.out(
    `${o.realtime ? "Driving" : "Sending"} ${o.minutes} min of the ${drive.route.id} route (mile ${round(drive.fromMi, 1)} to ${round(drive.toMi, 1)}) ` +
      `as ${o.dev} to ${o.base}: ${drive.fixes.length} fixes in ${drive.messages.length} uploads; ${what.join(", ")}`
  );
  const code = await sendAll(o, key, drive.messages, recheck, io);
  if (after) for (const line of after) io.out(line);
  return code;
}

function isMain(url) {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(e instanceof UsageError ? `${e.message} (try --help)` : `replay-track failed: ${e?.message ?? e}`);
      process.exitCode = 2;
    }
  );
}
