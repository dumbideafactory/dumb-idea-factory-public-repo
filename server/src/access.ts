/**
 * Who may use the server: the rules that the API (index.ts) and the live tracker
 * (liveHttp.ts) both apply, kept in one module so that the two cannot drift apart.
 *
 *   - A key that is set is always required.
 *   - With no key, a server answers only in development mode (NODE_ENV development or test).
 *     Anywhere else it answers 503 until a key is set: a server that someone forgot to give
 *     a key must not hand the paid look-ups, or the live map, to anyone who finds it.
 *   - API_ACCESS_KEY, the app's key, opens the API and uploads. It ships inside the app, so
 *     anyone who has the app can read it out.
 *   - TRACK_INGEST_KEY opens uploads and nothing else.
 *   - TRACK_ADMIN_KEY, the operator key, opens the operator's routes and nothing else.
 *
 * Only named variables are read, never the environment as a whole: a test hands in an
 * environment one of whose variables cannot be read.
 *
 * Every key is trimmed. Node takes the spaces off both ends of a header's value, and no header
 * can hold a line break, so a key set with one there could never be matched. The start-up log
 * says when a key had to be trimmed (accessFrom).
 */
import { parseWhole, safeEqual } from "./validate.js";

/** An operator key shorter than this counts as not set. */
export const OPERATOR_KEY_MIN = 32;
/** An upload key shorter than this is ignored. */
export const INGEST_KEY_MIN = 32;
/** This many wrong operator keys within OPERATOR_WINDOW_MS lock wrong keys out for OPERATOR_LOCK_MS. */
const OPERATOR_MAX_FAILS = 10;
const OPERATOR_WINDOW_MS = 60_000;
const OPERATOR_LOCK_MS = 60_000;
/** The most proxies TRUST_PROXY may name. */
const TRUST_PROXY_MAX = 10;

/** True only when NODE_ENV, trimmed, is exactly "development" or "test". */
export function devMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = String(env.NODE_ENV ?? "").trim();
  return mode === "development" || mode === "test";
}

/** "key": a key is set and required. "open": no key, development mode. "closed": no key, any other server. */
export type GateMode = "key" | "open" | "closed";

export interface Access {
  /** Development mode (devMode). */
  dev: boolean;
  api: { mode: GateMode; allows(offered: string): boolean };
  /** `appKey` and `ingestKey` say which keys are set (ingestKey: a usable one). Never a key. */
  uploads: { mode: GateMode; appKey: boolean; ingestKey: boolean; allows(offered: string): boolean };
  /** Sentences for the start-up log. Never a key, never the length of one. */
  warnings: string[];
}

/** TRACK_ADMIN_KEY, trimmed. Whether it is long enough is the operator gate's business. */
export function operatorKeyFrom(env: NodeJS.ProcessEnv = process.env): string {
  return (env.TRACK_ADMIN_KEY ?? "").trim();
}

/**
 * TRACK_INGEST_KEY when it can be used (trimmed, INGEST_KEY_MIN characters or more, not the
 * operator key), else "". Every route that takes uploads reads the key through here.
 */
export function ingestKeyFrom(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.TRACK_INGEST_KEY ?? "").trim();
  return raw.length >= INGEST_KEY_MIN && raw !== operatorKeyFrom(env) ? raw : "";
}

/** API_ACCESS_KEY, trimmed (see above). */
function appKeyFrom(env: NodeJS.ProcessEnv): string {
  return (env.API_ACCESS_KEY ?? "").trim();
}

/** The variables that hold a key. */
const KEY_NAMES = ["API_ACCESS_KEY", "TRACK_INGEST_KEY", "TRACK_ADMIN_KEY"] as const;

export function accessFrom(env: NodeJS.ProcessEnv = process.env): Access {
  const app = appKeyFrom(env);
  const operator = operatorKeyFrom(env);
  const raw = (env.TRACK_INGEST_KEY ?? "").trim();
  const ingest = ingestKeyFrom(env);
  const dev = devMode(env);
  const mode = (set: boolean): GateMode => (set ? "key" : dev ? "open" : "closed");
  const apiMode = mode(app !== "");
  const uploadMode = mode(app !== "" || ingest !== "");

  // Each compare is made only against a key that is set: safeEqual("", "") is true.
  const api = {
    mode: apiMode,
    allows(offered: string): boolean {
      if (apiMode !== "key") return apiMode === "open";
      return safeEqual(offered, app);
    },
  };
  const uploads = {
    mode: uploadMode,
    appKey: app !== "",
    ingestKey: ingest !== "",
    allows(offered: string): boolean {
      if (uploadMode !== "key") return uploadMode === "open";
      // Both compares run every time, so how long the answer takes does not tell which key matched.
      const byApp = app !== "" ? safeEqual(offered, app) : false;
      const byIngest = ingest !== "" ? safeEqual(offered, ingest) : false;
      return byApp || byIngest;
    },
  };

  const warnings: string[] = [];
  if (env.REQUIRE_API_KEY !== undefined) {
    warnings.push("REQUIRE_API_KEY is no longer used and can be removed: a key that is set is always required.");
  }
  // A key that is only spaces is not set at all: there is nothing to say of it here.
  for (const name of KEY_NAMES) {
    const set = env[name] ?? "";
    if (set.trim() !== "" && set.trim() !== set) {
      warnings.push(`${name} starts or ends with a space or a line break. No request can carry those, so they were removed.`);
    }
  }
  if (raw !== "" && raw.length < INGEST_KEY_MIN) {
    warnings.push(`TRACK_INGEST_KEY is shorter than ${INGEST_KEY_MIN} characters and is ignored.`);
  } else if (raw !== "" && raw === operator) {
    warnings.push("TRACK_INGEST_KEY is the same as TRACK_ADMIN_KEY and is ignored: a phone must never hold the operator key.");
  }
  if (ingest !== "" && ingest === app) {
    warnings.push("TRACK_INGEST_KEY is the same as API_ACCESS_KEY, so it opens the paid look-ups too. Use a different value.");
  }
  // Only a warning: switching anything off here could lock an operator out on upgrade.
  if (app !== "" && app === operator) {
    warnings.push("API_ACCESS_KEY is the same as TRACK_ADMIN_KEY. The app's key can be read out of the app, so use a different operator key.");
  }
  return { dev, api, uploads, warnings };
}

export type OperatorVerdict =
  | { ok: true }
  | { ok: false; status: 404 | 401 }
  | { ok: false; status: 429; retryAfterS: number };

export interface OperatorGate {
  /** The key is long enough to count. While it is not, every route behind the gate answers 404. */
  ready: boolean;
  check(offered: string): OperatorVerdict;
  /**
   * Whether check() would let this key in, asked ahead of it: nothing is counted toward the
   * lock, and the clock is not read. (The key check() lets in is never locked out.)
   */
  allows(offered: string): boolean;
}

/**
 * The operator-key check. 404 without a key of real length. The right key always gets in. A
 * wrong key gets 401, and after ten wrong ones within a minute every wrong key gets 429 for a
 * minute.
 *
 * The lock answers wrong keys only. Behind a hosting platform's proxy many callers can share
 * one address, so it cannot be put on one caller, and a lock on the route as a whole would
 * let anyone who has read the operator page's script keep the operator out with ten junk
 * requests a minute. A key of 32+ random characters is not guessed at any request rate, so
 * nothing is given up. Each gate holds its own lock.
 */
export function createOperatorGate(key: string, now: () => number = Date.now): OperatorGate {
  const ready = key.length >= OPERATOR_KEY_MIN;
  const lock = { fails: [] as number[], until: 0 };
  return {
    ready,
    check(offered: string): OperatorVerdict {
      if (!ready) return { ok: false, status: 404 };
      // Before the lock: the right key always gets in.
      if (safeEqual(offered, key)) return { ok: true };
      const at = now();
      if (at < lock.until) return { ok: false, status: 429, retryAfterS: Math.ceil((lock.until - at) / 1000) };
      // Only a guess counts toward the lock; a request that offers no key is not one.
      if (offered !== "") {
        lock.fails = lock.fails.filter((t) => at - t < OPERATOR_WINDOW_MS);
        lock.fails.push(at);
        if (lock.fails.length >= OPERATOR_MAX_FAILS) {
          lock.until = at + OPERATOR_LOCK_MS;
          lock.fails = [];
        }
      }
      return { ok: false, status: 401 };
    },
    allows(offered: string): boolean {
      return ready && safeEqual(offered, key);
    },
  };
}

export interface TrustProxy {
  /** How many proxies stand in front of the server; 0 means none. */
  hops: number;
  /** For the start-up log when the setting could not be read. It never repeats the value. */
  warning: string | null;
}

/**
 * TRUST_PROXY: a whole number from 0 to 10, or "false" (the same as 0). Not set or empty
 * means 1. Anything else falls back to 1 with a warning: a slip in a setting must not keep
 * the server from starting, and 1 is what the server always used. "true" is never taken: it
 * would believe the first address in X-Forwarded-For, which the caller writes.
 */
export function trustProxyFrom(env: NodeJS.ProcessEnv = process.env): TrustProxy {
  const raw = (env.TRUST_PROXY ?? "").trim();
  if (raw === "") return { hops: 1, warning: null };
  if (raw.toLowerCase() === "false") return { hops: 0, warning: null };
  const hops = parseWhole(raw, 0, TRUST_PROXY_MAX);
  if (hops !== null) return { hops, warning: null };
  return { hops: 1, warning: `TRUST_PROXY is not a whole number from 0 to ${TRUST_PROXY_MAX} or the word "false", so 1 is used.` };
}
