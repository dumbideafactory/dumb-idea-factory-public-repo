import AsyncStorage from "@react-native-async-storage/async-storage";
import { postTrackBatch } from "./api";
import { logEvent } from "./cannonballLog";
import { loadTrip } from "./cannonballStore";
import type { TripStore } from "./cannonballStore";
import { loadJSON, saveJSON } from "./storage";

/**
 * Cannonball live-map uplink: queues GPS fixes during a run and uploads them to the proxy
 * (POST /api/track/ingest), which draws the public live map.
 *
 * Why it is shaped like this:
 *  - Two callers feed it: the tracker hook (app open) and the background location task,
 *    which can run in a JS runtime iOS has only just started. So it is React-free, takes
 *    plain objects, keeps its state at module scope and restores it lazily from storage.
 *    It must not import react, react-native or expo-location.
 *  - No exported function ever throws or rejects. A bug here must never take the odometer
 *    or the background task down with it.
 *  - It has no clock and no timers of its own: callers pass `now`. That keeps every rule
 *    testable, and means the module does nothing unless something ticks it.
 *  - The app cannot be updated while the car is moving, so the wire format is frozen. The
 *    types below are a hand-kept copy of section 1 of server/src/liveTypes.ts (the app
 *    cannot import from server/). Change both together, and only additively.
 *  - It writes to the phone's activity log (cannonballLog.ts): every fix it keeps, every
 *    upload and its answer. Those calls never throw and change nothing here. A kept fix
 *    is the only place the log gets coordinates, so with the switch off it gets none.
 */

// ───────────────────────────── wire format (frozen v1) ─────────────────────────────

/**
 * One real GPS fix: [tMs, lat, lon, speedMps, accuracyM, headingDeg, flags].
 *  - tMs         phone clock, epoch ms (the fix's own timestamp, never the send time)
 *  - speedMps    ground speed in m/s, or null when iOS reports it invalid (< 0)
 *  - accuracyM   horizontal accuracy in metres, or null
 *  - headingDeg  course over ground 0..360, or null when invalid
 *  - flags       bit 1 (PT_FLAG_BACKGROUND) = delivered by the background location task
 * Points are REAL fixes only. A heartbeat never carries a point.
 */
export type WirePoint = [
  tMs: number,
  lat: number,
  lon: number,
  speedMps: number | null,
  accuracyM: number | null,
  headingDeg: number | null,
  flags: number,
];

/** WirePoint flag bit: the fix was delivered by the background location task. */
export const PT_FLAG_BACKGROUND = 1;

/** Phone health, sent with every message (also on heartbeats). */
export interface PhoneHealth {
  /** App is foreground-active. */
  fg: boolean;
  /** Points still waiting in the phone's queue after this batch was built. */
  q: number;
  /** Location permission level. */
  bg: "always" | "wheninuse" | "denied" | "unknown";
  /** Screen keep-awake is active. */
  awake: boolean;
  /** Timestamp (phone clock ms) of the last REAL fix the phone received, or null. */
  lastFixT: number | null;
}

/** Trip events. Idempotent on (dev, t, type). */
export interface IngestEvent {
  /** Phone clock ms when it happened. */
  t: number;
  type: "start" | "stop" | "reset" | "driver";
  /** For "driver": the sanitised first name of the new driver. */
  name?: string;
}

/** POST /api/track/ingest body. */
export interface IngestBody {
  v: 1;
  /** Random per-install id, 16..64 chars of [A-Za-z0-9_-]. Never shown publicly. */
  dev: string;
  /** App notes version, e.g. "1.3.4" (informational). */
  app?: string;
  /** Phone clock ms when this message was built. */
  sentAt: number;
  /**
   * The "Share live" switch. true on every normal message. false is sent when the switch
   * goes off and means "hide this car" (the in-car hide switch).
   */
  share: boolean;
  /** Current trip: id = the trip's startedAt (ms). null when no run exists. */
  run: { id: number; active: boolean } | null;
  /** Current driver (sanitised first name) and when their leg began (ms), or null. */
  driver: { name: string; since: number } | null;
  st?: PhoneHealth;
  /** Trip events since the last acknowledged message (retried until acknowledged). */
  ev?: IngestEvent[];
  /** Queued real fixes, OLDEST FIRST, at most 300. Empty on a heartbeat. */
  pts: WirePoint[];
  /**
   * The newest real fix the phone holds (so the map can jump to "now" while a backlog
   * drains). May duplicate the last element of pts. null on a heartbeat.
   */
  head: WirePoint | null;
}

/** What the public sees for this device right now (see liveTypes.ts). */
export type PubState = "off" | "unapproved" | "hidden" | "armed" | "live" | "finished";

/** 200 reply to a well-formed ingest. */
export interface IngestReply {
  ok: true;
  /** Delete every queued point with t <= ack and every queued event with t <= ackEv. */
  ack: number | null;
  ackEv: number | null;
  pub: PubState;
  /** Server clock, epoch ms. */
  now: number;
  /** Cadence hints in seconds; clamped here to sampleS 2..30, flushS 5..60, hbS 15..120. */
  cfg: { sampleS: number; flushS: number; hbS: number };
}

// ───────────────────────────── module API types ─────────────────────────────

/** A GPS fix as the callers have it (expo-location's coords, flattened). */
export interface UplinkFix {
  /** The fix's own timestamp, epoch ms. */
  t: number;
  lat: number;
  lon: number;
  /** m/s; negative (iOS "invalid") becomes null. */
  speed?: number | null;
  /** Horizontal accuracy in metres. */
  accuracy?: number | null;
  /** Degrees; negative (iOS "invalid") becomes null. */
  heading?: number | null;
}

/** What the tracker hook knows that the uplink cannot find out for itself. */
export interface UplinkContext {
  run: { id: number; active: boolean } | null;
  /** `since` is null while the driver has no leg yet (picked, but the run has not started). */
  driver: { name: string; since: number | null } | null;
  /** App is foreground-active. */
  fg: boolean;
  bg: PhoneHealth["bg"];
  /** Screen keep-awake is active. */
  awake: boolean;
  /** App notes version (NOTES_VERSION). Defaults to UPLINK_APP_VERSION. */
  app?: string;
}

/** A trip event to queue. */
export interface UplinkEvent {
  t: number;
  type: IngestEvent["type"];
  /** For "driver": the driver's name (sanitised again here before it is queued). */
  name?: string;
}

/** Everything the panel shows about the uplink. */
export interface UplinkStatus {
  /** The "Share live" switch. */
  enabled: boolean;
  /** Short display code for this install ("" until settings have loaded). */
  code: string;
  /** What the server last said the public sees, or null before the first reply. */
  pub: PubState | null;
  /** When the server last accepted a message (ms), or null. */
  lastOkAt: number | null;
  lastAttemptAt: number | null;
  /** Why the last attempt failed, or null when it succeeded. */
  lastError: string | null;
  /** Fixes waiting to be uploaded. */
  queued: number;
  sending: boolean;
  /** The current run's Start press is queued and the server has not acknowledged it yet. */
  startPending: boolean;
  /**
   * When the server acknowledged the current run's Start press (ms; the send time of the
   * message it answered). Null while it has not, and when this runtime never saw the
   * answer (the app was restarted since).
   */
  startAckAt: number | null;
  /**
   * The switch is off, but the "hide this car" message has not been accepted by the
   * server yet (it is in the air, or failed and will be retried). Until it is, the server
   * still shows the car where it last was.
   */
  hidePending: boolean;
  /**
   * The switch is off and the hide message was given up on without the server accepting
   * it (it refused the message, or six hours of retries ran out), so the car may still be
   * shown. This runtime's memory only; cleared when the switch moves again.
   */
  hideFailed: boolean;
}

/** The status before settings have loaded, and for anyone who never turns sharing on. */
export const EMPTY_UPLINK_STATUS: UplinkStatus = {
  enabled: false,
  code: "",
  pub: null,
  lastOkAt: null,
  lastAttemptAt: null,
  lastError: null,
  queued: 0,
  sending: false,
  startPending: false,
  startAckAt: null,
  hidePending: false,
  hideFailed: false,
};

// ───────────────────────────── tunables ─────────────────────────────

/** Sent as `app` when the caller's context does not carry the notes version. */
export const UPLINK_APP_VERSION = "1.3.5";

const CFG_KEY = "cannonball:live:cfg";
const QUEUE_KEY = "cannonball:live:q";
// storage.ts's private key prefix. Only readStored() needs it, to tell "never written"
// from "the read failed" (storage.ts hides that difference on purpose).
const STORAGE_PREFIX = "flightradius:";

const QUEUE_CAP = 6000; // about 8 hours at one fix per 5 s
const BATCH_MAX = 300; // the contract's cap on points per message
const BATCH_MIN = 20; // a 413 never shrinks a batch below this
const EVENTS_MAX = 50; // the server reads at most this many events per message
const MAX_ACCURACY_M = 100; // worse fixes are not queued (they can still travel as `head`)
const PERSIST_EVERY_MS = 10_000;
const CONTEXT_STALE_MS = 30_000;
const BACKOFF_MS = [10_000, 20_000, 40_000, 60_000];
const DEFAULT_TUNING = { sampleS: 5, flushS: 10, hbS: 30 };
// A heartbeat counts as due this much early, so a caller ticking every 15 s lands a
// heartbeat every 30 s instead of every 45 s when its timer fires a few ms short.
const HEARTBEAT_SLACK_MS = 500;
// postTrackBatch times out after 12 s. If a request has still not settled after this long,
// its promise is treated as lost so one stuck request cannot stop every later upload.
const STALL_MS = 45_000;
// A fix stamped this far ahead of the caller's clock cannot be real (the phone clock was
// moved back, or the timestamp was garbage). See forgetFutureFixes().
const FUTURE_SLACK_MS = 120_000;
// One of our own stamps further ahead of `now` than this means the clock was moved back.
// (It is also the longest backoff, so a wait longer than this cannot be a real one.)
const CLOCK_JUMP_MS = 60_000;
// How long the "hide this car" message is retried after the switch goes off.
const HIDE_RETRY_MS = 6 * 60 * 60_000;
// Fixes offered before settings and context are known (fresh runtime) wait here, bounded.
const PENDING_OFFERS_MAX = 600;

const ALERT_EVERY_MS = 5 * 60_000;
const UPLOAD_ALERT_AFTER_MS = 180_000;
const GPS_ALERT_AFTER_MS = 120_000;
const GPS_ALERT_MIN_MPS = 9; // about 20 mph: the car was clearly moving

const DEVICE_ID = /^[A-Za-z0-9_-]{16,64}$/;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const ID_LENGTH = 32;
const DRIVER_FALLBACK = "Driver";
const DRIVER_NAME_MAX = 16;
const PUB_STATES: ReadonlySet<string> = new Set([
  "off",
  "unapproved",
  "hidden",
  "armed",
  "live",
  "finished",
]);
const EVENT_TYPES: ReadonlySet<string> = new Set(["start", "stop", "reset", "driver"]);
const PERMISSION_LEVELS: ReadonlySet<string> = new Set([
  "always",
  "wheninuse",
  "denied",
  "unknown",
]);

const NEVER = Number.NEGATIVE_INFINITY;

// ───────────────────────────── state ─────────────────────────────

interface StoredCfg {
  enabled: boolean;
  dev: string;
  /** Set while a "hide this car" message is still owed to the server (retry deadline, ms). */
  hideUntil?: number;
}

interface StoredQueue {
  pts: WirePoint[];
  ev: IngestEvent[];
}

interface Context {
  run: IngestBody["run"];
  driver: IngestBody["driver"];
  fg: boolean;
  bg: PhoneHealth["bg"];
  awake: boolean;
  app: string;
}

type SendKind = "normal" | "hide";

/** One message as it left the phone, kept until its reply says what to do with it. */
interface Sent {
  kind: SendKind;
  body: IngestBody;
  pts: WirePoint[];
  ev: IngestEvent[];
  /** Timestamp of the `head` this message carried, or null. */
  headT: number | null;
}

let loaded = false;
let loading: Promise<void> | null = null;
let cfg: StoredCfg = { enabled: false, dev: "" };
/** Fixes waiting to be uploaded, ascending by time (so "oldest" is always the front). */
let queue: WirePoint[] = [];
let events: IngestEvent[] = [];
let pendingOffers: WirePoint[] = [];
let dirty = false;
let lastPersistAt = NEVER;
let saving: Promise<void> = Promise.resolve();
/** The most recent `now` a caller passed. */
let lastNow = NEVER;

/** Newest real fix of this runtime, whatever its quality. Never restored from storage. */
let head: WirePoint | null = null;
/** The run (its id) that was active when `head` arrived. See setContext(). */
let headRun: number | null = null;
let headSentT = NEVER;
let lastFixT: number | null = null;
let lastKeptT: number | null = null;

let ctx: Context | null = null;
let ctxAt = NEVER;
/** A driver who has no leg yet, and when this runtime first saw them: their `since`. */
let idleDriver: { name: string; since: number } | null = null;
let refreshing: Promise<void> | null = null;

let tuning = { ...DEFAULT_TUNING };
let batchMax = BATCH_MAX;
let pub: PubState | null = null;
/** An event (or the switch) asked for a send without waiting for the next slot. */
let urgent = false;
/** The last accepted message carried data but the server acknowledged none of it. */
let noProgress = false;
let flight: Promise<void> | null = null;
let flightSeq = 0;
let flightStartedAt = NEVER;
/** The `sentAt` of the newest message this runtime has built. See build(). */
let lastSentAt = 0;
let lastAttemptAt = NEVER;
let lastOkAt = NEVER;
let lastError: string | null = null;
let failCount = 0;
let failingSince: number | null = null;
let nextAttemptAt = NEVER;
let lastAlertAt = NEVER;
/**
 * The latest Start press the server has acknowledged: the run it began (the run id is the
 * press's own timestamp) and the send time of the message that was answered. This
 * runtime's memory only: it is what lets the panel say "the server has the start".
 */
let startAck: { run: number; at: number } | null = null;
/** The last hide message was given up on undelivered (UplinkStatus.hideFailed). */
let hideGivenUp = false;
/** Fixes not kept since the last logged upload, by reason (activity log only). */
let notKept = { poor: 0, sampled: 0, dup: 0 };
/** Storage could not be read: logged once, not on every retry. */
let loadFailLogged = false;

// ───────────────────────────── pure helpers ─────────────────────────────

function noop(): void {}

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

function round(v: number, places: number): number {
  const k = 10 ** places;
  return Math.round(v * k) / k;
}

function clamp(v: unknown, lo: number, hi: number, fallback: number): number {
  return isNum(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
}

/** A caller's clock reading, or the real clock if it handed us something unusable. */
function sane(now: number): number {
  return isTime(now) ? now : Date.now();
}

/**
 * Milliseconds from `then` to `now`, for "has it been long enough?" checks. Never
 * negative: a stamp slightly ahead of `now` is just two callers' clock readings crossing
 * (0), and one far ahead means the phone clock was moved back, in which case the old
 * stamp says nothing and must not hold uploads up until the clock catches up (Infinity).
 */
function since(now: number, then: number): number {
  if (now >= then) return now - then;
  return then - now > CLOCK_JUMP_MS ? Number.POSITIVE_INFINITY : 0;
}

/**
 * The short code both this app's panel and the server's admin status show for a device
 * id, so a person can match the two. Display only. The rule is part of the frozen
 * contract: FNV-1a 32-bit over the UTF-16 code units, first six hex digits, upper case.
 */
export function displayCode(id: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0").slice(0, 6).toUpperCase();
}

/**
 * A driver's public name: the first word only, letters plus apostrophe and hyphen, at
 * most 16 characters. A word containing any digit is rejected outright, so a phone number
 * (the roster falls back to the number when a driver is not in Contacts) can never reach
 * the public page. The server applies the same rule again.
 */
export function publicDriverName(raw: unknown): string {
  if (typeof raw !== "string") return DRIVER_FALLBACK;
  try {
    return firstName(raw);
  } catch {
    // Whatever went wrong above, a name still has to come out and must still be safe:
    // the same rule with plain ASCII letters only.
    const word = raw.trim().split(/\s+/)[0] ?? "";
    if (!word || /[0-9]/.test(word)) return DRIVER_FALLBACK;
    const name = word.replace(/[^A-Za-z'-]/g, "").slice(0, DRIVER_NAME_MAX);
    return /[A-Za-z]/.test(name) ? name : DRIVER_FALLBACK;
  }
}

function firstName(raw: string): string {
  let text = raw;
  try {
    // Fold look-alike forms (full-width letters and digits) so the digit rule sees them.
    text = raw.normalize("NFKC");
  } catch {
    // keep the raw text; the filters below still apply
  }
  const word = text.trim().split(/\s+/u)[0] ?? "";
  if (!word || /\p{N}/u.test(word)) return DRIVER_FALLBACK;
  const letters = word
    .replace(/[\u2018\u2019\u02BC]/g, "'") // iOS types a curly apostrophe: O’Brien
    .replace(/[\u2010\u2011]/g, "-") // typographic hyphens
    .replace(/[^\p{L}'-]/gu, "");
  // Counted in code points so a surrogate pair is never split.
  const name = Array.from(letters).slice(0, DRIVER_NAME_MAX).join("");
  return /\p{L}/u.test(name) ? name : DRIVER_FALLBACK;
}

/**
 * The run and driver half of the context, read off a trip. Shared by the tracker hook
 * (from its refs) and by this module's own refresh from storage, so both say the same.
 * A driver's `since` is the start of their latest leg: the open one while they drive, and
 * still that leg just after Stop closes it. Before a run has opened a leg it is null.
 */
export function tripContext(
  trip: Pick<TripStore, "active" | "startedAt" | "drivers" | "segments" | "currentDriverId">
): Pick<UplinkContext, "run" | "driver"> {
  const run = isTime(trip.startedAt)
    ? { id: trip.startedAt, active: trip.active === true }
    : null;
  // The trip comes from storage: tolerate a roster or leg entry that is not an object.
  const drivers = Array.isArray(trip.drivers) ? trip.drivers : [];
  const roster = trip.currentDriverId
    ? drivers.find((d) => isObject(d) && d.id === trip.currentDriverId)
    : undefined;
  if (!roster) return { run, driver: null };
  const segments = Array.isArray(trip.segments) ? trip.segments : [];
  let legStart: number | null = null;
  for (let i = segments.length - 1; i >= 0; i--) {
    const leg = segments[i];
    if (isObject(leg) && leg.driverId === roster.id && isTime(leg.startedAt)) {
      legStart = leg.startedAt;
      break;
    }
  }
  return { run, driver: { name: publicDriverName(roster.name), since: legStart } };
}

function isDeviceId(v: unknown): v is string {
  return typeof v === "string" && DEVICE_ID.test(v);
}

/** 32 random characters of [a-z0-9]. Generated once per install. */
function newDeviceId(): string {
  let id = "";
  try {
    // Not available on every JS engine; Math.random below is the fallback.
    const source = (
      globalThis as unknown as {
        crypto?: { getRandomValues?: (a: Uint8Array) => unknown };
      }
    ).crypto;
    if (source && typeof source.getRandomValues === "function") {
      const bytes = new Uint8Array(ID_LENGTH * 2);
      source.getRandomValues(bytes);
      for (let i = 0; i < bytes.length && id.length < ID_LENGTH; i++) {
        // 252 is the largest multiple of 36 below 256: skipping the rest keeps it uniform.
        if (bytes[i] < 252) id += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
      }
    }
  } catch {
    id = "";
  }
  while (id.length < ID_LENGTH) {
    id += ID_ALPHABET[Math.floor(Math.random() * ID_ALPHABET.length)];
  }
  return id.slice(0, ID_LENGTH);
}

/** A caller's fix as a wire point, or null when it is not a usable real fix. */
function toWirePoint(fix: UplinkFix, background: boolean): WirePoint | null {
  if (!fix || !isTime(fix.t) || !isNum(fix.lat) || !isNum(fix.lon)) return null;
  if (Math.abs(fix.lat) > 90 || Math.abs(fix.lon) > 180) return null;
  const accuracy = isNum(fix.accuracy) ? fix.accuracy : null;
  // A negative accuracy is iOS saying the position itself is invalid.
  if (accuracy != null && accuracy < 0) return null;
  const speed = isNum(fix.speed) && fix.speed >= 0 ? round(fix.speed, 1) : null;
  const heading =
    isNum(fix.heading) && fix.heading >= 0 && fix.heading <= 360
      ? round(fix.heading, 1)
      : null;
  return [
    Math.round(fix.t),
    round(fix.lat, 6),
    round(fix.lon, 6),
    speed,
    accuracy != null ? round(accuracy, 1) : null,
    heading,
    background ? PT_FLAG_BACKGROUND : 0,
  ];
}

function isWirePoint(p: unknown): p is WirePoint {
  if (!Array.isArray(p) || p.length < 7) return false;
  const optional = (v: unknown) => v === null || isNum(v);
  return (
    isTime(p[0]) &&
    isNum(p[1]) &&
    isNum(p[2]) &&
    optional(p[3]) &&
    optional(p[4]) &&
    optional(p[5]) &&
    Number.isInteger(p[6])
  );
}

function cleanEvent(raw: unknown): IngestEvent | null {
  if (!isObject(raw) || !isTime(raw.t)) return null;
  if (typeof raw.type !== "string" || !EVENT_TYPES.has(raw.type)) return null;
  const type = raw.type as IngestEvent["type"];
  return type === "driver"
    ? { t: raw.t, type, name: publicDriverName(raw.name) }
    : { t: raw.t, type };
}

/** Add a fix in time order (almost always at the end). One fix per timestamp. */
function insertSorted(list: WirePoint[], p: WirePoint): boolean {
  let i = list.length;
  while (i > 0 && list[i - 1][0] > p[0]) i--;
  if (i > 0 && list[i - 1][0] === p[0]) return false;
  list.splice(i, 0, p);
  return true;
}

/** Queue full: halve the detail of the OLDEST half so the newest miles stay sharp. */
function thinOldestHalf(list: WirePoint[]): WirePoint[] {
  const half = Math.floor(list.length / 2);
  const thinned: WirePoint[] = [];
  for (let i = 0; i < half; i += 2) thinned.push(list[i]);
  return thinned.concat(list.slice(half));
}

/**
 * The frozen phone rule for an upload that was not accepted (liveTypes.ts, "Phone rule"):
 *  - 401, 404, 408, 429, 5xx, network error, timeout -> keep the batch and retry later.
 *    (404 means the route itself is missing: a deploy from before the tracker existed, or
 *    the tracker not mounted. It says nothing about the batch, so nothing may be dropped.)
 *  - 413 -> halve the batch size and retry (see settle()).
 *  - 400 -> drop that batch: the server read the message and refused it, so it will never
 *    be accepted, and resending it would block everything queued behind it.
 * The contract and this phone agree: 400 is the only status on which anything is
 * discarded. 400, 401, 413 and 429 are the only 4xx answers the ingest endpoint itself
 * gives, so any other one (403, 409, 451...) was made up by something between the phone
 * and the server and, like a 404, says nothing about the batch. Those are kept and
 * retried too. Keeping is the safe side: a kept batch can still be delivered, a dropped
 * one (300 fixes and every waiting Start, driver or Stop press) is gone for good.
 */
function isRejection(status: number): boolean {
  return status === 400;
}

// ───────────────────────────── storage ─────────────────────────────

type Stored<T> = { ok: true; value: T | null } | { ok: false };

/**
 * Read one of our keys, telling "never written" (value null) apart from "the read failed"
 * (ok false). storage.ts returns its fallback for both, and here the difference matters:
 * treating a failed read as "no settings yet" would mint a new device id (the server
 * would stop recognising this phone mid-run) and overwrite a queue full of fixes.
 */
async function readStored<T>(key: string): Promise<Stored<T>> {
  const viaWrapper = await loadJSON<T | null>(key, null);
  if (viaWrapper != null) return { ok: true, value: viaWrapper };
  let raw: string | null;
  try {
    raw = await AsyncStorage.getItem(STORAGE_PREFIX + key);
  } catch {
    return { ok: false };
  }
  if (raw == null) return { ok: true, value: null };
  try {
    return { ok: true, value: JSON.parse(raw) as T };
  } catch {
    return { ok: true, value: null }; // unreadable JSON: nothing to recover, start clean
  }
}

function restorePoints(raw: unknown): WirePoint[] {
  if (!Array.isArray(raw)) return [];
  let list: WirePoint[] = [];
  for (const p of raw.filter(isWirePoint).sort((a, b) => a[0] - b[0])) {
    if (!list.length || list[list.length - 1][0] !== p[0]) list.push(p);
  }
  while (list.length > QUEUE_CAP) list = thinOldestHalf(list);
  return list;
}

function restoreEvents(raw: unknown): IngestEvent[] {
  if (!Array.isArray(raw)) return [];
  const list: IngestEvent[] = [];
  for (const e of raw) {
    const event = cleanEvent(e);
    if (event) list.push(event);
  }
  return list.slice(-EVENTS_MAX);
}

async function restore(): Promise<void> {
  const savedCfg = await readStored<Partial<StoredCfg>>(CFG_KEY);
  const savedQueue = await readStored<Partial<StoredQueue>>(QUEUE_KEY);
  // Storage cannot be read right now: stay unloaded (and silent) and try again next call.
  if (!savedCfg.ok || !savedQueue.ok) {
    if (!loadFailLogged) logEvent("uplink-load", { ok: false });
    loadFailLogged = true;
    return;
  }
  const c = savedCfg.value;
  const fresh = !(c && isDeviceId(c.dev));
  if (c && isDeviceId(c.dev)) {
    cfg = { enabled: c.enabled === true, dev: c.dev };
    if (!cfg.enabled && isTime(c.hideUntil)) cfg.hideUntil = c.hideUntil;
  } else {
    // First launch of this install (default: sharing off, so the update is inert).
    cfg = { enabled: false, dev: newDeviceId() };
    await saveJSON(CFG_KEY, cfg);
  }
  queue = restorePoints(savedQueue.value?.pts);
  events = restoreEvents(savedQueue.value?.ev);
  lastKeptT = queue.length ? queue[queue.length - 1][0] : null;
  loaded = true;
  // What this runtime starts from (after a kill, the queue the phone still owes).
  logEvent("uplink-load", {
    ok: true,
    share: cfg.enabled,
    code: displayCode(cfg.dev),
    q: queue.length,
    qev: events.length,
    hide: cfg.hideUntil != null ? true : undefined,
    fresh: fresh ? true : undefined,
  });
}

/** Restore settings and queue once per runtime. Resolves either way; check `loaded`. */
function ensureLoaded(): Promise<void> {
  if (loaded) return Promise.resolve();
  if (!loading) {
    const done = () => {
      loading = null;
    };
    loading = restore().then(done, done);
  }
  return loading;
}

function saveCfg(): Promise<void> {
  if (!loaded) return saving;
  saving = saving.then(() => saveJSON(CFG_KEY, cfg)).then(noop, noop);
  return saving;
}

/** Write the queue. Never before it has been read, or an empty queue would replace it. */
function saveQueue(): Promise<void> {
  if (!loaded) return saving;
  dirty = false;
  lastPersistAt = lastNow;
  saving = saving
    .then(() => {
      // Read at write time, so a save that had to wait its turn still writes the latest.
      const snapshot: StoredQueue = { pts: queue, ev: events };
      return saveJSON(QUEUE_KEY, snapshot);
    })
    .then(noop, noop);
  return saving;
}

// ───────────────────────────── fixes ─────────────────────────────

/** Forget the newest fix and its time (the queue is not touched). */
function forgetHead(): void {
  head = null;
  headRun = null;
  lastFixT = null;
}

/** Fold one fix into head and queue. Ignored unless sharing is on and a run is active. */
function acceptPoint(p: WirePoint): void {
  if (!cfg.enabled || !ctx || !ctx.run || !ctx.run.active) return;
  // The newest real fix is remembered whatever its quality and even when sampling skips
  // it: it travels as `head`, which is how the server sees the car's final slow fixes
  // when it pulls up, and poor fixes inside the garage.
  if (!head || p[0] > head[0]) {
    head = p;
    headRun = ctx.run.id;
    lastFixT = p[0];
  }
  const accuracy = p[4];
  if (accuracy != null && accuracy > MAX_ACCURACY_M) {
    notKept.poor += 1;
    return;
  }
  if (lastKeptT != null && p[0] - lastKeptT < tuning.sampleS * 1000) {
    notKept.sampled += 1;
    return;
  }
  if (!insertSorted(queue, p)) {
    notKept.dup += 1;
    return;
  }
  lastKeptT = p[0];
  const full = queue.length > QUEUE_CAP;
  if (full) queue = thinOldestHalf(queue);
  dirty = true;
  // Activity log: the one place a position is written (sharing is on, a run is active).
  logEvent("fix", {
    ft: p[0],
    lat: p[1],
    lon: p[2],
    spd: p[3],
    acc: p[4],
    hdg: p[5],
    bg: (p[6] & PT_FLAG_BACKGROUND) !== 0,
    q: queue.length,
    thinned: full ? true : undefined,
  });
}

function drainPendingOffers(): void {
  if (!loaded || !ctx || pendingOffers.length === 0) return;
  const waiting = pendingOffers;
  pendingOffers = [];
  for (const p of waiting) acceptPoint(p);
}

/**
 * If the sampling anchor or the head is stamped well ahead of the clock, the phone clock
 * was moved back (or a fix carried a garbage time). Forget them, or every real fix would
 * look "older than the last one" and be dropped until the clock caught up.
 */
function forgetFutureFixes(now: number): void {
  if (lastKeptT != null && lastKeptT > now + FUTURE_SLACK_MS) lastKeptT = null;
  if (head && head[0] > now + FUTURE_SLACK_MS) forgetHead();
}

/**
 * Offer one GPS fix. Cheap and synchronous: safe to call for every fix, from the
 * foreground watch (background false) and from the background task (background true).
 */
export function uplinkOfferFix(fix: UplinkFix, background: boolean): void {
  try {
    if (loaded && !cfg.enabled) return;
    const p = toWirePoint(fix, background === true);
    if (!p) return;
    if (!loaded || !ctx) {
      // Fresh runtime (the background task just woke the app): we do not know yet whether
      // sharing is on or a run is active. Hold the fix until the next tick has found out.
      if (pendingOffers.length >= PENDING_OFFERS_MAX) pendingOffers.shift();
      pendingOffers.push(p);
      if (!loaded) void ensureLoaded();
      return;
    }
    acceptPoint(p);
  } catch {
    // never throws
  }
}

// ───────────────────────────── context ─────────────────────────────

/**
 * The driver as the wire wants it. Sanitised here as well, so nothing but a first name
 * can ever leave the phone. A driver with no leg yet gets ONE stable `since` (when this
 * runtime first saw them): the server compares it between messages, so a value that
 * moved with every heartbeat would read as a driver change every 30 s.
 */
function driverOnWire(driver: UplinkContext["driver"], now: number): IngestBody["driver"] {
  if (!isObject(driver) || typeof driver.name !== "string") {
    idleDriver = null;
    return null;
  }
  const name = publicDriverName(driver.name);
  if (isTime(driver.since)) {
    idleDriver = null;
    return { name, since: driver.since };
  }
  if (!idleDriver || idleDriver.name !== name) idleDriver = { name, since: now };
  return { name, since: idleDriver.since };
}

function setContext(next: UplinkContext, now: number): void {
  const run = isObject(next.run) && isTime(next.run.id) ? next.run : null;
  // Another run has begun: the newest fix in hand belongs to the run before it. Kept, it
  // would be reported as this run's last fix (st.lastFixT), and if that run ended while
  // the car was rolling, the first tick of this one would announce "GPS has stopped
  // updating" before a fix could have arrived. Only a different run does this: Stop and
  // Reset leave the fix alone, so their own message still carries it.
  if (run && headRun != null && headRun !== run.id) forgetHead();
  ctx = {
    run: run ? { id: run.id, active: run.active === true } : null,
    driver: driverOnWire(next.driver, now),
    fg: next.fg === true,
    bg: PERMISSION_LEVELS.has(next.bg) ? next.bg : "unknown",
    awake: next.awake === true,
    app:
      typeof next.app === "string" && next.app !== ""
        ? next.app
        : ctx?.app ?? UPLINK_APP_VERSION,
  };
  ctxAt = now;
}

/**
 * Tell the uplink what the tracker hook knows: the run, the driver and the app's state.
 * Call it about once a second while the hook is ticking, and at every start, stop, reset
 * and driver change before the matching uplinkEvent.
 */
export function uplinkSetContext(next: UplinkContext, now: number): void {
  try {
    const at = sane(now);
    lastNow = at;
    setContext(next, at);
    drainPendingOffers();
  } catch {
    // never throws
  }
}

/**
 * Nobody has set the context for 30 s (or ever, in a runtime the background task just
 * started): read the run and driver from the persisted trip instead. The app is then not
 * in front of the user, or the hook would be ticking.
 */
function refreshContext(now: number): Promise<void> {
  if (!refreshing) {
    const done = () => {
      refreshing = null;
    };
    const stamp = ctxAt;
    refreshing = (async () => {
      const trip = await loadTrip();
      // The hook spoke while the trip was loading (the app just came forward): it knows best.
      if (ctxAt !== stamp) return;
      setContext(
        { ...tripContext(trip), fg: false, bg: ctx?.bg ?? "unknown", awake: false },
        now
      );
    })().then(done, done);
  }
  return refreshing;
}

// ───────────────────────────── sending ─────────────────────────────

/** Something that should go out at the flush cadence rather than wait for a heartbeat. */
function hasWork(): boolean {
  // An unapproved device sends heartbeats only; its fixes wait here for approval.
  if (pub === "unapproved") return false;
  return queue.length > 0 || events.length > 0 || (head != null && head[0] > headSentT);
}

/** Still inside the wait that followed a failure (a wait no real backoff could ask for is void). */
function backingOff(now: number): boolean {
  return now < nextAttemptAt && nextAttemptAt - now <= CLOCK_JUMP_MS;
}

function decide(now: number): SendKind | null {
  if (!cfg.enabled) {
    if (cfg.hideUntil == null) return null;
    if (now > cfg.hideUntil) {
      // Six hours of retries have run out: stop trying, and let the status say so.
      hideGivenUp = true;
      stopHiding();
      logEvent("hide-expired");
      return null;
    }
    // The first attempt goes at once (urgent); retries follow the failure backoff.
    return urgent || !backingOff(now) ? "hide" : null;
  }
  if (urgent) return "normal";
  if (backingOff(now)) return null;
  const sinceAttempt = since(now, lastAttemptAt);
  // A reply that acknowledged nothing means resending the same data sooner cannot help.
  const flushMs = (noProgress ? tuning.hbS : tuning.flushS) * 1000;
  if (hasWork() && sinceAttempt >= flushMs) return "normal";
  // Heartbeat: the normal message with nothing waiting. Spaced from the last ATTEMPT as
  // well, so a server that keeps answering with an error is not asked every second.
  const heartbeatDue = since(now, lastOkAt) >= tuning.hbS * 1000 - HEARTBEAT_SLACK_MS;
  const spaced = sinceAttempt >= tuning.flushS * 1000 - HEARTBEAT_SLACK_MS;
  return heartbeatDue && spaced ? "normal" : null;
}

function build(kind: SendKind, now: number): Sent {
  const share = kind !== "hide";
  const withFixes = share && pub !== "unapproved";
  const pts = withFixes ? queue.slice(0, batchMax) : [];
  // `head` rides along whenever fixes flow; on its own only when it is news.
  const headOut =
    withFixes && head && (pts.length > 0 || head[0] > headSentT) ? head : null;
  const ev = share ? events.slice(0, EVENTS_MAX) : [];
  // The stamp is the caller's clock reading, but never at or before the stamp of the
  // message built before this one. A caller may have read its clock seconds ago (it then
  // waited for storage, or for a request in the air), and the server puts a phone's
  // share, run and driver in order by this stamp: without the floor, a message built
  // later could look like older news and have its run or driver ignored.
  const sentAt = Math.max(now, lastSentAt + 1);
  const body: IngestBody = {
    v: 1,
    dev: cfg.dev,
    app: ctx?.app ?? UPLINK_APP_VERSION,
    sentAt,
    share,
    run: ctx?.run ?? null,
    driver: ctx?.driver ?? null,
    st: {
      fg: ctx?.fg ?? false,
      q: queue.length - pts.length,
      bg: ctx?.bg ?? "unknown",
      awake: ctx?.awake ?? false,
      lastFixT,
    },
    ev,
    pts,
    head: headOut,
  };
  return { kind, body, pts, ev, headT: headOut ? headOut[0] : null };
}

/**
 * Drop from the queue what a reply settled: the points of THAT message at or before
 * `ack`, and its events at or before `ackEv`. Matching by identity (not just by time)
 * means a fix queued while the request was in flight can never be deleted unsent.
 */
function removeSent(sent: Sent, ack: number, ackEv: number): number {
  const before = queue.length + events.length;
  const gonePts = new Set<WirePoint>(sent.pts.filter((p) => p[0] <= ack));
  if (gonePts.size) queue = queue.filter((p) => !gonePts.has(p));
  const goneEv = new Set<IngestEvent>(sent.ev.filter((e) => e.t <= ackEv));
  if (goneEv.size) events = events.filter((e) => !goneEv.has(e));
  const removed = before - (queue.length + events.length);
  if (removed > 0) dirty = true;
  return removed;
}

function backOff(from: number): void {
  failCount += 1;
  nextAttemptAt = from + BACKOFF_MS[Math.min(failCount, BACKOFF_MS.length) - 1];
}

function clearFailure(): void {
  lastError = null;
  failCount = 0;
  failingSince = null;
  nextAttemptAt = NEVER;
}

/** The hide message is settled (or given up on): from here on nothing is sent. */
function stopHiding(): void {
  if (cfg.hideUntil == null) return;
  cfg = { enabled: cfg.enabled, dev: cfg.dev };
  void saveCfg();
}

/**
 * Remember the Start press this reply acknowledged (see `startAck`). Events are queued in
 * the order they happened, so with several in one message the last one is the newest run.
 */
function noteStartAck(sent: Sent, ackEv: number, now: number): void {
  for (const e of sent.ev) {
    if (e.type === "start" && e.t <= ackEv) startAck = { run: e.t, at: now };
  }
}

function onAccepted(sent: Sent, reply: Record<string, unknown>, now: number): void {
  lastOkAt = now;
  clearFailure();
  pub = typeof reply.pub === "string" && PUB_STATES.has(reply.pub) ? (reply.pub as PubState) : null;
  if (sent.kind === "hide") {
    stopHiding();
    return;
  }
  const ackEv = isNum(reply.ackEv) ? reply.ackEv : NEVER;
  noteStartAck(sent, ackEv, now);
  const removed = removeSent(sent, isNum(reply.ack) ? reply.ack : NEVER, ackEv);
  noProgress = sent.pts.length + sent.ev.length > 0 && removed === 0;
  if (sent.headT != null && sent.headT > headSentT) headSentT = sent.headT;
  if (isObject(reply.cfg)) {
    tuning = {
      sampleS: clamp(reply.cfg.sampleS, 2, 30, tuning.sampleS),
      flushS: clamp(reply.cfg.flushS, 5, 60, tuning.flushS),
      hbS: clamp(reply.cfg.hbS, 15, 120, tuning.hbS),
    };
  }
}

/** Apply a reply. Returns true when the attempt failed (the queue is then saved at once). */
function settle(sent: Sent, status: number, json: unknown, now: number): boolean {
  if (status === 200 && isObject(json) && json.ok === true) {
    onAccepted(sent, json, now);
    return false;
  }
  lastError = status === 0 ? "no connection" : `HTTP ${status}`;
  if (failingSince == null) failingSince = now;
  if (sent.kind === "hide") {
    if (isRejection(status) || status === 413) {
      // The server read the hide and refused it (a 400, or a 413, which for a message
      // this small is just as final): asking again would get the same answer. Stop, and
      // let the status say that the car may still be shown.
      hideGivenUp = true;
      stopHiding();
    } else {
      // Anything else (a 404 or another stray 4xx included) says nothing about the hide:
      // keep trying, at the back-off pace.
      backOff(now);
    }
    return true;
  }
  if (status === 413 && sent.pts.length > BATCH_MIN) {
    // Too large: try again with half as many points (the queue is untouched).
    batchMax = Math.max(BATCH_MIN, Math.floor(sent.pts.length / 2));
    return true;
  }
  if (isRejection(status)) {
    // A 400: the server will never take this message, and resending it would block the
    // queue. Drop what it carried and carry on with the rest at the normal pace.
    removeSent(sent, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
    return true;
  }
  // 401, 404, 408, 429, any other 4xx, 5xx, no network, a timeout, or a 200 that was not
  // our server's reply (a captive portal, say): keep everything and try again later,
  // backing off so that a server which keeps saying no is not asked in a tight loop.
  backOff(now);
  return true;
}

/**
 * Activity log: one line per upload attempt once its answer is in (or, `late`, an answer
 * that came after the attempt was given up on as stalled: it changes nothing here).
 */
function logAttempt(sent: Sent, status: number, json: unknown, now: number, late: boolean): void {
  try {
    logAttemptLine(sent, status, json, now, late);
  } catch {
    // the log must never change what happens to an upload
  }
  notKept = { poor: 0, sampled: 0, dup: 0 };
}

function logAttemptLine(sent: Sent, status: number, json: unknown, now: number, late: boolean): void {
  const reply = isObject(json) ? json : null;
  const ok = status === 200 && reply != null && reply.ok === true;
  logEvent(late ? "up-late" : "up", {
    kind: sent.kind,
    sentAt: sent.body.sentAt,
    run: sent.body.run ? sent.body.run.id : undefined,
    pts: sent.pts.length,
    evs: sent.ev.length ? sent.ev.map((e) => e.type).join(",") : undefined,
    head: sent.headT ?? undefined,
    status,
    pub: ok && typeof reply.pub === "string" ? reply.pub : undefined,
    ack: ok && isNum(reply.ack) ? reply.ack : undefined,
    ackEv: ok && isNum(reply.ackEv) ? reply.ackEv : undefined,
    err: !late && !ok ? lastError ?? undefined : undefined,
    msg: !ok && reply != null && typeof reply.error === "string" ? reply.error : undefined,
    dropped:
      !late && sent.kind === "normal" && isRejection(status)
        ? sent.pts.length + sent.ev.length
        : undefined,
    q: queue.length,
    qev: events.length,
    retryS: !late && backingOff(now) ? Math.round((nextAttemptAt - now) / 1000) : undefined,
    batch: batchMax !== BATCH_MAX ? batchMax : undefined,
    poor: notKept.poor || undefined,
    sampled: notKept.sampled || undefined,
    dup: notKept.dup || undefined,
  });
}

/** One request, from POST to the reply being applied. */
async function attempt(sent: Sent, seq: number, now: number): Promise<void> {
  let status = 0;
  let json: unknown = null;
  try {
    const res = await postTrackBatch(sent.body);
    status = isNum(res?.status) ? res.status : 0;
    json = res?.json ?? null;
  } catch {
    status = 0; // postTrackBatch never throws, but nothing here may depend on that
  }
  // Given up on as stalled while we waited: a newer attempt owns the state now.
  if (seq !== flightSeq) {
    logAttempt(sent, status, json, now, true);
    return;
  }
  const failed = settle(sent, status, json, now);
  logAttempt(sent, status, json, now, false);
  // A failed send usually means a dead zone: make the backlog durable right away.
  if (failed && dirty) await saveQueue();
}

function send(kind: SendKind, now: number): Promise<void> {
  const seq = ++flightSeq;
  const sent = build(kind, now);
  lastSentAt = sent.body.sentAt;
  urgent = false;
  lastAttemptAt = now;
  flightStartedAt = now;
  const run: Promise<void> = attempt(sent, seq, now)
    .then(noop, noop)
    .then(() => {
      // Cleared by identity, so a request abandoned as stalled cannot clear a newer one.
      if (flight === run) flight = null;
    });
  flight = run;
  return run;
}

/** Single flight: at most one request at a time, and a lost one cannot block the rest. */
async function pump(now: number, waitForFlight: boolean): Promise<void> {
  if (flight) {
    if (since(now, flightStartedAt) >= STALL_MS) {
      flightSeq += 1;
      flight = null;
      lastError = "no reply";
      if (failingSince == null) failingSince = flightStartedAt;
      backOff(flightStartedAt);
      logEvent("up-stall", { startedAt: flightStartedAt, q: queue.length, qev: events.length });
    } else if (waitForFlight) {
      await flight;
    } else {
      return;
    }
  }
  if (flight) return; // someone else started the next request while we waited
  const kind = decide(now);
  if (kind) await send(kind, now);
}

async function runTick(now: number, waitForFlight: boolean): Promise<void> {
  lastNow = now;
  if (!loaded) {
    await ensureLoaded();
    if (!loaded) return; // storage unreadable right now: stay silent, retry next tick
  }
  if (!cfg.enabled && cfg.hideUntil == null) {
    pendingOffers = []; // sharing is off: hold nothing
    return;
  }
  forgetFutureFixes(now);
  if (!ctx || since(now, ctxAt) > CONTEXT_STALE_MS) await refreshContext(now);
  drainPendingOffers();
  if (dirty && since(now, lastPersistAt) >= PERSIST_EVERY_MS) await saveQueue();
  await pump(now, waitForFlight);
}

/**
 * Give the uplink a chance to send. Call it often (the hook does every second, the
 * background task on every delivery): it decides for itself. The promise resolves when
 * any request this call started has settled, so the background task can wait for it.
 *
 *  - Fixes, events or a new head waiting: send every flushS seconds (default 10).
 *  - Nothing waiting: a heartbeat (no points, head null) every hbS seconds (default 30)
 *    since the server last answered, with or without a run. Before the start this is
 *    what lets the server and the panel say "Armed".
 *  - After a failure: back off 10 s, 20 s, 40 s, then 60 s.
 */
export async function uplinkTick(now: number): Promise<void> {
  try {
    await runTick(sane(now), false);
  } catch {
    // never rejects
  }
}

/** Add a trip event to the queue, unless the same one (time and type) is already waiting. */
function queueEvent(event: IngestEvent): void {
  if (!events.some((e) => e.t === event.t && e.type === event.type)) {
    events.push(event);
    if (events.length > EVENTS_MAX) events = events.slice(-EVENTS_MAX);
  }
  dirty = true;
}

/**
 * Queue a trip event (start, stop, reset, driver) and send it at once. Set the context
 * first, so the message that carries the event also carries the new run and driver.
 */
export async function uplinkEvent(event: UplinkEvent, now?: number): Promise<void> {
  try {
    const at = sane(now ?? event?.t);
    await ensureLoaded();
    if (!loaded || !cfg.enabled) return;
    const clean = cleanEvent(event);
    if (!clean) return;
    queueEvent(clean);
    urgent = true;
    lastNow = at;
    await saveQueue();
    await runTick(at, true);
  } catch {
    // never rejects
  }
}

/**
 * Sharing has just been switched on while a run is already under way. Its Start press was
 * never queued (events are ignored while the switch is off), yet the server begins the
 * public run from that press: without it, a car that has left the garage stays on "any
 * minute now" until an operator sets the start by hand. So the press is queued now. It
 * carries the time it was made, which is the run id (the hook stamps the trip's start and
 * the event with one clock reading), so it is the very event the server would have had.
 * Events are idempotent on (dev, t, type), which also makes it safe to repeat when the
 * switch is flipped off and on again mid-run.
 */
async function queueStartOfRunUnderWay(now: number): Promise<void> {
  if (!ctx || since(now, ctxAt) > CONTEXT_STALE_MS) await refreshContext(now);
  const run = ctx?.run;
  if (!run || !run.active) return;
  queueEvent({ t: run.id, type: "start" });
  // Like any other event it goes at once, even if a tick slipped in and already sent the
  // registration message while the lines above were waiting on storage.
  urgent = true;
  await saveQueue();
}

/**
 * The "Share live" switch.
 *  - On: remembers it and sends one heartbeat at once, which registers this install with
 *    the server (the admin then approves it by its display code). If a run is already
 *    under way, that message also carries the run's Start press.
 *  - Off: forgets every queued fix and event, tells the server to hide the car
 *    (share: false), and from then on nothing is queued or sent. If that one message
 *    cannot be delivered it is retried, and only it, until the server has answered.
 */
export async function uplinkSetEnabled(on: boolean, now?: number): Promise<void> {
  try {
    const at = sane(now ?? Date.now());
    lastNow = at;
    await ensureLoaded();
    if (!loaded || cfg.enabled === (on === true)) return;
    clearFailure();
    lastAttemptAt = NEVER;
    noProgress = false;
    hideGivenUp = false;
    if (on) {
      cfg = { enabled: true, dev: cfg.dev };
      pub = null;
      lastOkAt = NEVER;
      headSentT = NEVER;
      urgent = true;
      await saveCfg();
      await queueStartOfRunUnderWay(at);
      logEvent("uplink-share", {
        on: true,
        code: displayCode(cfg.dev),
        start: events.some((e) => e.type === "start") ? true : undefined,
      });
    } else {
      // What switching off throws away, for the log (counts only, never the positions).
      logEvent("uplink-share", { on: false, dropped: queue.length, droppedEv: events.length });
      cfg = { enabled: false, dev: cfg.dev, hideUntil: at + HIDE_RETRY_MS };
      queue = [];
      events = [];
      pendingOffers = [];
      forgetHead();
      lastKeptT = null;
      headSentT = NEVER;
      startAck = null;
      urgent = true;
      await saveCfg();
      await saveQueue();
    }
    await runTick(at, true);
  } catch {
    // never rejects
  }
}

/**
 * Resolves once the saved switch and device id have been read (or could not be), so a
 * caller can show them without waiting for the first upload to be answered. Reading
 * them sends nothing.
 */
export async function uplinkReady(): Promise<void> {
  try {
    await ensureLoaded();
  } catch {
    // never rejects
  }
}

/** Write the queue now if it has changed (the app is going to the background, say). */
export async function uplinkPersistNow(): Promise<void> {
  try {
    if (loaded && dirty) await saveQueue();
    else await saving;
  } catch {
    // never rejects
  }
}

/** What the panel shows. Synchronous; starts the lazy restore if it has not run yet. */
export function uplinkStatus(): UplinkStatus {
  try {
    if (!loaded) {
      void ensureLoaded();
      return { ...EMPTY_UPLINK_STATUS };
    }
    const runId = ctx?.run ? ctx.run.id : null;
    return {
      enabled: cfg.enabled,
      code: displayCode(cfg.dev),
      pub,
      lastOkAt: isTime(lastOkAt) ? lastOkAt : null,
      lastAttemptAt: isTime(lastAttemptAt) ? lastAttemptAt : null,
      lastError,
      queued: queue.length,
      sending: flight != null,
      startPending: runId != null && events.some((e) => e.type === "start" && e.t === runId),
      startAckAt: startAck != null && startAck.run === runId ? startAck.at : null,
      hidePending: !cfg.enabled && cfg.hideUntil != null,
      hideFailed: !cfg.enabled && cfg.hideUntil == null && hideGivenUp,
    };
  } catch {
    return { ...EMPTY_UPLINK_STATUS };
  }
}

/**
 * A short sentence to speak when the crew should know the live map has a problem, or
 * null. Only while sharing is on and a run is active, and at most once every 5 minutes:
 *  - uploads have been failing for three minutes (not while waiting for approval: the
 *    server is answering then);
 *  - the app is in front, the last fix was at speed, and no fix has arrived for two
 *    minutes (iOS has stopped delivering locations).
 */
export function uplinkAlert(now: number): string | null {
  try {
    const at = sane(now);
    if (!loaded || !cfg.enabled || !ctx || !ctx.run || !ctx.run.active) return null;
    if (at - lastAlertAt < ALERT_EVERY_MS) return null;
    let sentence: string | null = null;
    if (failingSince != null && at - failingSince >= UPLOAD_ALERT_AFTER_MS) {
      sentence = "Live map upload has been failing for three minutes";
    } else if (
      ctx.fg &&
      at - ctxAt <= CONTEXT_STALE_MS &&
      head != null &&
      (head[3] ?? 0) >= GPS_ALERT_MIN_MPS &&
      lastFixT != null &&
      at - lastFixT >= GPS_ALERT_AFTER_MS
    ) {
      sentence = "GPS has stopped updating";
    }
    if (sentence) lastAlertAt = at;
    return sentence;
  } catch {
    return null;
  }
}
