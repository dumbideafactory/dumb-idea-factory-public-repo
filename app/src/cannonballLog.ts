/**
 * Cannonball activity log: one line per event, appended to one file per day in the app's
 * document folder (`cannonball-log/2026-11-26.log`, named by the phone's local date). The
 * files stay on the phone until someone taps "Share log" on the Cannonball panel.
 *
 * Why it is shaped like this:
 *  - The uplink and the background location task write to it, so like them it is
 *    React-free and keeps its state at module scope. It must not import react or
 *    react-native. expo-file-system is loaded on first use, not at import: if it could not
 *    be loaded, the log is off and nothing else notices.
 *  - It must never get in the way of tracking. No exported function throws or rejects. A
 *    write that fails (a full disk, say) is counted and its lines are skipped: never
 *    retried, never surfaced. The next line that does get written says how many were lost.
 *  - logEvent() only builds the line and queues it. The write follows right after the
 *    caller's own code (a microtask), so a tick or a background wake that logs five lines
 *    writes once, and an app that is killed loses at most the lines of that moment.
 *  - About 50 MB in total. A write that would go past that deletes the oldest days first.
 *    Today's file is never deleted: if it alone is over the cap, its further lines are
 *    skipped (counted) until the date changes. Below 100 MB of free space nothing is
 *    written (counted too), so the log can never be what fills the phone.
 *  - Each line is one JSON object (NDJSON) in plain ASCII: `t` (epoch ms), `at` (the same
 *    moment as local time with its UTC offset: the car crosses time zones) and `ev` (what
 *    happened), then the event's own fields. Anything outside ASCII is escaped as \uXXXX.
 *  - Positions: only the uplink logs coordinates, and only for the fixes it keeps for the
 *    live map. It keeps none while Share live is off, so with the switch off no position
 *    is written anywhere: a stretch kept off the live map is kept off the phone's log too,
 *    on purpose. The rest goes in the log with the switch on or off: Start, Stop, the switch
 *    itself, the app's state, and each background wake-up with the fixes it brought.
 */

// ───────────────────────────── types ─────────────────────────────

export type LogValue = string | number | boolean | null | undefined;
/** An event's own fields. `undefined` leaves a field out of the line. */
export type LogFields = Record<string, LogValue | LogValue[]>;

/** What the panel's "Share log" hands to the share sheet. */
export interface LogShare {
  /** file:// URI of one file holding every day's log, oldest first. */
  uri: string;
  name: string;
  /** The days it holds (local dates, oldest first). */
  days: string[];
  bytes: number;
}

/** Counters for this runtime (tests, and the line that reports losses). */
export interface LogStats {
  /** Lines written to disk. */
  written: number;
  /** Lines lost: a write failed, the file system was unavailable, or the buffer overflowed. */
  lost: number;
  /** Lines skipped on purpose: the cap could not be met, or free space was too low. */
  skipped: number;
  /** Writes (or deletes) that threw. */
  failures: number;
  /** Day files deleted to stay under the cap. */
  droppedDays: number;
  /** Bytes of log on disk, as this runtime knows it (null before the first write). */
  bytes: number | null;
}

// ───────────────────────────── tunables ─────────────────────────────

const LOG_DIR = "cannonball-log";
const SHARE_DIR = "cannonball-log-share";
export const LOG_CAP_BYTES = 50 * 1024 * 1024;
/** Below this much free space on the phone the log writes nothing. */
export const LOG_FREE_FLOOR_BYTES = 100 * 1024 * 1024;
const FREE_CHECK_MS = 60_000;
/** Lines waiting for their write. Only a runaway loop inside one JS task could fill it. */
const BUFFER_MAX_LINES = 2000;
const BUFFER_MAX_CHARS = 1024 * 1024;
const STRING_MAX = 300;
const ARRAY_MAX = 50;
/** Room kept for the "log" line that can ride in front of a batch. */
const REPORT_ROOM = 1024;
const SHARE_CHUNK_BYTES = 1024 * 1024;
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.log$/;
const NEVER = Number.NEGATIVE_INFINITY;

// ───────────────────────────── the file system ─────────────────────────────

/** The few file operations the log needs. Every one of them may throw. */
interface LogFs {
  /** The day files in the log folder, with their sizes. */
  list(): { name: string; size: number }[];
  /** Append ASCII text to a file in the log folder, creating the file (and folder). */
  append(name: string, text: string): void;
  /** Delete a file from the log folder. */
  remove(name: string): void;
  /** Free space on the phone in bytes, or null when it cannot be told. */
  freeBytes(): number | null;
  /** Join log files, in this order, into one new file in the cache folder. Its URI. */
  join(names: string[], outName: string): string;
}

/** Bytes of a string that is ASCII by construction (see ascii()). */
function asciiBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0x7f;
  return bytes;
}

/** The log's files on expo-file-system's File / Directory API (SDK 54). */
function openFs(): LogFs | null {
  type FileSystem = typeof import("expo-file-system");
  let FS: FileSystem;
  try {
    FS = require("expo-file-system") as FileSystem;
  } catch {
    return null; // no native module: the log is off for this runtime
  }
  const { Directory, File, Paths } = FS;
  // Resolved per call, so a folder deleted from under us is simply made again.
  const folder = () => {
    const dir = new Directory(Paths.document, LOG_DIR);
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    return dir;
  };
  return {
    list() {
      const out: { name: string; size: number }[] = [];
      for (const entry of folder().list()) {
        if (entry instanceof File && DAY_FILE.test(entry.name)) {
          out.push({ name: entry.name, size: entry.size });
        }
      }
      return out;
    },
    append(name, text) {
      const file = new File(folder(), name);
      if (!file.exists) file.create({ intermediates: true });
      const handle = file.open();
      try {
        // The end of the open file. Not File.size: that reads null when it cannot stat
        // the file, and an offset of null leaves the handle at 0, which would overwrite.
        const end = handle.size;
        if (typeof end !== "number" || !Number.isFinite(end) || end < 0) {
          throw new Error("log file size unknown");
        }
        handle.offset = end;
        handle.writeBytes(asciiBytes(text));
      } finally {
        handle.close();
      }
    },
    remove(name) {
      new File(folder(), name).delete();
    },
    freeBytes() {
      const free = Paths.availableDiskSpace;
      return typeof free === "number" && Number.isFinite(free) ? free : null;
    },
    join(names, outName) {
      // A fresh folder each time, so earlier shares do not pile up in the cache.
      const shareDir = new Directory(Paths.cache, SHARE_DIR);
      if (shareDir.exists) shareDir.delete();
      shareDir.create({ intermediates: true, idempotent: true });
      const out = new File(shareDir, outName);
      out.create();
      const writer = out.open();
      try {
        const dir = folder();
        for (const name of names) {
          const source = new File(dir, name);
          if (!source.exists) continue;
          // Chunk by chunk: a 50 MB log never has to fit in memory at once.
          const reader = source.open();
          try {
            for (;;) {
              const chunk = reader.readBytes(SHARE_CHUNK_BYTES);
              if (!chunk || chunk.length === 0) break;
              writer.writeBytes(chunk);
            }
          } finally {
            reader.close();
          }
        }
      } finally {
        writer.close();
      }
      return out.uri;
    },
  };
}

// ───────────────────────────── state ─────────────────────────────

interface Pending {
  day: string;
  line: string;
}

/** undefined: not tried yet; null: expo-file-system could not be loaded. */
let fs: LogFs | null | undefined;
let buffer: Pending[] = [];
let bufferedChars = 0;
let scheduled = false;
let opened = false;
/** Day file -> bytes, as this runtime knows it. null until listed (and after a failed write). */
let sizes: Map<string, number> | null = null;
let freeCheckedAt = NEVER;
let freeOk = true;
/** A failed write may have left half a line: the next write starts on a new line. */
let brokenLine = false;
const stats = { written: 0, lost: 0, skipped: 0, failures: 0, droppedDays: 0 };
/** lost + skipped already reported in a "log" line. */
let reportedLoss = 0;
let reportedFailures = 0;
let dropped: string[] = [];

// ───────────────────────────── formatting ─────────────────────────────

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

function validTime(t: number): number {
  return typeof t === "number" && Number.isFinite(t) && t > 0 ? t : Date.now();
}

/** The phone's local date of a moment, as the day file is named: "2026-11-26". */
export function logDay(t: number): string {
  const d = new Date(validTime(t));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local time with its UTC offset: "2026-11-26T01:30:00.000-05:00". */
export function logLocalTime(t: number): string {
  const d = new Date(validTime(t));
  const east = -d.getTimezoneOffset();
  const off = Math.abs(east);
  return (
    `${logDay(t)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `.${pad(d.getMilliseconds(), 3)}${east >= 0 ? "+" : "-"}${pad(Math.floor(off / 60))}:${pad(off % 60)}`
  );
}

function cleanValue(v: unknown): LogValue {
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") return v.length > STRING_MAX ? `${v.slice(0, STRING_MAX)}…` : v;
  return undefined;
}

/** JSON.stringify's output with everything outside printable ASCII escaped. */
function ascii(json: string): string {
  return json.replace(
    /[^\x20-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

function formatLine(t: number, ev: string, fields?: LogFields): string {
  const line: Record<string, unknown> = { t, at: logLocalTime(t), ev };
  if (fields && typeof fields === "object") {
    for (const key of Object.keys(fields)) {
      if (key === "t" || key === "at" || key === "ev") continue; // reserved
      const raw = fields[key];
      if (Array.isArray(raw)) {
        line[key] = raw.slice(0, ARRAY_MAX).map((v) => cleanValue(v) ?? null);
      } else {
        const v = cleanValue(raw);
        if (v !== undefined) line[key] = v;
      }
    }
  }
  return ascii(JSON.stringify(line));
}

/** A thrown value as a short message for a log line. */
export function errText(e: unknown): string {
  try {
    if (e instanceof Error) return e.message || e.name;
    if (typeof e === "string") return e;
    return JSON.stringify(e) ?? String(e);
  } catch {
    return "unknown error";
  }
}

// ───────────────────────────── writing ─────────────────────────────

function getFs(): LogFs | null {
  if (fs === undefined) fs = openFs();
  return fs;
}

/** Learn the size of every day file once per runtime (and again after a failed write). */
function knownSizes(files: LogFs): Map<string, number> | null {
  if (sizes) return sizes;
  try {
    const found = new Map<string, number>();
    for (const f of files.list()) {
      found.set(f.name, typeof f.size === "number" && f.size > 0 ? f.size : 0);
    }
    sizes = found;
  } catch {
    stats.failures += 1;
  }
  return sizes;
}

function totalBytes(known: Map<string, number>): number {
  let sum = 0;
  for (const size of known.values()) sum += size;
  return sum;
}

function enoughFreeSpace(files: LogFs, now: number): boolean {
  if (now - freeCheckedAt >= FREE_CHECK_MS || now < freeCheckedAt) {
    freeCheckedAt = now;
    try {
      const free = files.freeBytes();
      freeOk = free == null || free >= LOG_FREE_FLOOR_BYTES;
    } catch {
      freeOk = true; // cannot tell: let the write itself find out
    }
  }
  return freeOk;
}

/** Delete the oldest days (never `keep`) until `extra` more bytes fit under the cap. */
function makeRoom(files: LogFs, known: Map<string, number>, keep: string, extra: number): boolean {
  if (totalBytes(known) + extra <= LOG_CAP_BYTES) return true;
  const oldestFirst = [...known.keys()].filter((n) => n !== keep).sort();
  for (const name of oldestFirst) {
    if (totalBytes(known) + extra <= LOG_CAP_BYTES) break;
    try {
      files.remove(name);
      known.delete(name);
      stats.droppedDays += 1;
      dropped.push(name);
    } catch {
      stats.failures += 1; // still on disk: it keeps counting against the cap
    }
  }
  return totalBytes(known) + extra <= LOG_CAP_BYTES;
}

/** The "log" line that says what went missing since the last one that was written. */
function reportLine(now: number): string {
  const loss = stats.lost + stats.skipped;
  if (opened && loss === reportedLoss && stats.failures === reportedFailures && !dropped.length) {
    return "";
  }
  const fields: LogFields = {};
  if (!opened) fields.open = true; // the first write of this JS runtime (an app launch)
  if (loss > reportedLoss) {
    fields.lost = stats.lost;
    fields.skipped = stats.skipped;
  }
  if (stats.failures > reportedFailures) fields.failures = stats.failures;
  if (dropped.length) fields.dropped = dropped.slice(0, 20);
  return formatLine(now, "log", fields) + "\n";
}

function writeDay(files: LogFs, day: string, lines: string[], now: number): void {
  const name = `${day}.log`;
  const known = knownSizes(files);
  if (!known) {
    stats.lost += lines.length;
    return;
  }
  const body = lines.join("\n") + "\n";
  if (!enoughFreeSpace(files, now) || !makeRoom(files, known, name, body.length + REPORT_ROOM)) {
    stats.skipped += lines.length;
    return;
  }
  const text = (brokenLine ? "\n" : "") + reportLine(now) + body;
  try {
    files.append(name, text);
  } catch {
    stats.failures += 1;
    stats.lost += lines.length;
    brokenLine = true;
    sizes = null; // a partial write leaves the file's size unknown: list again next time
    freeCheckedAt = NEVER; // and look at the free space again
    return;
  }
  known.set(name, (known.get(name) ?? 0) + text.length);
  stats.written += lines.length;
  brokenLine = false;
  opened = true;
  reportedLoss = stats.lost + stats.skipped;
  reportedFailures = stats.failures;
  dropped = [];
}

function flushNow(): void {
  scheduled = false;
  if (!buffer.length) return;
  const pending = buffer;
  buffer = [];
  bufferedChars = 0;
  const files = getFs();
  if (!files) {
    stats.lost += pending.length;
    return;
  }
  const now = validTime(Date.now());
  // One write per day in the batch (two only when it straddles local midnight).
  let i = 0;
  while (i < pending.length) {
    const day = pending[i].day;
    const lines: string[] = [];
    while (i < pending.length && pending[i].day === day) lines.push(pending[i++].line);
    writeDay(files, day, lines, now);
  }
}

function safeFlush(): void {
  try {
    flushNow();
  } catch {
    // never throws; whatever was in hand is gone and counted
    scheduled = false;
    stats.lost += buffer.length;
    buffer = [];
    bufferedChars = 0;
  }
}

// ───────────────────────────── API ─────────────────────────────

/**
 * Log one event. Synchronous and cheap; it never throws. The line goes to disk right after
 * the caller's own code has run.
 */
export function logEvent(ev: string, fields?: LogFields): void {
  try {
    const t = validTime(Date.now());
    const line = formatLine(t, typeof ev === "string" && ev ? ev : "?", fields);
    while (
      buffer.length &&
      (buffer.length >= BUFFER_MAX_LINES || bufferedChars + line.length > BUFFER_MAX_CHARS)
    ) {
      bufferedChars -= buffer.shift()!.line.length;
      stats.lost += 1;
    }
    buffer.push({ day: logDay(t), line });
    bufferedChars += line.length;
    if (!scheduled) {
      scheduled = true;
      Promise.resolve().then(safeFlush, safeFlush);
    }
  } catch {
    // the log must never disturb its caller; the line is counted as lost
    stats.lost += 1;
  }
}

/** Write whatever is waiting now (the app is leaving the foreground, a wake is ending). */
export function logFlush(): void {
  safeFlush();
}

/** This runtime's counters. */
export function logStats(): LogStats {
  return { ...stats, bytes: sizes ? totalBytes(sizes) : null };
}

/**
 * Put every day's log, oldest first, into one file for the share sheet (iOS shares one
 * file at a time). `code` is the phone's display code, so two phones' logs can be told
 * apart. Resolves to null when there is no log yet or it could not be read. Never rejects.
 */
export async function prepareLogShare(code?: string): Promise<LogShare | null> {
  try {
    safeFlush();
    const files = getFs();
    if (!files) return null;
    const days = files.list().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (!days.length) return null;
    const first = days[0].name.slice(0, 10);
    const last = days[days.length - 1].name.slice(0, 10);
    const tag = typeof code === "string" && /^[A-Za-z0-9]{1,12}$/.test(code) ? `-${code}` : "";
    const name = `CannonballTracker-log${tag}-${first === last ? first : `${first}-to-${last}`}.log`;
    const uri = files.join(
      days.map((d) => d.name),
      name
    );
    const bytes = days.reduce((sum, d) => sum + (d.size > 0 ? d.size : 0), 0);
    logEvent("log-share", { days: days.length, bytes });
    return { uri, name, days: days.map((d) => d.name.slice(0, 10)), bytes };
  } catch {
    stats.failures += 1;
    return null;
  }
}
