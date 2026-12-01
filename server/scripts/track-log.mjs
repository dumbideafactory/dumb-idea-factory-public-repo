#!/usr/bin/env node
/**
 * The live tracker's stored log, made into things to look at (server 1.0.10).
 *
 *   node server/scripts/track-log.mjs <fixes.ndjson> [more.ndjson ...] [--out <dir>] [--tz <zone>] [--gap <minutes>]
 *
 * A log is what "track-admin.mjs export" downloads: DATA_DIR/track/fixes.ndjson, one stored batch
 * per line (StoredBatch in server/src/liveTypes.ts), or one that a reset set aside. For each log
 * given, three files beside it (or in --out):
 *
 *   <name>.gpx           every fix, as one GPS track per phone, split where no fix came for --gap
 *                        minutes (default 5) and where a new run began; Start, Stop, Reset and
 *                        driver changes as waypoints at the phone's nearest fix. Speed and course
 *                        are in Garmin's TrackPointExtension (v2), which most GPX tools read.
 *   <name>.csv           one row per fix: time, position, speed, accuracy, heading, whether the
 *                        phone's background task took it, when the server received it, the run,
 *                        the driver, Share live, and the line of the log it came from.
 *   <name>-timeline.txt  what happened, in order: Start, Stop and Reset presses, driver changes,
 *                        Share live switched on and off, what the phone said of itself (the app in
 *                        the background, the screen allowed to sleep, the location permission, a
 *                        backlog waiting on the phone), fixes that arrived late, and gaps with no fix.
 *
 * Phones are named by the short code that the app's panel and the operator's status show, never by
 * their full device id: these files are made to be passed around, the id is not. A fix the log
 * holds twice (a retry after a failed write) is counted once, as the server's replay counts it, and
 * a line that is not a stored batch (a torn last line) is reported and skipped. Times are the
 * phones' own; "arrived" is the server's receive time. The log is only read. Plain Node, no
 * dependencies.
 */
import { closeSync, createReadStream, mkdirSync, openSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const DEFAULT_TZ = "America/New_York";
export const DEFAULT_GAP_MIN = 5;
/** Fixes the server received this long after the newest of them was taken were held up on the way. */
export const LATE_MS = 120_000;
/** A waypoint is put at the phone's fix nearest in time, if there is one this close. */
const WAYPOINT_NEAR_MS = 15 * 60_000;
const M_PER_MI = 1609.344;
const MPH_PER_MPS = 3600 / M_PER_MI;
const EARTH_M = 6_371_008.8;

const USAGE = `The live tracker's stored log as GPX, CSV and a timeline

  node server/scripts/track-log.mjs <fixes.ndjson> [more.ndjson ...] [--out <dir>] [--tz <zone>] [--gap <minutes>]

  For each log: <name>.gpx (every fix, one track per phone), <name>.csv (one row per fix) and
  <name>-timeline.txt (presses, drivers, Share live, the phone's own reports, late fixes, gaps),
  written beside the log unless --out names a folder. Phones go by their short code only.

Options
  --out <dir>      where to write (default: the log's folder)
  --tz <zone>      time zone of the timeline and the CSV's local_time (default ${DEFAULT_TZ})
  --gap <minutes>  a gap this long between fixes starts a new track segment and is told in the
                   timeline (default ${DEFAULT_GAP_MIN})
`;

export class UsageError extends Error {}

// ───────────────────────────── small helpers ─────────────────────────────

function isObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

/** The short code for a device id: the frozen rule in liveTypes.ts (FNV-1a), as the app and the server compute it. */
export function displayCode(id) {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0").slice(0, 6).toUpperCase();
}

function count(n) {
  return Number(n).toLocaleString("en-US");
}

function size(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** A length of time in the two largest units that matter: "45 s", "3 min 10 s", "2 h 5 min". */
function span(ms) {
  const s = Math.round(Math.abs(ms) / 1000);
  if (s < 90) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 90) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

const round1 = (x) => Math.round(x * 10) / 10;

/** A number as XML Schema's decimal type writes it: never with an exponent. */
function decimal(x) {
  const s = String(x);
  return /e/i.test(s) ? x.toFixed(12).replace(/\.?0+$/, "") : s;
}

function iso(t) {
  return new Date(t).toISOString();
}

function xml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** One CSV field (RFC 4180). */
function cell(v) {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function metres(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[2] - a[2]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

const clocks = new Map();
/** Formatters for a zone, made once: the timeline's "Thu, Nov 26, 1:30:05 AM EST" and the CSV's "2026-11-26 01:30:05 EST". */
function clock(tz) {
  let c = clocks.get(tz);
  if (!c) {
    const when = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      timeZoneName: "short",
    });
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    });
    c = {
      // some versions of Node put a narrow space before AM / PM
      when: (t) => when.format(t).replace(/\s/g, " "),
      local: (t) => {
        const p = Object.fromEntries(parts.formatToParts(t).map((x) => [x.type, x.value]));
        return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ${p.timeZoneName}`;
      },
    };
    clocks.set(tz, c);
  }
  return c;
}

/** True when `tz` is a time zone this Node knows. */
export function knownZone(tz) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ───────────────────────────── reading ─────────────────────────────

/** A stored fix, or null: [tMs, lat, lon, speed|null, accuracy|null, heading|null, flags]. */
function point(raw) {
  if (!Array.isArray(raw) || raw.length < 7) return null;
  const [t, lat, lon, speed, acc, hdg, flags] = raw;
  if (!isNum(t) || t <= 0 || Number.isNaN(new Date(t).getTime())) return null;
  if (!isNum(lat) || !isNum(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  const opt = (v) => (isNum(v) ? v : null);
  return [t, lat, lon, opt(speed), opt(acc), opt(hdg), Number.isInteger(flags) ? flags : 0];
}

function event(raw) {
  if (!isObject(raw) || !isNum(raw.t) || raw.t <= 0 || typeof raw.type !== "string") return null;
  return { t: raw.t, type: raw.type, ...(typeof raw.name === "string" ? { name: raw.name } : {}) };
}

function health(raw) {
  if (!isObject(raw) || typeof raw.fg !== "boolean" || typeof raw.awake !== "boolean") return null;
  return {
    fg: raw.fg,
    q: isNum(raw.q) ? raw.q : 0,
    bg: typeof raw.bg === "string" ? raw.bg : "unknown",
    awake: raw.awake,
    lastFixT: isNum(raw.lastFixT) ? raw.lastFixT : null,
  };
}

/** One line of the log as a batch, or why it is not one. */
export function parseLine(line) {
  let raw;
  try {
    raw = JSON.parse(line);
  } catch {
    return "not JSON";
  }
  if (!isObject(raw) || typeof raw.dev !== "string" || raw.dev === "" || !isNum(raw.rx) || !isNum(raw.sentAt)) return "not a stored batch";
  if (typeof raw.share !== "boolean" || !Array.isArray(raw.pts) || !Array.isArray(raw.ev)) return "not a stored batch";
  const pts = raw.pts.map(point);
  const ev = raw.ev.map(event);
  return {
    rx: raw.rx,
    dev: raw.dev,
    sentAt: raw.sentAt,
    share: raw.share,
    run: isObject(raw.run) && isNum(raw.run.id) && typeof raw.run.active === "boolean" ? { id: raw.run.id, active: raw.run.active } : null,
    driver: isObject(raw.driver) && typeof raw.driver.name === "string" ? { name: raw.driver.name, since: isNum(raw.driver.since) ? raw.driver.since : null } : null,
    st: health(raw.st),
    ev: ev.filter((e) => e !== null),
    pts: pts.filter((p) => p !== null),
    unusable: pts.filter((p) => p === null).length + ev.filter((e) => e === null).length,
  };
}

function lastByte(file, bytes) {
  if (bytes === 0) return -1;
  const fd = openSync(file, "r");
  try {
    const b = Buffer.alloc(1);
    readSync(fd, b, 0, 1, bytes - 1);
    return b[0];
  } finally {
    closeSync(fd);
  }
}

/**
 * Read a log line by line (it can be tens of MB). { batches: [{ n, b }], bad: [{ n, why }], lines,
 * bytes, torn }: `n` is the line number, `torn` says the last line has no newline.
 */
export async function readLog(file) {
  const bytes = statSync(file).size;
  const torn = bytes > 0 && lastByte(file, bytes) !== 10;
  const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  const batches = [];
  const bad = [];
  let n = 0;
  for await (const line of lines) {
    n++;
    if (line.trim() === "") continue;
    const b = parseLine(line);
    if (typeof b === "string") bad.push({ n, why: b });
    else batches.push({ n, b });
  }
  const last = bad.at(-1);
  if (torn && last?.n === n) last.why += ", and the last line ends without a newline (a write that a failure cut off)";
  return { batches, bad, lines: n, bytes, torn };
}

// ───────────────────────────── what the log says ─────────────────────────────

/**
 * The log by phone: each phone's fixes (one per time, the first stored wins, as in the server's
 * replay), its batches in the order they were stored, and the trip events once each.
 */
export function analyse(batches) {
  const phones = new Map();
  const events = [];
  const seen = new Set();
  let unusable = 0;
  for (const { n, b } of batches) {
    let p = phones.get(b.dev);
    if (!p) {
      p = { dev: b.dev, code: displayCode(b.dev), fixes: new Map(), held: 0, history: [], sorted: [] };
      phones.set(b.dev, p);
    }
    unusable += b.unusable;
    p.history.push({ n, b });
    for (const pt of b.pts) {
      if (p.fixes.has(pt[0])) p.held++;
      else p.fixes.set(pt[0], { pt, n, rx: b.rx, run: b.run, driver: b.driver, share: b.share });
    }
    for (const e of b.ev) {
      const key = `${b.dev}|${e.t}|${e.type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      events.push({ ...e, dev: b.dev, code: p.code, n });
    }
  }
  const list = [...phones.values()];
  for (const p of list) {
    p.sorted = [...p.fixes.values()].sort((a, b) => a.pt[0] - b.pt[0]);
    p.first = p.sorted[0]?.pt[0] ?? null;
    p.last = p.sorted.at(-1)?.pt[0] ?? null;
    let along = 0;
    let gap = 0;
    let top = null;
    for (let i = 0; i < p.sorted.length; i++) {
      const pt = p.sorted[i].pt;
      if (pt[3] !== null && (top === null || pt[3] > top)) top = pt[3];
      if (i === 0) continue;
      const prev = p.sorted[i - 1].pt;
      // From one run to the next the phone was not driven there: no distance in between.
      if (!newRun(p.sorted[i - 1], p.sorted[i])) along += metres(prev, pt);
      gap = Math.max(gap, pt[0] - prev[0]);
    }
    p.alongM = along;
    p.longestGapMs = gap;
    p.topMps = top;
  }
  // Phones in the order they first reported a fix (or, with none, first appear).
  const firstSeen = (p) => p.first ?? p.history[0].b.rx;
  list.sort((a, b) => firstSeen(a) - firstSeen(b) || (a.code < b.code ? -1 : 1));
  events.sort((a, b) => a.t - b.t || (a.code < b.code ? -1 : 1));
  return { phones: list, events, unusable, fixes: list.reduce((s, p) => s + p.sorted.length, 0), held: list.reduce((s, p) => s + p.held, 0) };
}

/** Two of a phone's fixes, in time order, belong to different runs (each fix is of the run its batch named). */
function newRun(a, b) {
  return (a.run?.id ?? null) !== (b.run?.id ?? null);
}

/** The phone's fix nearest in time to `t`, if there is one within WAYPOINT_NEAR_MS. */
function nearestFix(phone, t) {
  const s = phone.sorted;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (s[mid].pt[0] < t) lo = mid + 1;
    else hi = mid;
  }
  const near = [s[lo - 1], s[lo]].filter(Boolean).sort((a, b) => Math.abs(a.pt[0] - t) - Math.abs(b.pt[0] - t))[0];
  return near && Math.abs(near.pt[0] - t) <= WAYPOINT_NEAR_MS ? near : null;
}

function eventText(e) {
  if (e.type === "start") return "Start pressed";
  if (e.type === "stop") return "Stop pressed";
  if (e.type === "reset") return "Reset pressed (the phone put its run away)";
  if (e.type === "driver") return `driver: ${e.name ?? "?"}`;
  return `event "${e.type}"`;
}

// ───────────────────────────── GPX ─────────────────────────────

/** Every fix as GPX 1.1: one track per phone, a new segment after each gap; the presses as waypoints. */
export function toGpx(model, { title, gapMs }) {
  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push(
    '<gpx version="1.1" creator="CannonballTracker track-log.mjs" xmlns="http://www.topografix.com/GPX/1/1"' +
      ' xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v2"' +
      ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"' +
      ' xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd' +
      ' http://www.garmin.com/xmlschemas/TrackPointExtension/v2 https://www8.garmin.com/xmlschemas/TrackPointExtensionv2.xsd">'
  );
  const first = model.phones.map((p) => p.first).filter((t) => t !== null).sort((a, b) => a - b)[0];
  const desc = `${count(model.phones.length)} phone(s), ${count(model.fixes)} fixes; a track segment ends where no fix came for ${span(gapMs)}, and where a new run began`;
  out.push(`  <metadata><name>${xml(title)}</name><desc>${xml(desc)}</desc>${first !== undefined ? `<time>${iso(first)}</time>` : ""}</metadata>`);
  let waypoints = 0;
  const byDev = new Map(model.phones.map((p) => [p.dev, p]));
  for (const e of model.events) {
    const at = nearestFix(byDev.get(e.dev), e.t);
    if (!at) continue;
    waypoints++;
    const off = Math.abs(at.pt[0] - e.t);
    const where = off < 1000 ? "at the phone's fix of that moment" : `at the phone's nearest fix, ${span(off)} ${at.pt[0] < e.t ? "before" : "after"}`;
    out.push(
      `  <wpt lat="${decimal(at.pt[1])}" lon="${decimal(at.pt[2])}"><time>${iso(e.t)}</time>` +
        `<name>${xml(`${eventText(e)} (${e.code})`)}</name><desc>${xml(where)}</desc><type>${xml(e.type)}</type></wpt>`
    );
  }
  let segments = 0;
  let tracks = 0;
  for (const p of model.phones) {
    if (p.sorted.length === 0) continue;
    tracks++;
    out.push(`  <trk><name>Phone ${p.code}</name><desc>${xml(`${count(p.sorted.length)} fixes`)}</desc>`);
    out.push("    <trkseg>");
    segments++;
    let prev = null;
    for (const f of p.sorted) {
      const [t, lat, lon, speed, , hdg] = f.pt;
      if (prev !== null && (t - prev.pt[0] >= gapMs || newRun(prev, f))) {
        out.push("    </trkseg>", "    <trkseg>");
        segments++;
      }
      prev = f;
      const ext = [
        speed !== null && speed >= 0 ? `<gpxtpx:speed>${decimal(speed)}</gpxtpx:speed>` : "",
        // The schema's course is 0 up to, not including, 360.
        hdg !== null && hdg >= 0 && hdg <= 360 ? `<gpxtpx:course>${decimal(hdg % 360)}</gpxtpx:course>` : "",
      ].join("");
      out.push(
        `      <trkpt lat="${decimal(lat)}" lon="${decimal(lon)}"><time>${iso(t)}</time>` +
          `${ext ? `<extensions><gpxtpx:TrackPointExtension>${ext}</gpxtpx:TrackPointExtension></extensions>` : ""}</trkpt>`
      );
    }
    out.push("    </trkseg>", "  </trk>");
  }
  out.push("</gpx>");
  return { text: `${out.join("\n")}\n`, tracks, segments, waypoints, points: model.fixes };
}

// ───────────────────────────── CSV ─────────────────────────────

export const CSV_COLUMNS = [
  "phone",
  "t_ms",
  "time_utc",
  "local_time",
  "lat",
  "lon",
  "speed_mps",
  "speed_mph",
  "accuracy_m",
  "heading_deg",
  "background",
  "arrived_utc",
  "delay_s",
  "run_id",
  "run_active",
  "driver",
  "share_live",
  "log_line",
];

/** One row per fix, oldest first (ties by phone). */
export function toCsv(model, { tz }) {
  const c = clock(tz);
  const rows = model.phones
    .flatMap((p) => p.sorted.map((f) => ({ code: p.code, f })))
    .sort((a, b) => a.f.pt[0] - b.f.pt[0] || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const out = [CSV_COLUMNS.join(",")];
  for (const { code, f } of rows) {
    const [t, lat, lon, speed, acc, hdg, flags] = f.pt;
    out.push(
      [
        code,
        t,
        iso(t),
        c.local(t),
        decimal(lat),
        decimal(lon),
        speed,
        speed === null ? null : round1(speed * MPH_PER_MPS),
        acc,
        hdg,
        flags & 1 ? 1 : 0,
        iso(f.rx),
        round1((f.rx - t) / 1000),
        f.run?.id,
        f.run ? (f.run.active ? 1 : 0) : null,
        f.driver?.name,
        f.share ? 1 : 0,
        f.n,
      ]
        .map(cell)
        .join(",")
    );
  }
  return { text: `${out.join("\n")}\n`, rows: rows.length };
}

// ───────────────────────────── timeline ─────────────────────────────

/** What a phone's own report says, as words (only what is worth a line). */
function healthFacts(st) {
  const facts = [];
  facts.push(st.fg ? "app in the foreground" : "app in the BACKGROUND");
  if (!st.awake) facts.push("screen allowed to sleep");
  facts.push(`location permission "${st.bg}"`);
  if (st.q > 0) facts.push(`${count(st.q)} fixes still waiting on the phone`);
  if (st.lastFixT === null) facts.push("no GPS fix yet");
  return facts;
}

/**
 * The entries of one phone's batches, in the order they were stored: Share live switched, what
 * the phone said of itself changed, and fixes that arrived late (one entry for a run of them).
 */
function stateEntries(p, c) {
  const out = [];
  let prev = null;
  let late = null;
  const endLate = () => {
    if (!late) return;
    out.push({
      t: late.from,
      code: p.code,
      text:
        `${count(late.fixes)} fixes taken ${c.when(late.from)} to ${c.when(late.to)} arrived late, up to ${span(late.worst)} after they were taken ` +
        `(the last ${c.when(late.arrived)} by the server's clock): no connection on the way?`,
    });
    late = null;
  };
  for (const { b } of p.history) {
    const t = b.sentAt;
    if (prev === null) {
      out.push({ t, code: p.code, text: `first message in this log: Share live ${b.share ? "on" : "OFF"}${b.st ? `, ${healthFacts(b.st).join(", ")}` : ""}` });
    } else {
      if (b.share !== prev.share) {
        out.push({ t, code: p.code, text: b.share ? "Share live switched ON" : "Share live switched OFF (the car leaves the public map while it is off)" });
      }
      const a = prev.st;
      const s = b.st;
      if (s && a) {
        if (s.fg !== a.fg) out.push({ t, code: p.code, text: s.fg ? "phone: app in the foreground again" : "phone: app in the BACKGROUND" });
        if (s.awake !== a.awake) out.push({ t, code: p.code, text: s.awake ? "phone: screen kept awake again" : "phone: screen allowed to sleep" });
        if (s.bg !== a.bg) out.push({ t, code: p.code, text: `phone: location permission now "${s.bg}"` });
        if (s.q > 0 && a.q === 0) out.push({ t, code: p.code, text: `phone: ${count(s.q)} fixes still waiting on the phone after this upload (a backlog)` });
        if (s.q === 0 && a.q > 0) out.push({ t, code: p.code, text: "phone: backlog sent" });
      } else if (s && !a) {
        out.push({ t, code: p.code, text: `phone: ${healthFacts(s).join(", ")}` });
      }
    }
    if (b.pts.length > 0) {
      const newest = b.pts.reduce((m, pt) => Math.max(m, pt[0]), -Infinity);
      const oldest = b.pts.reduce((m, pt) => Math.min(m, pt[0]), Infinity);
      const delay = b.rx - newest;
      if (delay > LATE_MS) {
        if (!late) late = { from: oldest, to: newest, fixes: 0, worst: 0, arrived: b.rx };
        late.from = Math.min(late.from, oldest);
        late.to = Math.max(late.to, newest);
        late.fixes += b.pts.length;
        late.worst = Math.max(late.worst, b.rx - oldest);
        late.arrived = b.rx;
      } else endLate();
    }
    // A batch without a health block (a server-side hide, say) does not reset what is known.
    prev = { share: b.share, st: b.st ?? prev?.st ?? null };
  }
  endLate();
  return out;
}

/** Gaps of at least `gapMs` between one phone's fixes, with the likely reason. */
function gapEntries(p, gapMs, c) {
  // When the phone switched Share live off: it records nothing until the switch is back on.
  const offs = [];
  let sharing = null;
  for (const { b } of p.history) {
    if (!b.share && sharing !== false) offs.push(b.sentAt);
    sharing = b.share;
  }
  const out = [];
  for (let i = 1; i < p.sorted.length; i++) {
    const a = p.sorted[i - 1].pt[0];
    const b = p.sorted[i].pt[0];
    if (b - a < gapMs) continue;
    const why = offs.some((t) => t >= a && t <= b) ? "Share live was off" : "parked, or no GPS";
    out.push({ t: a, code: p.code, text: `no fix for ${span(b - a)}, until ${c.when(b)} (${why})` });
  }
  return out;
}

/** The readable account of a log. */
export function toTimeline(model, { title, log, tz, gapMs }) {
  const c = clock(tz);
  const lines = [];
  lines.push(`Live tracker log ${title}`);
  lines.push(
    `  ${count(log.lines)} lines, ${size(log.bytes)}; ${count(model.phones.length)} phone(s), ${count(model.fixes)} fixes` +
      `${model.held > 0 ? ` (${count(model.held)} more held twice, counted once)` : ""}, ${count(model.events.length)} trip events`
  );
  if (log.bad.length > 0) {
    const shown = log.bad.slice(0, 10).map((x) => `line ${x.n} (${x.why})`);
    lines.push(`  ${count(log.bad.length)} line(s) skipped: ${shown.join("; ")}${log.bad.length > shown.length ? "; ..." : ""}`);
  }
  if (model.unusable > 0) lines.push(`  ${count(model.unusable)} unusable fixes or events inside batches skipped`);
  lines.push(`  times in ${tz}, by the phones' clocks; "by the server's clock" is when the server received it`);
  lines.push("", "Phones");
  if (model.phones.length === 0) lines.push("  none");
  else {
    const rows = [["CODE", "FIXES", "FIRST FIX", "LAST FIX", "ALONG THE FIXES", "LONGEST GAP", "TOP SPEED"]];
    for (const p of model.phones) {
      rows.push([
        p.code,
        count(p.sorted.length),
        p.first === null ? "-" : c.when(p.first),
        p.last === null ? "-" : c.when(p.last),
        `${count(round1(p.alongM / M_PER_MI))} mi`,
        p.sorted.length > 1 ? span(p.longestGapMs) : "-",
        p.topMps === null ? "-" : `${Math.round(p.topMps * MPH_PER_MPS)} mph`,
      ]);
    }
    const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
    for (const r of rows) lines.push(`  ${r.map((v, i) => String(v).padEnd(widths[i])).join("  ").trimEnd()}`);
  }
  const entries = [];
  const order = new Map(model.phones.map((p, i) => [p.code, i]));
  // Made in this order, so that at one moment a phone's first message comes before the press it carried.
  for (const p of model.phones) entries.push(...stateEntries(p, c));
  for (const e of model.events) entries.push({ t: e.t, code: e.code, text: eventText(e) });
  for (const p of model.phones) entries.push(...gapEntries(p, gapMs, c));
  // Stable: entries of the same moment and phone keep the order they were made in.
  const indexed = entries.map((e, i) => ({ ...e, i }));
  indexed.sort((a, b) => a.t - b.t || order.get(a.code) - order.get(b.code) || a.i - b.i);
  lines.push("", "Timeline");
  if (indexed.length === 0) lines.push("  nothing");
  for (const e of indexed) lines.push(`  ${c.when(e.t)}  ${e.code}  ${e.text}`);
  return { text: `${lines.join("\n")}\n`, entries: indexed.length };
}

// ───────────────────────────── the program ─────────────────────────────

/** Convert one log into its three files. What was written, with counts. */
export async function convertFile(file, { out = null, tz = DEFAULT_TZ, gapMin = DEFAULT_GAP_MIN } = {}) {
  const log = await readLog(file);
  const model = analyse(log.batches);
  const name = basename(file).replace(/\.ndjson$/i, "");
  const dir = out ?? dirname(resolve(file));
  mkdirSync(dir, { recursive: true });
  const gapMs = gapMin * 60_000;
  const title = basename(file);
  const gpx = toGpx(model, { title: `Live tracker log ${title}`, gapMs });
  const csv = toCsv(model, { tz });
  const timeline = toTimeline(model, { title, log, tz, gapMs });
  const files = {
    gpx: join(dir, `${name}.gpx`),
    csv: join(dir, `${name}.csv`),
    timeline: join(dir, `${name}-timeline.txt`),
  };
  writeFileSync(files.gpx, gpx.text);
  writeFileSync(files.csv, csv.text);
  writeFileSync(files.timeline, timeline.text);
  return { log, model, files, gpx, csv, timeline };
}

function parseArgs(argv) {
  const o = { files: [], out: null, tz: DEFAULT_TZ, gapMin: DEFAULT_GAP_MIN, help: false };
  const value = (i, flag) => {
    if (argv[i + 1] === undefined) throw new UsageError(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--out") o.out = resolve(value(i++, a));
    else if (a === "--tz") o.tz = value(i++, a);
    else if (a === "--gap") o.gapMin = Number(value(i++, a));
    else if (a.startsWith("--")) throw new UsageError(`unknown option ${a}`);
    else o.files.push(a);
  }
  if (!knownZone(o.tz)) throw new UsageError(`--tz: "${o.tz}" is not a time zone (try America/New_York)`);
  if (!Number.isFinite(o.gapMin) || o.gapMin <= 0) throw new UsageError("--gap must be a number of minutes above 0");
  return o;
}

export async function main(argv) {
  const o = parseArgs(argv);
  if (o.help || o.files.length === 0) {
    console.log(USAGE);
    return o.help ? 0 : 2;
  }
  let failed = 0;
  for (const file of o.files) {
    let done;
    try {
      done = await convertFile(file, o);
    } catch (e) {
      failed++;
      console.error(`${file}: ${e?.code === "ENOENT" ? "no such file" : (e?.message ?? e)}`);
      continue;
    }
    const { log, model, files, gpx, csv, timeline } = done;
    console.log(
      `${file}: ${count(log.lines)} lines, ${count(model.phones.length)} phone(s), ${count(model.fixes)} fixes, ` +
        `${count(model.events.length)} trip events${log.bad.length > 0 ? `; ${count(log.bad.length)} line(s) skipped (see the timeline)` : ""}`
    );
    const rows = [
      [files.gpx, `${count(gpx.tracks)} track(s), ${count(gpx.segments)} segment(s), ${count(gpx.points)} points, ${count(gpx.waypoints)} waypoints`],
      [files.csv, `${count(csv.rows)} rows`],
      [files.timeline, `${count(timeline.entries)} entries`],
    ];
    const width = Math.max(...rows.map((r) => r[0].length));
    for (const [path, what] of rows) console.log(`  ${path.padEnd(width)}  ${size(statSync(path).size).padStart(8)}  ${what}`);
  }
  return failed > 0 ? 1 : 0;
}

/** True when this file is the program that was started (and not imported by a test). */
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
      console.error(e instanceof UsageError ? `${e.message} (try --help)` : `track-log failed: ${e?.message ?? e}`);
      process.exitCode = 2;
    }
  );
}
