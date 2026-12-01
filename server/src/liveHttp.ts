/**
 * Live tracker — HTTP surface: the public page and feed, the phone's ingest endpoint,
 * the doors for two free GPS apps (OwnTracks and Traccar Client, see liveBridge.ts) and the
 * operator's admin endpoint.
 *
 * mountTrack(app) adds ONE router, ahead of the API's helmet(), body parser, rate
 * limiters and key gate (see index.ts). It answers only
 *   - paths under /track/ (and /track itself, which redirects there),
 *   - /api/track/ingest and /api/track/admin: POST is the upload and the operator's
 *     command, every other method gets 405 here,
 *   - /api/track/owntracks, /api/track/traccar and /api/track/traccar/<key>: POST is an upload
 *     from one of those apps, every other method gets 405 here, and anything further down
 *     /api/track/traccar/ gets 404 here (an address that may hold the key goes no further),
 *   - every request addressed to TRACK_HOST, where the site lives at the root (with no
 *     TRACK_HOST there is no such host, and the tracker answers only under /track/),
 * and passes everything else on untouched, so the rest of the API behaves as before.
 *
 * Rules this file keeps:
 *   - Nothing may escape a handler. The process exits on an unhandled rejection or an
 *     uncaught exception (index.ts), so every handler is synchronous and wrapped, every
 *     engine call is guarded, and the two asynchronous paths (static files, and the copy of
 *     the log that the admin "export" streams, see liveExport.ts) are too.
 *   - It talks to the numbers through the LiveEngine interface only (TrackEngine below:
 *     the same interface, with the clock handed to diag()). createTracker creates the
 *     numbers engine (liveEngine.ts); tests hand in their own through opts.engine.
 *   - Whether the public may see the car is decided HERE, not left to the engine: with the
 *     tracker off, the operator's hide on, or the Share switch off on any approved phone
 *     (the in-car hide, unless it came after the finish: see paused), the feed, the path
 *     and the plan are answered blank without the engine being asked for them, and no phone
 *     is told that it is on the map.
 *   - Ingest answers 200 only after the batch is on disk (liveStore.ts).
 *   - A hide from the car (share:false) is taken even when nothing else of its message
 *     can be: with the log unwritable, and with the tracker switched off by the operator.
 *   - Ingest never answers 404, not even with the tracker off: uploads then get 503,
 *     "keep the batch and try again later" (see holdUploads). The same holds for the doors
 *     for the GPS apps, which besides are never answered 400, 413 or 429 (see bridged).
 *   - The page may be framed by any site; the operator page may be framed by none.
 *   - An operator change that would take a run off the public page, finish it, take its finish
 *     back or move its start is made only with a yes (force): what it would do is worked out
 *     first, on an engine the page is not served from, and nothing is touched until then.
 *
 * Env: TRACK_ENABLED (default on; the literal "false" mounts nothing except a 503 for
 * uploads), TRACK_HOST, TRACK_ADMIN_KEY, API_ACCESS_KEY, TRACK_INGEST_KEY, NODE_ENV, DATA_DIR;
 * the plan: TRACK_DEPART, TRACK_PLAN_HOURS, TRACK_STOPS, TRACK_PLAN_ROUTE, TRACK_PLAN_FILE
 * (livePlan.ts); and what the page shows of it: TRACK_SHOW_DEPARTURE, TRACK_SHOW_STOPS,
 * TRACK_STOP_DETAIL, TRACK_SHOW_SPEED (livePublic.ts). A plan or page setting that cannot be
 * used leaves the tracker not configured: it says so, and shows no other plan (notConfigured).
 */
import express from "express";
import helmet from "helmet";
import crypto from "node:crypto";
import { readdirSync, readFileSync, statfsSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";
import { redactSecrets } from "./cache.js";
import { SERVER_VERSION } from "./changelog.js";
import { createLiveEngine } from "./liveEngine.js";
import { blankFeed, planSummary } from "./liveEngineStub.js";
import { listLogs, openLog, sendLog } from "./liveExport.js";
import {
  BRIDGE_APPS,
  basicAuth,
  bearerToken,
  bridgeBody,
  bridgeDeviceId,
  cleanName,
  keyFitsAddress,
  owntracksIdentity,
  readOwnTracks,
  readTraccar,
  traccarPathKey,
  type BridgeApp,
  type BridgeRead,
} from "./liveBridge.js";
import { describePlan, planFromEnv, type PlanFromEnv } from "./livePlan.js";
import { pageIdOf, planBodies, publicFeed, revealFromEnv, type PlanMeta, type PlanView, type Reveal } from "./livePublic.js";
import { displayCode, fixesOf, isDeviceId, validateIngest, validateSettings, type Cadence, type IngestMessage } from "./liveSanitize.js";
import { createLiveStore, patchedOverrides, type AcceptResult, type Change, type DeviceAction, type EngineConfig } from "./liveStore.js";
import type {
  AdminGuard,
  AdminStatus,
  Feed,
  FeedState,
  IngestError,
  IngestReply,
  LiveEngine,
  LiveOverrides,
  OverridesPatch,
  PathChunk,
  ProcStatus,
  PublicRun,
  PubState,
  StoredBatch,
  TrackPlan,
} from "./liveTypes.js";
import { accessFrom, createOperatorGate, ingestKeyFrom, INGEST_KEY_MIN, operatorKeyFrom, OPERATOR_KEY_MIN, type Access, type OperatorGate } from "./access.js";
import { procStats } from "./procStats.js";
import { safeEqual } from "./validate.js";

type Req = express.Request;
type Res = express.Response;

/** A full 300-point batch is about 20 KB; this leaves room and still bounds the work. */
const BODY_LIMIT = "128kb";
/**
 * Public GETs answered per second before the rest are shed, each kind on its own count: a
 * rush of new viewers loads page files and must not starve the open pages of their data.
 * The path counts apart from the rest of the data: after a restart every open page asks for
 * its whole path again, and that must not turn the feed polls away (or slow them down).
 */
const DATA_MAX_PER_S = 300;
const PATH_MAX_PER_S = 300;
const FILE_MAX_PER_S = 600;
/** The operator's page and its script, so that viewers cannot keep the operator out. */
const OPERATOR_MAX_PER_S = 1000;
/** Authenticated ingest requests per second. Two phones send one every 10 s. */
const INGEST_MAX_PER_S = 30;
/**
 * Requests a second at the doors for the GPS apps together (liveBridge.ts), counted after the key
 * check and apart from the app's uploads. These apps send one position per request, and a phone
 * that sends what it held through a dead zone does so as fast as the answers come: it must not use
 * up the app's budget, nor the other way round.
 */
const BRIDGE_MAX_PER_S = 30;
/**
 * The largest body each door reads. An OwnTracks location is a few hundred bytes (one with a
 * picture attached may be more, and is then not kept); a Traccar Client form is smaller still.
 */
const BRIDGE_BODY_LIMIT: Readonly<Record<BridgeApp, string>> = { owntracks: "256kb", traccar: "16kb" };
const OWNTRACKS_PATH = "/api/track/owntracks";
/** For a client that can send a header with the key (Bearer, or Basic with the key as password). */
const TRACCAR_PATH = "/api/track/traccar";
/**
 * Traccar Client carries the key as the last part of its address, the only place it has for one.
 * A pattern with no group, so that Express does not decode the key itself (a broken percent sign
 * would be its 400): the gate does (traccarPathKey).
 */
const TRACCAR_KEYED = /^\/api\/track\/traccar\/[^/]+\/?$/i;
/** Everything else under it, answered 404 by the tracker (registered after the two doors). */
const TRACCAR_BELOW = /^\/api\/track\/traccar\/./i;
/** The doors for the GPS apps. */
const BRIDGE_PATHS: (string | RegExp)[] = [OWNTRACKS_PATH, TRACCAR_KEYED, TRACCAR_PATH];
/** How long the public feed body is reused. */
const FEED_MEMO_MS = 2000;
/** The same for path.json: how long a body is reused, and how many (one per `from`) are kept. */
const PATH_MEMO_MS = 2000;
const PATH_MEMO_MAX = 16;
const PREVIEW_DEFAULT_H = 12;
const PREVIEW_MAX_H = 72;
/**
 * Copies of the log (the admin "export") under way at once. Each holds a read in libuv's
 * thread pool, which the page's files need as well; one more is asked to wait.
 */
const EXPORT_MAX = 2;
/** /track/health turns 503 once a live run has been silent this long, or an error is this recent. */
const ALARM_MS = 300_000;
/** Default public window around the planned departure. */
const WINDOW_BEFORE_MS = 3 * 3600_000;
const WINDOW_AFTER_MS = 72 * 3600_000;
/** A time the operator sets lies this close to the planned departure: further out it is a slip (another year). */
const OPERATOR_RANGE_MS = 30 * 24 * 3600_000;
/** The public start or finish may be moved by this much without a yes, */
const RUN_MOVE_MS = 60_000;
/** and the car on the page be taken back by this many miles. */
const RUN_BACK_MI = 5;
/** The settings that the public run is worked out from. No other (driver, banner, delay ...) moves it. */
const RUN_SETTINGS = ["start", "finish", "noAutoFinishBefore", "liveFrom", "liveUntil"] as const;
/** The feed states that mean there is a run on the page. */
const RUN_STATES: ReadonlySet<string> = new Set<FeedState>(["live", "stopped", "lost", "finished"]);

// ───────────────────────────── preview tokens ─────────────────────────────

function previewMac(key: string, expiresAt: number, epoch: number): string {
  return crypto.createHmac("sha256", key).update(`pv|${expiresAt}|${epoch}`).digest("hex");
}

/** A preview token: <expiryMs>.<epoch>.<hex HMAC-SHA256 of "pv|expiryMs|epoch" under the admin key>. */
export function mintPreviewToken(key: string, epoch: number, expiresAt: number): string {
  return `${expiresAt}.${epoch}.${previewMac(key, expiresAt, epoch)}`;
}

/**
 * True for a token this server minted that has not expired and belongs to the current
 * epoch (admin `rotatePreview` bumps the epoch, which kills every outstanding token).
 */
export function verifyPreviewToken(token: unknown, key: string, epoch: number, now: number): boolean {
  if (typeof token !== "string" || key.length < OPERATOR_KEY_MIN) return false;
  const m = /^(\d{1,15})\.(\d{1,9})\.([0-9a-f]{64})$/.exec(token);
  if (!m) return false;
  const expiresAt = Number(m[1]);
  const tokenEpoch = Number(m[2]);
  // The signature is checked first and in constant time, so a forged token learns nothing
  // from which test it failed.
  if (!safeEqual(m[3], previewMac(key, expiresAt, tokenEpoch))) return false;
  return tokenEpoch === epoch && expiresAt > now;
}

// ───────────────────────────── small helpers ─────────────────────────────

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function errorText(e: unknown): string {
  return redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 200);
}

/** A moment as the operator reads it: "Thu, Nov 26, 2:00:40 AM ET". */
function et(t: number | null, more: Intl.DateTimeFormatOptions = {}): string {
  if (t === null) return "an unknown time";
  try {
    const text = new Date(t).toLocaleString("en-US", {
      timeZone: "America/New_York",
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      ...more,
    });
    return `${text.replace(/\s/g, " ")} ET`; // some versions of Node put a narrow space before AM / PM
  } catch {
    return new Date(t).toISOString();
  }
}

/** There is a run on the page. */
function isRun(r: PublicRun): boolean {
  return RUN_STATES.has(r.state);
}

/** The query string of a request URL, including the "?", or "". */
function queryOf(url: string): string {
  const i = url.indexOf("?");
  return i === -1 ? "" : url.slice(i);
}

function send(res: Res, status: number, type: string, body: string, cache: string): void {
  res.statusCode = status;
  res.setHeader("Content-Type", type);
  res.setHeader("Cache-Control", cache);
  res.setHeader("Content-Length", Buffer.byteLength(body));
  res.end(body); // Node leaves the body out of a HEAD response by itself
}

function sendJsonText(res: Res, status: number, body: string, cache = "no-store"): void {
  send(res, status, "application/json; charset=utf-8", body, cache);
}

function sendJson(res: Res, status: number, body: unknown, cache = "no-store"): void {
  sendJsonText(res, status, JSON.stringify(body), cache);
}

function sendText(res: Res, status: number, body: string): void {
  send(res, status, "text/plain; charset=utf-8", body, "no-store");
}

/** Last resort for a handler that threw: a clean 500 with no detail, or just hang up. */
function fail(res: Res, e: unknown): void {
  console.error(`[track] handler failed: ${errorText(e)}`);
  try {
    if (res.headersSent) res.end();
    else sendJson(res, 500, { ok: false, error: "internal error" });
  } catch {
    // the connection is beyond saving; nothing may be thrown from here
  }
}

/** Run a helmet instance now. Helmet is synchronous, so an error surfaces as a throw. */
function harden(headers: ReturnType<typeof helmet>, req: Req, res: Res): void {
  headers(req, res, (err?: unknown) => {
    if (err) throw err instanceof Error ? err : new Error(String(err));
  });
  res.setHeader("X-Robots-Tag", "noindex");
}

/** The page's data files, as paths below the site root: public, and readable from any origin. */
const DATA_PATHS: ReadonlySet<string> = new Set(["/feed.json", "/path.json", "/plan.json"]);

/**
 * The operator page's own files, as paths below the site folder. The public page is made
 * to be framed (by a host page, by anyone); the page that hides the car, approves phones
 * and resets the run must not be, or another site could dress it up and collect clicks.
 */
const OPERATOR_FILES: ReadonlySet<string> = new Set(["admin.html", "admin.js"]);

/**
 * Forbid framing of the reply being built: X-Frame-Options for old browsers, and
 * frame-ancestors 'none' added to whatever Content-Security-Policy the site's headers
 * already put there (so the operator page keeps the very same policy otherwise).
 */
function denyFraming(res: { getHeader(name: string): unknown; setHeader(name: string, value: string): unknown }): void {
  const current = res.getHeader("Content-Security-Policy");
  const kept = (typeof current === "string" ? current : "")
    .split(";")
    .map((directive) => directive.trim())
    .filter((directive) => directive !== "" && !/^frame-ancestors(\s|$)/i.test(directive));
  res.setHeader("Content-Security-Policy", [...kept, "frame-ancestors 'none'"].join(";"));
  res.setHeader("X-Frame-Options", "DENY");
}

/** Counts calls per wall-clock second. No timer: the window turns over on the next call. */
function secondCounter(): { hit(now: number): number; previous(now: number): number } {
  let second = 0;
  let count = 0;
  let before = 0;
  const roll = (now: number): void => {
    const s = Math.floor(now / 1000);
    if (s === second) return;
    before = s === second + 1 ? count : 0;
    second = s;
    count = 0;
  };
  return {
    hit(now) {
      roll(now);
      return ++count;
    },
    previous(now) {
      roll(now);
      return before;
    },
  };
}

/**
 * What a turned-away viewer gets instead of the page: a page that asks again by itself. The
 * wait differs per answer, so that everyone turned away in one second does not return in one.
 */
function busyPage(seconds: number): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<meta http-equiv="refresh" content="${seconds}"><title>Busy</title></head>` +
    '<body style="margin:2em;background:#000;color:#fff;font-family:sans-serif">' +
    "<p>Lots of people are watching right now. This page will try again by itself in a few seconds.</p></body></html>"
  );
}

/**
 * The page id (livePublic.ts) of the files in the page's folder: their names and contents, and
 * nothing of the plan. "0" when the folder cannot be read.
 */
function pageIdIn(dir: string): string {
  try {
    const files = readdirSync(dir)
      .filter((name) => statSync(join(dir, name)).isFile())
      .map((name) => ({ name, bytes: readFileSync(join(dir, name)) }));
    return pageIdOf(files);
  } catch {
    return "0";
  }
}

// ───────────────────────────── what both trackers share ─────────────────────────────

/**
 * The hostname that serves the page at its root. There is no default: each deployment names
 * its own, and with none the page lives under /track/ on whatever host is asked.
 */
function trackHostFrom(env: NodeJS.ProcessEnv): string {
  return (env.TRACK_HOST ?? "").trim().toLowerCase();
}

/**
 * Whether a request is the tracker's: on the track host everything is (and nothing ever falls
 * through to the app's API); elsewhere only /track and below. Decided first and on its own: if
 * that cannot be worked out, the request is not ours (null), and the API must still get it.
 */
function trackerRequest(req: Req, host: string): { path: string; onTrackHost: boolean; underTrack: boolean } | null {
  try {
    const path = req.path;
    // With no TRACK_HOST nothing is the track host: a request without a Host header (an empty
    // hostname) would otherwise match the empty host and take every path from the API.
    const onTrackHost = host !== "" && (req.hostname ?? "").toLowerCase() === host;
    const underTrack = path === "/track" || path.startsWith("/track/");
    return onTrackHost || underTrack ? { path, onTrackHost, underTrack } : null;
  } catch {
    return null;
  }
}

/**
 * The headers of the page and everything else the site answers. The page is framed by the
 * team's website, so no X-Frame-Options and no frame-ancestors. Everything else is as tight as
 * a self-hosted map allows: scripts from this origin only, tiles and style from OpenFreeMap,
 * blob: for MapLibre's workers.
 */
function siteHelmet(): ReturnType<typeof helmet> {
  return helmet({
    frameguard: false,
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        "default-src": ["'self'"],
        "script-src": ["'self'"],
        "style-src": ["'self'", "'unsafe-inline'"],
        "img-src": ["'self'", "data:", "blob:", "https://tiles.openfreemap.org"],
        "connect-src": ["'self'", "https://tiles.openfreemap.org"],
        "worker-src": ["'self'", "blob:"],
        "child-src": ["blob:"],
        "object-src": ["'none'"],
      },
    },
    referrerPolicy: { policy: "no-referrer" },
    crossOriginResourcePolicy: { policy: "cross-origin" },
  });
}

/**
 * The operator key, checked as access.ts says: 404 without a key of real length (the endpoint
 * does not exist), the right key always gets in, a wrong key gets 401, and after ten wrong ones
 * within a minute every wrong key gets 429 for a minute. The lock never keeps the operator out:
 * no hide, no start or finish, no approve could be taken away by someone who has read the
 * operator page's script.
 */
function adminGateOf(operator: OperatorGate): express.RequestHandler {
  return (req, res, next) => {
    try {
      const verdict = operator.check(req.get("x-track-admin") ?? "");
      if (verdict.ok) return next();
      if (verdict.status === 404) return sendJson(res, 404, { ok: false, error: "not found" });
      if (verdict.status === 429) {
        res.setHeader("Retry-After", String(verdict.retryAfterS));
        return sendJson(res, 429, { ok: false, error: "too many attempts" });
      }
      sendJson(res, 401, { ok: false, error: "unauthorized" });
    } catch (e) {
      fail(res, e);
    }
  };
}

/**
 * Any method but POST on the POST endpoints. Answered here, with this module's headers: left
 * alone, an OPTIONS would get Express's automatic reply (200, "Allow: POST", no hardening
 * headers and an X-Powered-By), and the rest would fall through to an API that knows nothing
 * of these paths.
 */
const postOnly: express.RequestHandler = (_req, res) => {
  try {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { ok: false, error: "method not allowed" });
  } catch (e) {
    fail(res, e);
  }
};

/**
 * An address under /api/track/traccar/ that is not a door (one part too many). Answered here, so
 * that an address that may hold the upload key is never passed on to the rest of the API.
 */
const notFound: express.RequestHandler = (_req, res) => {
  try {
    sendJson(res, 404, { ok: false, error: "not found" });
  } catch (e) {
    fail(res, e);
  }
};

/** "Keep it and try again" at the doors for the GPS apps: 503, the one refusal all of them keep their data through. */
function later(res: Res, error: string, retryS: number): void {
  res.setHeader("Retry-After", String(retryS));
  sendJson(res, 503, { ok: false, error });
}

/** The headers the POST endpoints carry, as the API's own helmet() would give them. */
function apiPreludeOf(headers: ReturnType<typeof helmet>): express.RequestHandler {
  return (req, res, next) => {
    try {
      harden(headers, req, res);
      res.setHeader("Cache-Control", "no-store");
      next();
    } catch (e) {
      fail(res, e);
    }
  };
}

// ───────────────────────────── the engine seam ─────────────────────────────

/**
 * An engine's diagnostics as this file reads them. The first four fields are the contract
 * (liveTypes.ts). The rest is what the numbers engine (liveEngine.ts) reports beside
 * them; all of it is optional here, so the stub and any plain LiveEngine fit as they are.
 */
export type EngineDiag = ReturnType<LiveEngine["diag"]> & {
  /** How the start was decided; "estimated" is the dead-GPS / late-press fallback. */
  startKind?: string | null;
  startEstimated?: boolean;
  /** What finished the run. */
  finishBy?: string | null;
  /** The last internal error: the numbers engine reports its errors here, it never throws. */
  error?: string | null;
  /** How many internal errors there have been: what tells a new one from an old one. */
  errors?: number;
  /**
   * The drive on record as a preview link shows it, whether or not it is public: outside the
   * public window (a rehearsal) the fields above are all empty, and this is what the
   * operator judges a test drive by. null when the stored data holds no run.
   */
  run?: { start: number; finish: number | null; startKind?: string | null } | null;
};

/**
 * The engine as this file calls it: the LiveEngine contract, except that diag() is handed
 * the clock. The numbers engine only moves "silent for" on when it is told the time (by a
 * feed, an upload or diag(now)), and with nobody watching the page the health check is the
 * only caller left. An engine whose diag() takes no argument simply ignores it. `opts.run`
 * false spares the engine its preview view (diag().run), which only the operator's status
 * reads: the health check and the reset guard pass it, so they cost one fold, not two.
 */
export type TrackEngine = Omit<LiveEngine, "diag"> & { diag(now?: number, opts?: { run?: boolean }): EngineDiag };

/** What diag() answers when the engine could not be asked. */
const NO_DIAG: EngineDiag = { start: null, finish: null, foldMs: null, liveSilentS: null };

// ───────────────────────────── the tracker ─────────────────────────────

export interface MountTrackOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** The numbers engine. Defaults to the real one (liveEngine.ts); tests may pass their own. */
  engine?: TrackEngine;
  /**
   * The plan, as it is: the tests' door. It is not checked, and the plan settings are not read.
   * Without it the plan comes from the settings (planFromEnv in livePlan.ts).
   */
  plan?: TrackPlan;
  /** With `plan`: it is a sample plan (no departure of the team's own). */
  sample?: boolean;
  /** Static files of the page; defaults to server/public/track next to this module. */
  publicDir?: string;
}

/** The plan as the tracker runs it, from the settings or handed in. */
type LoadedPlan = Extract<PlanFromEnv, { ok: true }>;

/** Ingest traffic since boot, for the operator's status readout. */
interface Counters {
  ingest: number;
  points: number;
  duplicates: number;
  droppedPoints: number;
  futurePoints: number;
  overCap: number;
  events: number;
  droppedEvents: number;
  badFields: number;
  rejected: number;
  unauthorized: number;
  ingestBusy: number;
  storeFailed: number;
  publicShed: number;
}

/**
 * What one of the doors for the GPS apps received since the server started (TrackStatus.bridge).
 * Counts only: never a key, never a device id. A request that gets in also counts in the
 * general readout (sinceBoot): as an upload, with its positions, and in `unauthorized`,
 * `ingestBusy`, `storeFailed` and `futurePoints` as an upload from the app does.
 */
export interface BridgeTally {
  /** Requests that got in with the key. */
  requests: number;
  /** Positions read from them, before the sanitiser's checks. */
  positions: number;
  /** Messages that showed the phone is alive but held no position: a ping or a status, a heartbeat, a notification token. */
  beats: number;
  /** Messages nothing could be made of, and bodies too large or in an encoding that cannot be read. Answered 200 all the same. */
  ignored: number;
  /** OwnTracks messages with an encrypted payload, which cannot be read here. */
  encrypted: number;
  /** Requests from a phone that is not approved: nothing of them is stored. */
  unapproved: number;
  /** Requests answered 503, so that the phone keeps what it sent and tries again. */
  held: number;
  /** Requests turned away with 401: a wrong key, no key, or no user name (OwnTracks). */
  unauthorized: number;
  /** Server clock ms of the last request that got in; null for none yet. */
  lastAt: number | null;
}

/** The admin `status` reply: the AdminStatus contract plus what an operator wants beside it. */
export interface TrackStatus extends AdminStatus {
  /**
   * The in-car hide: the full ids of the approved phones whose "Share live" switch is off.
   * While there is one, the public page is paused exactly as it is by `hidden` (which
   * stays the operator's own switch, the one `show` undoes). It ends when the switch goes
   * back on in the app, or when a phone that is not riding along is unapproved.
   */
  carHiddenBy: string[];
  /**
   * How the engine decided `start` and what set `finish`, when it says (null from the
   * stub). An estimated start is the one the operator should check and, if need be, set.
   */
  startKind: string | null;
  startEstimated: boolean;
  finishBy: string | null;
  /**
   * The drive on record as a preview link shows it, public or not (null: none, or the engine
   * does not say). `start` and `finish` above are the PUBLIC view, which is empty outside
   * the public window, so a rehearsal drive is read here.
   */
  run: { start: number; finish: number | null; startKind: string | null } | null;
  serverVersion: string;
  /** TRACK_HOST as the tracker reads it; "" when none is set (then only /track/ serves the page). */
  host: string;
  /**
   * Who may upload: "key" a key is needed, "open" anyone (development mode, no key set),
   * "closed" nobody (no key on a deployment). `appKey` and `ingestKey` say which keys the
   * server takes. What it is configured to do, not which key a phone used. Never a key.
   */
  uploads: { gate: "key" | "open" | "closed"; appKey: boolean; ingestKey: boolean };
  /**
   * The doors for OwnTracks and Traccar Client (liveBridge.ts). `on`: an upload key is set, the
   * only key they take (without one they answer 503). `urlSafe`: that key can be written into a
   * web address as it is, which is how Traccar Client carries it. Then what each door received.
   */
  bridge: { on: boolean; urlSafe: boolean } & Record<BridgeApp, BridgeTally>;
  /** What the public page shows of the plan, as the settings have it (livePublic.ts). */
  reveal: Reveal;
  /** Always true: a tracker without a usable plan does not start (it says it is not configured). Kept for older tools. */
  planLoaded: boolean;
  overrides: LiveOverrides;
  cfg: Cadence;
  previewEpoch: number;
  health: {
    ok: boolean;
    bootFailed: boolean;
    badLines: number;
    lastErrorAt: number | null;
    engineError: string | null;
    liveSilentS: number | null;
  };
  sinceBoot: Counters;
}

interface AdminReply {
  status: number;
  body: unknown;
}

/** What an operator change does to the run on the public page. */
interface Effect {
  before: PublicRun;
  after: PublicRun;
  /** In one sentence; null when there is nothing to say. */
  says: string | null;
  /** It is not to be done without a yes. */
  asks: boolean;
}

const UNKNOWN_RUN: PublicRun = { state: "unknown", start: null, finish: null };

/** The run on the public page as it is judged: with the miles done. */
type JudgedRun = PublicRun & { miles: number };

/** The part of it that the operator's tools are told. */
function told({ state, start, finish }: JudgedRun): PublicRun {
  return { state, start, finish };
}

/**
 * What a change made at `at` does to the run on the page, from the run before it and after it.
 * `patch`: what is being set. `closes`: the public window is open before it and not after it.
 */
function effectOn(before: JudgedRun, after: JudgedRun, at: number, patch: OverridesPatch, closes: boolean): Effect {
  const effect = (says: string | null, asks: boolean): Effect => ({ before: told(before), after: told(after), says, asks });
  const started = `the run that started ${et(before.start)}`;
  const finish = typeof patch.finish === "number" ? patch.finish : null;

  if (!isRun(before)) {
    // Nothing public to lose; but a finish set now would finish the real run as it starts.
    return finish === null ? effect(null, false) : effect(`There is no run on the public page to finish at ${et(finish)}`, true);
  }
  if (!isRun(after)) {
    const done = before.finish === null ? "" : ` and finished ${et(before.finish)}`;
    const until = typeof patch.start === "number" && patch.start > at ? ` until ${et(patch.start)}` : "";
    return effect(`This takes ${started}${done} off the public page${until}`, true);
  }
  const start = patch.start === undefined ? before.start : after.start;
  if (finish !== null && start !== null && finish < start) {
    return effect(`The finish, ${et(finish)}, is earlier than the start of the run, ${et(start)}`, true);
  }

  const does: string[] = [];
  let asks = false;
  /** Says that a time moves, when it moves visibly; asks when it moves by more than RUN_MOVE_MS. */
  const moves = (what: string, from: number | null, to: number | null): void => {
    const by = from === null || to === null ? 0 : Math.abs(to - from);
    if (by >= 1000) does.push(`moves the ${what} from ${et(from)} to ${et(to)}`);
    if (by > RUN_MOVE_MS) asks = true;
  };
  if (before.finish === null && (after.finish !== null || finish !== null)) {
    // (A finish set for later counts: no finish is detected until then.)
    does.push(`finishes ${started} at ${et(after.finish ?? finish)}`);
    asks = true;
  } else if (before.finish !== null && after.finish === null) {
    does.push(`takes back the finish at ${et(before.finish)} of ${started}`);
    asks = true;
  } else {
    moves("finish", before.finish, after.finish);
  }
  moves("start", before.start, after.start);
  if (closes && after.finish === null) {
    // The run stays on the page as it is now, and the page follows the car no more.
    does.push(`closes the public window on ${started}`);
    asks = true;
  }
  if (!asks && before.miles - after.miles > RUN_BACK_MI) {
    // The phone that has driven is unapproved, and the other one has been silent since the
    // garage: the run is off the page in all but its start.
    does.push(`takes the car back from mile ${Math.round(before.miles)} to mile ${Math.round(after.miles)}`);
    asks = true;
  }
  return effect(does.length > 0 ? `This ${does.join(" and ")}` : null, asks);
}

function createTracker(env: NodeJS.ProcessEnv, opts: MountTrackOptions, loaded: LoadedPlan, reveal: Reveal) {
  const now = opts.now ?? Date.now;
  const host = trackHostFrom(env);
  // Who may upload: the rule index.ts applies to the rest of the API (access.ts).
  const uploads = accessFrom(env).uploads;
  // The doors for the GPS apps take the upload key and nothing else: not the app's key, which
  // anyone with the app can read out, and never the operator key. "" when none can be used.
  const bridgeKey = ingestKeyFrom(env);
  const bridgeUrlSafe = keyFitsAddress(bridgeKey);
  const adminKey = operatorKeyFrom(env);
  // The operator-key check (access.ts), with this tracker's clock and a lock of its own.
  const operator = createOperatorGate(adminKey, now);
  const adminReady = operator.ready;
  const publicDir = resolve(opts.publicDir ?? fileURLToPath(new URL("../public/track", import.meta.url)));
  const plan = loaded.plan;
  // The public sees the plan file's revision, never that of what the settings made of it: a hash
  // of the plan as run could be tried against every minute of a year for a hidden departure.
  const meta: PlanMeta = { fileRev: loaded.fileRev, sample: loaded.sample };
  // Every body of plan.json, made once. Each carries its tag, a fingerprint of the body: a
  // deploy can change what is published from the same plan file (as when `places` was added),
  // and a browser that revalidates its copy must then be given the new body, not a 304.
  const bodies = planBodies(plan, reveal, meta);
  const planRoute = plan.routes.find((r) => r.id === plan.planRoute) ?? plan.routes[0];
  // Over the page's files only: an open page learns of another plan from the feed's plan.tag.
  const pageId = pageIdIn(publicDir);

  const store = createLiveStore({ dir: join(env.DATA_DIR || join(process.cwd(), ".data"), "track"), now, showSpeed: reveal.speed });
  // The numbers engine (liveEngine.ts). Tests pass their own through opts.engine; the stub
  // in liveEngineStub.ts remains for them and for its feed helpers.
  const engine: TrackEngine = opts.engine ?? createLiveEngine(plan);
  /**
   * The engine that the guard asks what a change would do (runUnder): one of its own, handed the
   * same batches (a few MB for the whole drive). Were the page's engine asked, a change that is
   * then refused would have folded the public run under settings that were never in force, and
   * every open page would be told to fetch its path again. (A test that brings an engine has
   * that one asked.)
   */
  const judge: TrackEngine = opts.engine ?? createLiveEngine(plan);
  /**
   * Added to every path epoch that is served (servedEpoch). An engine's own begin at 1 at every
   * boot, so a page that slept through a restart could meet the epoch it knows on another path,
   * and join its old points to the new ones. The machine's clock, in milliseconds, at this boot:
   * a later boot's is larger by more than the epochs this one can use up.
   */
  const epochBase = Date.now();

  const counters: Counters = {
    ingest: 0,
    points: 0,
    duplicates: 0,
    droppedPoints: 0,
    futurePoints: 0,
    overCap: 0,
    events: 0,
    droppedEvents: 0,
    badFields: 0,
    rejected: 0,
    unauthorized: 0,
    ingestBusy: 0,
    storeFailed: 0,
    publicShed: 0,
  };
  const dataHits = secondCounter();
  const pathHits = secondCounter();
  const fileHits = secondCounter();
  const operatorHits = secondCounter();
  const ingestHits = secondCounter();
  const bridgeHits = secondCounter();
  const tally = (): BridgeTally => ({ requests: 0, positions: 0, beats: 0, ignored: 0, encrypted: 0, unapproved: 0, held: 0, unauthorized: 0, lastAt: null });
  const tallies: Record<BridgeApp, BridgeTally> = { owntracks: tally(), traccar: tally() };
  /**
   * When the operator last named a new driver, since this server started: the moment a phone
   * that cannot name a driver itself is taken to have said so (see bridged). Not kept across a
   * restart: by then the registry has the time (liveStore.ts, resolveDriver).
   */
  let driverSetAt: { name: string; at: number } | null = null;
  /** The public feed's body, whether it has a run on the public page, and its plan.json body (see publicFeedText). */
  let feedMemo: { at: number; body: string; run: boolean; planView: PlanView } | null = null;
  /** The public path.json bodies, by `from`. */
  const pathMemo = new Map<number, { at: number; body: string }>();
  let engineError: { at: number; text: string } | null = null;
  /** The engine's own error report as diag() last saw it, to tell a new error from an old one. */
  let reported: { text: string; count: number | null } | null = null;
  const lastLogged = new Map<string, number>();
  /** Copies of the log being sent right now (see exportAction). */
  let exporting = 0;

  // ── engine access: every call guarded, because an engine bug must not reach a handler ──

  function guarded<T>(what: string, fallback: T, call: () => T): T {
    try {
      return call();
    } catch (e) {
      engineError = { at: now(), text: `${what}: ${errorText(e)}` };
      console.error(`[track] engine ${engineError.text}`);
      return fallback;
    }
  }

  /** True while an engine error is recent enough to count against health. */
  function engineFailing(at: number): boolean {
    return engineError !== null && at - engineError.at < ALARM_MS;
  }

  /**
   * An error the engine reported instead of throwing. The numbers engine never throws: it
   * answers with a safe fallback (the public feed quietly goes blank) and leaves its last
   * error in diag(), so this is the only place it can come to light. That report stays
   * there for good, so it is the engine's count of errors that tells a new one from an old
   * one: the alarm lasts ALARM_MS from the newest, as for a thrown error. (The health
   * check's own diag(now) makes a broken public view try again, so a failure that persists
   * keeps counting and keeps alarming.) A report without a count carries no time at all;
   * it is taken as happening now for as long as it is there, because an alarm that stays
   * on until a restart is better than a blank page behind a green health check.
   */
  function noteReported(d: EngineDiag, at: number): void {
    const text = typeof d.error === "string" && d.error !== "" ? errorText(d.error) : null;
    if (text === null) {
      reported = null;
      return;
    }
    const count = typeof d.errors === "number" ? d.errors : null;
    const seen = reported;
    reported = { text, count };
    // Logged once per error text, not on every health check that finds it still there.
    if (seen?.text !== text) console.error(`[track] engine reported: ${text}`);
    if (count === null || seen === null || seen.text !== text || seen.count !== count) engineError = { at, text };
  }

  /**
   * The engine's diagnostics, asked with the clock (see TrackEngine) so that "silent for"
   * keeps counting when the health check is the only one asking.
   */
  function diag(at: number, wantRun = false): EngineDiag {
    const d = guarded<EngineDiag>("diag", NO_DIAG, () => engine.diag(at, { run: wantRun }));
    noteReported(d, at);
    return d;
  }

  /** Drop the cached public feed and paths. */
  function dropMemos(): void {
    feedMemo = null;
    pathMemo.clear();
  }

  /** Tell the engine about approvals and overrides, and drop the cached public bodies. */
  function pushConfig(): void {
    dropMemos();
    guarded("onConfig", undefined, () => engine.onConfig(store.engineConfig()));
  }

  /** Hand a stored batch to the guard's engine, where that is another one. Nothing about that may cost the page. */
  function judgeTakes(batch: StoredBatch, replay: boolean): void {
    if (judge === engine) return;
    try {
      judge.onBatch(batch, { replay });
    } catch (e) {
      logEvery("judge", `the guard's engine refused a batch: ${errorText(e)}`);
    }
  }

  /** Both engines forget everything. */
  function resetEngines(): void {
    guarded("reset", undefined, () => engine.reset());
    if (judge !== engine) guarded("reset", undefined, () => judge.reset());
  }

  /** Replay the log into the engines. `again` starts them from nothing first. */
  function boot(again: boolean): void {
    if (again) resetEngines();
    store.replay((batch) => {
      judgeTakes(batch, true);
      engine.onBatch(batch, { replay: true });
    });
    pushConfig();
  }

  /** A path epoch as it is served: 0, the epoch of a blank, stays 0. */
  function servedEpoch(epoch: number): number {
    return epoch === 0 ? 0 : epochBase + epoch;
  }

  /** At most one line a minute per subject, so a misbehaving phone cannot flood the log. */
  function logEvery(key: string, line: string): void {
    const at = now();
    const last = lastLogged.get(key);
    if (last !== undefined && at - last < 60_000) return;
    lastLogged.set(key, at);
    console.warn(`[track] ${line}`);
  }

  // ── headers ──

  const siteHeaders = siteHelmet();
  // The POST endpoints answer before the API's own helmet() runs, so they carry
  // the same default hardening themselves.
  const apiHeaders = helmet();

  // ── public site ──

  const serveFile = express.static(publicDir, {
    index: "index.html",
    redirect: false, // a redirect would be built from the rewritten URL and point outside /track/
    setHeaders(res, file) {
      const rel = relative(publicDir, file);
      // Decided by the file that is actually being sent, not by how the URL spelled it
      // (/track/%61dmin.html is the operator page too).
      if (OPERATOR_FILES.has(rel.toLowerCase())) denyFraming(res);
      // The map library under vendor/ carries its version in its name, so it may be kept
      // for a day. Everything else (the pages, their scripts and styles) is revalidated
      // on every use against the ETag express.static sends: a viewer who opened the page
      // just before a deploy must not run the old script against the new feed.
      if (rel.startsWith(`vendor${sep}`)) res.setHeader("Cache-Control", "public, max-age=86400");
      else res.setHeader("Cache-Control", "no-cache");
    },
  });

  function isPreview(req: Req, at: number): boolean {
    return verifyPreviewToken(req.query.pv, adminKey, store.previewEpoch(), at);
  }

  /** The engine options for a request: the public view, or the preview that ignores the gates. */
  function viewOf(req: Req, preview: boolean): { preview: boolean; asOfLatest?: boolean } {
    return preview ? { preview: true, asOfLatest: req.query.latest === "1" } : { preview: false };
  }

  /**
   * True while the public must see nothing of the car: the operator's hide, or the Share
   * switch off on any approved phone (the in-car hide). Any of them, not the primary
   * alone: the app shows the same switch on every phone and tells the crew that switching
   * it off takes the car off the map, so a hide from the spare has to hide the car even
   * while the primary goes on uploading. The feed, the path, the plan and the answer to
   * the phones all ask here, so they cannot disagree, and none of them depends on the
   * engine getting it right. A preview link sees past it, as it sees past every public
   * gate; what a preview shows of a phone whose switch is off is the engine's business
   * (it uses none of it).
   *
   * A switch that went off after the finish does not pause the page, for as long as the
   * page still shows a finish no later than that. The moment it does not (the finish was
   * taken back or moved, the window closed on it, the engine failed) the exception is
   * forgotten for good and the page is paused.
   */
  function paused(at: number): boolean {
    if (store.overrides().hidden || store.carHiddenBy().length > 0) return true;
    const off = store.offAfterFinish();
    if (off.length === 0) return false;
    const finish = finishedAt(at);
    if (finish !== null && off.every((d) => d.at >= finish)) return false;
    store.clearOffAfterFinish();
    pushConfig();
    return true;
  }

  /** The finish the engine's public feed shows, or null while it shows none. */
  function finishedAt(at: number): number | null {
    const feed = guarded<Feed | null>("feed", null, () => engine.feed(at, { preview: false }));
    return feed?.state === "finished" && Number.isFinite(feed.finish) ? feed.finish : null;
  }

  /**
   * What an approved phone is told the public sees of it: the engine's answer, except that
   * nobody is "armed", "live" or "finished" on a page that shows nothing. A phone whose own
   * switch is on would otherwise go on reading "Live on site" after the car was hidden
   * from the other phone (or by the operator), and the crew would have no way to tell.
   * The engine is asked all the same: each upload is what keeps its numbers moving. A phone
   * whose own switch is off is always told "hidden", also when the page stays "finished".
   */
  function pubFor(dev: string, at: number): PubState {
    const pub = guarded<PubState>("pubState", "armed", () => engine.pubState(dev, at));
    return paused(at) || store.offAfterFinish().some((d) => d.id === dev) ? "hidden" : pub;
  }

  /**
   * The feed for one view as it goes out, and whether it has a run on the public page; null
   * when the engine failed. Switched off, or paused for the public, is answered here without
   * asking the engine: those states must never carry a coordinate, whatever the engine holds.
   * The feed is shaped by livePublic.ts, and names the tag of the plan.json body that the same
   * request gets (getPlan), so an open page knows when to fetch the plan again.
   */
  function feedFor(at: number, view: { preview: boolean; asOfLatest?: boolean }): { feed: Feed; run: boolean; planView: PlanView } | null {
    const o = store.overrides();
    const blank = { note: o.note, showSpeed: o.showSpeed };
    let feed: Feed | null;
    if (!store.enabled()) feed = blankFeed(plan, at, "off", blank);
    else if (!view.preview && paused(at)) feed = blankFeed(plan, at, "paused", blank);
    else feed = guarded<Feed | null>("feed", null, () => engine.feed(at, view));
    if (feed === null) return null;
    const shown = feed.state !== "off" && feed.state !== "paused";
    const run = shown && RUN_STATES.has(feed.state);
    const planView: PlanView = view.preview ? "full" : !shown ? "hidden" : run ? "open" : "quiet";
    const out = publicFeed(feed, { preview: view.preview }, reveal, { ...meta, tag: bodies[planView].tag });
    return { feed: { ...out, page: pageId, path: { ...out.path, epoch: servedEpoch(out.path.epoch) } }, run, planView };
  }

  /** Ask the pages to poll less often while the server is busy. */
  function pollSecFor(base: number, at: number): number {
    const perSecond = dataHits.previous(at);
    if (perSecond > 200) return Math.max(base, 30);
    if (perSecond > 100) return Math.max(base, 20);
    return base;
  }

  /**
   * The public feed as text, whether a run is on the public page (its state is one of
   * RUN_STATES), and so which body of plan.json goes with it. Rebuilt at most every
   * FEED_MEMO_MS, and plan.json asks the same memo, so the two cannot disagree. A feed that
   * cannot be built is null.
   */
  function publicFeedText(at: number): { body: string; run: boolean; planView: PlanView } | null {
    if (feedMemo && at >= feedMemo.at && at - feedMemo.at < FEED_MEMO_MS) return feedMemo;
    const built = feedFor(at, { preview: false });
    if (!built) return null;
    const { feed, run, planView } = built;
    feedMemo = { at, body: JSON.stringify({ ...feed, pollSec: pollSecFor(feed.pollSec, at) }), run, planView };
    return feedMemo;
  }

  function unavailable(res: Res): void {
    res.setHeader("Retry-After", "5");
    sendJson(res, 503, { ok: false, error: "unavailable" });
  }

  function getFeed(req: Req, res: Res): void {
    const at = now();
    if (isPreview(req, at)) {
      // Built fresh and never cached: a preview must not leak into the public body.
      const built = feedFor(at, viewOf(req, true));
      return built ? sendJson(res, 200, built.feed) : unavailable(res);
    }
    const pub = publicFeedText(at);
    return pub === null ? unavailable(res) : sendJsonText(res, 200, pub.body, "public, max-age=5");
  }

  function getPath(req: Req, res: Res): void {
    const at = now();
    const preview = isPreview(req, at);
    const cache = preview ? "no-store" : "public, max-age=5";
    const raw = typeof req.query.from === "string" ? Number(req.query.from) : 0;
    const from = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 10_000_000) : 0;
    if (!store.enabled() || (!preview && paused(at))) {
      return sendJson(res, 200, { epoch: 0, from: 0, pts: [] } satisfies PathChunk, cache);
    }
    if (!preview) {
      const memo = pathMemo.get(from);
      if (memo && at >= memo.at && at - memo.at < PATH_MEMO_MS) return sendJsonText(res, 200, memo.body, cache);
    }
    const chunk = guarded<PathChunk | null>("path", null, () => engine.path(from, at, viewOf(req, preview)));
    if (!chunk) return unavailable(res);
    const body = JSON.stringify({ ...chunk, epoch: servedEpoch(chunk.epoch) });
    if (!preview) {
      // Removed first, so that the map's order stays oldest first for the bound below.
      pathMemo.delete(from);
      pathMemo.set(from, { at, body });
      for (const key of pathMemo.keys()) {
        if (pathMemo.size <= PATH_MEMO_MAX) break;
        pathMemo.delete(key);
      }
    }
    sendJsonText(res, 200, body, cache);
  }

  /**
   * Which body of plan.json a request gets: a preview everything; switched off or paused
   * nothing of the road; otherwise what the settings show, before a run is on the public page
   * and once one is (livePublic.ts).
   */
  function planViewFor(preview: boolean, at: number): PlanView {
    if (preview) return "full";
    // The body that goes with the public feed of this moment; with no feed, as if no run.
    const pub = publicFeedText(at);
    if (pub !== null) return pub.planView;
    return !store.enabled() || paused(at) ? "hidden" : "quiet";
  }

  function getPlan(req: Req, res: Res): void {
    const at = now();
    const view = planViewFor(isPreview(req, at), at);
    const body = bodies[view];
    // A preview, and a page switched off or paused, are never cached: the plan comes back the
    // moment the car is shown again.
    if (view === "full" || view === "hidden") return sendJsonText(res, 200, body.text);
    // "private": a browser may keep the plan, a shared cache may not, so `hide` is never
    // undone for new visitors by a copy held in between. "no-cache": it asks again each time
    // (a 304, by the ETag). An address that names the tag of the body it gets is that body
    // for good, so it may be kept; any other is asked again.
    const etag = `"plan-${body.tag}"`;
    const cache = req.query.tag === body.tag ? "private, max-age=86400, immutable" : "private, no-cache";
    res.setHeader("ETag", etag);
    if (req.headers["if-none-match"] === etag) {
      res.statusCode = 304;
      res.setHeader("Cache-Control", cache);
      res.end();
      return;
    }
    sendJsonText(res, 200, body.text, cache);
  }

  function getHealth(res: Res): void {
    const at = now();
    // The engine is asked before anything is judged: that is what moves "silent for" on
    // while nobody watches the page, and what brings an error it reported to light.
    const d = diag(at);
    const problems: string[] = [];
    if (!store.healthy(at)) problems.push("store");
    if (engineFailing(at)) problems.push("engine");
    // A run that the operator switched off on purpose is not an alarm.
    const silentS = store.enabled() ? d.liveSilentS : null;
    if (typeof silentS === "number" && silentS * 1000 >= ALARM_MS) problems.push("silent");
    if (problems.length > 0) return sendJson(res, 503, { ok: false, problems });
    sendJson(res, 200, store.enabled() ? { ok: true } : { ok: true, enabled: false });
  }

  /** True when this request was turned away because too many of its kind arrived this second. */
  function shed(res: Res, sitePath: string): boolean {
    const at = now();
    const operator = OPERATOR_FILES.has(sitePath.slice(1).toLowerCase());
    const busy =
      sitePath === "/path.json"
        ? pathHits.hit(at) > PATH_MAX_PER_S
        : DATA_PATHS.has(sitePath)
          ? dataHits.hit(at) > DATA_MAX_PER_S
          : operator
            ? operatorHits.hit(at) > OPERATOR_MAX_PER_S
            : fileHits.hit(at) > FILE_MAX_PER_S;
    if (!busy) return false;
    counters.publicShed++;
    if (sitePath === "/" || sitePath.toLowerCase().endsWith(".html")) {
      const seconds = 4 + Math.floor(Math.random() * 6);
      if (operator) denyFraming(res);
      res.setHeader("Retry-After", String(seconds));
      send(res, 503, "text/html; charset=utf-8", busyPage(seconds), "no-store");
      return true;
    }
    res.setHeader("Retry-After", "5");
    if (sitePath.endsWith(".json")) sendJson(res, 503, { ok: false, error: "busy" });
    else sendText(res, 503, "Busy. Please try again in a few seconds.");
    return true;
  }

  function getFile(req: Req, res: Res, sitePath: string): void {
    const original = req.url;
    req.url = sitePath + queryOf(original);
    // This callback runs later, outside any try/catch of ours, so it has its own.
    serveFile(req, res, (err?: unknown) => {
      try {
        req.url = original;
        if (!err) return sendText(res, 404, "Not found");
        // A request the file cannot satisfy (a bad Range, a failed precondition) keeps its
        // own 4xx; only a real read failure is a 500.
        const status = isObject(err) ? err.status : undefined;
        if (typeof status === "number" && status >= 400 && status < 500 && !res.headersSent) {
          return sendText(res, status, "Request cannot be served");
        }
        fail(res, err);
      } catch (e) {
        fail(res, e);
      }
    });
  }

  /**
   * Serve one path of the site; `sitePath` is the path below /track (or below the track
   * host's root). The caller has already set the site's headers.
   */
  function serveSite(req: Req, res: Res, sitePath: string): void {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      return sendText(res, 405, "Method not allowed");
    }
    // Never shed: this is how an outage gets noticed.
    if (sitePath === "/health") return getHealth(res);
    // The page's three data files may be read from any origin. They are public anyway, and
    // when the host site frames the page in a sandbox without allow-same-origin the page's
    // own requests for them count as cross-origin and would otherwise be refused. Set
    // before anything can answer, so the busy, error and hidden replies carry it as well.
    // Nothing else gets it: not the page, not the operator page, not the POST endpoints.
    if (DATA_PATHS.has(sitePath)) res.setHeader("Access-Control-Allow-Origin", "*");
    if (shed(res, sitePath)) return;
    if (sitePath === "/feed.json") return getFeed(req, res);
    if (sitePath === "/path.json") return getPath(req, res);
    if (sitePath === "/plan.json") return getPlan(req, res);
    getFile(req, res, sitePath);
  }

  function redirect(res: Res, to: string): void {
    res.statusCode = 302;
    res.setHeader("Location", to);
    res.setHeader("Cache-Control", "no-store");
    res.end();
  }

  /**
   * Decides whether a request is the tracker's. On the track host everything is (and
   * nothing ever falls through to the app's API); elsewhere only /track and below.
   */
  const site: express.RequestHandler = (req, res, next) => {
    const ours = trackerRequest(req, host);
    if (ours === null) return next();
    const { path, onTrackHost, underTrack } = ours;
    try {
      harden(siteHeaders, req, res);
      if (!onTrackHost) {
        if (path === "/track") return redirect(res, `/track/${queryOf(req.url)}`);
        return serveSite(req, res, path.slice("/track".length));
      }
      // The POST routes were matched before this; nothing else lives under /api/track.
      if (path === "/api/track" || path.startsWith("/api/track/")) {
        return sendJson(res, 404, { ok: false, error: "not found" });
      }
      // A /track/... link pasted onto the short host: send it to the same page at the
      // root. Leading slashes are collapsed so the target can never name another host.
      if (underTrack) {
        return redirect(res, `/${path.slice("/track".length).replace(/^\/+/, "")}${queryOf(req.url)}`);
      }
      serveSite(req, res, path);
    } catch (e) {
      fail(res, e);
    }
  };

  // ── ingest ──

  // Any content type is read as JSON: a phone that forgot the header should not lose a batch.
  const parseJson = express.json({ limit: BODY_LIMIT, type: () => true });

  const apiPrelude = apiPreludeOf(apiHeaders);

  /**
   * The rule of the whole API (access.ts): a key that is set is required. Uploads take the
   * app's key or the upload key (TRACK_INGEST_KEY), in X-API-Key. With neither set, a server
   * in development mode takes uploads from anyone, and any other server refuses them with
   * 503, which the phone reads as "keep the batch and try again later". Answered before the
   * body is read, so a refusal is never a 400 that would make a phone throw a batch away.
   */
  const ingestGate: express.RequestHandler = (req, res, next) => {
    try {
      if (uploads.mode === "closed") return sendJson(res, 503, { ok: false, error: "ingest not configured" } satisfies IngestError);
      if (uploads.mode === "key" && !uploads.allows(req.get("x-api-key") ?? "")) {
        counters.unauthorized++;
        return sendJson(res, 401, { ok: false, error: "unauthorized" } satisfies IngestError);
      }
      // Its own budget, counted after the key check: viewers and strangers cannot use it up.
      if (ingestHits.hit(now()) > INGEST_MAX_PER_S) {
        counters.ingestBusy++;
        res.setHeader("Retry-After", "1");
        return sendJson(res, 429, { ok: false, error: "busy" } satisfies IngestError);
      }
      next();
    } catch (e) {
      fail(res, e);
    }
  };

  function countDropped(msg: IngestMessage): void {
    const d = msg.dropped;
    counters.droppedPoints += d.pts;
    counters.futurePoints += d.future;
    counters.droppedEvents += d.ev;
    counters.overCap += d.over;
    counters.badFields += d.fields.length;
    if (d.pts + d.future + d.ev + d.over + d.fields.length === 0) return;
    logEvery(
      `drop:${msg.dev}`,
      `device ${displayCode(msg.dev)}: dropped ${d.pts} unusable and ${d.future} future-stamped fixes, ` +
        `${d.ev} events, ${d.over} over the cap; ignored fields [${d.fields.join(", ")}]`
    );
  }

  /**
   * One validated message through the registry, the log and the engines: the steps every upload
   * takes, whichever door it came in by (the app's own route below, or the doors for the GPS
   * apps). What the sender is told is the caller's business.
   */
  function accepted(msg: IngestMessage, at: number): AcceptResult {
    counters.ingest++;
    // Only a hide needs to know whether the public run had finished (asked before it is taken).
    const finish = msg.share || paused(at) ? null : finishedAt(at);
    const result = store.accept(msg, at, finish);
    if (result.kind === "unapproved") {
      if (!result.registered) logEvery("pending-full", "the pending device list is full; a new device was not registered");
      return result;
    }
    if (result.kind === "failed") {
      counters.storeFailed++;
      // A hide is not held up by a disk that cannot be written: the store has already
      // switched this phone's sharing off in memory, and the engine and the cached feed
      // follow before the phone is told to try again.
      if (!msg.share) pushConfig();
      if (result.shareChanged) {
        logEvery(
          `hide-unstored:${msg.dev}`,
          `device ${displayCode(msg.dev)} switched sharing off; applied, though the log could not be written`
        );
      }
      return result;
    }
    countDropped(msg);
    counters.points += result.batch.pts.length;
    counters.events += result.batch.ev.length;
    // Fixes the log already held. `head` repeats the last queued fix on every normal
    // upload, so it is counted only when it is a fix of its own (fixesOf).
    counters.duplicates += fixesOf(msg).length - result.batch.pts.length;
    guarded("onBatch", undefined, () => engine.onBatch(result.batch, { replay: false }));
    judgeTakes(result.batch, false);
    if (result.batch.pts.length + result.batch.ev.length > 0) pathMemo.clear();
    // A repeated hide can end "off after the finish" without changing the switch.
    if (result.shareChanged || !msg.share) pushConfig();
    return result;
  }

  const ingest: express.RequestHandler = (req, res) => {
    try {
      const at = now();
      const reply = (ack: number | null, ackEv: number | null, pub: PubState): IngestReply => ({
        ok: true,
        ack,
        ackEv,
        pub,
        now: at,
        cfg: store.cfg(),
      });
      if (!store.enabled()) {
        // Switched off: nothing is checked, stored or acknowledged, with one exception.
        // The phone sends its hide (share:false) once and reads this 200 as "delivered",
        // so a hide from a phone the registry knows is still taken. Otherwise that phone
        // would be sharing again the moment the tracker is switched back on.
        const hide = validateIngest(req.body, at);
        if (hide.ok && !hide.value.share && store.hideOnly(hide.value, at)) pushConfig();
        return sendJson(res, 200, reply(null, null, "off"));
      }
      const checked = validateIngest(req.body, at);
      if (!checked.ok) {
        counters.rejected++;
        return sendJson(res, checked.status, { ok: false, error: checked.error } satisfies IngestError);
      }
      const msg = checked.value;
      const result = accepted(msg, at);
      // Nothing stored and nothing acknowledged: the phone keeps its queue until approved.
      if (result.kind === "unapproved") return sendJson(res, 200, reply(null, null, "unapproved"));
      if (result.kind === "failed") return sendJson(res, 503, { ok: false, error: "store unavailable" } satisfies IngestError);
      // From here on the data is safe, so the phone gets its 200 whatever the engine does.
      sendJson(res, 200, reply(msg.ack, msg.ackEv, pubFor(msg.dev, at)));
    } catch (e) {
      fail(res, e);
    }
  };

  // ── the doors for OwnTracks and Traccar Client (liveBridge.ts) ──
  //
  // A second way in to the same steps. Both apps send one position per request and judge the
  // answer by its status alone:
  //   - Traccar Client and OwnTracks for Android send the SAME message again, without end, until
  //     it gets a 2xx. Anything else to a message that can never be taken stops that phone for good.
  //   - OwnTracks for iOS deletes a message on any 4xx (and shows an alert), and keeps it on a 5xx.
  // So these doors answer 200 to everything they have read, usable or not; 503 to what the phone
  // must keep (the log cannot be written, the tracker is off, too many requests, a phone that is
  // not approved yet while the public window is open); and 401 to a wrong key. Never 400, 413 or
  // 429, which are what the app's own route answers in those cases.

  /** The public window is open at `at`. */
  function windowOpen(at: number): boolean {
    const w = windowOf(store.overrides());
    return at >= w.from && at <= w.until;
  }

  /**
   * "Taken": 200, with the empty list OwnTracks expects (anything else in the body can stop its
   * Android app), or a word for Traccar Client, which does not read it. X-Track-Result says what
   * became of the message, for whoever tries a phone's settings with curl.
   */
  function bridgeOk(app: BridgeApp, res: Res, result: "stored" | "heard" | "unapproved" | "ignored"): void {
    res.setHeader("X-Track-Result", result);
    if (app === "owntracks") sendJsonText(res, 200, "[]");
    else sendJson(res, 200, { ok: true });
  }

  /** "Keep it and try again", to a request that got in: counted as held. */
  function bridgeLater(app: BridgeApp, res: Res, error: string, retryS = 5): void {
    tallies[app].held++;
    later(res, error, retryS);
  }

  /**
   * The key, before the body is read. OwnTracks signs in with it (Basic, the key as the password
   * and the phone's own name as the user); Traccar Client carries it as the last part of its
   * address; a client that can send headers may give it as Bearer instead.
   */
  function bridgeGate(app: BridgeApp): express.RequestHandler {
    return (req, res, next) => {
      try {
        // No upload key that can be used: nobody can get in, so the phones keep what they have.
        if (bridgeKey === "") return later(res, "bridge not configured", 60);
        const tally = tallies[app];
        const header = req.get("authorization");
        const basic = basicAuth(header);
        const offered = app === "owntracks" ? (basic?.password ?? "") : (traccarPathKey(req.path) ?? bearerToken(header) ?? basic?.password ?? "");
        // (safeEqual("", "") is true, but the key is never "" here.)
        if (!safeEqual(offered, bridgeKey)) {
          counters.unauthorized++;
          tally.unauthorized++;
          return sendJson(res, 401, { ok: false, error: "unauthorized" });
        }
        // Two phones that signed in under no name would be taken for one.
        if (app === "owntracks" && cleanName(basic?.user) === null) {
          counters.unauthorized++;
          tally.unauthorized++;
          return sendJson(res, 401, { ok: false, error: "no user name" });
        }
        const at = now();
        tally.requests++;
        tally.lastAt = at;
        if (bridgeHits.hit(at) > BRIDGE_MAX_PER_S) {
          counters.ingestBusy++;
          return bridgeLater(app, res, "busy", 1);
        }
        next();
      } catch (e) {
        fail(res, e);
      }
    };
  }

  /** The body as bytes, whatever its content type says: each reader decides what it is. */
  const bridgeBytes = (app: BridgeApp): express.RequestHandler => express.raw({ limit: BRIDGE_BODY_LIMIT[app], type: () => true });

  /**
   * A body that could not be read, answered by these doors' rules rather than the router's 413 and
   * 400 (onError). One that arrived whole and still cannot be read (too large, an encoding that
   * cannot be undone, a compressed body that is broken) never will be: taken. One that was cut
   * off on its way may arrive whole next time: the phone keeps it.
   */
  function bridgeUnread(app: BridgeApp): express.ErrorRequestHandler {
    return (err, _req, res, _next) => {
      try {
        if (res.headersSent) return void res.end();
        const type = isObject(err) ? err.type : undefined;
        const code = isObject(err) ? err.code : undefined;
        if (type === "entity.too.large" || type === "encoding.unsupported" || (typeof code === "string" && code.startsWith("Z_"))) {
          tallies[app].ignored++;
          logEvery(`bridge-unread:${app}`, `${BRIDGE_APPS[app]}: a request body was too large or oddly encoded, and was dropped`);
          return bridgeOk(app, res, "ignored");
        }
        bridgeLater(app, res, "request not read");
      } catch (e) {
        fail(res, e);
      }
    };
  }

  /**
   * One request at a door: read, named, and put through the same steps as an upload from the app
   * (accepted). Such a phone says nothing of a run, a driver or its health, and has no Share live
   * switch: it shares, and the operator does the rest.
   */
  function bridged(app: BridgeApp): express.RequestHandler {
    return (req, res) => {
      try {
        const at = now();
        const tally = tallies[app];
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const read: BridgeRead = app === "owntracks" ? readOwnTracks(body) : readTraccar(req.get("content-type"), body, queryOf(req.url).slice(1));
        const identity =
          app === "owntracks"
            ? owntracksIdentity(basicAuth(req.get("authorization"))?.user ?? "", {
                header: req.get("x-limit-d"),
                query: req.query.d,
                topic: read.topicDevice,
                tid: read.tid,
              })
            : read.id;
        const said = read.pts.length + read.beats + read.encrypted;
        // Something said, but with no name to say who by: it cannot be anybody's.
        const ignored = read.ignored + (identity === null && said > 0 ? 1 : 0);
        tally.positions += read.pts.length;
        tally.beats += read.beats;
        tally.encrypted += read.encrypted;
        tally.ignored += ignored;
        // None of these lines names a phone, a key or an address.
        if (read.encrypted > 0) {
          logEvery("bridge-encrypted", "an OwnTracks phone sends encrypted messages, which cannot be read here: take the encryption key out of its settings");
        }
        if (ignored > 0) logEvery(`bridge-ignored:${app}`, `${BRIDGE_APPS[app]}: ${ignored} message(s) that nothing could be made of were dropped`);
        if (identity === null || said === 0) return bridgeOk(app, res, "ignored");
        // Switched off, or the stored fixes could not be read: nothing is stored, so the phone keeps
        // what it has (the app's route answers 200 there, as the app keeps what is not acknowledged).
        if (!store.enabled()) return bridgeLater(app, res, "tracker off", 60);
        const checked = validateIngest(bridgeBody(bridgeDeviceId(bridgeKey, app, identity), app, at, read.pts), at);
        // The upload is built here, so this cannot be; if it is, the 500 makes the phone keep it.
        if (!checked.ok) throw new Error(`the bridge built an upload the sanitiser refused: ${checked.error}`);
        const msg = checked.value;
        // Such a phone cannot say who drives. The operator can, and the name the operator set is
        // what the phone is taken to say, from the moment it was set: so each stretch at the wheel
        // has its own start. Given after the sanitiser, whose count of malformed fields it is not.
        const driver = store.overrides().driver;
        msg.driver = driver === null ? null : { name: driver, since: driverSetAt !== null && driverSetAt.name === driver ? driverSetAt.at : null };
        const result = accepted(msg, at);
        if (result.kind === "failed") return bridgeLater(app, res, "store unavailable");
        if (result.kind === "unapproved") {
          tally.unapproved++;
          // Nothing of a phone that is not approved is stored. While the public window is open it
          // is told to keep its positions, so that a phone approved late still delivers them. At
          // any other time they are let go: these apps report around the clock, and would hold
          // days of whereabouts for a phone that may never be approved.
          if (fixesOf(msg).length > 0 && windowOpen(at)) return bridgeLater(app, res, "not approved", 30);
          return bridgeOk(app, res, "unapproved");
        }
        bridgeOk(app, res, result.kind);
      } catch (e) {
        fail(res, e);
      }
    };
  }

  // ── admin ──

  const adminGate = adminGateOf(operator);

  /** The process and its disk, or null: nothing in here may cost the operator the status. */
  function procStatus(): ProcStatus | null {
    try {
      const mb = (bytes: number): number => Math.round(bytes / 1048576);
      const mem = process.memoryUsage();
      let disk: { free: number; total: number } | null = null;
      try {
        const fs = statfsSync(store.dir);
        disk = { free: mb(fs.bavail * fs.bsize), total: mb(fs.blocks * fs.bsize) };
      } catch {
        // the folder is gone or the platform will not say: the rest still holds
      }
      return {
        uptimeS: Math.round(process.uptime()),
        node: process.version,
        rssMb: mb(mem.rss),
        heapMb: mb(mem.heapUsed),
        heapLimitMb: mb(getHeapStatistics().heap_size_limit),
        diskFreeMb: disk?.free ?? null,
        diskTotalMb: disk?.total ?? null,
        rejections: procStats.rejections,
        lastRejection: procStats.lastRejection === null ? null : errorText(procStats.lastRejection),
      };
    } catch {
      return null;
    }
  }

  function statusBody(at: number): TrackStatus {
    // Asked for what it clears: a switch-off "after the finish" that no longer holds has to be
    // in carHiddenBy here, as it will be at the next public request.
    if (store.enabled()) paused(at);
    const o = store.overrides();
    const p = planSummary(plan);
    const window = windowOf(o);
    const d = diag(at, true);
    const s = store.stats();
    const label = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v.slice(0, 32) : null);
    // Read defensively: this is an optional extra of the engine, and a status reply must
    // never fail (or carry a non-number) because of it.
    const r = d.run;
    const run =
      r && typeof r === "object" && Number.isFinite(r.start)
        ? { start: r.start, finish: Number.isFinite(r.finish) ? (r.finish as number) : null, startKind: label(r.startKind) }
        : null;
    // The third thing GET /track/health alarms on, judged as getHealth judges it, so that
    // this readout never says "ok" while the uptime check answers 503 for a silent car.
    const silentS = store.enabled() ? d.liveSilentS : null;
    const silent = typeof silentS === "number" && silentS * 1000 >= ALARM_MS;
    return {
      ok: true,
      now: at,
      enabled: store.enabled(),
      hidden: o.hidden,
      carHiddenBy: store.carHiddenBy(),
      liveFrom: window.from,
      liveUntil: window.until,
      start: d.start,
      finish: d.finish,
      startKind: label(d.startKind),
      startEstimated: d.startEstimated === true,
      finishBy: label(d.finishBy),
      run,
      devices: store.devices(),
      store: {
        dir: s.dir,
        points: s.points,
        bytes: s.bytes,
        lastAppend: s.lastAppend,
        lastError: s.lastError,
        replayMs: s.replayMs,
        foldMs: d.foldMs,
      },
      plan: {
        rev: p.rev,
        depart: p.depart,
        route: p.route,
        totalS: p.totalS,
        file: meta.fileRev,
        sample: meta.sample,
        from: loaded.from,
        settings: [...loaded.settings],
        stops: planRoute.stops.length,
        miles: planRoute.miles,
      },
      proc: procStatus(),
      serverVersion: SERVER_VERSION,
      host,
      uploads: { gate: uploads.mode, appKey: uploads.appKey, ingestKey: uploads.ingestKey },
      bridge: { on: bridgeKey !== "", urlSafe: bridgeUrlSafe, owntracks: { ...tallies.owntracks }, traccar: { ...tallies.traccar } },
      reveal: { ...reveal },
      planLoaded: true,
      overrides: o,
      cfg: store.cfg(),
      previewEpoch: store.previewEpoch(),
      health: {
        ok: store.healthy(at) && !engineFailing(at) && !silent,
        bootFailed: s.bootFailed,
        badLines: s.badLines,
        lastErrorAt: s.lastErrorAt,
        engineError: engineError?.text ?? null,
        liveSilentS: d.liveSilentS,
      },
      sinceBoot: { ...counters },
    };
  }

  /** The public window under some settings, the defaults filled in. */
  function windowOf(o: Pick<LiveOverrides, "liveFrom" | "liveUntil">): { from: number; until: number } {
    const depart = planSummary(plan).depart;
    return { from: o.liveFrom ?? depart - WINDOW_BEFORE_MS, until: o.liveUntil ?? depart + WINDOW_AFTER_MS };
  }

  // ── the guard: what an operator change does to the run on the public page ──
  //
  // Worked out BEFORE anything is touched, so a change that is held back leaves nothing to put
  // back: no setting, no phone, no file, no page, and no disk that could fail halfway.

  /** Turns over with every question to the judge (runUnder). */
  let flip = false;

  /**
   * The run as the public page would show it at `at` under a configuration that need not be in
   * force, or a text: why that cannot be said. As if the page were shown, not hidden by anyone, and
   * not delayed, so that a change made while it is paused is judged by what comes back with it.
   */
  function runUnder(cfg: EngineConfig, at: number): JudgedRun | string {
    // A fold of its own each time: an engine shows one of a few seconds ago again although late
    // fixes have come in since, and those would be laid at the change's door. (How the finish is
    // projected has no bearing on state, start or finish, and makes it another fold.)
    flip = !flip;
    const overrides: LiveOverrides = { ...cfg.overrides, hidden: false, delayS: 0, etaMode: flip ? "plan" : "paced" };
    try {
      judge.onConfig({ ...cfg, sharingOff: [], overrides });
      const feed = judge.feed(at, { preview: false });
      // The numbers engine never throws. When a fold has failed, and while it holds off after
      // that, its feed has no moment of its own (asOf), and diag() has the reason.
      const { error } = judge.diag(undefined, { run: false });
      if (feed.asOf === undefined && typeof error === "string") return errorText(error);
      return { state: feed.state, start: feed.start, finish: feed.finish, miles: feed.mi?.done ?? 0 };
    } catch (e) {
      return errorText(e);
    } finally {
      // (A test's own engine is the page's as well.)
      if (judge === engine) guarded("onConfig", undefined, () => engine.onConfig(store.engineConfig()));
    }
  }

  /**
   * What a change would do: `next` is what the engine would be told after it, `patch` what is
   * being set. It costs two folds of the drive, and the page none.
   */
  function effectOf(next: EngineConfig, patch: OverridesPatch = {}): Effect {
    const at = now();
    // A time sent as "now" by a clock a little ahead of this one is judged as of when it comes.
    const due = [patch.start, patch.finish, typeof patch.liveUntil === "number" ? patch.liveUntil + 1 : null];
    const then = Math.max(at, ...due.filter((t): t is number => typeof t === "number" && t - at <= RUN_MOVE_MS));
    const before = store.stats().bootFailed ? "the stored fixes could not be replayed" : runUnder(store.engineConfig(), at);
    const after = typeof before === "string" ? before : runUnder(next, then);
    if (typeof before === "string" || typeof after === "string") {
      const says = `What this does to the run on the public page could not be worked out: ${after}`;
      return { before: typeof before === "string" ? UNKNOWN_RUN : told(before), after: UNKNOWN_RUN, says, asks: true };
    }
    const open = (o: LiveOverrides, t: number): boolean => t >= windowOf(o).from && t <= windowOf(o).until;
    return effectOn(before, after, at, patch, open(store.overrides(), at) && !open(next.overrides, then));
  }

  /** The refusal of a change that needs a yes and has none. */
  function heldBack(effect: Effect | null, force: boolean): AdminReply | null {
    if (effect === null || !effect.asks || force) return null;
    const body: AdminGuard = { ok: false, guard: true, error: effect.says ?? "", before: effect.before, after: effect.after };
    return { status: 409, body };
  }

  /** What the reply to a forced change adds: the run it changed (so a finish that was taken back can be set again). */
  function forcedThrough(effect: Effect | null): Record<string, unknown> {
    return effect?.asks ? { before: effect.before, after: effect.after } : {};
  }

  /**
   * The reply to an operator change: what it did, and whether it reached the disk. `caution`s
   * are consequences of the change that the operator should hear of there and then.
   */
  function changeReply(change: Change, extra: Record<string, unknown>, ...caution: (string | null | undefined)[]): AdminReply {
    if (!change.ok) {
      // 404 for a device nobody has heard of, 409 for one in the wrong state for the action.
      const wrongState = change.error === "device is not approved" || change.error === "device is approved";
      const status = change.error === "unknown device" ? 404 : wrongState ? 409 : 503;
      return { status, body: { ok: false, error: change.error } };
    }
    const unsaved = change.saved ? undefined : "applied, but it could not be saved to disk and will not survive a restart";
    const cautions = [...caution, unsaved].filter((c) => typeof c === "string");
    const warning = cautions.length > 0 ? { warning: cautions.join("; ") } : {};
    return { status: 200, body: { ok: true, saved: change.saved, ...extra, ...warning } };
  }

  function deviceAction(action: DeviceAction, id: unknown, force: boolean): AdminReply {
    // Full ids only: the six-character display code is for matching by eye, not for granting access.
    if (!isDeviceId(id)) return { status: 400, body: { ok: false, error: "id must be a full device id" } };
    const phones = (cfg: EngineConfig): string => JSON.stringify([cfg.primary, cfg.approved]);
    const next = store.configAfter(action, id);
    const effect = next !== null && phones(next) !== phones(store.engineConfig()) ? effectOf(next) : null;
    // Every approved phone's Share switch hides the car (see paused), so approving a phone
    // whose switch is off takes the car off the public page there and then.
    const hidesCar = action === "approve" && store.devices().some((d) => d.id === id && !d.share);
    const off = 'this phone has "Share live" off, so the public page is paused until it is switched on again; unapprove it if it is not riding along';
    let asked = effect;
    // With a run on that page, or no telling whether there is one, it is asked first. (There is no
    // effect of a phone that is approved already, and a page that is paused already loses nothing.)
    if (hidesCar && !force && effect !== null && (effect.asks || isRun(effect.before)) && !paused(now())) {
      const says = effect.says === null ? `This takes the run off the public page: ${off}` : `${effect.says}; ${off}`;
      asked = { before: effect.before, after: { state: "paused", start: null, finish: null }, says, asks: true };
    }
    const refusal = heldBack(asked, force);
    if (refusal) return refusal;
    const change = action === "approve" ? store.approve(id) : action === "unapprove" ? store.unapprove(id) : store.setPrimary(id);
    if (change.ok) pushConfig();
    const device = store.devices().find((d) => d.id === id) ?? null;
    return changeReply(change, { device, ...forcedThrough(effect) }, effect?.says, hidesCar ? off : undefined);
  }

  /**
   * Take a device that is not approved off the list. Nothing of such a device is known to
   * the engine or shown to anyone, so there is no config to push and no feed to rebuild.
   */
  function forgetAction(id: unknown): AdminReply {
    if (!isDeviceId(id)) return { status: 400, body: { ok: false, error: "id must be a full device id" } };
    return changeReply(store.forget(id), { forgotten: id });
  }

  function setAction(body: Record<string, unknown>): AdminReply {
    const checked = validateSettings(body, now());
    const bad = (error: string): AdminReply => ({ status: 400, body: { ok: false, error } });
    if (!checked.ok) return bad(checked.error);
    const patch = checked.overrides;
    const depart = planSummary(plan).depart;
    for (const key of ["start", "finish", "liveFrom", "liveUntil"] as const) {
      const t = patch[key];
      if (typeof t !== "number" || Math.abs(t - depart) <= OPERATOR_RANGE_MS) continue;
      const year: Intl.DateTimeFormatOptions = { year: "numeric" };
      const sample = meta.sample ? " (this is the sample plan's departure: set TRACK_DEPART to your own)" : "";
      return bad(`${key} would be ${et(t, year)}, more than 30 days from the planned departure, ${et(depart, year)}${sample}; nothing was changed`);
    }
    if (patch.liveFrom !== undefined || patch.liveUntil !== undefined) {
      // The end that is not being set counts too: a window that ends before it opens shows no run.
      const window = windowOf({ ...store.overrides(), ...patch });
      if (window.from >= window.until) {
        return bad(`liveFrom must be before liveUntil: the public window would open ${et(window.from)} and close ${et(window.until)}`);
      }
    }
    return changeSettings(patch, checked.cfg, body.force === true);
  }

  /** Change settings, unless the guard holds the change back. `extra` goes into the reply. */
  function changeSettings(patch: OverridesPatch, cfg: Partial<Cadence>, force: boolean, extra: Record<string, unknown> = {}): AdminReply {
    const current = store.overrides();
    // As the store will have it: a speed switch handed back to the setting takes the setting's value.
    const next = patchedOverrides(current, patch, reveal.speed);
    const moves = RUN_SETTINGS.some((key) => (next[key] ?? null) !== (current[key] ?? null));
    // While a switch that went off after the finish is let pass (see paused), touching the start
    // or the finish ends that and pauses the page, unless it only locks what the page shows.
    const touches = patch.start !== undefined || patch.finish !== undefined || patch.noAutoFinishBefore !== undefined;
    const offAfter = touches && store.offAfterFinish().length > 0;
    const effect = moves || offAfter ? effectOf({ ...store.engineConfig(), overrides: next }, patch) : null;
    let sameFinish = false;
    if (offAfter && effect !== null) {
      const locks = patch.start !== null && patch.finish !== null && patch.noAutoFinishBefore === undefined;
      const { before, after } = effect;
      const same = before.state === "finished" && after.state === "finished" && before.start === after.start && before.finish === after.finish;
      sameFinish = locks && same;
      if (!sameFinish && isRun(before) && isRun(after)) {
        const pauses = 'pauses the public page, because "Share live" went off after the finish';
        effect.says = effect.says === null ? `This ${pauses}` : `${effect.says}, and it ${pauses}`;
        effect.asks = true;
      }
    }
    const refusal = heldBack(effect, force);
    if (refusal) return refusal;
    let change: Change = { ok: true, saved: true };
    if (Object.keys(patch).length > 0) change = store.setOverrides(patch, { sameFinish });
    // A new name is a new stretch at the wheel from this moment, for a phone that cannot say so
    // itself (see bridged). The same name again changes nothing.
    if (change.ok && patch.driver !== undefined && patch.driver !== current.driver) {
      driverSetAt = patch.driver === null ? null : { name: patch.driver, at: now() };
    }
    if (change.ok && Object.keys(cfg).length > 0) {
      const saved = change.saved;
      change = store.setCfg(cfg);
      if (change.ok) change = { ok: true, saved: saved && change.saved };
    }
    pushConfig();
    return changeReply(change, { ...extra, overrides: store.overrides(), cfg: store.cfg(), ...forcedThrough(effect) }, effect?.says);
  }

  /**
   * Force the start the server has worked out, as it has it at this moment (the status shows the
   * same): from then on no later press and no other phone moves it. The caller sends no time, so
   * it cannot be one from a status that is minutes old.
   */
  function lockStartAction(force: boolean): AdminReply {
    const forced = store.overrides().start;
    if (forced !== null) {
      return changeReply({ ok: true, saved: true }, { start: forced, overrides: store.overrides(), cfg: store.cfg() });
    }
    const start = diag(now()).start;
    if (start === null) return { status: 409, body: { ok: false, error: "there is no start on the public page to lock" } };
    return changeSettings({ start }, {}, force, { start });
  }

  /**
   * Why a reset may not go ahead without `force`, or null. It sets the log aside and empties the
   * public page, and no command brings either back, so it is refused while there is a run on
   * that page to lose, or no telling whether there is:
   *  - the public view has a run, in progress or finished (after the finish a reset would
   *    put the countdown back on a page frozen on the hotel);
   *  - the log could not be replayed, the engine is failing, or the list of phones was lost:
   *    then "no run" is only what could be read;
   *  - fixes are stored inside the public window (or at all, while it is open), and "no run" may
   *    be the doing of a phone or of a setting: the primary's Share switch is off (the engine
   *    keeps no public view then), no phone is approved, one whose fixes are in there is not,
   *    there is a run once nothing is hidden and start, finish and window are automatic, or a
   *    phone is on a drive that no start rule let onto the page.
   * Otherwise nothing public can be lost, and that is when a rehearsal log is archived, so no
   * force is asked for there.
   */
  function resetRefusal(at: number): string | null {
    const s = store.stats();
    const unsure = "so the server cannot tell whether a run is under way";
    if (s.bootFailed) return `the stored fixes could not be replayed, ${unsure} ("enable" tries again)`;
    const d = diag(at);
    if (d.start !== null) return d.finish === null ? "a run is in progress" : "a finished run is on record";
    if (engineFailing(at)) return `the numbers engine is failing (${engineError?.text}), ${unsure}`;
    if (s.stateLost && s.points > 0) return `the list of phones and the settings were lost at the last start, ${unsure}`;

    const o = store.overrides();
    const automatic: LiveOverrides = { ...o, start: null, finish: null, noAutoFinishBefore: null };
    const standard: LiveOverrides = { ...automatic, liveFrom: null, liveUntil: null };
    const views = o.liveFrom === null && o.liveUntil === null ? [standard] : [automatic, standard];
    const inside = views.map(windowOf).flatMap((w) => store.devicesWithFixes(w.from, w.until));
    const window = windowOf(o);
    const open = at >= window.from && at <= window.until;
    if (inside.length === 0 && !(open && s.points > 0)) return null;
    const cfg = store.engineConfig();
    // The primary as the engine picks it (normaliseConfig in liveEngine.ts).
    const primary = cfg.primary ?? cfg.approved[0] ?? null;
    if (primary === null) return `no phone is approved, ${unsure}`;
    // The switch itself, not sharingOff: that leaves out a switch-off "after the finish", and
    // with no finish on the page now that says nothing.
    if (store.devices().some((dev) => dev.id === primary && !dev.share)) return `the primary phone has "Share live" off, ${unsure}`;
    if (inside.some((id) => !cfg.approved.includes(id))) return `some of the stored fixes are from a phone that is not approved, ${unsure}`;
    for (const overrides of views) {
      const run = runUnder({ ...cfg, overrides }, at);
      if (typeof run === "string") return `the stored fixes could not be judged (${run}), ${unsure}`;
      if (isRun(run)) return `a run that started ${et(run.start)} is on record, though the public page does not show it`;
    }
    // No start by any of the rules, and a phone under way: a Start that came too late to count
    // looks like this, with the whole drive behind it. (One that has been stopped does not.)
    const drive = store.devices().some((dev) => dev.approved && dev.run?.active === true) ? diag(at, true).run : null;
    if (engineFailing(at)) return `the numbers engine is failing (${engineError?.text}), ${unsure}`;
    if (drive && Number.isFinite(drive.start)) return `a drive that started ${et(drive.start)} is under way, though the public page does not show it`;
    return null;
  }

  function resetAction(force: boolean): AdminReply {
    const refusal = force ? null : resetRefusal(now());
    if (refusal !== null) return { status: 409, body: { ok: false, error: `${refusal}; repeat with force to reset anyway` } };
    const result = store.reset({ force });
    if (!result.ok) return { status: 503, body: { ok: false, error: result.error } };
    resetEngines();
    pushConfig();
    return changeReply({ ok: true, saved: result.saved }, { archived: result.archived, points: result.points });
  }

  function enableAction(): AdminReply {
    // A boot that failed is retried first; switching on means nothing without a replay.
    if (store.stats().bootFailed) boot(true);
    // Read here: a save that fails next would put its own error in the replay's place.
    const { bootFailed, lastError } = store.stats();
    const change = store.setEnabled(true);
    dropMemos();
    if (bootFailed) {
      return { status: 503, body: { ok: false, enabled: false, error: `the tracker stays off: ${lastError ?? "the stored fixes could not be replayed"}` } };
    }
    return changeReply(change, { enabled: store.enabled() });
  }

  function previewAction(hours: unknown): AdminReply {
    const h = hours === undefined || hours === null ? PREVIEW_DEFAULT_H : hours;
    if (typeof h !== "number" || !Number.isFinite(h) || h <= 0 || h > PREVIEW_MAX_H) {
      return { status: 400, body: { ok: false, error: `hours must be more than 0 and at most ${PREVIEW_MAX_H}` } };
    }
    const expires = Math.round(now() + h * 3600_000);
    return { status: 200, body: { ok: true, token: mintPreviewToken(adminKey, store.previewEpoch(), expires), expires } };
  }

  /**
   * The stored log, for the operator to keep (liveExport.ts): with `list: true` which logs there
   * are, otherwise one of them as a file, unchanged (`file` names a log a reset set aside; without
   * it, the current one). Read only: nothing the store or the engines hold is asked or touched.
   */
  function exportAction(body: Record<string, unknown>, res: Res): void {
    if (body.list === true) {
      return sendJson(res, 200, {
        ok: true,
        now: now(),
        serverVersion: SERVER_VERSION,
        dir: store.dir,
        running: exporting,
        logs: listLogs(store.dir),
      });
    }
    if (exporting >= EXPORT_MAX) {
      res.setHeader("Retry-After", "10");
      return sendJson(res, 429, { ok: false, error: `${exporting} copies of the log are on their way already; try again when one has arrived` });
    }
    const opened = openLog(store.dir, body.file);
    if (!opened.ok) return sendJson(res, opened.status, { ok: false, error: opened.error });
    const { name, bytes } = opened.log;
    const t0 = performance.now();
    exporting++;
    sendLog(res, opened.log, (err) => {
      exporting--;
      const ms = Math.round(performance.now() - t0);
      // One line per copy (they are few): who took the log, and when, is in the server's log.
      if (err) console.warn(`[track] export of ${name} (${bytes} bytes) did not complete after ${ms} ms: ${errorText(err)}`);
      else console.log(`[track] export of ${name}: ${bytes} bytes in ${ms} ms`);
    });
  }

  function runAdmin(body: Record<string, unknown>): AdminReply {
    switch (body.action) {
      case "status":
        return { status: 200, body: statusBody(now()) };
      case "approve":
      case "unapprove":
      case "primary":
        return deviceAction(body.action, body.id, body.force === true);
      case "forget":
        return forgetAction(body.id);
      case "forgetPending": {
        const cleared = store.forgetPending();
        return changeReply({ ok: true, saved: cleared.saved }, { removed: cleared.removed });
      }
      case "hide":
      case "show": {
        const change = store.setOverrides({ hidden: body.action === "hide" });
        pushConfig();
        return changeReply(change, { hidden: store.overrides().hidden });
      }
      case "disable": {
        const change = store.setEnabled(false);
        dropMemos();
        return changeReply(change, { enabled: store.enabled() });
      }
      case "enable":
        return enableAction();
      case "reset":
        return resetAction(body.force === true);
      case "set":
        return setAction(body);
      case "lockStart":
        return lockStartAction(body.force === true);
      case "previewToken":
        return previewAction(body.hours);
      case "rotatePreview":
        return changeReply(store.rotatePreview(), { epoch: store.previewEpoch() });
      case "plan":
        // The plan in words, as the dry run (scripts/track-plan.mjs) tells it. For the operator only.
        return {
          status: 200,
          body: { ok: true, rev: plan.rev, file: meta.fileRev, sample: meta.sample, settings: loaded.settings, notes: loaded.notes, words: describePlan(loaded, reveal) },
        };
      default:
        return { status: 400, body: { ok: false, error: "unknown action" } };
    }
  }

  const admin: express.RequestHandler = (req, res) => {
    try {
      const body = isObject(req.body) ? req.body : {};
      // The one action that answers with a file instead of a JSON reply.
      if (body.action === "export") return exportAction(body, res);
      const out = runAdmin(body);
      sendJson(res, out.status, out.body);
    } catch (e) {
      fail(res, e);
    }
  };

  // ── errors raised inside this router (the body parser's, and anything a handler let slip) ──

  const onError: express.ErrorRequestHandler = (err, _req, res, _next) => {
    try {
      if (res.headersSent) return void res.end();
      const type = isObject(err) ? err.type : undefined;
      if (type === "entity.too.large") return sendJson(res, 413, { ok: false, error: "request body too large" });
      if (type === "entity.parse.failed" || err instanceof SyntaxError) {
        return sendJson(res, 400, { ok: false, error: "invalid JSON body" });
      }
      const status = isObject(err) ? err.status : undefined;
      if (typeof status === "number" && status >= 400 && status < 500) {
        return sendJson(res, status, { ok: false, error: "bad request" });
      }
      console.error(`[track] ${errorText(err)}`);
      sendJson(res, 500, { ok: false, error: "internal error" });
    } catch (e) {
      fail(res, e);
    }
  };

  const router = express.Router();
  router.post("/api/track/ingest", apiPrelude, ingestGate, parseJson, ingest);
  router.post("/api/track/admin", apiPrelude, adminGate, parseJson, admin);
  // The doors for the GPS apps. The last handler is each one's own error handler, so that a body
  // that cannot be read is answered by their rules, not by onError's 413 or 400.
  router.post(OWNTRACKS_PATH, apiPrelude, bridgeGate("owntracks"), bridgeBytes("owntracks"), bridged("owntracks"), bridgeUnread("owntracks"));
  router.post([TRACCAR_KEYED, TRACCAR_PATH], apiPrelude, bridgeGate("traccar"), bridgeBytes("traccar"), bridged("traccar"), bridgeUnread("traccar"));
  // After the POST routes, whose handlers always answer: this only ever sees other methods.
  router.all(["/api/track/ingest", "/api/track/admin", ...BRIDGE_PATHS], apiPrelude, postOnly);
  router.all(TRACCAR_BELOW, apiPrelude, notFound);
  router.use(site);
  router.use(onError);

  boot(false);

  /** One line for the startup banner. Never contains a key. */
  function banner(): string {
    const s = store.stats();
    const devices = store.devices();
    const ingestNote = uploadNote(uploads);
    // Traccar Client carries the key in its address, which takes letters, digits and . _ ~ - only.
    const bridgeNote =
      bridgeKey === ""
        ? `off (set TRACK_INGEST_KEY, ${INGEST_KEY_MIN}+ characters)`
        : bridgeUrlSafe
          ? "on"
          : "on (⚠ the upload key has characters that do not go into a web address: Traccar Client needs a key of letters and digits)";
    const adminNote = adminReady ? "on" : `off (set TRACK_ADMIN_KEY, ${OPERATOR_KEY_MIN}+ characters)`;
    const planNote = `plan ${plan.rev}${meta.sample ? " (SAMPLE PLAN: no departure is set)" : ""}`;
    const state = s.bootFailed ? `⚠ DISABLED, ${s.lastError}` : store.enabled() ? "on" : "switched off by the operator";
    // Which host, if any, serves the page at its root: a deployer reads here what TRACK_HOST did.
    const where = `/track/ on every host, and ${host !== "" ? `the root of https://${host}/` : "no host at its root (TRACK_HOST is not set)"}`;
    return (
      `${state} — ${where} · ingest: ${ingestNote} · admin: ${adminNote} · OwnTracks and Traccar Client: ${bridgeNote} · ` +
      `${devices.filter((d) => d.approved).length}/${devices.length} devices approved · ` +
      `${s.points} fixes replayed in ${s.replayMs ?? 0} ms · ${planNote}`
    );
  }

  return { router, banner };
}

/** What the startup banner says about uploads. Never a key. */
function uploadNote(uploads: Access["uploads"]): string {
  if (uploads.mode === "open") return "open to anyone (development mode: no key set)";
  if (uploads.mode === "closed") return "⚠ REFUSING uploads (set API_ACCESS_KEY or TRACK_INGEST_KEY)";
  if (uploads.appKey && uploads.ingestKey) return "app key or upload key required";
  return uploads.appKey ? "app key required" : "upload key required";
}

/**
 * With the tracker switched off (TRACK_ENABLED=false) or unable to start, uploads still
 * get an answer of their own: 503, which the phone reads as "keep the batch and try again
 * later". It is not left to the API's 404. The phone rule (liveTypes.ts) was amended
 * before the first release so that a 404 keeps the batch as well, but 503 says what is
 * meant and does not lean on that amendment: under the rule as first written the phone
 * would have deleted what it had queued, and the kill switch would have cost the very
 * fixes it was meant to hold back. Nothing is read, checked or stored here.
 * The doors for the GPS apps get the same answer: left to the API, they would meet its key
 * gate, and its 401 makes OwnTracks for iOS delete what it holds. They are held for every other
 * method and address as well, answered as when the tracker is not configured (405, and 404
 * below Traccar Client's door): such an address may hold the upload key, so none of it reaches
 * the API, and nothing here logs it.
 * Returns a note for the startup banner.
 */
function holdUploads(app: express.Express, error = "tracker off"): string {
  try {
    const headers = helmet();
    app.post(["/api/track/ingest", ...BRIDGE_PATHS], (req, res) => {
      try {
        harden(headers, req, res);
        sendJson(res, 503, { ok: false, error } satisfies IngestError);
      } catch (e) {
        fail(res, e);
      }
    });
    // After the POST route, which always answers: this sees every other method, and addresses
    // one part too deep. The ingest route's other methods stay the API's, as they always were.
    const prelude = apiPreludeOf(headers);
    app.all(BRIDGE_PATHS, prelude, postOnly);
    app.all(TRACCAR_BELOW, prelude, notFound);
    return "; uploads get 503, so the phones keep their queues";
  } catch (e) {
    console.error(`[track] could not hold uploads: ${errorText(e)}`);
    return "";
  }
}

/** What the page's address answers while the tracker is not configured: a page that says so. */
function notSetUpPage(): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><title>Not set up</title></head>' +
    '<body style="margin:2em;background:#000;color:#fff;font-family:sans-serif">' +
    "<p>This tracker is not set up yet. If you run it: its log says what is missing.</p></body></html>"
  );
}

/**
 * The tracker when a setting of its plan or of its page cannot be used: it fails closed, and
 * never shows another plan instead. The page and its data answer 503 and say so (with no feed
 * the page would say CONNECTING for ever). Uploads get 503 before their body is read, never
 * 400, so the phones keep their fixes and a pending hide. The operator, with the operator key,
 * gets every problem from every action; without it, what the gate answers anyway, as the
 * problems can name a path on the server. No store, no engine, no file of the page; everything
 * else goes on to the API untouched. Returns the line for the startup banner.
 */
function notConfigured(app: express.Express, env: NodeJS.ProcessEnv, problems: string[], opts: MountTrackOptions): string {
  const host = trackHostFrom(env);
  const operator = createOperatorGate(operatorKeyFrom(env), opts.now ?? Date.now);
  const siteHeaders = siteHelmet();
  const apiPrelude = apiPreludeOf(helmet());
  const first = problems[0] ?? "a setting cannot be used";

  const ingest: express.RequestHandler = (_req, res) => {
    try {
      sendJson(res, 503, { ok: false, error: "tracker not configured" } satisfies IngestError);
    } catch (e) {
      fail(res, e);
    }
  };
  const admin: express.RequestHandler = (_req, res) => {
    try {
      sendJson(res, 503, { ok: false, error: `not configured: ${first}`, problems });
    } catch (e) {
      fail(res, e);
    }
  };
  const site: express.RequestHandler = (req, res, next) => {
    const ours = trackerRequest(req, host);
    if (ours === null) return next();
    const { path, onTrackHost, underTrack } = ours;
    try {
      harden(siteHeaders, req, res);
      // The POST routes were matched before this; nothing else lives under /api/track.
      if (onTrackHost && (path === "/api/track" || path.startsWith("/api/track/"))) {
        return sendJson(res, 404, { ok: false, error: "not found" });
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        return sendText(res, 405, "Method not allowed");
      }
      const sitePath = underTrack ? path.slice("/track".length) || "/" : path;
      // An outage to the uptime check, which is told why in one word: the settings ("plan").
      if (sitePath === "/health") return sendJson(res, 503, { ok: false, problems: ["plan"] });
      res.setHeader("Retry-After", "60");
      if (DATA_PATHS.has(sitePath)) {
        res.setHeader("Access-Control-Allow-Origin", "*");
        return sendJson(res, 503, { ok: false, error: "not configured" });
      }
      send(res, 503, "text/html; charset=utf-8", notSetUpPage(), "no-store");
    } catch (e) {
      fail(res, e);
    }
  };

  const router = express.Router();
  router.post("/api/track/ingest", apiPrelude, ingest);
  router.post("/api/track/admin", apiPrelude, adminGateOf(operator), admin);
  // The doors for the GPS apps answer as the app's route does: 503 before the key or the body.
  router.post(BRIDGE_PATHS, apiPrelude, ingest);
  router.all(["/api/track/ingest", "/api/track/admin", ...BRIDGE_PATHS], apiPrelude, postOnly);
  router.all(TRACCAR_BELOW, apiPrelude, notFound);
  router.use(site);
  app.use(router);
  for (const problem of problems) console.error(`[track] NOT CONFIGURED: ${problem}`);
  const more = problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
  return `⚠ NOT CONFIGURED: ${first}${more}; the page says so, and uploads get 503, so the phones keep their queues`;
}

/**
 * Mount the tracker on the app and return a one-line status for the startup banner.
 * Never throws. Switched off, the page and the admin endpoint are not mounted and only uploads
 * get an answer (see holdUploads). With a plan setting or a page setting that cannot be used it
 * is not configured (see notConfigured). The plan comes from the settings (planFromEnv), or as
 * it is from `opts.plan`, the tests' door.
 */
export function mountTrack(app: express.Express, opts: MountTrackOptions = {}): string {
  const env = opts.env ?? process.env;
  if (String(env.TRACK_ENABLED ?? "").trim().toLowerCase() === "false") {
    return `off (TRACK_ENABLED=false)${holdUploads(app)}`;
  }
  try {
    const given = opts.plan;
    const loaded: PlanFromEnv =
      given !== undefined
        ? { ok: true, plan: given, fileRev: given.rev, sample: opts.sample === true, from: "file", settings: [], notes: [] }
        : planFromEnv(env);
    const revealed = revealFromEnv(env);
    if (!loaded.ok || !revealed.ok) {
      const problems = [...(loaded.ok ? [] : loaded.problems), ...(revealed.ok ? [] : revealed.problems)];
      return notConfigured(app, env, problems, opts);
    }
    const tracker = createTracker(env, opts, loaded, revealed.reveal);
    // Read before the router goes in, so a failure anywhere up to here mounts nothing.
    const line = tracker.banner();
    app.use(tracker.router);
    // A plan from the settings is told in words at the start, so the log says what runs.
    if (given === undefined) {
      for (const words of describePlan({ ...loaded, notes: [] }, revealed.reveal)) console.log(`[track] plan: ${words}`);
      for (const note of loaded.notes) console.log(`[track] note: ${note}`);
    }
    return line;
  } catch (e) {
    console.error(`[track] could not start: ${errorText(e)}`);
    return `⚠ not started (${errorText(e)}); /track is not being served${holdUploads(app)}`;
  }
}
