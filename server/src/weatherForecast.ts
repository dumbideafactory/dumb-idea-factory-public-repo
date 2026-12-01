/**
 * LIVE weather forecast for the trip window — the "is it shaping up better or worse
 * than the seasonal normal?" signal. Emits the SAME 0–1 adverse-weather measure as
 * the climatology baseline (weatherScore.weatherAdverseProb) so the two are directly
 * comparable for the vs-normal delta.
 *
 * WHAT IS CACHED. One entry per 0.5° route cell, holding that cell's whole forecast
 * window: the cell's local today plus the 14 days after it, which is as far as Visual
 * Crossing's models reach. The rows are the cell's LOCAL calendar days, and a pass-time is
 * matched to the row for the local day it falls on there (by the UTC offset Visual
 * Crossing reports for the cell) — an 8 pm pass reads that evening's day, not the next
 * one, which is what its UTC date would name across the US. Visual Crossing bills a location's forecast window as ONE
 * record however many of its days come back (a 15-day range returns queryCost 1, the same
 * as a single future day), so the window costs what one day used to — and one fetch per
 * cell then answers EVERY departure in the window.
 * Upstream traffic is therefore set by how many cells the saved routes cross, not by
 * how many departures are asked about: a 48-departure sweep costs what one does.
 *
 * FRESHNESS. A cell is re-fetched once its forecast is `refreshMs` old, and goes on
 * being served until `maxAgeMs`, so a departure that is still being asked about never
 * drops back to climatology while its refresh is in flight. Past `maxAgeMs` the cell is
 * no longer served and reads as "pending" again.
 *
 * BOUNDS. Per cell: one fetch per `refreshMs` (a failed fetch waits `retryMs`). Per
 * call: at most `perCall` fetches started, dealt out round-robin across the routes so
 * no route is served last. Overall: at most `hourlyCap` fetches per rolling hour and
 * `concurrency` in flight — halved, down to 1, each time the provider answers 429 (its
 * signal for too many requests at once); and after `breakerFailures` failures in a row
 * everything pauses for `breakerPauseMs` rather than hammering a provider that is down.
 *
 * Reads are synchronous (in-memory) so the recommendation hot path stays sync; the
 * async warmer (ensureForecast) is kicked by the monitor each tick and fire-and-forget
 * by the recommendation endpoint. Safe: never throws.
 */
import { RateGuard } from "./cache.js";
import {
  fetchVcForecast,
  vcConfigured,
  vcRemaining,
  ymd,
  type VcForecastResult,
} from "./providers/visualcrossing.js";
import { weatherAdverseProb } from "./weatherScore.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
// How far Visual Crossing's forecast models reach: the location's local today + 14 days.
// A date past that comes back as a "stats" (climatological) day, billed as an extra record.
const MODEL_WINDOW_DAYS = 15;

export interface ForecastSeg {
  key: string; // 0.5° cell key (routeStats.segKey)
  lat: number; // a point on the route inside the cell
  lon: number;
  atMs: number; // epoch the traveler passes it
}

export interface ForecastConfig {
  horizonDays: number; // a pass-time further out than this never gets a live forecast
  refreshMs: number; // re-fetch a cell once its forecast is this old
  maxAgeMs: number; // stop serving a cell's forecast once it is this old
  maxCells: number; // cache capacity, in cells
  perCall: number; // most fetches one ensure() call may start
  hourlyCap: number; // most fetches per rolling hour, all callers together
  concurrency: number; // most upstream requests in flight at once (halved on a 429)
  retryMs: number; // wait before a cell whose fetch failed is tried again
  breakerFailures: number; // this many failures in a row pause all fetching...
  breakerPauseMs: number; // ...for this long
}

export interface ForecastDeps {
  fetchForecast: (
    lat: number,
    lon: number,
    start: string,
    end: string
  ) => Promise<VcForecastResult>;
  configured: () => boolean;
  now: () => number;
}

function envNum(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

/** Defaults, each env-tunable. Sized for the saved routes (≤ 3, ~110–120 cells each;
 *  about 320 cells in all for three coast-to-coast routes): one call can warm every cell,
 *  the hourly cap leaves room for a cold start plus the 3-hourly refresh, and the cache
 *  holds ~3× the cells.
 *
 *  Concurrency starts at 2 because Visual Crossing limits requests in flight per account.
 *  With 4 at once and one diag probe also in flight, the warmer was answered "429 Maximum
 *  concurrency exceeded"; it halved itself to 2 and the remaining ~320 requests went
 *  through clean. Two also leaves room for the other weather requests that can be in
 *  flight (the climatology build, one at a time, and a probe). */
export function forecastConfigFromEnv(): ForecastConfig {
  const refreshMs = envNum("WEATHER_FORECAST_REFRESH_HOURS", 3, 0.05) * HOUR_MS;
  return {
    horizonDays: envNum("WEATHER_FORECAST_HORIZON_DAYS", 15, 1),
    refreshMs,
    maxAgeMs: Math.max(refreshMs, envNum("WEATHER_FORECAST_MAX_AGE_HOURS", 12, 0.05) * HOUR_MS),
    maxCells: Math.floor(envNum("WEATHER_FORECAST_CACHE_CELLS", 1000, 1)),
    perCall: Math.floor(envNum("WEATHER_FORECAST_PER_CALL", 400, 1)),
    hourlyCap: Math.floor(envNum("WEATHER_FORECAST_HOURLY_CAP", 600, 1)),
    concurrency: Math.floor(envNum("WEATHER_FORECAST_CONCURRENCY", 2, 1)),
    retryMs: 5 * 60_000,
    breakerFailures: 6,
    breakerPauseMs: 5 * 60_000,
  };
}

/** What the cache can say about one segment's pass-time. */
export type ForecastLookup =
  | { state: "ok"; prob: number; ageMs: number } // a live forecast, `ageMs` old
  | { state: "pending" } // inside the window, not fetched yet — the warmer will get it
  | { state: "failed" } // inside the window, the last fetch failed — retried after a wait
  | { state: "beyond" }; // no live forecast exists for that day — seasonal baseline only

const PENDING: ForecastLookup = { state: "pending" };
const FAILED: ForecastLookup = { state: "failed" };
const BEYOND: ForecastLookup = { state: "beyond" };

export type ForecastStatus =
  | "off" // no weather provider — the axis itself is off
  | "beyond-horizon" // nothing on this route falls inside the forecast window
  | "loading" // some segment-days are still being fetched — ask again shortly
  | "unavailable" // fetches are failing — scored on the seasonal baseline meanwhile
  | "ready"; // every segment-day that can have a forecast has one

/** Per route, per departure: how much of the weather score rests on a live forecast. A
 *  "segment-day" is one route cell on the day the traveler passes it. */
export interface ForecastCoverage {
  status: ForecastStatus;
  segmentDays: number; // segment-days scored
  withForecast: number; // scored with a live forecast
  withoutForecast: number; // scored without one (= pending + failed + beyondHorizon)
  pending: number; // forecast still being fetched
  failed: number; // last fetch failed; retried after a wait
  beyondHorizon: number; // outside the forecast window — never has one
  oldestAgeSec: number | null; // age of the oldest forecast used (null when none was)
}

export const FORECAST_OFF: ForecastCoverage = Object.freeze({
  status: "off",
  segmentDays: 0,
  withForecast: 0,
  withoutForecast: 0,
  pending: 0,
  failed: 0,
  beyondHorizon: 0,
  oldestAgeSec: null,
});

/** Reduce one route's lookups to its coverage block. Pure. */
export function summarizeForecast(lookups: ForecastLookup[]): ForecastCoverage {
  let withForecast = 0;
  let pending = 0;
  let failed = 0;
  let beyondHorizon = 0;
  let oldestMs = -1;
  for (const l of lookups) {
    if (l.state === "ok") {
      withForecast += 1;
      if (l.ageMs > oldestMs) oldestMs = l.ageMs;
    } else if (l.state === "pending") pending += 1;
    else if (l.state === "failed") failed += 1;
    else beyondHorizon += 1;
  }
  return {
    status:
      pending > 0
        ? "loading"
        : failed > 0
          ? "unavailable"
          : withForecast > 0
            ? "ready"
            : "beyond-horizon",
    segmentDays: lookups.length,
    withForecast,
    withoutForecast: pending + failed + beyondHorizon,
    pending,
    failed,
    beyondHorizon,
    oldestAgeSec: oldestMs < 0 ? null : Math.round(oldestMs / 1000),
  };
}

/** One answer for the whole response: the least-settled route decides. `pending` and
 *  `failed` are summed over the routes (a cell two routes share counts for both). Pure. */
export function rollUpForecast(
  perRoute: ForecastCoverage[],
  weatherOn: boolean
): { status: ForecastStatus; pending: number; failed: number } {
  if (!weatherOn) return { status: "off", pending: 0, failed: 0 };
  const has = (s: ForecastStatus) => perRoute.some((c) => c.status === s);
  return {
    status: has("loading")
      ? "loading"
      : has("unavailable")
        ? "unavailable"
        : has("ready")
          ? "ready"
          : "beyond-horizon",
    pending: perRoute.reduce((a, c) => a + c.pending, 0),
    failed: perRoute.reduce((a, c) => a + c.failed, 0),
  };
}

/** What one ensure() call did. `wanted` = distinct cells that needed a fetch when it
 *  started; the rest say what became of the ones this call took on. */
export interface ForecastWarmResult {
  wanted: number;
  started: number;
  fetched: number;
  failed: number;
  deferred: number; // held back by the hourly cap or an open breaker
}

interface Cell {
  fetchedAt: number;
  lat: number; // the point this cell is fetched at (kept, so refreshes ask the same place)
  lon: number;
  // The cell's UTC offset: what Visual Crossing reported with this forecast, else the
  // longitude approximation. Local day of an instant = UTC day of (instant + offsetMs).
  offsetMs: number;
  days: Map<string, number>; // LOCAL YYYY-MM-DD → adverse-weather probability
}

/** A longitude's UTC offset by the round(lon/15) approximation the rest of the route model
 *  uses (routeStats.localBucket, weatherClimatology.doyBinOf). Right to the hour for much of
 *  a route and an hour out for the rest (Columbus and Amarillo both come out an hour west),
 *  so it is only the fallback here — used for a cell's very first request, before Visual
 *  Crossing has told us the real offset. */
function approxOffsetMs(lon: number): number {
  return Math.round(lon / 15) * HOUR_MS;
}
function addDays(day: string, n: number): string {
  return ymd(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS);
}

/** Deal `lists` (one per route) out round-robin into `out` until `limit` is reached. A
 *  cell another route already took is skipped without spending the turn. */
function takeFairly(
  lists: ForecastSeg[][],
  out: ForecastSeg[],
  taken: Set<string>,
  limit: number
): void {
  const next = lists.map(() => 0);
  let progressed = true;
  while (out.length < limit && progressed) {
    progressed = false;
    for (let r = 0; r < lists.length && out.length < limit; r++) {
      const list = lists[r];
      while (next[r] < list.length && taken.has(list[next[r]].key)) next[r] += 1;
      if (next[r] >= list.length) continue;
      const seg = list[next[r]++];
      taken.add(seg.key);
      out.push(seg);
      progressed = true;
    }
  }
}

export function createForecastStore(cfg: ForecastConfig, deps: ForecastDeps) {
  // Insertion order == fetch order (a refreshed cell is re-inserted), so the first key is
  // always the least recently fetched.
  const cells = new Map<string, Cell>();
  const inflight = new Set<string>();
  const failedAt = new Map<string, number>();
  const cap = new RateGuard(cfg.hourlyCap, deps.now);
  const horizonMs = cfg.horizonDays * DAY_MS;
  const windowDays = Math.max(1, Math.min(MODEL_WINDOW_DAYS, Math.ceil(cfg.horizonDays) + 1));
  // Requests allowed in flight right now. Starts at cfg.concurrency and is halved (never
  // below 1) whenever the provider answers 429, so the warmer settles at whatever the
  // account tolerates without anyone having to retune it. It stays down until a restart.
  let limit = Math.max(1, cfg.concurrency);
  let active = 0;
  const waiters: (() => void)[] = [];
  let failuresInARow = 0;
  let pausedUntil = 0;
  const totals = {
    fetched: 0,
    failed: 0,
    deferred: 0,
    records: 0, // Σ queryCost as reported by Visual Crossing
    evicted: 0, // servable cells dropped to make room (0 = the cache is big enough)
    lastOkAt: null as number | null,
    lastFailAt: null as number | null,
    lastError: null as string | null,
  };

  /** True when a pass-time is near enough to have a usable forecast (now-12h .. +horizon). */
  function withinHorizon(atMs: number, now: number = deps.now()): boolean {
    return atMs >= now - 12 * HOUR_MS && atMs <= now + horizonMs;
  }

  /** Synchronous read of one segment's pass-time. */
  function lookup(segKey: string, atMs: number, now: number = deps.now()): ForecastLookup {
    if (!withinHorizon(atMs, now)) return BEYOND;
    const cell = cells.get(segKey);
    if (cell && now - cell.fetchedAt <= cfg.maxAgeMs) {
      // The row for the cell's LOCAL day at the pass-time (the rows are local days).
      const prob = cell.days.get(ymd(atMs + cell.offsetMs));
      // The cell's forecast is current but has no such day: Visual Crossing publishes no
      // live forecast for it (the far edge of the model window, or a day already gone).
      return prob == null ? BEYOND : { state: "ok", prob, ageMs: now - cell.fetchedAt };
    }
    if (now < pausedUntil) return FAILED;
    const f = failedAt.get(segKey);
    return f != null && now - f < cfg.retryMs ? FAILED : PENDING;
  }

  function put(key: string, cell: Cell, now: number): void {
    cells.delete(key);
    if (cells.size >= cfg.maxCells) {
      // Full: drop what is too old to serve anyway, and only then the least recently fetched.
      for (const [k, c] of cells) if (now - c.fetchedAt > cfg.maxAgeMs) cells.delete(k);
      while (cells.size >= cfg.maxCells) {
        const oldest = cells.keys().next().value;
        if (oldest === undefined) break;
        cells.delete(oldest);
        totals.evicted += 1;
      }
    }
    cells.set(key, cell);
  }

  // Counting semaphore. A released slot is handed straight to the next waiter (`active` is
  // not decremented in between), so the limit holds even as jobs finish and start. After
  // the limit has been lowered, slots above it are retired as they come back instead.
  function acquire(): Promise<void> {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => waiters.push(resolve));
  }
  function release(): void {
    if (active > limit) {
      active -= 1;
      return;
    }
    const next = waiters.shift();
    if (next) next();
    else active -= 1;
  }

  function noteFailure(key: string, note: string, out: ForecastWarmResult): void {
    const now = deps.now();
    failedAt.set(key, now);
    out.failed += 1;
    totals.failed += 1;
    totals.lastFailAt = now;
    totals.lastError = note;
    failuresInARow += 1;
    if (failuresInARow >= cfg.breakerFailures) {
      failuresInARow = 0;
      pausedUntil = now + cfg.breakerPauseMs;
      console.error(
        `[weather-forecast] ${cfg.breakerFailures} fetches failed in a row — pausing ` +
          `${Math.round(cfg.breakerPauseMs / 60_000)} min (last: ${note})`
      );
    }
  }

  async function run(seg: ForecastSeg, out: ForecastWarmResult): Promise<void> {
    await acquire();
    try {
      const now = deps.now();
      if (now < pausedUntil || !cap.tryConsume()) {
        out.deferred += 1;
        totals.deferred += 1;
        return;
      }
      const prev = cells.get(seg.key);
      const lat = prev?.lat ?? seg.lat;
      const lon = prev?.lon ?? seg.lon;
      // The window starts on the cell's local today (that is what keeps it to one record).
      const start = ymd(now + (prev?.offsetMs ?? approxOffsetMs(lon)));
      const res = await deps.fetchForecast(lat, lon, start, addDays(start, windowDays - 1));
      if (!res.ok) {
        if (res.status === 429 && limit > 1) {
          limit = Math.max(1, Math.floor(limit / 2));
          console.error(`[weather-forecast] provider answered 429 — now ${limit} request(s) at a time`);
        }
        return noteFailure(seg.key, res.note, out);
      }
      if (!res.days.length) return noteFailure(seg.key, "200 OK but no days", out);
      const days = new Map<string, number>();
      for (const d of res.days) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date)) continue;
        if (d.source === "stats") continue; // climatological stand-in, not a live forecast
        days.set(
          d.date,
          weatherAdverseProb({
            precipMm: d.precipMm,
            snowCm: d.snowCm,
            freezing: d.tempMinC != null ? d.tempMinC <= 0 : null,
            windKmh: d.windKmh,
            visKm: d.visKm,
          })
        );
      }
      const fetchedAt = deps.now();
      const offsetMs =
        res.tzOffsetHours != null ? res.tzOffsetHours * HOUR_MS : approxOffsetMs(lon);
      put(seg.key, { fetchedAt, lat, lon, offsetMs, days }, fetchedAt);
      failedAt.delete(seg.key);
      failuresInARow = 0;
      out.fetched += 1;
      totals.fetched += 1;
      totals.records += res.queryCost ?? 1;
      totals.lastOkAt = fetchedAt;
    } catch (e: any) {
      noteFailure(seg.key, `threw: ${String(e?.message ?? e).slice(0, 120)}`, out);
    } finally {
      inflight.delete(seg.key);
      release();
    }
  }

  /** Async warmer. `groups` is one list per route, each in travel order; the per-call
   *  budget is dealt out across them, cells with nothing to serve before cells that are
   *  only due a refresh. Resolves when every fetch it started has settled. Never throws. */
  async function ensure(groups: ForecastSeg[][]): Promise<ForecastWarmResult> {
    const out: ForecastWarmResult = { wanted: 0, started: 0, fetched: 0, failed: 0, deferred: 0 };
    if (!deps.configured()) return out;
    const now = deps.now();
    const missing: ForecastSeg[][] = [];
    const stale: ForecastSeg[][] = [];
    const wanted = new Set<string>();
    for (const group of groups) {
      const m: ForecastSeg[] = [];
      const s: ForecastSeg[] = [];
      for (const seg of group) {
        if (!withinHorizon(seg.atMs, now)) continue;
        const cell = cells.get(seg.key);
        const age = cell ? now - cell.fetchedAt : Infinity;
        if (age < cfg.refreshMs) continue; // fresh
        wanted.add(seg.key);
        if (inflight.has(seg.key)) continue; // an overlapping call is already fetching it
        const f = failedAt.get(seg.key);
        if (f != null && now - f < cfg.retryMs) continue; // waiting out a failure
        (age <= cfg.maxAgeMs ? s : m).push(seg);
      }
      missing.push(m);
      stale.push(s);
    }
    out.wanted = wanted.size;
    if (now < pausedUntil) return out; // breaker open: nothing is fetched until it closes

    const picked: ForecastSeg[] = [];
    const taken = new Set<string>();
    takeFairly(missing, picked, taken, cfg.perCall);
    takeFairly(stale, picked, taken, cfg.perCall);
    for (const seg of picked) inflight.add(seg.key);
    out.started = picked.length;
    await Promise.all(picked.map((seg) => run(seg, out)));

    // Forget failures that have served their wait, so the map cannot grow without bound.
    if (failedAt.size > cfg.maxCells) {
      const t = deps.now();
      for (const [k, at] of failedAt) if (t - at >= cfg.retryMs) failedAt.delete(k);
    }
    return out;
  }

  /** Operational snapshot for /api/monitor/diag. */
  function status() {
    const now = deps.now();
    let servable = 0;
    let fresh = 0;
    let oldestMs = 0;
    for (const c of cells.values()) {
      const age = now - c.fetchedAt;
      if (age > cfg.maxAgeMs) continue;
      servable += 1;
      if (age < cfg.refreshMs) fresh += 1;
      if (age > oldestMs) oldestMs = age;
    }
    return {
      cells: servable, // cells with a forecast young enough to serve
      fresh, // ...of which not yet due a refresh
      capacity: cfg.maxCells,
      oldestAgeSec: servable ? Math.round(oldestMs / 1000) : null,
      inFlight: inflight.size,
      perCall: cfg.perCall,
      concurrency: limit, // in force now; below concurrencyMax = a 429 lowered it
      concurrencyMax: cfg.concurrency,
      hourlyCap: cfg.hourlyCap,
      hourlyRemaining: cap.remaining,
      refreshAfterSec: Math.round(cfg.refreshMs / 1000),
      maxAgeSec: Math.round(cfg.maxAgeMs / 1000),
      paused: now < pausedUntil, // true = breaker open after repeated failures
      resumesInSec: now < pausedUntil ? Math.ceil((pausedUntil - now) / 1000) : 0,
      sinceBoot: { ...totals },
    };
  }

  return { withinHorizon, lookup, ensure, status };
}

// ── The live store: Visual Crossing, the wall clock, env-tuned limits ──────────
const liveConfig = forecastConfigFromEnv();
const live = createForecastStore(liveConfig, {
  fetchForecast: fetchVcForecast,
  configured: vcConfigured,
  now: Date.now,
});

export function weatherConfigured(): boolean {
  // On when a key is present, unless explicitly killed via WEATHER_ENABLED=false.
  return (
    vcConfigured() &&
    String(process.env.WEATHER_ENABLED ?? "true").toLowerCase() !== "false"
  );
}
/** Calls left this hour on the HISTORY throttle (climatology builds). The forecast's own
 *  cap is reported by forecastStatus().hourlyRemaining. */
export function weatherRemaining(): number {
  return vcRemaining();
}
export function forecastHorizonDays(): number {
  return liveConfig.horizonDays;
}

/** True when a pass-time is near enough to have a usable forecast (now-12h .. +horizon). */
export function withinHorizon(atMs: number, now: number = Date.now()): boolean {
  return live.withinHorizon(atMs, now);
}

/** Synchronous read: what the cache holds for a segment's pass-time. Pass one `now` for a
 *  batch of lookups that must agree with each other. */
export function lookupForecast(segKey: string, atMs: number, now?: number): ForecastLookup {
  return live.lookup(segKey, atMs, now);
}

/** Async warmer: one list of segments per route (see createForecastStore.ensure). */
export function ensureForecast(groups: ForecastSeg[][]): Promise<ForecastWarmResult> {
  return live.ensure(groups);
}

/** Cache + budget + failure snapshot of the live store, for /api/monitor/diag. */
export function forecastStatus() {
  return live.status();
}
