/**
 * Live tracker — durable storage.
 *
 *   <dir>/fixes.ndjson          one accepted batch per line. Appended and fsynced BEFORE the
 *                               phone is told "ok", because the phone deletes what we
 *                               acknowledge and cannot be asked for it again.
 *   <dir>/state.json            device registry and approvals, operator overrides, cadence.
 *   <dir>/fixes-<time>.ndjson   earlier logs, set aside by an admin reset.
 *
 * The log is the source of truth: at boot it is replayed to rebuild the de-duplication
 * indexes and to feed the engine, so a restart (every deploy is one) loses nothing.
 *
 * A device's share switch, run and driver follow the order the phone SENT its messages in,
 * not the order they arrived in (see stateAfter): the phone gives up on a stalled request
 * and sends a newer one, so an older message can turn up last. The one exception is a hide
 * (share:false), which is honoured whenever and however it arrives: the phone sends it
 * once, so a hide that was wrongly ignored would stay ignored. For the same reason every
 * hide is made durable as if it were the first, also one from a device that is recorded as
 * hidden already (see accept): the record can lag behind the phone's switch.
 *
 * The in-car hide works from ANY approved phone (see carHiddenBy): the app shows the same
 * switch on each of them and promises the same thing. The one exception is a switch that
 * went off after the public run had finished (see offAfterFinish): the page then keeps its
 * "finished" instead of pausing.
 *
 * A factory rather than a module-level singleton, so tests run against temp directories.
 * No timers and no signal handlers: everything that matters is on disk before a call
 * returns, and nothing here can keep the process alive or throw into a request handler.
 */
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  truncateSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type {
  AdminDevice,
  IngestEvent,
  LiveOverrides,
  OverridesPatch,
  PhoneHealth,
  StoredBatch,
  WirePoint,
} from "./liveTypes.js";
import {
  CADENCE_LIMITS,
  cleanEvent,
  cleanPoint,
  displayCode,
  eventKey,
  fixesOf,
  isDeviceId,
  MAX_FUTURE_MS,
  sanitizeDriverName,
  sanitizeNote,
  type Cadence,
  type IngestMessage,
} from "./liveSanitize.js";

/** The log, in the data directory. The admin export (liveExport.ts) reads it by this name. */
export const LOG_NAME = "fixes.ndjson";
/** The name reset() gives a log it sets aside: fixes-<fileStamp>.ndjson, e.g. fixes-2026-11-24T03-04-05-678Z.ndjson. */
export const ARCHIVED_LOG = /^fixes-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.ndjson$/;
const STATE_NAME = "state.json";

/** Unapproved devices the registry will hold. The app key ships in the app, so anyone
 *  could invent device ids; this keeps the list something a person can read. */
export const MAX_PENDING = 20;
/** When the pending list is full, an entry silent for this long gives up its place. */
const PENDING_STALE_MS = 60 * 60_000;
/** "Last seen" and phone health change with every message; they are saved at most this often. */
const LAZY_SAVE_MS = 30_000;
/** A failure counts against the health check for this long after its last occurrence. */
const ERROR_WINDOW_MS = 300_000;
/** Longest line the replay will hold in memory. A full 300-point batch is about 20 KB. */
const MAX_LINE_BYTES = 1024 * 1024;
/** Engine failures on single batches tolerated during replay before it is called off. */
const MAX_SINK_ERRORS = 25;

export const DEFAULT_CADENCE: Cadence = { sampleS: 5, flushS: 10, hbS: 30 };

export const DEFAULT_OVERRIDES: LiveOverrides = {
  hidden: false,
  liveFrom: null,
  liveUntil: null,
  start: null,
  finish: null,
  noAutoFinishBefore: null,
  driver: null,
  // In doubt, not shown: a tracker started without TRACK_SHOW_SPEED hides the current speed.
  showSpeed: false,
  delayS: 0,
  etaMode: "plan",
  note: null,
};

/**
 * The operator's settings after a change. A boolean `showSpeed` is the operator's choice and is
 * marked so (speedSet): it then outlives a restart under any TRACK_SHOW_SPEED. `showSpeed: null`
 * takes the mark away and puts the switch where the setting has it (`setting`).
 */
export function patchedOverrides(o: LiveOverrides, patch: OverridesPatch, setting: boolean): LiveOverrides {
  const { showSpeed, ...rest } = patch;
  const out: LiveOverrides = { ...o, ...rest };
  if (typeof showSpeed === "boolean") {
    out.showSpeed = showSpeed;
    out.speedSet = true;
  } else if (showSpeed === null) {
    out.showSpeed = setting;
    delete out.speedSet;
  }
  return out;
}

type Run = { id: number; active: boolean } | null;
type Driver = { name: string; since: number } | null;

/** One device as kept in state.json. */
interface DeviceRecord {
  id: string;
  approved: boolean;
  primary: boolean;
  firstSeen: number;
  lastSeen: number;
  share: boolean;
  app?: string;
  run: Run;
  driver: Driver;
  st?: PhoneHealth;
  /** When the operator approved it; decides who takes over if the primary is unapproved. */
  approvedAt: number | null;
  /** The newest run this device has reported: the run the "max gap" readout is about. */
  runId: number | null;
  /** Receive time of the message that last changed share, run or driver, or of the last hide if later. */
  stateRx: number;
  /**
   * The newest send time (the phone's `sentAt`) among the messages whose share, run and
   * driver were taken. A message sent before it is older news (see stateAfter). 0 = none
   * yet, which is also what a state.json from before this field reads as.
   */
  stateSentAt: number;
  /**
   * Set when the Share switch went off after the public run had finished: the time the
   * phone switched it off. Such a device does not pause the page (see accept).
   * Absent otherwise, and in a state.json from before this field.
   */
  offAfterFinish?: number;
}

/** Devices by id: the registry, or a copy of it that something is tried out on. */
type DeviceList = Map<string, DeviceRecord>;

/** What a message leaves its device's share switch, run and driver at (see stateAfter). */
interface DeviceState {
  /** False for a message sent before one that was already applied. */
  fresh: boolean;
  share: boolean;
  run: Run;
  driver: Driver;
}

interface StateFile {
  v: 1;
  enabled: boolean;
  devices: DeviceRecord[];
  overrides: LiveOverrides;
  previewEpoch: number;
  cfg: Cadence;
}

/** What the log has taught us about one device (rebuilt by replay, never persisted). */
interface DeviceIndex {
  pts: Set<number>;
  ev: Set<string>;
  lastFixT: number | null;
}

type FailureKind = "append" | "state" | "replay";

export interface ReplayResult {
  ok: boolean;
  batches: number;
  points: number;
  /** Lines that were not a readable batch (a torn final line after a kill is the usual one). */
  badLines: number;
  ms: number;
}

/** Outcome of one ingest message. */
export type AcceptResult =
  /** Unknown or not approved: nothing was stored. `registered` is false when the pending list was full. */
  | { kind: "unapproved"; registered: boolean }
  /**
   * The durable append failed: the phone must keep the batch. A hide is applied all the
   * same (the device is not sharing any more); `shareChanged` is true when that switched
   * its sharing off just now, and the engine has to be told before the phone is turned away.
   */
  | { kind: "failed"; shareChanged: boolean }
  /**
   * `stored`: the batch is on disk. `heard`: nothing new and nothing changed, so nothing
   * was written (never the answer to a hide: a hide is always written).
   */
  | { kind: "stored" | "heard"; batch: StoredBatch; shareChanged: boolean };

/** Outcome of an operator change. `saved` is false when it took effect but could not be written. */
export type Change = { ok: true; saved: boolean } | { ok: false; error: string };

/** Outcome of clearing the pending list: how many devices were removed. */
export type ForgetResult = { ok: true; saved: boolean; removed: number };

export type ResetResult =
  | { ok: true; saved: boolean; archived: string | null; points: number }
  | { ok: false; error: string };

export interface StoreStats {
  dir: string;
  points: number;
  bytes: number;
  lastAppend: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  replayMs: number | null;
  badLines: number;
  /** The boot replay failed outright, so the module is off until a replay succeeds. */
  bootFailed: boolean;
  /**
   * state.json could not be read at this start, or was not there beside a log that has
   * something in it: the approvals and the settings are not those the log was written under.
   */
  stateLost: boolean;
}

/** What the operator can do to a device on the list. */
export type DeviceAction = "approve" | "unapprove" | "primary";

export interface EngineConfig {
  approved: string[];
  primary: string | null;
  sharingOff: string[];
  overrides: LiveOverrides;
}

export interface LiveStore {
  readonly dir: string;
  /**
   * Rebuild the indexes from the log and hand every stored batch to `sink`, oldest first.
   * Never throws: an unreadable line is skipped, and an outright failure leaves the store
   * disabled with lastError set. Runs by itself on first use if it was never called.
   */
  replay(sink?: (batch: StoredBatch) => void): ReplayResult;
  /** The operator's switch AND a successful boot. */
  enabled(): boolean;
  setEnabled(on: boolean): Change;
  /**
   * Registry, de-duplication and the durable append for one validated message. `finish` is
   * the finish time the public page shows at this moment, null when it shows none.
   */
  accept(msg: IngestMessage, rx: number, finish?: number | null): AcceptResult;
  /**
   * For a message that arrives while the tracker is switched off: nothing of it is stored
   * and no device is registered, but a hide (share:false) from a device the registry knows
   * is still taken and saved at once, so that device is not sharing when the tracker is
   * switched on again. True when that changed whether the device hides the car (the engine
   * then has to be told).
   */
  hideOnly(msg: IngestMessage, rx: number): boolean;
  /**
   * Append one batch: write the line, fsync, and only then return true. Points and
   * events the log already holds are left out. False (with lastError set) on any failure.
   */
  appendBatch(batch: StoredBatch): boolean;
  devices(): AdminDevice[];
  approve(id: string): Change;
  unapprove(id: string): Change;
  setPrimary(id: string): Change;
  /**
   * What engineConfig() would be after such a change of a device, which is NOT made; null when
   * the change would be refused. (The guard asks before anything is touched, so that a change
   * it holds back has nothing to be put back.)
   */
  configAfter(action: DeviceAction, id: string): EngineConfig | null;
  /** Remove one device that is not approved from the registry. An approved one is refused. */
  forget(id: string): Change;
  /** Remove every device that is not approved from the registry. */
  forgetPending(): ForgetResult;
  /**
   * The in-car hide: the approved devices whose Share switch is off. While there is one,
   * the public must see nothing of the car. Any approved phone counts, not the primary
   * alone: the app shows the same switch on every phone and tells the crew that switching
   * it off takes the car off the map, so a hide from whichever phone is at hand has to
   * work. (A phone that is not riding along is taken out of this by unapproving it.)
   */
  carHiddenBy(): string[];
  /**
   * The approved devices whose Share switch went off after the finish, and when. They are
   * in neither carHiddenBy nor the engine's sharingOff. The caller must check that the
   * public page still shows a finish no later than every `at`, and forget them otherwise.
   */
  offAfterFinish(): { id: string; at: number }[];
  /** Forget that any switch went off after the finish: those devices pause the page again. */
  clearOffAfterFinish(): void;
  overrides(): LiveOverrides;
  /**
   * `sameFinish`: the caller has made sure that the finish the public page shows stays exactly
   * as it is (a start or finish locked at the time it already has), so a switch that went off
   * after that finish still did.
   */
  setOverrides(patch: OverridesPatch, opts?: { sameFinish?: boolean }): Change;
  cfg(): Cadence;
  setCfg(patch: Partial<Cadence>): Change;
  previewEpoch(): number;
  /** Bump the epoch so every preview token minted so far stops working. */
  rotatePreview(): Change;
  engineConfig(): EngineConfig;
  /** The devices with a stored fix stamped from `from` to `until`. */
  devicesWithFixes(from: number, until: number): string[];
  /**
   * Set the log aside as fixes-<time>.ndjson and forget every point. Devices, approvals
   * and settings stay; a forced start or finish and an "unfinish" are cleared, since they
   * belonged to the run that was just archived. `force` clears even when the log cannot
   * be set aside.
   */
  reset(opts?: { force?: boolean }): ResetResult;
  stats(): StoreStats;
  /** False while the boot replay has failed or a write has failed recently without recovering. */
  healthy(now?: number): boolean;
}

// ───────────────────────────── small pure helpers ─────────────────────────────

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function errorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.slice(0, 200);
}

function sameRun(a: Run, b: Run): boolean {
  return a === null || b === null ? a === b : a.id === b.id && a.active === b.active;
}

function sameDriver(a: Driver, b: Driver): boolean {
  return a === null || b === null ? a === b : a.name === b.name && a.since === b.since;
}

function parseRun(raw: unknown): Run {
  return isObject(raw) && isNum(raw.id) && typeof raw.active === "boolean"
    ? { id: raw.id, active: raw.active }
    : null;
}

function parseDriver(raw: unknown): Driver {
  return isObject(raw) && typeof raw.name === "string" && isNum(raw.since)
    ? { name: sanitizeDriverName(raw.name), since: raw.since }
    : null;
}

function parseHealth(raw: unknown): PhoneHealth | undefined {
  if (!isObject(raw) || typeof raw.fg !== "boolean" || typeof raw.awake !== "boolean") return undefined;
  if (!isNum(raw.q) || typeof raw.bg !== "string") return undefined;
  return {
    fg: raw.fg,
    q: raw.q,
    bg: raw.bg as PhoneHealth["bg"],
    awake: raw.awake,
    lastFixT: isNum(raw.lastFixT) ? raw.lastFixT : null,
  };
}

/** A filesystem-safe timestamp: ISO 8601 with the colons and the dot turned into dashes. */
function fileStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, "-");
}

/** Write a whole buffer (writeSync may write less than it was given). */
function writeAll(fd: number, data: Buffer): void {
  let off = 0;
  while (off < data.length) off += writeSync(fd, data, off, data.length - off);
}

/**
 * Call `onLine` for each line of a file without loading it whole. Returns true when the
 * file ended with a newline (or is empty) and false when its last line was unterminated.
 * A line longer than MAX_LINE_BYTES is reported once as "" so the caller can count it.
 */
function eachLine(file: string, onLine: (line: string, tooLong: boolean) => void): boolean {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let skipping = false;
    const overflow = (): void => {
      pending = [];
      pendingBytes = 0;
      skipping = true;
      onLine("", true);
    };
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      let chunk = buf.subarray(0, n);
      for (let nl = chunk.indexOf(0x0a); nl !== -1; nl = chunk.indexOf(0x0a)) {
        // 0x0a never occurs inside a multi-byte UTF-8 sequence, so a line can be decoded
        // on its own even when it straddles two reads.
        if (!skipping) onLine(Buffer.concat([...pending, chunk.subarray(0, nl)]).toString("utf8"), false);
        pending = [];
        pendingBytes = 0;
        skipping = false;
        chunk = chunk.subarray(nl + 1);
      }
      if (chunk.length > 0 && !skipping) {
        pending.push(Buffer.from(chunk)); // a copy: `buf` is reused by the next read
        pendingBytes += chunk.length;
        if (pendingBytes > MAX_LINE_BYTES) overflow();
      }
    }
    if (pendingBytes > 0) onLine(Buffer.concat(pending).toString("utf8"), false);
    return pendingBytes === 0 && !skipping;
  } finally {
    closeSync(fd);
  }
}

/** One line of the log as a StoredBatch, re-validated; null when it is not one. */
function parseBatch(line: string): StoredBatch | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(raw) || !isDeviceId(raw.dev) || !isNum(raw.rx) || !isNum(raw.sentAt)) return null;
  if (typeof raw.share !== "boolean" || !Array.isArray(raw.pts) || !Array.isArray(raw.ev)) return null;
  const st = parseHealth(raw.st);
  return {
    rx: raw.rx,
    dev: raw.dev,
    sentAt: raw.sentAt,
    share: raw.share,
    run: parseRun(raw.run),
    driver: parseDriver(raw.driver),
    ...(st ? { st } : {}),
    ev: raw.ev.map(cleanEvent).filter((e): e is IngestEvent => e !== null),
    pts: raw.pts.map(cleanPoint).filter((p): p is WirePoint => p !== null),
  };
}

/**
 * `showSpeed`: TRACK_SHOW_SPEED. The saved switch counts only where the operator set it (the
 * mark speedSet); else the setting does, so that a change of the setting takes effect at the
 * next start. A state.json from before the mark has none, and follows the setting too.
 */
function parseOverrides(raw: unknown, showSpeed: boolean): LiveOverrides {
  const o = isObject(raw) ? raw : {};
  const time = (v: unknown): number | null => (isNum(v) ? v : null);
  const chosen = o.speedSet === true && typeof o.showSpeed === "boolean";
  return {
    hidden: o.hidden === true,
    liveFrom: time(o.liveFrom),
    liveUntil: time(o.liveUntil),
    start: time(o.start),
    finish: time(o.finish),
    // An "unfinish" must outlive a restart: every deploy is one, and without this the
    // finish it undid would be back as soon as the log was replayed.
    noAutoFinishBefore: time(o.noAutoFinishBefore),
    // Sanitised again on the way in: state.json can be edited by hand.
    driver: typeof o.driver === "string" ? sanitizeDriverName(o.driver) : null,
    showSpeed: chosen ? (o.showSpeed as boolean) : showSpeed,
    ...(chosen ? { speedSet: true as const } : {}),
    delayS: isNum(o.delayS) && o.delayS >= 0 ? o.delayS : 0,
    etaMode: o.etaMode === "paced" ? "paced" : "plan",
    note: sanitizeNote(o.note),
  };
}

function parseCadence(raw: unknown): Cadence {
  const o = isObject(raw) ? raw : {};
  const within = (key: keyof Cadence): number => {
    const v = o[key];
    const [min, max] = CADENCE_LIMITS[key];
    return isNum(v) && v >= min && v <= max ? v : DEFAULT_CADENCE[key];
  };
  return { sampleS: within("sampleS"), flushS: within("flushS"), hbS: within("hbS") };
}

function parseDevice(raw: unknown): DeviceRecord | null {
  if (!isObject(raw) || !isDeviceId(raw.id)) return null;
  const firstSeen = isNum(raw.firstSeen) ? raw.firstSeen : 0;
  const st = parseHealth(raw.st);
  return {
    id: raw.id,
    approved: raw.approved === true,
    primary: raw.primary === true && raw.approved === true,
    firstSeen,
    lastSeen: isNum(raw.lastSeen) ? raw.lastSeen : firstSeen,
    share: raw.share !== false,
    ...(typeof raw.app === "string" ? { app: raw.app.slice(0, 24) } : {}),
    run: parseRun(raw.run),
    driver: parseDriver(raw.driver),
    ...(st ? { st } : {}),
    approvedAt: isNum(raw.approvedAt) ? raw.approvedAt : null,
    runId: isNum(raw.runId) ? raw.runId : null,
    stateRx: isNum(raw.stateRx) ? raw.stateRx : 0,
    stateSentAt: isNum(raw.stateSentAt) && raw.stateSentAt > 0 ? raw.stateSentAt : 0,
    ...(raw.approved === true && raw.share === false && isNum(raw.offAfterFinish) ? { offAfterFinish: raw.offAfterFinish } : {}),
  };
}

function parseState(raw: unknown, showSpeed: boolean): StateFile | null {
  if (!isObject(raw)) return null;
  const devices = Array.isArray(raw.devices)
    ? raw.devices.map(parseDevice).filter((d): d is DeviceRecord => d !== null)
    : [];
  return {
    v: 1,
    enabled: raw.enabled !== false,
    devices,
    overrides: parseOverrides(raw.overrides, showSpeed),
    previewEpoch: isNum(raw.previewEpoch) && raw.previewEpoch >= 0 ? Math.floor(raw.previewEpoch) : 0,
    cfg: parseCadence(raw.cfg),
  };
}

/**
 * A send time as far as it can be believed: the phone's own stamp, but never further ahead
 * of the server's clock than a fix may be. Without the limit, a phone whose clock was set
 * ahead for a while (a rehearsal of the departure, say) would leave a mark that makes
 * everything it sends "older news" until the real time catches up with it.
 */
function believedSentAt(sentAt: number, rx: number): number {
  return Math.min(sentAt, rx + MAX_FUTURE_MS);
}

// ───────────────────────────── the store ─────────────────────────────

/**
 * `showSpeed`: TRACK_SHOW_SPEED, where the speed switch starts unless the operator has set it
 * (see parseOverrides). Without it the switch starts off.
 */
export function createLiveStore(opts: { dir: string; now?: () => number; showSpeed?: boolean }): LiveStore {
  const dir = opts.dir;
  const now = opts.now ?? Date.now;
  const startSpeed = opts.showSpeed ?? DEFAULT_OVERRIDES.showSpeed;
  const logFile = join(dir, LOG_NAME);
  const stateFile = join(dir, STATE_NAME);

  const devices: DeviceList = new Map();
  const index = new Map<string, DeviceIndex>();
  /**
   * Devices whose registry holds a hide the log does not have yet (the append failed, or
   * the tracker was switched off). Their next message is written whatever it carries.
   */
  const unlogged = new Set<string>();
  let enabledFlag = true;
  let overrides: LiveOverrides = { ...DEFAULT_OVERRIDES, showSpeed: startSpeed };
  let cadence: Cadence = { ...DEFAULT_CADENCE };
  let previewEpoch = 0;

  let points = 0;
  let bytes = 0;
  let lastAppend: number | null = null;
  let lastError: string | null = null;
  let lastErrorAt: number | null = null;
  const failing = new Set<FailureKind>();
  let replayMs: number | null = null;
  let badLines = 0;
  let replayed = false;
  let bootFailed = false;
  let stateLost = false;

  let logFd: number | null = null;
  /** The file may end mid-line (a torn write); the next append must start on a fresh line. */
  let needNewline = false;
  let lastSaveAt = 0;

  // ── failure bookkeeping ──

  function fail(kind: FailureKind, what: string, e: unknown): void {
    lastError = `${what}: ${errorText(e)}`;
    lastErrorAt = now();
    failing.add(kind);
    console.warn(`[track] ${lastError}`);
  }

  function healthy(at: number = now()): boolean {
    if (bootFailed) return false;
    return !(failing.size > 0 && lastErrorAt !== null && at - lastErrorAt < ERROR_WINDOW_MS);
  }

  // ── state.json ──

  function snapshot(): StateFile {
    return {
      v: 1,
      enabled: enabledFlag,
      devices: [...devices.values()],
      overrides,
      previewEpoch,
      cfg: cadence,
    };
  }

  /** Write state.json through a temp file and a rename, so a reader never sees half of it. */
  function saveState(): boolean {
    try {
      mkdirSync(dir, { recursive: true });
      const tmp = `${stateFile}.tmp`;
      const fd = openSync(tmp, "w");
      try {
        writeAll(fd, Buffer.from(JSON.stringify(snapshot(), null, 1), "utf8"));
        // Approvals must survive a crash: a lost one takes the car off the page.
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, stateFile);
      lastSaveAt = now();
      failing.delete("state");
      return true;
    } catch (e) {
      fail("state", "could not save state.json", e);
      return false;
    }
  }

  /** For changes that are not worth a write each (last seen, phone health). */
  function saveSoon(at: number): void {
    if (at - lastSaveAt >= LAZY_SAVE_MS) saveState();
  }

  /** An operator change took effect in memory; report whether it also reached the disk. */
  function persisted(): Change {
    return { ok: true, saved: saveState() };
  }

  /** A state file's contents, or null when the file does not exist. Throws when it is not one. */
  function readState(file: string): StateFile | null {
    if (!existsSync(file)) return null;
    const parsed = parseState(JSON.parse(readFileSync(file, "utf8")), startSpeed);
    if (!parsed) throw new Error("not a state file");
    return parsed;
  }

  function adopt(parsed: StateFile): void {
    enabledFlag = parsed.enabled;
    overrides = parsed.overrides;
    cadence = parsed.cfg;
    previewEpoch = parsed.previewEpoch;
    for (const d of parsed.devices) devices.set(d.id, d);
    onePrimary();
  }

  function loadState(): void {
    // A leftover temp file is a save that was cut off before its rename. A save is one
    // whole file, so if it parses it is complete, and it is newer than state.json.
    try {
      const pending = readState(`${stateFile}.tmp`);
      if (pending) {
        adopt(pending);
        saveState(); // finish what that save started
        return;
      }
    } catch {
      // half-written: the save it belonged to never finished, so state.json still holds
    }
    try {
      const parsed = readState(stateFile);
      if (parsed) adopt(parsed);
      else stateLost = logHasData();
    } catch (e) {
      stateLost = true;
      fail("state", `could not read ${STATE_NAME}`, e);
      keepForInspection(stateFile);
    }
  }

  /** Something is in the log (or in its place, or it cannot be looked at: then take it that there is). */
  function logHasData(): boolean {
    try {
      return existsSync(logFile) && statSync(logFile).size > 0;
    } catch {
      return true;
    }
  }

  /** Exactly one primary whenever any device is approved (a hand-edited file may say otherwise). */
  function onePrimary(list: DeviceList = devices): void {
    const approved = approvedDevices(list).sort((a, b) => (a.approvedAt ?? 0) - (b.approvedAt ?? 0));
    const primary = approved.find((d) => d.primary) ?? approved[0];
    for (const d of list.values()) d.primary = d === primary;
  }

  /** Move an unreadable file aside so the next save does not destroy the evidence. */
  function keepForInspection(file: string): void {
    try {
      renameSync(file, `${file}.bad`);
    } catch {
      // best effort
    }
  }

  // ── the log ──

  function indexFor(dev: string): DeviceIndex {
    let idx = index.get(dev);
    if (!idx) {
      idx = { pts: new Set(), ev: new Set(), lastFixT: null };
      index.set(dev, idx);
    }
    return idx;
  }

  /** The batch without the points and events the log already holds for that device. */
  function leanBatch(batch: StoredBatch): StoredBatch {
    const idx = index.get(batch.dev);
    if (!idx) return batch;
    const pts = batch.pts.filter((p) => !idx.pts.has(p[0]));
    const ev = batch.ev.filter((e) => !idx.ev.has(eventKey(e)));
    return pts.length === batch.pts.length && ev.length === batch.ev.length ? batch : { ...batch, pts, ev };
  }

  /** Record a batch that is on disk in the in-memory indexes. */
  function commit(batch: StoredBatch): void {
    const idx = indexFor(batch.dev);
    for (const p of batch.pts) {
      idx.pts.add(p[0]);
      if (idx.lastFixT === null || p[0] > idx.lastFixT) idx.lastFixT = p[0];
    }
    for (const e of batch.ev) idx.ev.add(eventKey(e));
    points += batch.pts.length;
  }

  function closeLog(): void {
    if (logFd === null) return;
    try {
      closeSync(logFd);
    } catch {
      // nothing useful to do: the descriptor is gone either way
    }
    logFd = null;
  }

  function openLog(): number {
    if (logFd !== null) return logFd;
    mkdirSync(dir, { recursive: true });
    logFd = openSync(logFile, "a");
    bytes = fstatSync(logFd).size;
    return logFd;
  }

  /** Write one already de-duplicated batch as a line and force it to disk. */
  function append(batch: StoredBatch): boolean {
    try {
      const fd = openLog();
      const data = Buffer.from(`${needNewline ? "\n" : ""}${JSON.stringify(batch)}\n`, "utf8");
      writeAll(fd, data);
      fsyncSync(fd);
      needNewline = false;
      bytes += data.length;
    } catch (e) {
      // Part of the line may be on disk. Start the next write on a fresh line so a retry
      // is never glued to the fragment, and reopen the file in case the descriptor is bad.
      needNewline = true;
      closeLog();
      fail("append", "could not append to the log", e);
      return false;
    }
    failing.delete("append");
    commit(batch);
    lastAppend = now();
    return true;
  }

  function clearIndex(): void {
    index.clear();
    points = 0;
    bytes = 0;
    badLines = 0;
  }

  /**
   * After a replay, let the log correct the registry: the newest stored batch of a
   * device decides its share/run/driver unless the registry heard something later.
   * This closes the gap between "batch fsynced" and "state.json saved" — without it, a
   * crash in that gap could forget that the in-car hide switch had been turned off.
   * (A stored batch carries the state as it stood AFTER its message, see accept(), so the
   * newest line is the device's state even when that line came from an older message.)
   *
   * The newest line can also be one the store turned away: its fsync failed after the line
   * had reached the file, so the phone was told to keep the message and the registry did
   * not take it. If that line says "sharing" it may still win here, which is the crew's
   * last word unless a hide followed it; and a hide always moves stateRx and always leaves
   * a line of its own (see accept), so such a line never outlives one.
   *
   * `sent` is each device's newest believed send time in the log. The mark that tells
   * older news from newer (stateSentAt) is saved lazily, so it is raised to that here: a
   * message that was applied before the crash must not count as news after it.
   */
  function reconcile(newest: Map<string, StoredBatch>, sent: Map<string, number>): void {
    let corrected = false;
    for (const [dev, batch] of newest) {
      const rec = devices.get(dev);
      if (!rec) continue;
      const mark = sent.get(dev) ?? 0;
      if (mark > rec.stateSentAt) {
        rec.stateSentAt = mark;
        corrected = true;
      }
      if (batch.rx <= rec.stateRx) continue;
      // A newer line that says "sharing", or that is a bare hide whose save was lost, means
      // the registry's "off after the finish" can no longer be trusted.
      if (batch.share || batch.pts.length + batch.ev.length === 0) delete rec.offAfterFinish;
      rec.share = batch.share;
      rec.run = batch.run;
      rec.driver = batch.driver;
      if (batch.run) rec.runId = batch.run.id;
      rec.stateRx = batch.rx;
      if (batch.rx > rec.lastSeen) rec.lastSeen = batch.rx;
      corrected = true;
    }
    if (corrected) saveState();
  }

  function replay(sink?: (batch: StoredBatch) => void): ReplayResult {
    const t0 = performance.now();
    closeLog();
    clearIndex();
    needNewline = false;
    let batches = 0;
    let sinkErrors = 0;
    try {
      if (existsSync(logFile)) {
        const st = statSync(logFile);
        if (!st.isFile()) throw new Error(`${LOG_NAME} is not a regular file`);
        const newest = new Map<string, StoredBatch>();
        const sent = new Map<string, number>();
        const endedClean = eachLine(logFile, (line, tooLong) => {
          if (line.trim() === "" && !tooLong) return;
          const parsed = tooLong ? null : parseBatch(line);
          if (!parsed) {
            badLines++;
            return;
          }
          // De-duplicated again here: a retry after a failed fsync can leave the same
          // points on two lines.
          const batch = leanBatch(parsed);
          commit(batch);
          newest.set(batch.dev, batch);
          sent.set(batch.dev, Math.max(sent.get(batch.dev) ?? 0, believedSentAt(batch.sentAt, batch.rx)));
          batches++;
          if (!sink) return;
          try {
            sink(batch);
          } catch (e) {
            // One batch the engine chokes on should not take the tracker off the air
            // after a restart; a stream of them means the engine is broken.
            if (++sinkErrors > MAX_SINK_ERRORS) throw e;
            if (sinkErrors === 1) fail("replay", "the engine refused a stored batch", e);
          }
        });
        bytes = st.size;
        needNewline = !endedClean;
        reconcile(newest, sent);
      }
      bootFailed = false;
      if (sinkErrors === 0) failing.delete("replay");
    } catch (e) {
      bootFailed = true;
      fail("replay", "replay of the log failed", e);
    }
    replayed = true;
    replayMs = Math.round((performance.now() - t0) * 10) / 10;
    return { ok: !bootFailed, batches, points, badLines, ms: replayMs };
  }

  function ensureReplayed(): void {
    if (!replayed) replay();
  }

  function reset(o: { force?: boolean } = {}): ResetResult {
    ensureReplayed();
    closeLog();
    let archived: string | null = null;
    try {
      if (existsSync(logFile) && statSync(logFile).size > 0) {
        archived = `fixes-${fileStamp(now())}.ndjson`;
        renameSync(logFile, join(dir, archived));
      }
    } catch (e) {
      fail("append", "could not set the log aside", e);
      if (!o.force) return { ok: false, error: "could not archive the log" };
      archived = null;
      try {
        truncateSync(logFile);
      } catch (e2) {
        fail("append", "could not clear the log", e2);
        return { ok: false, error: "could not clear the log" };
      }
    }
    const cleared = points;
    clearIndex();
    needNewline = false;
    lastAppend = null;
    bootFailed = false;
    stateLost = false; // the log it did not belong to is set aside
    failing.delete("append");
    failing.delete("replay");
    overrides = { ...overrides, start: null, finish: null, noAutoFinishBefore: null };
    clearOffAfterFinish();
    return { ok: true, saved: saveState(), archived, points: cleared };
  }

  // ── devices ──

  /** True when a new pending device may be registered (making room if an entry is stale). */
  function makeRoom(at: number): boolean {
    const pending = [...devices.values()].filter((d) => !d.approved);
    if (pending.length < MAX_PENDING) return true;
    const stalest = pending.reduce((a, b) => (b.lastSeen < a.lastSeen ? b : a));
    if (at - stalest.lastSeen < PENDING_STALE_MS) return false;
    devices.delete(stalest.id);
    return true;
  }

  /**
   * The driver as it will be stored. When the phone names a driver without a start time,
   * the time we first heard that name stands in, so the page can still say "since".
   */
  function resolveDriver(rec: DeviceRecord | undefined, d: IngestMessage["driver"], rx: number): Driver {
    if (!d) return null;
    if (d.since !== null) return { name: d.name, since: d.since };
    return { name: d.name, since: rec?.driver?.name === d.name ? rec.driver.since : rx };
  }

  /**
   * What a message leaves its device's share switch, run and driver at.
   *
   * These three follow the order the phone SENT its messages in, not the order they
   * arrived in. The phone gives up on a request that stalls and sends a newer one, and the
   * abandoned one can still arrive afterwards: taken in arrival order it would bring back
   * an earlier run or driver, or switch sharing back on after the crew had hidden the car.
   * So each device keeps the newest send time it has taken these from (stateSentAt), and a
   * message sent before that is older news: its fixes and events are stored, its run and
   * driver are not taken.
   *
   * The share switch is deliberately not symmetric:
   *  - OFF is taken from any message, older or not. The phone sends the hide once and
   *    reads any 200 as "delivered", so a hide that was wrongly ignored is never repaired,
   *    while one that was wrongly applied is undone by the phone's very next message. (A
   *    hide can carry an earlier stamp than a message sent before it: the stamp is the
   *    clock reading of whichever caller got the request out, and the phone's clock can be
   *    set back.)
   *  - ON is taken only from a message sent strictly after everything taken so far, so
   *    neither an older message nor one stamped in the same millisecond as the hide can
   *    bring the car back.
   */
  function stateAfter(rec: DeviceRecord, msg: IngestMessage, rx: number): DeviceState {
    const fresh = msg.sentAt >= rec.stateSentAt;
    return {
      fresh,
      share: msg.share && (rec.share || msg.sentAt > rec.stateSentAt),
      run: fresh ? msg.run : rec.run,
      driver: fresh ? resolveDriver(rec, msg.driver, rx) : rec.driver,
    };
  }

  /** Raise the device's send-time mark to a message whose state was taken. */
  function markSent(rec: DeviceRecord, msg: IngestMessage, rx: number): void {
    rec.stateSentAt = Math.max(rec.stateSentAt, believedSentAt(msg.sentAt, rx));
  }

  /** Copy what a message says about its device into the registry. */
  function remember(rec: DeviceRecord, msg: IngestMessage, next: DeviceState, rx: number): void {
    // A hide moves stateRx even when it changes nothing here (the device was hidden
    // already): the log can hold a newer line that says "sharing", from a message this
    // store turned away after its line had reached the file, and at the next start the
    // newer of the two wins (see reconcile). The hide has to be that one.
    if (!msg.share || rec.share !== next.share || !sameRun(rec.run, next.run) || !sameDriver(rec.driver, next.driver)) {
      rec.stateRx = rx;
    }
    rec.lastSeen = rx;
    rec.share = next.share;
    rec.run = next.run;
    rec.driver = next.driver;
    // Older news: its health and version are older too, and it is not the newest run.
    if (!next.fresh) return;
    markSent(rec, msg, rx);
    if (msg.run) rec.runId = msg.run.id;
    if (msg.app !== undefined) rec.app = msg.app;
    if (msg.st !== undefined) rec.st = msg.st;
  }

  function accept(msg: IngestMessage, rx: number, finish: number | null = null): AcceptResult {
    ensureReplayed();
    let rec = devices.get(msg.dev);
    if (!rec) {
      if (!makeRoom(rx)) return { kind: "unapproved", registered: false };
      rec = {
        id: msg.dev,
        approved: false,
        primary: false,
        firstSeen: rx,
        lastSeen: rx,
        share: msg.share,
        run: null,
        driver: null,
        approvedAt: null,
        runId: null,
        stateRx: rx,
        stateSentAt: 0,
      };
      devices.set(rec.id, rec);
      remember(rec, msg, stateAfter(rec, msg, rx), rx);
      saveState();
      return { kind: "unapproved", registered: true };
    }
    const next = stateAfter(rec, msg, rx);
    // Every hide is treated as a change of state, also one from a device the registry has
    // as hidden already. The registry can lag behind the phone's switch: the crew's
    // "switch on" may have stalled on its way, been turned away by a failing disk or been
    // ignored while the tracker was off. A second hide then changes nothing here, the phone
    // reads its 200 as "delivered" and never repeats it, and if it had left no trace (no
    // line in the log, no save) a restart could take the device's state from that
    // "switch on" instead. So a hide is always written, and always saved at once.
    const hide = !msg.share;
    /** This hide switches the device's sharing off (it was on until now). */
    const hides = rec.share && hide;
    if (!rec.approved) {
      // Registry only: an unapproved device never has a point or an event stored.
      remember(rec, msg, next, rx);
      // A hide is saved at once here too: the phone says it only once, and the device may
      // be approved later.
      if (hide) saveState();
      else saveSoon(rx);
      return { kind: "unapproved", registered: true };
    }

    const shareChanged = rec.share !== next.share;
    const stateChanged = shareChanged || !sameRun(rec.run, next.run) || !sameDriver(rec.driver, next.driver);
    // A hide the registry holds but the log does not: this message is written whatever it carries.
    const owed = unlogged.has(rec.id);
    const batch = leanBatch({
      rx,
      dev: msg.dev,
      sentAt: msg.sentAt,
      // The state as it stands AFTER this message, which for older news is not what the
      // message itself said. That keeps a device's newest line equal to its current state,
      // which replay (reconcile) and the engine (the latest batch by rx) both rely on.
      share: next.share,
      run: next.run,
      driver: next.driver,
      ...(next.fresh && msg.st !== undefined ? { st: msg.st } : {}),
      ev: msg.ev,
      pts: fixesOf(msg),
    });
    const write = stateChanged || owed || hide || batch.pts.length > 0 || batch.ev.length > 0;
    if (write && !append(batch)) {
      rec.lastSeen = rx;
      // The registry keeps the OLD share/run/driver, so the retry is still seen as a change...
      if (!hide) return { kind: "failed", shareChanged: false };
      // ...except for a hide. A disk that cannot be written must not keep the car on the
      // public page after the crew switched sharing off, so that much is taken now, in
      // memory and (if it will go) in state.json: the switch, when the hide arrived (which
      // outranks a "sharing" line already in the log) and when it was sent. The phone still
      // gets its 503 and sends the hide again; that retry reaches the log like every hide.
      // `unlogged` covers the case where an older message gets there first: it is then
      // written, with the device's state as it now stands.
      rec.share = false;
      delete rec.offAfterFinish;
      rec.stateRx = rx;
      if (next.fresh) markSent(rec, msg, rx);
      unlogged.add(rec.id);
      saveState();
      return { kind: "failed", shareChanged: hides };
    }
    if (write) unlogged.delete(rec.id);
    // "Off after the finish" (offAfterFinish). All of it must hold, so that any doubt pauses
    // the page: the page shows a finish now; the hide was sent at or after it; and this phone
    // had itself said "sharing" at or after it, by its clock and by ours (or is remembered
    // already). That last one is what a hide pressed before the finish fails: a phone out of
    // coverage stamps each retry afresh. Anything but a hide leaves it alone, unless it
    // switches sharing on.
    const offAt = Math.min(msg.sentAt, rx);
    const heardSince = finish !== null && (rec.share ? Math.min(rec.stateSentAt, rec.lastSeen) >= finish : rec.offAfterFinish !== undefined);
    const kept = hide ? (finish !== null && heardSince && offAt >= finish ? offAt : undefined) : next.share ? undefined : rec.offAfterFinish;
    remember(rec, msg, next, rx);
    rec.offAfterFinish = kept;
    if (stateChanged || owed || hide) saveState();
    else saveSoon(rx);
    return { kind: write ? "stored" : "heard", batch, shareChanged };
  }

  function hideOnly(msg: IngestMessage, rx: number): boolean {
    const rec = devices.get(msg.dev);
    if (!rec || msg.share) return false;
    const changed = rec.share || rec.offAfterFinish !== undefined;
    delete rec.offAfterFinish;
    // The mark moves with it, so an older share:true cannot undo the hide once the
    // tracker is switched on again.
    if (msg.sentAt >= rec.stateSentAt) markSent(rec, msg, rx);
    // Taken and saved at once also when the device is recorded as hidden already, for the
    // reason given in accept(): this may be the only trace of the crew's last word.
    rec.share = false;
    rec.stateRx = rx;
    // Nothing is written to the log while the tracker is off; the device's next message will be.
    if (rec.approved) unlogged.add(rec.id);
    saveState();
    return changed;
  }

  /** Largest gap, in seconds, between consecutive stored fixes of the device's current run. */
  function maxGapS(rec: DeviceRecord, idx: DeviceIndex | undefined): number {
    if (!idx) return 0;
    const from = rec.run?.id ?? rec.runId ?? 0;
    // Sorted here rather than tracked on arrival: a backlog drains oldest-first while
    // `head` jumps ahead, so arrival order says nothing about gaps.
    const ts = [...idx.pts].filter((t) => t >= from).sort((a, b) => a - b);
    let gap = 0;
    for (let i = 1; i < ts.length; i++) gap = Math.max(gap, ts[i] - ts[i - 1]);
    return Math.round(gap / 1000);
  }

  function adminView(rec: DeviceRecord): AdminDevice {
    const idx = index.get(rec.id);
    return {
      id: rec.id,
      code: displayCode(rec.id),
      approved: rec.approved,
      primary: rec.primary,
      firstSeen: rec.firstSeen,
      lastSeen: rec.lastSeen,
      share: rec.share,
      ...(rec.app !== undefined ? { app: rec.app } : {}),
      run: rec.run,
      driver: rec.driver?.name ?? null,
      ...(rec.st !== undefined ? { st: rec.st } : {}),
      points: idx?.pts.size ?? 0,
      lastFixT: idx?.lastFixT ?? null,
      maxGapS: maxGapS(rec, idx),
    };
  }

  function listDevices(): AdminDevice[] {
    ensureReplayed();
    const rank = (d: DeviceRecord): number => (d.primary ? 0 : d.approved ? 1 : 2);
    return [...devices.values()]
      .sort((a, b) => rank(a) - rank(b) || a.firstSeen - b.firstSeen)
      .map(adminView);
  }

  function approvedDevices(list: DeviceList = devices): DeviceRecord[] {
    return [...list.values()].filter((d) => d.approved);
  }

  /** Make a change of a device on a list: the registry itself, or a copy of it. Why it is refused, or null. */
  function changeDevice(list: DeviceList, action: DeviceAction, id: string): string | null {
    const rec = list.get(id);
    if (!rec) return "unknown device";
    if (action === "primary") {
      if (!rec.approved) return "device is not approved";
      for (const d of list.values()) d.primary = d === rec;
    } else if (action === "unapprove") {
      const wasPrimary = rec.primary;
      rec.approved = false;
      rec.primary = false;
      rec.approvedAt = null;
      delete rec.offAfterFinish;
      // The longest-approved device that is left takes over.
      if (wasPrimary) onePrimary(list);
    } else if (!rec.approved) {
      rec.approved = true;
      rec.approvedAt = now();
      // The first approved device is the primary; later ones stand by.
      if (!approvedDevices(list).some((d) => d.primary)) rec.primary = true;
    }
    return null;
  }

  function operate(action: DeviceAction, id: string): Change {
    const error = changeDevice(devices, action, id);
    return error === null ? persisted() : { ok: false, error };
  }

  function configAfter(action: DeviceAction, id: string): EngineConfig | null {
    const copy: DeviceList = new Map([...devices].map(([key, d]) => [key, { ...d }]));
    return changeDevice(copy, action, id) === null ? engineConfig(copy) : null;
  }

  /**
   * Take a device that is not approved off the list. The app key ships in the app, so
   * anyone can fill the pending places with invented ids; this is how they are cleared.
   * Only the registry entry goes: nothing an unapproved device sent was ever stored, and
   * a real phone that is still sharing simply registers again with its next message.
   */
  function forget(id: string): Change {
    const rec = devices.get(id);
    if (!rec) return { ok: false, error: "unknown device" };
    // An approved device is the car or its spare: taking it away is `unapprove`, said on purpose.
    if (rec.approved) return { ok: false, error: "device is approved" };
    devices.delete(id);
    unlogged.delete(id);
    return persisted();
  }

  function forgetPending(): ForgetResult {
    let removed = 0;
    for (const rec of [...devices.values()]) {
      if (rec.approved) continue;
      devices.delete(rec.id);
      unlogged.delete(rec.id);
      removed++;
    }
    // Nothing removed, nothing to write.
    return { ok: true, saved: removed === 0 || saveState(), removed };
  }

  /** The approved devices whose Share switch is off (see LiveStore.carHiddenBy). */
  function carHiddenBy(list: DeviceList = devices): string[] {
    return approvedDevices(list)
      .filter((d) => !d.share && d.offAfterFinish === undefined)
      .map((d) => d.id);
  }

  function offAfterFinish(): { id: string; at: number }[] {
    return approvedDevices().flatMap((d) => (d.offAfterFinish === undefined ? [] : [{ id: d.id, at: d.offAfterFinish }]));
  }

  function clearOffAfterFinish(): void {
    for (const d of devices.values()) delete d.offAfterFinish;
    saveState();
  }

  function engineConfig(list: DeviceList = devices): EngineConfig {
    const approved = approvedDevices(list);
    return {
      approved: approved.map((d) => d.id),
      primary: approved.find((d) => d.primary)?.id ?? null,
      sharingOff: carHiddenBy(list),
      overrides: { ...overrides },
    };
  }

  function devicesWithFixes(from: number, until: number): string[] {
    ensureReplayed();
    const held = (idx: DeviceIndex): boolean => {
      for (const t of idx.pts) if (t >= from && t <= until) return true;
      return false;
    };
    return [...index].flatMap(([dev, idx]) => (held(idx) ? [dev] : []));
  }

  try {
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    fail("state", "could not create the data directory", e);
  }
  loadState();

  return {
    dir,
    replay,
    enabled: () => enabledFlag && !bootFailed,
    setEnabled(on) {
      enabledFlag = on;
      return persisted();
    },
    accept,
    hideOnly,
    appendBatch(batch) {
      ensureReplayed();
      return append(leanBatch(batch));
    },
    devices: listDevices,
    approve: (id) => operate("approve", id),
    unapprove: (id) => operate("unapprove", id),
    setPrimary: (id) => operate("primary", id),
    configAfter,
    forget,
    forgetPending,
    carHiddenBy: () => carHiddenBy(),
    offAfterFinish,
    clearOffAfterFinish,
    overrides: () => ({ ...overrides }),
    setOverrides(patch, opts = {}) {
      overrides = patchedOverrides(overrides, patch, startSpeed);
      // The finish is being moved or taken back: a switch that went off after the old one
      // says nothing about the new one.
      if (!opts.sameFinish && ("start" in patch || "finish" in patch || "noAutoFinishBefore" in patch)) clearOffAfterFinish();
      return persisted();
    },
    cfg: () => ({ ...cadence }),
    setCfg(patch) {
      cadence = { ...cadence, ...patch };
      return persisted();
    },
    previewEpoch: () => previewEpoch,
    rotatePreview() {
      previewEpoch++;
      return persisted();
    },
    engineConfig: () => engineConfig(),
    devicesWithFixes,
    reset,
    stats: () => ({
      dir,
      points,
      bytes,
      lastAppend,
      lastError,
      lastErrorAt,
      replayMs,
      badLines,
      bootFailed,
      stateLost,
    }),
    healthy,
  };
}
