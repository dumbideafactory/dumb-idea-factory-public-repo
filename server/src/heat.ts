/**
 * Historical "patrol-risk" heat store.
 *
 * Passively accumulates a coarse grid of WHERE notable aircraft (military / police /
 * government / interesting) are observed, so the app can draw a density overlay and a
 * current-area risk readout. We store AGGREGATES only (per-cell counts) — never raw
 * tracks — so the file stays tiny. Persisted to DATA_DIR (a Render persistent disk in
 * production, ./.data locally) with atomic writes, so it survives restarts/deploys.
 *
 * No external DB / native module: the data is small enough that an in-memory Map +
 * throttled JSON flush is simpler and more robust than SQLite here.
 */
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";

const CELL_DEG = 0.05; // ~5.5 km grid cells (matches the app's viewport snap)
const MAX_CELLS = 20_000; // hard cap; prune least-recently-seen beyond this
const PRUNE_MS = 120 * 864e5; // drop cells unseen for ~120 days
const FLUSH_MS = 60_000; // throttle disk writes to at most once a minute
// Weight a detected orbiting/patrolling police flight adds to a cell's police presence
// (vs a transient overflight's +1). Applied at query time; tunable via env.
const W_PATROL = Number(process.env.ROUTE_PATROL_WEIGHT ?? 3);

// --- Waze report rate model -----------------------------------------------------
// The visible "patrol heat" layer is driven by a RECENT-ROLLING rate of Waze police
// reports per cell, so "red" means police are reported there very often, and a spot that
// goes quiet cools back to green. We store a single exponentially-decayed counter per cell
// (wazeRate) + the time it was last updated (wazeRateAt); decaying to "now" at query
// time yields an "effective recent sightings" value we convert to a per-day rate.
const HEAT_WAZE_HALFLIFE_DAYS = Number(process.env.HEAT_WAZE_HALFLIFE_DAYS ?? 30);
const HEAT_WAZE_HALFLIFE_MS = HEAT_WAZE_HALFLIFE_DAYS * 864e5;
// One physical Waze report (stable id) shouldn't re-count every poll while it stands —
// only count the same id again after this cooldown, so the rate reflects DISTINCT events.
const HEAT_WAZE_DEDUP_MS = Number(process.env.HEAT_WAZE_DEDUP_MIN ?? 30) * 60_000;
// Absolute per-day thresholds that bucket a cell's rate into the current-area risk
// readout (the very-frequent-reports voice alert). Mirror the app's config defaults
// (config.ts).
const HEAT_RATE_RED_PER_DAY = Number(process.env.HEAT_RATE_RED_PER_DAY ?? 5);
const HEAT_RATE_YELLOW_PER_DAY = Number(process.env.HEAT_RATE_YELLOW_PER_DAY ?? 1);

// On Render set DATA_DIR to the mounted persistent disk (e.g. /var/data). Locally it
// falls back to ./.data (gitignored).
const DATA_DIR = process.env.DATA_DIR || join(process.cwd(), ".data");
const FILE = join(DATA_DIR, "aircraft-heat.json");

export type HeatClass = "military" | "police" | "government" | "interesting";

interface Cell {
  lat: number; // cell-center latitude
  lon: number; // cell-center longitude
  total: number;
  military: number;
  police: number;
  government: number;
  interesting: number;
  policeIncident: number; // Waze ground police reports recorded in this cell (lifetime)
  patrol: number; // count of orbiting/patrolling police-flight detections here
  wazeRate: number; // exponentially-decayed recent Waze-sighting score (see HALFLIFE)
  wazeRateAt: number; // epoch ms wazeRate was last updated (for decay-to-now)
  lastSeen: number; // epoch ms
}

// Minimal shape we need from a normalized Aircraft (kept local to avoid coupling).
type AircraftLite = {
  lat: number;
  lon: number;
  onGround: boolean;
  classes: string[];
};

const cells = new Map<string, Cell>();
let dirty = false;

function keyOf(lat: number, lon: number): string {
  return `${Math.floor(lat / CELL_DEG)}:${Math.floor(lon / CELL_DEG)}`;
}
function centerOf(lat: number, lon: number): { lat: number; lon: number } {
  const cy = Math.floor(lat / CELL_DEG);
  const cx = Math.floor(lon / CELL_DEG);
  return { lat: (cy + 0.5) * CELL_DEG, lon: (cx + 0.5) * CELL_DEG };
}

// Get-or-create the cell for a point (shared by the record* writers).
function cellAt(lat: number, lon: number, now: number): Cell {
  const k = keyOf(lat, lon);
  let c = cells.get(k);
  if (!c) {
    const ctr = centerOf(lat, lon);
    c = {
      lat: ctr.lat,
      lon: ctr.lon,
      total: 0,
      military: 0,
      police: 0,
      government: 0,
      interesting: 0,
      policeIncident: 0,
      patrol: 0,
      wazeRate: 0,
      wazeRateAt: now,
      lastSeen: now,
    };
    cells.set(k, c);
  }
  return c;
}

// --- load on boot ---
try {
  mkdirSync(DATA_DIR, { recursive: true });
  if (existsSync(FILE)) {
    const raw = JSON.parse(readFileSync(FILE, "utf8")) as { cells?: Cell[] };
    for (const c of raw.cells ?? []) {
      if (typeof c?.lat === "number" && typeof c?.lon === "number") {
        c.policeIncident ??= 0; // additive fields → default for pre-existing files
        c.patrol ??= 0;
        c.wazeRate ??= 0;
        c.wazeRateAt ??= c.lastSeen;
        cells.set(keyOf(c.lat, c.lon), c);
      }
    }
    console.log(`[heat] loaded ${cells.size} cells from ${FILE}`);
  } else {
    console.log(`[heat] no store yet at ${FILE} (created on first flush)`);
  }
} catch (e: any) {
  console.warn(`[heat] could not load store: ${e?.message ?? e}`);
}

/** Tally a fresh batch of live aircraft into the grid. Call ONLY on non-cached
 *  upstream fetches so the poll/cache cadence doesn't double-count. */
export function recordAircraft(list: AircraftLite[]): void {
  const now = Date.now();
  let touched = false;
  for (const a of list) {
    if (a.onGround) continue;
    if (!a.classes || a.classes.length === 0) continue; // only notable traffic
    if (!Number.isFinite(a.lat) || !Number.isFinite(a.lon)) continue;
    const c = cellAt(a.lat, a.lon, now);
    c.total += 1;
    for (const cls of a.classes) {
      if (cls === "military") c.military += 1;
      else if (cls === "police") c.police += 1;
      else if (cls === "government") c.government += 1;
      else if (cls === "interesting") c.interesting += 1;
    }
    c.lastSeen = now;
    touched = true;
  }
  if (touched) dirty = true;
}

// id (or rounded coord) → epoch ms it was last counted, so a standing Waze report isn't
// re-tallied on every poll. In-memory only: a restart may recount one report once.
const wazeDedup = new Map<string, number>();

// Effective recent Waze-sighting score for a cell, decayed to `now`.
function effectiveWaze(c: Cell, now: number): number {
  if (c.wazeRate <= 0) return 0;
  return c.wazeRate * Math.pow(0.5, (now - c.wazeRateAt) / HEAT_WAZE_HALFLIFE_MS);
}
// Convert an effective score to an approximate sightings-per-day rate. Under a constant
// rate r/day the steady-state of wazeRate is r·H/ln2, so perDay = effective·ln2/H.
const perDayOf = (effective: number): number =>
  (effective * Math.LN2) / HEAT_WAZE_HALFLIFE_DAYS;

/** Tally Waze ground police reports into the grid (call after corridor-filtering, or
 *  unfiltered for viewport sampling). De-dups the same report id within a cooldown and
 *  feeds the per-cell rolling rate that backs the patrol-heat layer + risk readout. */
export function recordPoliceIncidents(
  points: { id?: string; lat: number; lon: number }[]
): void {
  const now = Date.now();
  // Prune stale dedup entries so the map can't grow unbounded.
  for (const [k, t] of wazeDedup) if (now - t > HEAT_WAZE_DEDUP_MS) wazeDedup.delete(k);
  let touched = false;
  for (const p of points) {
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
    const dedupKey = p.id ?? `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;
    const last = wazeDedup.get(dedupKey);
    if (last !== undefined && now - last < HEAT_WAZE_DEDUP_MS) continue; // same report, still standing
    wazeDedup.set(dedupKey, now);
    const c = cellAt(p.lat, p.lon, now);
    // Decay the prior rolling score to now, then add this fresh distinct sighting.
    c.wazeRate = effectiveWaze(c, now) + 1;
    c.wazeRateAt = now;
    c.policeIncident += 1; // lifetime count (kept for queryPolicePresence / diagnostics)
    c.total += 1;
    c.lastSeen = now;
    touched = true;
  }
  if (touched) dirty = true;
}

/** Record a detected orbiting/patrolling police flight at (lat,lon) — extra weight,
 *  applied via W_PATROL at query time, distinct from a transient overflight's +1. */
export function recordPatrol(lat: number, lon: number): void {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
  const now = Date.now();
  const c = cellAt(lat, lon, now);
  c.patrol += 1;
  c.police += 1;
  c.total += 1;
  c.lastSeen = now;
  dirty = true;
}

export type Risk = "none" | "low" | "medium" | "high";
type BBox = { minLat: number; minLon: number; maxLat: number; maxLon: number };

const inBox = (c: Cell, b: BBox) =>
  c.lat >= b.minLat && c.lat <= b.maxLat && c.lon >= b.minLon && c.lon <= b.maxLon;

/** Cells within a bbox with intensity (overall or per class) + the max, for scaling.
 *  Returns the busiest `limit` cells so a dense region stays a small payload. */
export function queryHeat(
  bbox: BBox,
  cls?: HeatClass,
  limit = 400
): { cells: { lat: number; lon: number; intensity: number }[]; max: number } {
  const out: { lat: number; lon: number; intensity: number }[] = [];
  let max = 0;
  for (const c of cells.values()) {
    if (!inBox(c, bbox)) continue;
    const intensity = cls ? c[cls] : c.total;
    if (intensity <= 0) continue;
    out.push({ lat: c.lat, lon: c.lon, intensity });
    if (intensity > max) max = intensity;
  }
  out.sort((a, b) => b.intensity - a.intensity);
  return { cells: out.slice(0, limit), max };
}

/** Combined "police presence" per cell within a bbox = police aircraft + Waze ground
 *  reports + weighted patrol detections. Backs the route-police-presence endpoint.
 *  With `wazeReports` false the Waze reports are left out (the server has Waze off). */
export function queryPolicePresence(
  bbox: BBox,
  limit = 400,
  wazeReports = true
): { cells: { lat: number; lon: number; intensity: number }[]; max: number } {
  const out: { lat: number; lon: number; intensity: number }[] = [];
  let max = 0;
  for (const c of cells.values()) {
    if (!inBox(c, bbox)) continue;
    const intensity = c.police + (wazeReports ? c.policeIncident : 0) + W_PATROL * c.patrol;
    if (intensity <= 0) continue;
    out.push({ lat: c.lat, lon: c.lon, intensity });
    if (intensity > max) max = intensity;
  }
  out.sort((a, b) => b.intensity - a.intensity);
  return { cells: out.slice(0, limit), max };
}

/** Cells within a bbox whose recent Waze-sighting rate is the patrol-heat signal:
 *  `intensity` = decayed "effective recent sightings" (for sort/limit + max), `rate` =
 *  approximate sightings/day (the app colors absolutely off this). Cooled-off cells
 *  (effectively zero) are dropped so a quiet spot disappears from the heat layer. */
export function queryWazeHeat(
  bbox: BBox,
  limit = 400
): {
  cells: { lat: number; lon: number; intensity: number; rate: number }[];
  max: number;
} {
  const now = Date.now();
  const out: { lat: number; lon: number; intensity: number; rate: number }[] = [];
  let max = 0;
  for (const c of cells.values()) {
    if (!inBox(c, bbox)) continue;
    const effective = effectiveWaze(c, now);
    if (effective <= 0.001) continue;
    out.push({ lat: c.lat, lon: c.lon, intensity: effective, rate: perDayOf(effective) });
    if (effective > max) max = effective;
  }
  out.sort((a, b) => b.intensity - a.intensity);
  return { cells: out.slice(0, limit), max };
}

/** Current-area patrol risk from the cell's recent Waze rate, bucketed by ABSOLUTE
 *  per-day thresholds (so it matches the layer's color, not a viewport-relative scale).
 *  Backs the very-frequent-reports voice alert via /api/aircraft-heat. */
export function wazeRiskAt(lat: number, lon: number): Risk {
  const c = cells.get(keyOf(lat, lon));
  if (!c) return "none";
  const effective = effectiveWaze(c, Date.now());
  if (effective <= 0.001) return "none"; // cooled off — matches the heat layer dropping it
  const perDay = perDayOf(effective);
  if (perDay >= HEAT_RATE_RED_PER_DAY) return "high";
  if (perDay >= HEAT_RATE_YELLOW_PER_DAY) return "medium";
  return "low";
}

/** Coarse enforcement-presence risk for the cell at (lat,lon), relative to the
 *  busiest enforcement cell in the surrounding bbox. */
export function riskAt(lat: number, lon: number, bbox: BBox): Risk {
  const enforce = (c: Cell) => c.police + c.military + c.government;
  const here = cells.get(keyOf(lat, lon));
  const hereVal = here ? enforce(here) : 0;
  if (hereVal <= 0) return "none";
  let max = 0;
  for (const c of cells.values()) {
    if (!inBox(c, bbox)) continue;
    const v = enforce(c);
    if (v > max) max = v;
  }
  if (max <= 0) return "none";
  const r = hereVal / max;
  if (r >= 0.66) return "high";
  if (r >= 0.33) return "medium";
  return "low";
}

export function heatStats(): { cells: number; file: string } {
  return { cells: cells.size, file: FILE };
}

// --- persistence (atomic, throttled, pruned) ---
function prune(now: number): void {
  for (const [k, c] of cells) if (now - c.lastSeen > PRUNE_MS) cells.delete(k);
  if (cells.size > MAX_CELLS) {
    const oldestFirst = [...cells.entries()].sort(
      (a, b) => a[1].lastSeen - b[1].lastSeen
    );
    const remove = cells.size - MAX_CELLS;
    for (let i = 0; i < remove; i++) cells.delete(oldestFirst[i][0]);
  }
}

function flushNow(): void {
  if (!dirty) return;
  try {
    prune(Date.now());
    const tmp = FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify({ cells: [...cells.values()] }));
    renameSync(tmp, FILE); // atomic replace so a crash can't corrupt the store
    dirty = false;
  } catch (e: any) {
    console.warn(`[heat] flush failed: ${e?.message ?? e}`);
  }
}

const timer = setInterval(flushNow, FLUSH_MS);
timer.unref?.();
// Flush on shutdown so the last minute of data survives a deploy/restart. The process
// exit is coordinated centrally in index.ts AFTER every store has flushed — this
// handler must only flush (calling process.exit here would preempt the other stores).
process.on("SIGTERM", flushNow);
process.on("SIGINT", flushNow);
