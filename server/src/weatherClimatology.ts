/**
 * Per-segment WEATHER CLIMATOLOGY baseline — "what's normal here at this time of
 * year." Keyed by the SAME 0.5° grid as routeStats (segKey) and bucketed into 24
 * half-month day-of-year bins, so a trip's per-segment arrival time
 * (routeEta.arrivalBuckets → atMs) maps straight to the relevant baseline.
 *
 * Built lazily, one bin at a time, from N years of Visual Crossing daily history
 * (WEATHER_CLIMO_YEARS, default 5) reduced to a 0–1 adverse-weather probability +
 * the components needed to explain it. Climatology drifts on a decadal scale, so a
 * bin is cached ~indefinitely (refreshed if stale or thin). Persisted to DATA_DIR;
 * mirrors the routeStats/routeTrends store pattern (atomic throttled flush, central
 * exit). Reads are synchronous (in-memory) so the recommendation hot path stays
 * sync — an async warmer (ensureClimatology) fills the cache from the monitor + a
 * fire-and-forget trigger on the endpoint, exactly like the monitor's sampling.
 */
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { SingleFlight } from "./cache.js";
import { fetchVcDays, vcConfigured, ymd, type VcDay } from "./providers/visualcrossing.js";
import { reduceDays, type WeatherSample } from "./weatherScore.js";

export const N_DOY_BINS = 24; // 12 months × 2 half-months
const CLIMO_YEARS = Math.max(1, Number(process.env.WEATHER_CLIMO_YEARS ?? 5));
const FLUSH_MS = 60_000;
const STALE_MS = 300 * 864e5; // refresh a bin if older than ~10 months
// Cap fetches per warm call so the first build spreads over several monitor ticks
// instead of a single burst against the metered API.
const MAX_BUILD_PER_CALL = Number(process.env.WEATHER_BUILD_PER_CALL ?? 8);

const DATA_DIR = process.env.DATA_DIR || join(process.cwd(), ".data");
const FILE = join(DATA_DIR, "weather-climatology.json");

export interface ClimoBin {
  adverseProb: number; // 0–1 baseline (mean over the historical days)
  pPrecip: number;
  pSnow: number;
  meanWindKmh: number;
  lowVisFrac: number;
  years: number; // distinct historical years contributing
  days: number; // total daily samples reduced
  builtAt: number;
}
interface ClimoCell {
  key: string;
  lat: number;
  lon: number;
  bins: (ClimoBin | null)[]; // length N_DOY_BINS
}

const cells = new Map<string, ClimoCell>();
const inflight = new SingleFlight<void>();
let dirty = false;

/** Half-month day-of-year bin (0..23) for a UTC instant at a longitude. Uses the
 *  SAME round(lon/15) local-time approximation as routeStats.localBucket so the
 *  arrival time, time-of-day bucket, and climatology all agree. Pure. */
export function doyBinOf(atMs: number, lon: number): number {
  const offsetMs = Math.round(lon / 15) * 3_600_000;
  const d = new Date(atMs + offsetMs);
  const month = d.getUTCMonth(); // 0..11
  const dom = d.getUTCDate(); // 1..31
  return month * 2 + (dom <= 15 ? 0 : 1);
}

function emptyCell(key: string, lat: number, lon: number): ClimoCell {
  return { key, lat, lon, bins: new Array(N_DOY_BINS).fill(null) };
}

export function getClimoBin(key: string, binIdx: number): ClimoBin | null {
  return cells.get(key)?.bins[binIdx] ?? null;
}

export function climatologySummary(): {
  cells: number;
  bins: number;
  file: string;
} {
  let bins = 0;
  for (const c of cells.values()) for (const b of c.bins) if (b) bins += 1;
  return { cells: cells.size, bins, file: FILE };
}

// --- load on boot ---
try {
  mkdirSync(DATA_DIR, { recursive: true });
  if (existsSync(FILE)) {
    const raw = JSON.parse(readFileSync(FILE, "utf8")) as { cells?: ClimoCell[] };
    for (const c of raw.cells ?? []) {
      if (c?.key && Array.isArray(c.bins) && c.bins.length === N_DOY_BINS) {
        cells.set(c.key, c);
      }
    }
    console.log(`[weather-climo] loaded ${cells.size} cells from ${FILE}`);
  }
} catch (e: any) {
  console.warn(`[weather-climo] could not load: ${e?.message ?? e}`);
}

function needsBuild(bin: ClimoBin | null, now: number): boolean {
  if (!bin) return true;
  if (bin.years < CLIMO_YEARS) return true;
  return now - bin.builtAt > STALE_MS;
}

// Date window [start,end] (YYYY-MM-DD) for a year + half-month bin.
function binWindow(year: number, binIdx: number): { start: string; end: string } {
  const month = Math.floor(binIdx / 2); // 0..11
  const half = binIdx % 2;
  const startDom = half ? 16 : 1;
  const lastDom = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const endDom = half ? lastDom : 15;
  const mm = String(month + 1).padStart(2, "0");
  return {
    start: `${year}-${mm}-${String(startDom).padStart(2, "0")}`,
    end: `${year}-${mm}-${String(endDom).padStart(2, "0")}`,
  };
}

function toSample(d: VcDay): WeatherSample {
  return {
    precipMm: d.precipMm,
    snowCm: d.snowCm,
    freezing: d.tempMinC != null ? d.tempMinC <= 0 : null,
    windKmh: d.windKmh,
    visKm: d.visKm,
  };
}

/** Build one (segment, bin) from N years of history. Coalesced per key:bin. */
async function buildBin(
  key: string,
  lat: number,
  lon: number,
  binIdx: number
): Promise<void> {
  await inflight.run(`${key}:${binIdx}`, async () => {
    const nowYear = new Date().getUTCFullYear();
    const days: WeatherSample[] = [];
    let years = 0;
    for (let i = 1; i <= CLIMO_YEARS; i++) {
      const { start, end } = binWindow(nowYear - i, binIdx);
      const got = await fetchVcDays(lat, lon, start, end);
      if (got.length) {
        years += 1;
        for (const d of got) days.push(toSample(d));
      }
    }
    if (!days.length) return; // upstream unavailable → leave null, retry later
    const r = reduceDays(days);
    const cell = cells.get(key) ?? emptyCell(key, lat, lon);
    cell.bins[binIdx] = { ...r, years, builtAt: Date.now() };
    cells.set(key, cell);
    dirty = true;
  });
}

/** Ensure the climatology bin each segment needs (for its arrival time) is built.
 *  Async warmer — fire-and-forget from the endpoint, awaited from the monitor.
 *  Bounded per call so the first build spreads over time. Safe (never throws). */
export async function ensureClimatology(
  segs: { key: string; lat: number; lon: number; atMs: number }[]
): Promise<void> {
  if (!vcConfigured()) return;
  const now = Date.now();
  // Dedupe to the distinct (segment, bin) targets that still need a build.
  const todo = new Map<string, { lat: number; lon: number; bin: number }>();
  for (const s of segs) {
    const bin = doyBinOf(s.atMs, s.lon);
    const id = `${s.key}:${bin}`;
    if (todo.has(id)) continue;
    if (needsBuild(getClimoBin(s.key, bin), now)) {
      todo.set(id, { lat: s.lat, lon: s.lon, bin });
    }
  }
  let built = 0;
  for (const [id, t] of todo) {
    if (built >= MAX_BUILD_PER_CALL) break;
    const key = id.slice(0, id.lastIndexOf(":"));
    try {
      await buildBin(key, t.lat, t.lon, t.bin);
    } catch (e: any) {
      console.error(`[weather-climo] build ${id} failed: ${e?.message ?? e}`);
    }
    built += 1;
  }
}

// Per-call bound for the all-season backfill (separate from the on-demand MAX_BUILD_PER_CALL
// so the current-season warm always gets first dibs on the rate budget each tick).
const BACKFILL_PER_CALL = Number(process.env.WEATHER_BACKFILL_PER_CALL ?? 8);

/** Proactively build EVERY day-of-year bin (all 24 half-months) for the given cells, not
 *  just the season the traveler is passing now — so the app's departure-date picker can
 *  shift the seasonal baseline for ANY month instead of falling back to the flat prior.
 *  Bounded per call; only builds bins that still needsBuild, so it idles cheaply once the
 *  full climatology is warm. Called by the monitor AFTER the current-season warm +
 *  forecast, so those keep priority on the upstream budget. Safe (never throws). */
export async function ensureAllSeasons(
  cells: { key: string; lat: number; lon: number }[]
): Promise<void> {
  if (!vcConfigured()) return;
  const now = Date.now();
  let built = 0;
  for (const c of cells) {
    for (let bin = 0; bin < N_DOY_BINS; bin++) {
      if (built >= BACKFILL_PER_CALL) return;
      if (!needsBuild(getClimoBin(c.key, bin), now)) continue;
      try {
        await buildBin(c.key, c.lat, c.lon, bin);
      } catch (e: any) {
        console.error(`[weather-climo] backfill ${c.key}:${bin} failed: ${e?.message ?? e}`);
      }
      built += 1;
    }
  }
}

// --- persistence (atomic, throttled); exit coordinated centrally in index.ts ---
function flushNow(): void {
  if (!dirty) return;
  try {
    const tmp = FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify({ cells: [...cells.values()] }));
    renameSync(tmp, FILE);
    dirty = false;
  } catch (e: any) {
    console.warn(`[weather-climo] flush failed: ${e?.message ?? e}`);
  }
}
const timer = setInterval(flushNow, FLUSH_MS);
timer.unref?.();
process.on("SIGTERM", flushNow);
process.on("SIGINT", flushNow);
