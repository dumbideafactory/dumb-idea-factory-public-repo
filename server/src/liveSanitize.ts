/**
 * Live tracker — cleaning of everything a phone or the operator can send.
 *
 * Pure functions only (no I/O, no clock of their own), so every rule here is unit-tested
 * in liveSanitize.test.ts. Two ideas shape the validation:
 *
 *  - The ENVELOPE is strict. A message that does not say which protocol version it speaks,
 *    which device sent it, when, and whether the car is shared cannot be processed, so it
 *    gets a 400 (which, by the frozen phone rule, makes the phone drop that batch).
 *
 *  - The CONTENTS are salvaged piece by piece. The phone cannot be updated while the car
 *    is moving, and a 400 throws real fixes away, so one bad point, event, driver or
 *    health block never costs the rest of the message: it is dropped (or degraded to
 *    null), counted, and the message is still accepted.
 */
import { validLat, validLon } from "./validate.js";
import type { IngestEvent, IngestReply, OverridesPatch, PhoneHealth, WirePoint } from "./liveTypes.js";

/** Most fixes one message may carry (the contract's cap). */
export const MAX_POINTS = 300;
/** Most trip events one message may carry. */
export const MAX_EVENTS = 50;
/** A fix stamped further ahead of the server clock than this is not accepted yet. */
export const MAX_FUTURE_MS = 120_000;
/** Ground speeds above this (224 mph) are clamped; no car on this trip gets near it. */
export const MAX_SPEED_MPS = 100;
/** What the page shows when a driver name is unusable. */
export const DRIVER_FALLBACK = "Driver";

const NAME_MAX = 16;
const NOTE_MAX = 140;

// ───────────────────────────── text ─────────────────────────────

// Characters that draw nothing or reorder the text around them: the whole "format"
// category (zero-width space and joiners, bidi marks/embeddings/overrides/isolates, soft
// hyphen, BOM, tag characters) plus the blank code points Unicode files elsewhere (the
// Hangul fillers count as letters, so a name made of them would otherwise survive).
const INVISIBLE = /[\p{Cf}͏ᅟᅠ⠀ㅤﾠ]/gu;
// What is left of the "other" category: control codes, lone surrogates, private use,
// unassigned code points.
const UNPRINTABLE = /\p{C}/gu;

/** One line of visible text: invisibles removed, any whitespace run collapsed to a space. */
function toPlain(raw: string): string {
  return raw
    .replace(INVISIBLE, "")
    .replace(/\s+/gu, " ") // before UNPRINTABLE: tab and newline are control codes too
    .replace(UNPRINTABLE, "")
    .replace(/ {2,}/g, " ")
    .trim();
}

/** The first `max` characters, counted in code points so a surrogate pair is never split. */
function firstChars(s: string, max: number): string {
  return Array.from(s).slice(0, max).join("");
}

/**
 * A driver's public name: the first word only, letters (any script) plus apostrophe and
 * hyphen, at most 16 characters. A word containing any digit is rejected outright, so
 * a phone number typed into the name field can never reach the public page.
 */
export function sanitizeDriverName(raw: unknown): string {
  if (typeof raw !== "string") return DRIVER_FALLBACK;
  // NFKC folds look-alike forms (full-width, ligatures) so "Ｊｏｅ" reads as "Joe" and a
  // full-width digit is caught by the digit rule below.
  const word = toPlain(raw.slice(0, 256).normalize("NFKC")).split(" ")[0];
  if (!word || /\p{N}/u.test(word)) return DRIVER_FALLBACK;
  const letters = word
    .replace(/[‘’ʼ]/g, "'") // iOS types a curly apostrophe: O’Brien
    .replace(/[‐‑]/g, "-")
    .replace(/[^\p{L}'-]/gu, "");
  const name = firstChars(letters, NAME_MAX);
  return /\p{L}/u.test(name) ? name : DRIVER_FALLBACK;
}

/**
 * The operator's banner: one line of plain text, at most 140 characters, or null when
 * nothing visible is left. Markup characters are kept as text; the page only ever writes
 * this with textContent.
 */
export function sanitizeNote(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const note = firstChars(toPlain(raw.slice(0, 4096).normalize("NFC")), NOTE_MAX).trim();
  return note === "" ? null : note;
}

/**
 * The short code both the app's panel and the admin status show for a device id, so a
 * person can match them. Display only, never an identifier. The rule is part of the
 * frozen contract (liveTypes.ts): FNV-1a 32-bit over the UTF-16 code units of the id,
 * first six hex digits, upper case.
 */
export function displayCode(id: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0").slice(0, 6).toUpperCase();
}

// ───────────────────────────── ingest ─────────────────────────────

const DEVICE_ID = /^[A-Za-z0-9_-]{16,64}$/;
const EVENT_TYPES: ReadonlySet<string> = new Set(["start", "stop", "reset", "driver"]);
const PERMISSION_LEVELS: ReadonlySet<string> = new Set(["always", "wheninuse", "denied", "unknown"]);

/** A full device id as the contract defines it (16..64 of [A-Za-z0-9_-]). */
export function isDeviceId(v: unknown): v is string {
  return typeof v === "string" && DEVICE_ID.test(v);
}

/** What was thrown away from an otherwise accepted message (for the operator's log). */
export interface IngestDropped {
  /** Entries of `pts`/`head` that were not usable fixes. */
  pts: number;
  /** Fixes stamped more than MAX_FUTURE_MS ahead of the server clock (not acknowledged). */
  future: number;
  /** Entries of `ev` that were not usable events. */
  ev: number;
  /** Points and events beyond the per-message caps (not acknowledged; the phone resends). */
  over: number;
  /** Optional blocks that were present but malformed and so were ignored. */
  fields: string[];
}

/** A validated ingest message. Same fields as the wire body, cleaned. */
export interface IngestMessage {
  dev: string;
  app?: string;
  sentAt: number;
  share: boolean;
  run: { id: number; active: boolean } | null;
  /**
   * `since` is null when the phone named a driver without a usable start time; the
   * store then keeps the time it first heard that name.
   */
  driver: { name: string; since: number | null } | null;
  st?: PhoneHealth;
  /** Usable events, ascending by t, one per (t, type). */
  ev: IngestEvent[];
  /** Usable queued fixes, ascending by t, one per t. `head` is NOT merged in. */
  pts: WirePoint[];
  head: WirePoint | null;
  /**
   * Reply high-water marks. `ack` covers every queued point this message settled for
   * good: stored, already stored, or unusable (resending an unusable point can never
   * help, and leaving it would block the queue behind it). It never covers a
   * future-stamped point, a point beyond the cap, or `head` — head is the NEWEST fix, so
   * acknowledging it would let the phone delete a backlog it has not sent yet.
   */
  ack: number | null;
  ackEv: number | null;
  dropped: IngestDropped;
}

export type IngestResult =
  | { ok: true; value: IngestMessage }
  | { ok: false; status: 400; error: string };

/**
 * The fixes a message offers, as they will be stored: the queue plus `head`, ascending by
 * time. `head` is the newest fix the phone holds, so on a normal upload it repeats the last
 * queued fix; it counts as a fix of its own only when its time is not among the queue's.
 * (The operator's "duplicates" readout is this list minus what was new, so a repeated
 * head must not be in it twice.)
 */
export function fixesOf(msg: Pick<IngestMessage, "pts" | "head">): WirePoint[] {
  const head = msg.head;
  if (!head || msg.pts.some((p) => p[0] === head[0])) return msg.pts;
  return [...msg.pts, head].sort((a, b) => a[0] - b[0]);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** A plausible epoch-ms timestamp: finite and after 1970. */
function isTime(v: unknown): v is number {
  return isNum(v) && v > 0;
}

function bad(error: string): IngestResult {
  return { ok: false, status: 400, error };
}

/**
 * One wire point, normalised, or null when it is not a usable fix. The time and the
 * position decide that; an out-of-range speed or heading only loses that one value
 * (iOS reports -1 for "unknown", and a slow fix near the garage is still a fix).
 */
export function cleanPoint(raw: unknown): WirePoint | null {
  // Longer than 7 is allowed so a later app version can append fields.
  if (!Array.isArray(raw) || raw.length < 7) return null;
  const [t, lat, lon, , , , flags] = raw as unknown[];
  if (!isTime(t) || !isNum(lat) || !isNum(lon) || !validLat(lat) || !validLon(lon)) return null;
  const speed = numOrNull(raw[3]);
  const accuracy = numOrNull(raw[4]);
  const heading = numOrNull(raw[5]);
  if (speed === undefined || accuracy === undefined || heading === undefined) return null;
  // A negative accuracy is iOS saying the position itself is invalid.
  if (accuracy !== null && accuracy < 0) return null;
  if (typeof flags !== "number" || !Number.isInteger(flags)) return null;
  return [
    t,
    lat,
    lon,
    speed === null || speed < 0 ? null : Math.min(speed, MAX_SPEED_MPS),
    accuracy,
    heading === null || heading < 0 || heading > 360 ? null : heading,
    flags,
  ];
}

/** null stays null and a finite number stays itself; anything else is malformed (undefined). */
function numOrNull(v: unknown): number | null | undefined {
  if (v === null) return null;
  return isNum(v) ? v : undefined;
}

/** The timestamp an entry claims, when it has a usable one. */
function claimedTime(raw: unknown): number | null {
  const t = Array.isArray(raw) ? raw[0] : isObject(raw) ? raw.t : undefined;
  return isTime(t) ? t : null;
}

/**
 * At most `cap` entries, the oldest ones. A phone that follows the contract never sends
 * more, so this only matters for a buggy one: keeping the OLDEST and acknowledging only
 * those means the rest is resent instead of lost.
 */
function oldest(raw: unknown[], cap: number): unknown[] {
  if (raw.length <= cap) return raw;
  const time = (e: unknown) => claimedTime(e) ?? Number.POSITIVE_INFINITY;
  return [...raw].sort((a, b) => time(a) - time(b)).slice(0, cap);
}

/** Ascending by time with one entry per key (the first one wins). */
function sortedUnique<T>(items: T[], time: (x: T) => number, key: (x: T) => string | number): T[] {
  const seen = new Set<string | number>();
  const out: T[] = [];
  for (const item of [...items].sort((a, b) => time(a) - time(b))) {
    if (seen.has(key(item))) continue;
    seen.add(key(item));
    out.push(item);
  }
  return out;
}

function cleanPoints(
  raw: unknown[],
  now: number,
  dropped: IngestDropped
): { pts: WirePoint[]; ack: number | null } {
  const entries = oldest(raw, MAX_POINTS);
  dropped.over += raw.length - entries.length;
  const pts: WirePoint[] = [];
  let ack: number | null = null;
  for (const entry of entries) {
    const t = claimedTime(entry);
    if (t !== null && t > now + MAX_FUTURE_MS) {
      dropped.future++; // not acknowledged: it becomes acceptable once the clocks agree
      continue;
    }
    if (t !== null && (ack === null || t > ack)) ack = t;
    const point = cleanPoint(entry);
    if (point) pts.push(point);
    else dropped.pts++;
  }
  return { pts: sortedUnique(pts, (p) => p[0], (p) => p[0]), ack };
}

function cleanHead(raw: unknown, now: number, dropped: IngestDropped): WirePoint | null {
  if (raw === null || raw === undefined) return null;
  const t = claimedTime(raw);
  if (t !== null && t > now + MAX_FUTURE_MS) {
    dropped.future++;
    return null;
  }
  const point = cleanPoint(raw);
  if (!point) dropped.pts++;
  return point;
}

/** One trip event, normalised, or null when it is not one the contract knows. */
export function cleanEvent(raw: unknown): IngestEvent | null {
  if (!isObject(raw) || !isTime(raw.t)) return null;
  if (typeof raw.type !== "string" || !EVENT_TYPES.has(raw.type)) return null;
  const type = raw.type as IngestEvent["type"];
  return type === "driver"
    ? { t: raw.t, type, name: sanitizeDriverName(raw.name) }
    : { t: raw.t, type };
}

function cleanEvents(raw: unknown[], dropped: IngestDropped): { ev: IngestEvent[]; ackEv: number | null } {
  const entries = oldest(raw, MAX_EVENTS);
  dropped.over += raw.length - entries.length;
  const ev: IngestEvent[] = [];
  let ackEv: number | null = null;
  for (const entry of entries) {
    const t = claimedTime(entry);
    if (t !== null && (ackEv === null || t > ackEv)) ackEv = t;
    const event = cleanEvent(entry);
    if (event) ev.push(event);
    else dropped.ev++;
  }
  return { ev: sortedUnique(ev, (e) => e.t, eventKey), ackEv };
}

/** The identity of a trip event: the contract makes events idempotent on (dev, t, type). */
export function eventKey(e: { t: number; type: string }): string {
  return `${e.t}|${e.type}`;
}

function cleanRun(raw: unknown, dropped: IngestDropped): IngestMessage["run"] {
  if (raw === null || raw === undefined) return null;
  if (isObject(raw) && isTime(raw.id) && typeof raw.active === "boolean") {
    return { id: raw.id, active: raw.active };
  }
  dropped.fields.push("run");
  return null;
}

function cleanDriver(raw: unknown, dropped: IngestDropped): IngestMessage["driver"] {
  if (raw === null || raw === undefined) return null;
  if (!isObject(raw) || typeof raw.name !== "string") {
    dropped.fields.push("driver");
    return null;
  }
  if (!isTime(raw.since)) dropped.fields.push("driver.since");
  return { name: sanitizeDriverName(raw.name), since: isTime(raw.since) ? raw.since : null };
}

function cleanHealth(raw: unknown, dropped: IngestDropped): PhoneHealth | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (
    isObject(raw) &&
    typeof raw.fg === "boolean" &&
    typeof raw.awake === "boolean" &&
    isNum(raw.q) &&
    raw.q >= 0 &&
    typeof raw.bg === "string" &&
    PERMISSION_LEVELS.has(raw.bg) &&
    (raw.lastFixT === null || raw.lastFixT === undefined || isNum(raw.lastFixT))
  ) {
    return {
      fg: raw.fg,
      q: Math.floor(raw.q),
      bg: raw.bg as PhoneHealth["bg"],
      awake: raw.awake,
      lastFixT: isNum(raw.lastFixT) ? raw.lastFixT : null,
    };
  }
  dropped.fields.push("st");
  return undefined;
}

/** The app version label: informational, shown to the operator only. */
function cleanApp(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const app = raw.replace(/[^0-9A-Za-z.+_-]/g, "").slice(0, 24);
  return app === "" ? undefined : app;
}

/**
 * Validate one POST /api/track/ingest body against the frozen v1 contract.
 * `now` is the server clock (ms); it is only used to refuse future-stamped fixes.
 *
 * A missing `run`, `driver`, `st`, `ev`, `pts` or `head` reads as null/empty, because
 * JSON.stringify silently omits a field whose value is undefined.
 */
export function validateIngest(body: unknown, now: number): IngestResult {
  if (!isObject(body)) return bad("body must be a JSON object");
  if (body.v !== 1) return bad("unsupported version");
  if (!isDeviceId(body.dev)) return bad("invalid dev");
  if (!isTime(body.sentAt)) return bad("invalid sentAt");
  if (typeof body.share !== "boolean") return bad("invalid share");
  const rawPts = body.pts ?? [];
  const rawEv = body.ev ?? [];
  if (!Array.isArray(rawPts)) return bad("pts must be an array");
  if (!Array.isArray(rawEv)) return bad("ev must be an array");

  const dropped: IngestDropped = { pts: 0, future: 0, ev: 0, over: 0, fields: [] };
  const { pts, ack } = cleanPoints(rawPts, now, dropped);
  const { ev, ackEv } = cleanEvents(rawEv, dropped);
  const st = cleanHealth(body.st, dropped);
  const app = cleanApp(body.app);
  const value: IngestMessage = {
    dev: body.dev,
    ...(app !== undefined ? { app } : {}),
    sentAt: body.sentAt,
    share: body.share,
    run: cleanRun(body.run, dropped),
    driver: cleanDriver(body.driver, dropped),
    ...(st !== undefined ? { st } : {}),
    ev,
    pts,
    head: cleanHead(body.head, now, dropped),
    ack,
    ackEv,
    dropped,
  };
  return { ok: true, value };
}

// ───────────────────────────── operator settings ─────────────────────────────

/** Cadence hints the ingest reply carries, in seconds. */
export type Cadence = IngestReply["cfg"];

/** The ranges the phone clamps to (liveTypes.ts). The server refuses anything outside them. */
export const CADENCE_LIMITS: Readonly<Record<keyof Cadence, readonly [number, number]>> = {
  sampleS: [2, 30],
  flushS: [5, 60],
  hbS: [15, 120],
};

/** Longest publication delay the operator can set: six hours. */
export const MAX_DELAY_S = 6 * 3600;

export type SettingsResult =
  | { ok: true; overrides: OverridesPatch; cfg: Partial<Cadence> }
  | { ok: false; error: string };

/**
 * An epoch time in MILLISECONDS between 2001 and 2100. The lower bound is what catches a
 * time given in seconds, which would otherwise silently mean January 1970.
 */
function isOperatorTime(v: unknown): v is number {
  return isNum(v) && v >= 1e12 && v < 4.1e12;
}

function settingsError(error: string): SettingsResult {
  return { ok: false, error };
}

function cleanCadence(raw: unknown): Partial<Cadence> | string {
  if (!isObject(raw)) return "cfg must be an object";
  const cfg: Partial<Cadence> = {};
  for (const [key, v] of Object.entries(raw)) {
    if (key !== "sampleS" && key !== "flushS" && key !== "hbS") return "cfg may only set sampleS, flushS and hbS";
    const [min, max] = CADENCE_LIMITS[key];
    if (!isNum(v) || v < min || v > max) return `cfg.${key} must be between ${min} and ${max}`;
    cfg[key] = Math.round(v);
  }
  return cfg;
}

/**
 * Validate the admin `set` action. Every field is optional and null clears an override.
 * An unknown field is an error rather than ignored, so a typo ("showspeed") cannot look
 * as if it worked. Driver and banner text go through the same sanitisers as phone input.
 * `now` is the server clock (ms); it is only used to stamp `unfinish`.
 */
export function validateSettings(body: Record<string, unknown>, now: number): SettingsResult {
  const overrides: OverridesPatch = {};
  let cfg: Partial<Cadence> = {};
  for (const [key, v] of Object.entries(body)) {
    switch (key) {
      case "action":
        break;
      case "force":
        // Not a setting: the yes that the guard asks for (liveHttp.ts).
        if (typeof v !== "boolean") return settingsError("force must be true or false");
        break;
      case "liveFrom":
      case "liveUntil":
      case "start":
      case "finish":
        if (v !== null && !isOperatorTime(v)) return settingsError(`${key} must be an epoch time in ms, or null`);
        overrides[key] = v;
        break;
      case "unfinish":
        if (v !== true) return settingsError("unfinish must be true");
        if (body.finish !== undefined && body.finish !== null) {
          return settingsError("finish and unfinish cannot be combined");
        }
        overrides.finish = null;
        // Clearing a forced finish is only half of it: a finish the engine detected by
        // itself (a false trigger near the hotel) would come straight back. Stamping the
        // moment tells the engine that nothing at or before it may finish the run.
        overrides.noAutoFinishBefore = now;
        break;
      case "driver":
        if (v !== null && typeof v !== "string") return settingsError("driver must be text, or null");
        overrides.driver = v === null || v.trim() === "" ? null : sanitizeDriverName(v);
        break;
      case "showSpeed":
        // null: the switch goes back to TRACK_SHOW_SPEED, and stays with it across restarts.
        if (v !== null && typeof v !== "boolean") return settingsError("showSpeed must be true or false, or null to follow TRACK_SHOW_SPEED");
        overrides.showSpeed = v;
        break;
      case "delayS":
        if (!isNum(v) || v < 0 || v > MAX_DELAY_S) return settingsError(`delayS must be between 0 and ${MAX_DELAY_S}`);
        overrides.delayS = Math.round(v);
        break;
      case "etaMode":
        if (v !== "plan" && v !== "paced") return settingsError('etaMode must be "plan" or "paced"');
        overrides.etaMode = v;
        break;
      case "note":
        if (v !== null && typeof v !== "string") return settingsError("note must be text, or null");
        overrides.note = sanitizeNote(v);
        break;
      case "cfg": {
        const cleaned = cleanCadence(v);
        if (typeof cleaned === "string") return settingsError(cleaned);
        cfg = cleaned;
        break;
      }
      default:
        return settingsError(`unknown setting: ${key.replace(/[^\w.-]/g, "").slice(0, 32)}`);
    }
  }
  if (Object.keys(overrides).length === 0 && Object.keys(cfg).length === 0) {
    return settingsError("nothing to set");
  }
  return { ok: true, overrides, cfg };
}
