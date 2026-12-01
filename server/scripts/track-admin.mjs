#!/usr/bin/env node
/**
 * Operator command line for the live tracker's admin endpoint (POST /api/track/admin).
 *
 *   node server/scripts/track-admin.mjs <action> [key=value ...] [--base <url> | --local] [--json]
 *
 * The admin key is read from the TRACK_ADMIN_KEY environment variable, or from
 * server/.env next to this script. It is sent in a header and never printed.
 *
 * The server is named by --base or --local, else by TRACK_BASE in the environment or in
 * server/.env (lib/track-server.mjs). There is no default: with none of them nothing is
 * sent, and every command says on stderr which server it acts on before it does.
 *
 * Plain Node, no dependencies, so it runs from a fresh checkout.
 */
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { LOCAL_BASE, NO_SERVER, UsageError, chooseServer, envFileValue, serverLine } from "./lib/track-server.mjs";

/** GET /track/health alarms once a live run has been silent this long (ALARM_MS in liveHttp.ts). */
const SILENT_ALARM_S = 300;

const USAGE = `Live tracker admin

  node server/scripts/track-admin.mjs <action> [key=value ...] [--base <url> | --local] [--json]

Actions
  status                         devices, store, window, start/finish, settings
  plan                           the plan the server runs, in words: route, departure, plan time, stops
  approve <id>                   approve a device (full id from "status"; the first one becomes primary)
  unapprove <id>                 take approval away
  primary <id>                   make an approved device the primary
  forget <id>                    take one device that is not approved off the list (an approved one is refused)
  forget-pending                 take every device that is not approved off the list
  hide | show                    take everything off the public page / put it back
  disable | enable               switch the whole tracker off / on (nothing is stored while off; a hide from the car still counts)
  reset [force=true]             archive the stored fixes and start empty (devices, approvals and settings
                                 stay, except a forced start, a forced finish and an unfinish). With force=true,
                                 on a server that is not this computer, it also needs the word
                                 confirm=ARCHIVE while there is a run on the public page (in progress or
                                 finished) or the public window is open
  set key=value ...              change settings (see below)
  lock-start                     lock the start the server has worked out, as it has it at that moment, so
                                 that no later press or phone moves it; "set start=null" takes it back
  preview-url [hours=12]         print a private link that shows rehearsal drives (max 72 h)
  preview-token [hours=12]       the same, token only
  rotate-preview                 make every preview link handed out so far stop working
  export [--out <dir>] [--archived]
                                 download the stored log, fixes.ndjson (every fix, trip event and phone
                                 report as received, unchanged), into a new folder track-export-<time>
                                 here, or into --out; --archived also downloads the logs a reset set
                                 aside. Changes nothing on the server and overwrites no file. Prints each
                                 file's size and lines; "node server/scripts/track-log.mjs <file>" turns
                                 a log into GPX, CSV and a timeline

  A change that would take a run off the public page, finish it, take its finish back or move
  its start by more than a minute is refused first, with what it would do; the refusal says how
  to send it anyway (force=true, which every action takes).

  The crew can hide the car as well: while "Share live" is off on ANY approved phone, the
  public page is paused ("status" names the phone). It comes back when that switch goes on
  again, so approve only phones that ride along, and unapprove one that stays behind.

  "hide" covers only the time it is on: after "show", the road driven meanwhile is on the
  map again. To keep a stretch off the map for good, switch "Share live" off on EVERY phone
  in the car instead (a phone records nothing while its own switch is off; one left on keeps
  recording and fills the stretch in afterwards). The map then joins the two ends with a
  line along the planned road.

Settings for "set"
  start=<time> finish=<time>     force the start / finish; "null" returns to automatic. A forced start is
                                 held until the public window opens; Start presses are ignored while
                                 one is set
  unfinish=true                  undo the finish, forced or detected: the run carries on, and
                                 nothing recorded up to now can finish it again
  liveFrom=<time> liveUntil=<time>   the public window; "null" returns to the default
  driver=<name>                  force the driver name; "null" follows the phone again
  showSpeed=true|false|default   show the current speed on the page; the operator's choice is kept
                                 across restarts until "default" hands it back to TRACK_SHOW_SPEED
  delayS=<seconds>               publish with a delay (0 = live)
  etaMode=plan|paced
  note="text"                    banner on the page (up to 140 characters, but keep it to about 50:
                                 one line on a phone); "null" removes it
  sampleS=5 flushS=10 hbS=30     phone cadence in seconds

  <time> is "now", an offset from now with a unit such as -3m, +2h or -45s, epoch milliseconds
  (13 digits), a date with its zone such as 2030-05-01T01:33:00-04:00 (or Z), or a time exactly as
  "status" prints it ("Wed, May 1, 1:33:00 AM EDT": this year). Anything else is refused. The
  moment understood is printed, with its year, before anything is sent.

Options
  --base <url>   the server to talk to
  --local        the same as --base ${LOCAL_BASE} (this computer)
  --json         print the raw reply instead of the status table
  --out <dir>    export only: the folder to write into (made if missing)
  --archived     export only: the logs a reset set aside as well

Which server
  --base or --local (not both), else TRACK_BASE in the environment, else TRACK_BASE in server/.env.
  There is no default: with none of them nothing is sent. Every command says on stderr which
  server it acts on, and what named it, before it acts.
`;

const TIME_KEYS = new Set(["liveFrom", "liveUntil", "start", "finish"]);
const BOOL_KEYS = new Set(["showSpeed", "force", "unfinish"]);
const NUMBER_KEYS = new Set(["delayS", "hours", "cfg.sampleS", "cfg.flushS", "cfg.hbS"]);
const TEXT_KEYS = new Set(["id", "driver", "note", "etaMode", "confirm"]);
const CADENCE_KEYS = new Set(["sampleS", "flushS", "hbS"]);
const ACTIONS = {
  status: "status",
  plan: "plan",
  approve: "approve",
  unapprove: "unapprove",
  primary: "primary",
  forget: "forget",
  "forget-pending": "forgetPending",
  forgetPending: "forgetPending",
  hide: "hide",
  show: "show",
  disable: "disable",
  enable: "enable",
  reset: "reset",
  set: "set",
  "lock-start": "lockStart",
  lockStart: "lockStart",
  "preview-token": "previewToken",
  previewToken: "previewToken",
  "preview-url": "previewToken",
  "rotate-preview": "rotatePreview",
  rotatePreview: "rotatePreview",
  export: "export",
};
/** An export that has received nothing for this long is given up. */
const EXPORT_STALL_MS = 60_000;

// ───────────────────────────── arguments ─────────────────────────────

/**
 * Split argv into options, the action and its key=value words. `base` is what --base gave
 * (null: not given) and `localFlag` whether --local was; serverOf() makes the server of them.
 */
function parseArgs(argv) {
  const out = { base: null, localFlag: false, json: false, help: false, words: [], outDir: null, archived: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--json") out.json = true;
    else if (a === "--archived") out.archived = true;
    else if (a === "--out") {
      if (!argv[i + 1]) throw new UsageError("--out needs a folder");
      out.outDir = argv[++i];
    } else if (a.startsWith("--out=")) out.outDir = a.slice("--out=".length);
    else if (a === "--local") out.localFlag = true;
    else if (a === "--base") {
      if (!argv[i + 1]) throw new UsageError("--base needs a URL");
      out.base = argv[++i];
    } else if (a.startsWith("--base=")) out.base = a.slice("--base=".length);
    else if (a.startsWith("--")) throw new UsageError(`unknown option ${a}`);
    else out.words.push(a);
  }
  return out;
}

/**
 * The server to act on: { base, from, local } (local: it is this computer). --base or --local,
 * else TRACK_BASE. A UsageError when nothing names one, when --base and --local name two, or
 * when the key could not go there safely.
 */
function serverOf(args) {
  const chosen = chooseServer({ base: args.base, local: args.localFlag });
  if (!chosen) throw new UsageError(NO_SERVER);
  let url;
  try {
    url = new URL(chosen.base);
  } catch {
    throw new UsageError(`${chosen.from} must be a URL such as https://example.com`);
  }
  // The key travels in a header, so it only goes over TLS, or to this computer.
  const here = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && here)) {
    throw new UsageError("refusing to send the admin key without https (plain http is only allowed to localhost)");
  }
  return { base: chosen.base, from: chosen.from, local: here };
}

/** The offset of a zone as `when` prints it. */
const ZONE_HOURS = { EST: -5, EDT: -4 };

/** "Thu, Nov 26, 1:30:03 AM EST", as `when` prints it and in no other way, in the year it is now; null for anything else. */
function parsePrinted(text, now) {
  const m = /^\w{3}, (\w{3}) (\d{1,2}), (\d{1,2}):(\d\d):(\d\d) ([AP]M) (E[SD]T)$/.exec(text);
  if (!m) return null;
  const [, month, day, hour, minute, second, half, zone] = m;
  const year = new Date(now).toLocaleString("en-US", { timeZone: "America/New_York", year: "numeric" });
  const index = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ").indexOf(month);
  const t = Date.UTC(Number(year), index, Number(day), (Number(hour) % 12) + (half === "PM" ? 12 : 0) - ZONE_HOURS[zone], Number(minute), Number(second));
  // Printed back it must be the same text: a weekday, a zone or a day of the month that does
  // not go with the rest is a slip, not a time.
  return when(t) === text ? t : null;
}

/** "2026-11-26T01:33:00-05:00" (seconds optional, the zone not) → epoch ms; null for anything else. */
function parseIso(text) {
  const m = /^(20\d\d)-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.exec(text);
  if (!m) return null;
  const n = m.slice(1, 7).map((v) => Number(v ?? 0));
  const asUtc = new Date(Date.UTC(n[0], n[1] - 1, n[2], n[3], n[4], n[5]));
  // Feb 30 and 24:00 roll over to another day instead of failing.
  if (asUtc.toISOString().slice(0, 19) !== `${text.slice(0, 16)}:${m[6] ?? "00"}`) return null;
  const t = Date.parse(text);
  return Number.isNaN(t) ? null : t;
}

/**
 * A moment that can be read in one way only → epoch ms. Date.parse is not asked to guess: it
 * reads a date without a year, and a bare -10 (the m forgotten), as the year 2001.
 */
function parseTime(key, text, now) {
  if (text === "now") return now;
  const rel = /^([+-])(\d+(?:\.\d+)?)(s|m|h|d)$/.exec(text);
  if (rel) {
    const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[rel[3]];
    return Math.round(now + (rel[1] === "-" ? -1 : 1) * Number(rel[2]) * unit);
  }
  if (/^\d{13}$/.test(text)) return Number(text);
  const t = parseIso(text) ?? parsePrinted(text, now);
  if (t === null) {
    throw new UsageError(
      `${key}: cannot tell which moment "${text}" is, so nothing was sent. Use now, -3m or +2h (with the unit), 13-digit epoch ms, ` +
        `a date with its zone such as ${iso(now)}, or a time exactly as "status" prints it.`
    );
  }
  return t;
}

function parseBool(key, text) {
  if (/^(true|yes|on|1)$/i.test(text)) return true;
  if (/^(false|no|off|0)$/i.test(text)) return false;
  throw new UsageError(`${key} must be true or false${key === "showSpeed" ? ", or default (as TRACK_SHOW_SPEED has it)" : ""}`);
}

/** One key=value word as the typed value the server expects for that key. */
function parseValue(key, text, now) {
  const empty = text === "" || text === "null";
  // The speed switch back where the server's setting puts it: the server takes null for that.
  if (key === "showSpeed" && text === "default") return null;
  if (TIME_KEYS.has(key)) {
    // "null" clears a time; nothing after the = is more likely a paste that failed.
    if (text === "") throw new UsageError(`${key}= needs a time, or null to go back to automatic`);
    return empty ? null : parseTime(key, text, now);
  }
  if (BOOL_KEYS.has(key)) return parseBool(key, text);
  if (NUMBER_KEYS.has(key)) {
    const n = Number(text);
    if (empty || !Number.isFinite(n)) throw new UsageError(`${key} must be a number`);
    return n;
  }
  // Text keys are never guessed at: an all-digit device id must stay a string.
  if (TEXT_KEYS.has(key)) return (key === "driver" || key === "note") && empty ? null : text;
  if (empty) return null;
  if (text === "true" || text === "false") return text === "true";
  return /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : text;
}

/** Build the request body from the action and its words. */
function buildBody(action, words, now) {
  const body = { action };
  for (const word of words) {
    const eq = word.indexOf("=");
    if (eq === -1) {
      // A bare word is the device id for the actions that take one.
      if (!["approve", "unapprove", "primary", "forget"].includes(action) || body.id !== undefined) {
        throw new UsageError(`expected key=value, got "${word}"`);
      }
      body.id = word;
      continue;
    }
    let key = word.slice(0, eq);
    if (action === "set" && CADENCE_KEYS.has(key)) key = `cfg.${key}`;
    const value = parseValue(key, word.slice(eq + 1), now);
    const dot = key.indexOf(".");
    if (dot === -1) body[key] = value;
    else (body[key.slice(0, dot)] ??= {})[key.slice(dot + 1)] = value;
  }
  return body;
}

// ───────────────────────────── the key ─────────────────────────────

/** TRACK_ADMIN_KEY from the environment, else from server/.env. Never logged. */
function adminKey() {
  if (process.env.TRACK_ADMIN_KEY) return process.env.TRACK_ADMIN_KEY.trim();
  return envFileValue("TRACK_ADMIN_KEY");
}

// ───────────────────────────── formatting ─────────────────────────────

const dash = "—";

function count(n) {
  return Number(n).toLocaleString("en-US");
}

function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** A length of time in the two largest units that matter: "45 s", "3 min 10 s", "2 h 5 min", "3 d 4 h". */
function span(ms) {
  const s = Math.round(Math.abs(ms) / 1000);
  if (s < 90) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 90) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

/** How long before `now` (the SERVER's clock) something happened. */
function ago(t, now) {
  if (t === null || t === undefined) return dash;
  const d = now - t;
  // A phone clock ahead of the server shows up here; say so instead of printing "-3 s ago".
  if (d < -1500) return `${span(d)} ahead`;
  return d < 1500 ? "just now" : `${span(d)} ago`;
}

/** "Thu, Nov 26, 1:30:03 AM EST": always Eastern, whatever this computer is set to (parsePrinted reads it back). */
function when(t, more = {}) {
  if (t === null || t === undefined) return dash;
  const text = new Date(t).toLocaleString("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
    ...more,
  });
  return text.replace(/\s/g, " "); // some versions of Node put a narrow space before AM / PM
}

/** The same moment to the millisecond, in a form "set" reads: "2026-11-26T01:30:03-05:00". */
function iso(t) {
  const hours = when(t).endsWith("EDT") ? 4 : 5;
  const text = new Date(t - hours * 3_600_000).toISOString().slice(0, -1);
  return `${text.replace(/\.000$/, "")}-0${hours}:00`;
}

/** A time as `when` prints it, with the form that can be pasted into "set" beside it. */
function paste(t) {
  return Number.isFinite(t) ? `${when(t)}  = ${iso(t)}` : dash;
}

function yesNo(v) {
  return v ? "yes" : "no";
}

/**
 * The free GPS apps a phone may report with instead of the project's app. The server names the
 * app in such a phone's `app` (src/liveBridge.ts). Such a phone sends positions and nothing else.
 * The operator page and lib/track-rules.mjs keep copies of their own.
 */
const PLAIN_APPS = { owntracks: "OwnTracks", traccar: "Traccar Client" };

/** The app's name for a phone that reports with OwnTracks or Traccar Client, else null. */
function plainApp(d) {
  return typeof d?.app === "string" && Object.hasOwn(PLAIN_APPS, d.app) ? PLAIN_APPS[d.app] : null;
}

function phoneHealth(d, now) {
  const app = plainApp(d);
  if (app !== null) return `${app}: positions only (no health report, no Start button, no Share live switch)`;
  const st = d.st;
  if (!st) return dash;
  const parts = [st.fg ? "foreground" : "BACKGROUND", st.awake ? "awake" : "screen may sleep", `location ${st.bg}`, `${st.q} queued`];
  if (st.lastFixT !== null) parts.push(`gps ${ago(st.lastFixT, now)}`);
  return parts.join(", ");
}

/** Rows of cells as left-aligned columns. */
function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  return rows.map((r) => r.map((c, i) => String(c).padEnd(widths[i])).join("  ").trimEnd());
}

function deviceRows(devices, now) {
  const rows = [["CODE", "APPROVED", "PRIMARY", "LAST SEEN", "SHARE", "RUN", "DRIVER", "POINTS", "LAST FIX", "MAX GAP"]];
  for (const d of devices) {
    rows.push([
      d.code,
      yesNo(d.approved),
      yesNo(d.primary),
      ago(d.lastSeen, now),
      d.share ? "on" : "OFF",
      d.run ? (d.run.active ? "active" : "stopped") : dash,
      d.driver ?? dash,
      count(d.points),
      ago(d.lastFixT, now),
      d.points > 1 ? span(d.maxGapS * 1000) : dash,
    ]);
  }
  return table(rows);
}

/** What ended the run, as the engine names it (status.finishBy), in words. */
const FINISHED_BY = {
  near: "detected: a fix at the hotel",
  stop: "detected: Stop pressed by the hotel",
  still: "detected: parked by the hotel",
  left: "detected: came to the hotel and drove off again",
  admin: "forced",
};

/** True for a server from before 1.0.6: it holds no forced start back, and its status is as late as a delayed page. */
function before106(s) {
  return /^1\.0\.[0-5]$/.test(s.serverVersion ?? "");
}

/**
 * What becomes of a start set by hand that has not begun the public run: from 1.0.6 on it
 * begins it at the set time or when the public window opens, whichever is later, and never
 * when that moment is after the window's end. null when there is nothing of the kind to say.
 * (A start in the status that is not the one set is left over from before the primary
 * phone's Share live went off: it does not mean that the one set has begun.)
 */
function waitingStart(s, carHides) {
  const at = s.overrides?.start;
  if (!Number.isFinite(at) || s.start === at || !s.enabled) return null;
  const set = `set for ${when(at)}; `;
  const unlessHidden = s.hidden || carHides ? ", if the page is not hidden then" : "";
  const delayS = s.overrides.delayS ?? 0;
  // Before 1.0.6 nothing but the set time and the publication delay counts. Once both have
  // passed, the run has begun (or the primary phone's Share live is off and it begins once
  // that is back on).
  if (before106(s)) {
    const shows = at + delayS * 1000;
    return shows > s.now ? `${set}the public page shows a started run from ${when(shows)}${unlessHidden}, window or not: this server does not hold it back` : null;
  }
  const opens = Math.max(at, s.liveFrom);
  if (opens > s.liveUntil) {
    return `${set}the public page will NOT show it: the public window ${s.now > s.liveUntil ? "has closed" : "closes before then"}`;
  }
  if (opens <= s.now) return null;
  return (
    `${set}the public page shows it ${at > s.liveFrom ? "at that time" : `when the public window opens, ${when(opens)}`}` +
    `${delayS > 0 ? `, plus the ${delayS} s delay` : ""}${unlessHidden}; Start presses are ignored meanwhile`
  );
}

/**
 * Who may upload, as the server is configured (`uploads` in its status; a server from before
 * it says nothing, and then neither does this). null when there is nothing to say.
 */
function uploadsText(u) {
  if (!u || typeof u !== "object") return null;
  if (u.gate === "open") return "open to anyone: development mode, no key set";
  if (u.gate === "closed") return "REFUSED: no key is set on this server";
  if (u.gate !== "key") return null;
  const which = u.appKey && u.ingestKey ? "the app's key or the upload key" : u.ingestKey ? "the upload key" : "the app's key";
  return `need a key (${which})`;
}

/**
 * Whether OwnTracks and Traccar Client can report (`bridge` in the status; a server from before
 * those doors says nothing, and then neither does this). They take the upload key only, and
 * Traccar Client carries it in its server address.
 */
function bridgeText(b) {
  if (!b || typeof b !== "object") return null;
  if (!b.on) return "off: no upload key (TRACK_INGEST_KEY)";
  return b.urlSafe ? "OwnTracks and Traccar Client can report" : "OwnTracks can report; Traccar Client cannot: the upload key has characters that do not go into a web address";
}

/** What one of those doors received since the server started, as the operator page says it. */
function tallyText(t, now) {
  if (!t.requests && !t.unauthorized) return "nothing yet";
  const n = (v, what) => `${count(v ?? 0)} ${what}${v === 1 ? "" : "s"}`;
  const bits = [n(t.requests, "request"), n(t.positions, "position")];
  if (t.beats) bits.push(`${count(t.beats)} without a position`);
  if (t.ignored) bits.push(`${count(t.ignored)} ignored (unreadable)`);
  if (t.encrypted) bits.push(`${count(t.encrypted)} encrypted (take the encryption key out of the app)`);
  if (t.unapproved) bits.push(`${count(t.unapproved)} from a phone not approved`);
  if (t.held) bits.push(`${count(t.held)} held back (503)`);
  if (t.unauthorized) bits.push(`${count(t.unauthorized)} refused (401)`);
  if (Number.isFinite(t.lastAt)) bits.push(`the last ${ago(t.lastAt, now)}`);
  return bits.join(", ");
}

/**
 * Who put the speed switch where it is: the operator (kept across restarts), or the server's
 * setting. Said only by a server that has the setting (it reports what the page shows).
 */
function speedWhy(s) {
  if (s.overrides?.speedSet === true) return " (the operator's choice)";
  return s.reveal && typeof s.reveal === "object" ? " (TRACK_SHOW_SPEED)" : "";
}

function printStatus(s, base) {
  const now = s.now;
  const o = s.overrides ?? {};
  const lines = [];
  lines.push(`Live tracker at ${base}${s.serverVersion ? `   (server ${s.serverVersion})` : ""}`);
  lines.push(`  server time   ${when(now)}`);
  // The public page is paused by the operator's hide, and just as much from the car: while
  // "Share live" is off on ANY approved phone (the in-car hide; the server lists them in
  // `carHiddenBy`). Name the phones, so that it can be put right.
  const hiding = s.devices.filter((d) => (s.carHiddenBy ?? []).includes(d.id));
  const hidingPhones = hiding.map((d) => `${d.code} (${d.primary ? "primary" : "spare"})`).join(" and ");
  lines.push(
    `  state         ${s.enabled ? "on" : "OFF (disabled)"}${s.hidden ? ", HIDDEN from the public page" : ""}` +
      `${hiding.length > 0 ? `, HIDDEN by the car: "Share live" is off on ${hidingPhones}` : ""}`
  );
  if (hiding.length > 0) lines.push("                switch it back on in the app, or unapprove a phone that is not riding along");
  // GET /track/health answers 503 once a run on the public page has been silent for five
  // minutes, unless the tracker is disabled. That is said here whatever `health.ok` reads:
  // a server from before its status counted the silence still reports ok.
  const silentS = s.health?.liveSilentS;
  const silent = s.enabled && Number.isFinite(silentS) && silentS >= SILENT_ALARM_S;
  if (s.health && (!s.health.ok || silent)) {
    lines.push(
      `  health        NOT OK${s.health.bootFailed ? " (the stored fixes could not be replayed)" : ""}` +
        `${silent ? `: the car has been silent for ${span(silentS * 1000)} (/track/health answers 503)` : ""}`
    );
  }
  if (s.health?.engineError) lines.push(`  engine error  ${s.health.engineError}`);
  lines.push(
    `  plan          depart ${when(s.plan.depart)}, ${s.plan.route}, ` +
      `${(s.plan.totalS / 3600).toFixed(1)} h, rev ${s.plan.rev}`
  );
  if (s.plan.sample === true) {
    lines.push('                SAMPLE PLAN: no departure is set (TRACK_DEPART); the public page says "Sample plan" and shows no run');
  }
  lines.push(`  public window ${when(s.liveFrom)}  to  ${when(s.liveUntil)}`);
  const uploads = uploadsText(s.uploads);
  if (uploads !== null) lines.push(`  uploads       ${uploads}`);
  const others = bridgeText(s.bridge);
  if (others !== null) lines.push(`  other apps    ${others}`);
  // An estimated start is the fallback for a dead GPS in the garage or a late Start press:
  // the one to check and, if it is off, to set by hand.
  // With the primary phone's Share live off the server keeps no public run and s.start is
  // left over from before, so a start set by hand is printed as it is set.
  const primaryHides = hiding.some((d) => d.primary);
  const forced = Number.isFinite(o.start);
  const waiting = waitingStart(s, hiding.length > 0);
  const startAt = !forced ? s.start : !waiting && (s.start === o.start || primaryHides) ? o.start : null;
  const startNote = forced
    ? startAt === null && !waiting
      ? `  (forced: ${when(o.start)})`
      : "  (forced)"
    : s.startEstimated
      ? "  (ESTIMATED: check it, and set start=<time> if it is off)"
      : "";
  // From 1.0.6 on the status is as of now, and the page follows the publication delay later.
  const pageIn =
    Number.isFinite(startAt) && s.enabled && !s.hidden && hiding.length === 0 && !before106(s)
      ? Math.max(startAt, s.liveFrom) + (o.delayS ?? 0) * 1000 - now
      : 0;
  lines.push(`  start         ${paste(startAt)}${startNote}${pageIn > 0 && o.delayS > 0 ? `  on the page in ${span(pageIn)} (delay ${o.delayS} s)` : ""}`);
  if (primaryHides) lines.push("                as last known: the primary phone's Share live is off");
  // A server before 1.0.6 does not hold a forced start back until the public window opens:
  // the public page shows a started run at once (there the status has a start before the
  // window opens), unless the page is hidden or the tracker switched off.
  if (forced && Number.isFinite(s.start) && now < s.liveFrom && s.enabled && !s.hidden && hiding.length === 0) {
    lines.push('                the public page shows a started run NOW, before the window opens: a forced start does not wait for it ("set start=null" takes it back)');
  }
  if (waiting) lines.push(`                ${waiting} ("set start=null" takes it back)`);
  lines.push(`  finish        ${paste(s.finish)}${o.finish ? "  (forced)" : s.finish && s.finishBy ? `  (${FINISHED_BY[s.finishBy] ?? s.finishBy})` : ""}`);
  if (o.noAutoFinishBefore) lines.push(`  unfinished    ${when(o.noAutoFinishBefore)}  (nothing recorded before then can finish the run)`);
  // A drive on record that the public view has no run for: a rehearsal outside the public
  // window, one the start rules (or, before 1.0.6, the delay) keep off the page, one made
  // while a start is set by hand for later, or one the engine keeps no public view of (the
  // primary phone's Share switch is off). `start` above is the public view and is empty for
  // it, so this is the line a test drive is judged by. Left out when the public view has a
  // run of its own, whatever a preview link would make of the same data.
  const run = s.run;
  if (run && Number.isFinite(run.start) && !Number.isFinite(s.start)) {
    lines.push(
      `  on record     a drive started ${when(run.start)}` +
        `${run.startKind === "estimated" ? " (no Start press on record: taken from its first fix)" : ""}` +
        // "Finished" means arrived at the hotel: a Stop press anywhere else does not finish a run.
        `${Number.isFinite(run.finish) && run.finish !== null ? `, finished ${when(run.finish)}` : ", no finish at the hotel"}`
    );
    if (!s.enabled) {
      // Switched off, the feed answers "off" to a preview link as well.
      lines.push('                the tracker is disabled: nothing shows it, not even a preview link, until "enable"');
    } else {
      const why =
        now < s.liveFrom || now > s.liveUntil
          ? "outside the public window"
          : s.hidden || hiding.length > 0
            ? "hidden"
            : forced && o.start > now
              ? "not on the public page: a start is set by hand for later, so Start presses are ignored until then"
              : `not on the public page (no start at the garage yet${before106(s) ? ", or the delay has not passed" : ""})`;
      lines.push(`                ${why}: only a preview link shows it (preview-url)`);
    }
  }
  if (s.overrides) {
    lines.push(
      `  page          speed ${o.showSpeed ? "shown" : "hidden"}${speedWhy(s)}, delay ${o.delayS} s, finish estimate "${o.etaMode}", ` +
        `forced driver ${o.driver ?? dash}`
    );
    lines.push(`  banner        ${o.note ?? dash}`);
  }
  if (s.cfg) lines.push(`  phone cadence sample ${s.cfg.sampleS} s, send ${s.cfg.flushS} s, heartbeat ${s.cfg.hbS} s`);

  lines.push("", `Devices (${s.devices.length})`);
  if (s.devices.length === 0) lines.push("  none yet: turn on \"Share live\" in the app, or start OwnTracks or Traccar Client");
  else {
    const rows = deviceRows(s.devices, now);
    s.devices.forEach((d, i) => {
      if (i === 0) lines.push(`  ${rows[0]}`);
      lines.push(`  ${rows[i + 1]}`);
      // A phone with OwnTracks or Traccar Client cannot show its code: the app is named beside its
      // id, which begins with the phone's name in that app.
      const app = plainApp(d) ?? (d.app ? `app ${d.app}` : null);
      lines.push(`      id ${d.id}   first seen ${when(d.firstSeen)}${app ? `   ${app}` : ""}`);
      lines.push(`      phone: ${phoneHealth(d, now)}`);
    });
  }

  const st = s.store;
  lines.push("", "Store");
  lines.push(`  ${count(st.points)} fixes, ${bytes(st.bytes)}, last write ${ago(st.lastAppend, now)}`);
  const ms = (v) => (v === null || v === undefined ? dash : `${v} ms`);
  lines.push(`  replay ${ms(st.replayMs)}, fold ${ms(st.foldMs)}, ${st.dir}`);
  if (s.health?.badLines) lines.push(`  ${s.health.badLines} unreadable line(s) were skipped at the last start`);
  lines.push(`  last error    ${st.lastError ? `${st.lastError}${s.health?.lastErrorAt ? ` (${ago(s.health.lastErrorAt, now)})` : ""}` : "none"}`);

  if (s.sinceBoot) {
    const c = s.sinceBoot;
    lines.push("", "Since the server started");
    lines.push(
      `  ${count(c.ingest)} uploads: ${count(c.points)} fixes stored, ${count(c.duplicates)} duplicates, ` +
        `${count(c.droppedPoints)} unusable, ${count(c.futurePoints)} future-stamped, ${count(c.overCap)} over the cap`
    );
    lines.push(
      `  ${count(c.events)} events stored, ${count(c.droppedEvents)} unusable; ${count(c.badFields)} malformed fields; ` +
        `${count(c.rejected)} rejected (400), ${count(c.unauthorized)} without a valid key, ` +
        `${count(c.storeFailed)} store failures, ${count(c.ingestBusy)} over budget, ${count(c.publicShed)} page requests shed`
    );
    // What came in by the doors for the other apps (they count in the lines above as well).
    const b = s.bridge;
    if (b && typeof b === "object" && b.on) {
      for (const [app, name] of Object.entries(PLAIN_APPS)) {
        if (b[app] && typeof b[app] === "object") lines.push(`  ${name}: ${tallyText(b[app], now)}`);
      }
    }
  }
  const p = s.proc;
  if (p && typeof p === "object") {
    lines.push(
      `  up ${span(p.uptimeS * 1000)}, Node ${p.node}, ${p.rssMb} MB of memory (JavaScript ${p.heapMb} of ${p.heapLimitMb} MB)` +
        `${Number.isFinite(p.diskFreeMb) ? `, ${count(p.diskFreeMb)} MB of disk free` : ""}`
    );
    if (p.rejections > 0) lines.push(`  ${count(p.rejections)} unhandled error(s), the last: ${p.lastRejection}`);
  }
  console.log(lines.join("\n"));
}

// ───────────────────────────── main ─────────────────────────────

function explain(status, error, action) {
  if (status === 400 && error === "unknown setting: force") return "this server is older than 1.0.7, which asks nothing: repeat the command without force=true";
  // The actions a server may not know yet, each before the general word for an unknown one.
  if (status === 400 && error === "unknown action" && action === "export") return "this server is older than 1.0.10, which brought export: its log cannot be downloaded this way";
  if (status === 400 && error === "unknown action" && action === "plan") return "this server is older than this command: it runs the plan file as it is (see the plan line of status)";
  if (status === 400 && error === "unknown action") return "this server is older than this command (lock-start came with 1.0.7: use set start=<time>)";
  if (status === 404 && error === "unknown device") return 'no phone with that id has reported to this server: copy the full id from "status"';
  if (status === 503 && typeof error === "string" && error.startsWith("not configured")) {
    return 'fix the settings it names on the server, then restart it; "node server/scripts/track-plan.mjs" tries them out first';
  }
  if (status === 401) return "the key was refused: does TRACK_ADMIN_KEY here match the one on the server?";
  if (status === 404) return "no admin endpoint there: the server has no TRACK_ADMIN_KEY of 32+ characters, or the tracker is off (TRACK_ENABLED=false)";
  // The right key is never locked out, so a 429 means this key is wrong as well.
  if (status === 429) return "the key was refused, and wrong keys are locked out for a minute: does TRACK_ADMIN_KEY here match the one on the server?";
  return null;
}

/** POST one request: { status, ok, reply (null when it is not JSON) }, or null when the server could not be reached (said). */
async function send(base, key, body) {
  try {
    const res = await fetch(`${base}/api/track/admin`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-track-admin": key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(70_000),
    });
    const text = await res.text();
    let reply;
    try {
      reply = JSON.parse(text);
    } catch {
      reply = null;
    }
    return { status: res.status, ok: res.ok, reply };
  } catch (e) {
    console.error(`Could not reach ${base}: ${e?.cause?.code ?? e?.cause?.message ?? e?.message ?? "request failed"}`);
    return null;
  }
}

/** A word as it has to be typed in a shell. */
function shellWord(text) {
  return /^[\w.:=+/-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
}

/** The server held a change back because of what it would do to the public run: say what, and how to send it anyway. */
function sayGuarded(reply, typed, body, args) {
  console.error(`NOT DONE: ${reply.error}`);
  const view = (v) => `${v.state ?? "?"}, start ${paste(v.start)}, finish ${paste(v.finish)}`;
  if (reply.before) console.error(`  public run now    ${view(reply.before)}`);
  if (reply.after) console.error(`  with the change   ${view(reply.after)}`);
  // Times as they were understood: "now" or -3m typed again would be another moment.
  const words = typed
    .filter((w) => !w.startsWith("force="))
    .map((w) => {
      const key = w.slice(0, Math.max(0, w.indexOf("=")));
      return shellWord(TIME_KEYS.has(key) && Number.isFinite(body[key]) ? `${key}=${iso(body[key])}` : w);
    });
  // The server is named in the command, so that it goes where this one went from any shell.
  console.error(`If that is what you want, type exactly:\n  node server/scripts/track-admin.mjs ${words.join(" ")} force=true --base ${args.base}`);
  if (body.unfinish === true && Number.isFinite(reply.before?.finish)) console.error(`Afterwards "set finish=${iso(reply.before.finish)}" puts this finish back.`);
}

function sayRefused(res, action) {
  console.error(`HTTP ${res.status}${res.reply?.error ? `: ${res.reply.error}` : ""}`);
  // A server that is not configured gives every problem: each on a line of its own.
  const problems = Array.isArray(res.reply?.problems) ? res.reply.problems.filter((p) => typeof p === "string") : [];
  if (problems.length > 1) for (const p of problems) console.error(`  ${p}`);
  const hint = explain(res.status, res.reply?.error, action);
  if (hint) console.error(hint);
}

// ───────────────────────────── export ─────────────────────────────

/** A folder name from a moment: "track-export-2030-05-03T12-00-00Z". */
function exportFolder(t) {
  return `track-export-${new Date(t).toISOString().slice(0, 19).replace(/:/g, "-")}Z`;
}

/** A path as it is best typed from here: relative when it is below this folder. */
function typed(path) {
  const rel = relative(process.cwd(), path);
  return shellWord(rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path);
}

/**
 * Download one log into `dir`, through `<name>.part` and a rename once every byte is in: what
 * is under the log's own name is always a whole copy. { ok, bytes, lines, torn } or
 * { ok: false, status, reply } (status 0: the copy failed on its way, said).
 */
async function download(base, key, name, dir) {
  const part = join(dir, `${name}.part`);
  const ctl = new AbortController();
  let timer = setTimeout(() => ctl.abort(), EXPORT_STALL_MS);
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ctl.abort(), EXPORT_STALL_MS);
  };
  let created = false;
  try {
    const res = await fetch(`${base}/api/track/admin`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-track-admin": key },
      body: JSON.stringify({ action: "export", file: name }),
      signal: ctl.signal,
    });
    const expected = Number(res.headers.get("x-track-log-bytes") ?? NaN);
    if (!res.ok || res.headers.get("x-track-log") !== name || !Number.isSafeInteger(expected)) {
      const text = await res.text().catch(() => "");
      let reply = null;
      try {
        reply = JSON.parse(text);
      } catch {
        // not JSON: an error page from something in between
      }
      return { ok: false, status: res.status, reply };
    }
    let received = 0;
    let newlines = 0;
    let last = -1;
    const counter = new Transform({
      transform(chunk, _encoding, cb) {
        alive();
        received += chunk.length;
        for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) newlines++;
        if (chunk.length > 0) last = chunk[chunk.length - 1];
        cb(null, chunk);
      },
    });
    // "wx": nothing that is there is ever overwritten. flush: on the disk before the rename.
    const sink = createWriteStream(part, { flags: "wx", flush: true });
    sink.once("open", () => {
      created = true;
    });
    await pipeline(Readable.fromWeb(res.body), counter, sink);
    if (received !== expected) throw new Error(`${count(received)} of the ${count(expected)} bytes arrived`);
    renameSync(part, join(dir, name));
    const torn = received > 0 && last !== 10;
    return { ok: true, bytes: received, lines: newlines + (torn ? 1 : 0), torn };
  } catch (e) {
    if (created) rmSync(part, { force: true });
    const why = ctl.signal.aborted ? `nothing arrived for ${EXPORT_STALL_MS / 1000} s` : (e?.cause?.code ?? e?.cause?.message ?? e?.message ?? "request failed");
    console.error(`${name}: the copy failed on its way (${why}); nothing was kept of it`);
    return { ok: false, status: 0, reply: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * export: the current log, and with --archived the ones a reset set aside, into a new folder (or
 * --out). Asks the server which logs there are first, and overwrites nothing: an earlier copy may
 * be the only one left of a log the server no longer has.
 */
async function exportLogs(args, key) {
  const listed = await send(args.base, key, { action: "export", list: true });
  if (!listed) return 1;
  if (!listed.ok || !Array.isArray(listed.reply?.logs)) {
    sayRefused(listed, "export");
    return 1;
  }
  const { logs } = listed.reply;
  const current = logs.find((l) => l.current);
  const archived = logs.filter((l) => !l.current);
  const wanted = [...(current ? [current] : []), ...(args.archived ? archived : [])];
  const more = !args.archived && archived.length > 0 ? `${archived.length} log(s) set aside by a reset are there too: add --archived` : "";
  if (wanted.length === 0) {
    console.error(`Nothing to export at ${args.base}: no log has been stored since the last reset${more ? `; ${more}` : ""}.`);
    return 1;
  }
  const dir = resolve(args.outDir ?? exportFolder(Number.isFinite(listed.reply.now) ? listed.reply.now : Date.now()));
  const taken = wanted.filter((l) => existsSync(join(dir, l.name)) || existsSync(join(dir, `${l.name}.part`)));
  if (taken.length > 0) {
    console.error(`Nothing was exported: ${dir} holds ${taken.map((l) => l.name).join(" and ")} already. Name another folder with --out.`);
    return 1;
  }
  mkdirSync(dir, { recursive: true });
  console.log(`Export from ${args.base}${listed.reply.serverVersion ? ` (server ${listed.reply.serverVersion})` : ""} into ${dir}`);
  const rows = [["FILE", "BYTES", "SIZE", "LINES"]];
  const notes = [];
  let failed = 0;
  for (const log of wanted) {
    const got = await download(args.base, key, log.name, dir);
    if (!got.ok) {
      failed++;
      if (got.status !== 0) sayRefused(got, "export");
      continue;
    }
    rows.push([log.name, count(got.bytes), bytes(got.bytes), count(got.lines)]);
    if (got.torn) notes.push(`${log.name} ends part way through a line (a write that a failure cut off): track-log.mjs reports it and skips it`);
  }
  if (rows.length > 1) for (const row of table(rows)) console.log(`  ${row}`);
  for (const note of notes) console.log(`  ${note}`);
  if (more) console.log(`  ${more}`);
  const first = rows.length > 1 ? join(dir, rows[1][0]) : null;
  if (first) console.log(`GPX, CSV and a timeline of a log: node server/scripts/track-log.mjs ${typed(first)}`);
  if (failed > 0) {
    console.error(`${failed} of the ${wanted.length} logs could not be exported (see above); run export again with another --out.`);
    return 1;
  }
  return 0;
}

/**
 * A forced reset is the one command that can empty the public page in the middle of the run.
 * So on a server that is not this computer it needs a second word while the status shows
 * something to lose. Returns true when the reset may be sent.
 */
async function mayReset(args, key) {
  const res = await send(args.base, key, { action: "status" });
  if (!res) return false;
  const s = res.reply;
  // A reply without the window is not the tracker's status, and says nothing about a run.
  if (!res.ok || !Number.isFinite(s?.liveFrom) || !Number.isFinite(s.liveUntil)) {
    sayRefused(res);
    console.error("Nothing was reset: the status could not be read, so what would be lost is not known.");
    return false;
  }
  const run = Number.isFinite(s.start);
  const open = s.now >= s.liveFrom && s.now <= s.liveUntil;
  if (!run && !open) return true;
  const why = [];
  if (run) {
    why.push(
      `there is a run on the public page (started ${when(s.start)}, ` +
        `${Number.isFinite(s.finish) ? `finished ${when(s.finish)}` : "in progress"})`
    );
  }
  if (open) why.push(`the public window is open until ${when(s.liveUntil)}`);
  console.error(
    `Nothing was reset at ${args.base}: ${why.join(", and ")}.\n` +
      `A reset takes the run, its path and its times off the public page (it goes back to before the start), sets\n` +
      `${count(s.store?.points ?? 0)} stored fixes aside and drops a forced start, a forced finish and an unfinish. No command puts them back.\n` +
      `If that is what you want, type exactly:\n` +
      `  node server/scripts/track-admin.mjs reset force=true confirm=ARCHIVE --base ${args.base}`
  );
  return false;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [word, ...rest] = args.words;
  if (args.help || !word) {
    console.log(USAGE);
    return word || args.help ? 0 : 2;
  }
  const action = ACTIONS[word];
  if (!action) throw new UsageError(`unknown action "${word}" (try --help)`);
  if (action !== "export" && (args.outDir !== null || args.archived)) throw new UsageError("--out and --archived go with export only");
  if (action === "export" && rest.length > 0) throw new UsageError(`export takes no key=value words (got "${rest[0]}"): --out <dir> and --archived`);
  Object.assign(args, serverOf(args));
  const key = adminKey();
  if (!key) throw new UsageError("TRACK_ADMIN_KEY is not set (looked in the environment and in server/.env)");
  if (action === "export") {
    console.error(serverLine(args));
    return exportLogs(args, key);
  }

  const body = buildBody(action, rest, Date.now());
  const word2 = body.confirm;
  if (action === "reset") {
    delete body.confirm; // for this script only: the server knows no such word
    if (word2 !== undefined && word2 !== "ARCHIVE") throw new UsageError("confirm must be exactly ARCHIVE, in capitals");
  }
  // Said before anything is sent, with what named the server: the one sure way to see that
  // a command is about to act on the tracker it was meant for.
  console.error(serverLine(args));
  for (const key of TIME_KEYS) {
    if (Number.isFinite(body[key])) console.error(`${key} = ${when(body[key], { year: "numeric" })}  (${iso(body[key])})`);
  }
  if (action === "reset" && body.force === true && !args.local && word2 === undefined && !(await mayReset(args, key))) return 1;
  const res = await send(args.base, key, body);
  if (!res) return 1;
  const reply = res.reply;
  if (res.status === 409 && reply?.guard === true) {
    sayGuarded(reply, args.words, body, args);
    return 1;
  }
  if (!res.ok || !reply || reply.ok === false) {
    sayRefused(res, action);
    return 1;
  }

  if (word === "status" && !args.json) printStatus(reply, args.base);
  else if (word === "plan" && !args.json) console.log((Array.isArray(reply.words) ? reply.words : []).join("\n"));
  else if (word === "preview-url" && !args.json) {
    console.log(`${args.base}/track/?pv=${reply.token}`);
    console.error(`valid until ${when(reply.expires)}; "rotate-preview" ends it sooner`);
  } else console.log(JSON.stringify(reply, null, 2));
  if (action === "lockStart" && Number.isFinite(reply.start)) console.error(`the start is locked at ${paste(reply.start)}`);
  // A server before 1.0.7 answers ok when the stored fixes could not be replayed and the tracker stayed off.
  if (action === "enable" && reply.enabled === false) {
    console.error(`NOT enabled, the tracker is still off: ${reply.error ?? "the stored fixes could not be replayed"}`);
    return 1;
  }
  if (reply.warning) console.error(`warning: ${reply.warning}`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    if (e instanceof UsageError) {
      console.error(e.message);
      process.exitCode = 2;
    } else {
      console.error(`track-admin failed: ${e?.message ?? e}`);
      process.exitCode = 1;
    }
  }
);
