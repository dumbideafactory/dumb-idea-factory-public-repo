/**
 * Per-route DAILY snapshots for the trend view. The monitor appends one snapshot per
 * route per UTC day (on day rollover) holding that day's score/confidence + the
 * route's CUMULATIVE sample/hit totals. The trend arrow compares a trailing-7-day
 * windowed rate (from cumulative deltas) to the prior 7 days, with a deadband so
 * noise doesn't flip it. Ring-buffered ~90 days; persisted to DATA_DIR. Mirrors the
 * store pattern; flush-only on shutdown (central exit in index.ts).
 */
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";

const DATA_DIR = process.env.DATA_DIR || join(process.cwd(), ".data");
const FILE = join(DATA_DIR, "route-trends.json");
const FLUSH_MS = 60_000;
const MAX_SNAPS = 90;
const DEADBAND = 0.1; // ±10% before the arrow moves off "flat"

export interface DailySnap {
  day: string; // YYYY-MM-DD (UTC)
  scoreIndex: number;
  expectedEncounters: number;
  confidence: number;
  // cumulative route totals at snapshot time (for windowed-rate deltas)
  airSamples: number;
  airHits: number;
  groundSamples: number;
  groundHits: number;
}
export type Trend = "up" | "down" | "flat";

const trends = new Map<string, DailySnap[]>();
let dirty = false;

// --- load on boot ---
try {
  mkdirSync(DATA_DIR, { recursive: true });
  if (existsSync(FILE)) {
    const raw = JSON.parse(readFileSync(FILE, "utf8")) as {
      trends?: Record<string, DailySnap[]>;
    };
    for (const [id, snaps] of Object.entries(raw.trends ?? {}))
      if (Array.isArray(snaps)) trends.set(id, snaps);
    console.log(`[route-trends] loaded trends for ${trends.size} routes`);
  }
} catch (e: any) {
  console.warn(`[route-trends] could not load: ${e?.message ?? e}`);
}

/** Append (or replace, if same day) today's snapshot for a route. */
export function recordSnapshot(routeId: string, snap: DailySnap): void {
  const arr = trends.get(routeId) ?? [];
  const last = arr[arr.length - 1];
  if (last && last.day === snap.day) arr[arr.length - 1] = snap;
  else {
    arr.push(snap);
    if (arr.length > MAX_SNAPS) arr.splice(0, arr.length - MAX_SNAPS);
  }
  trends.set(routeId, arr);
  dirty = true;
}

/** Drop trend history for a deleted route. */
export function dropTrend(routeId: string): void {
  if (trends.delete(routeId)) dirty = true;
}

export function getTrend(routeId: string): { snaps: DailySnap[]; trend: Trend } {
  const snaps = trends.get(routeId) ?? [];
  if (snaps.length < 3) return { snaps, trend: "flat" };
  const n = snaps.length;
  const at = (i: number) => snaps[Math.max(0, i)];
  const windowRate = (a: DailySnap, b: DailySnap) => {
    const ds = a.airSamples + a.groundSamples - (b.airSamples + b.groundSamples);
    const dh = a.airHits + a.groundHits - (b.airHits + b.groundHits);
    return ds > 0 ? dh / ds : 0;
  };
  const recent = windowRate(at(n - 1), at(n - 1 - 7));
  // The prior 7-day window needs a real older endpoint. Without ~15 snapshots,
  // at(n-1-14) clamps to index 0 and the prior window collapses to zero — which
  // must NOT be read as a genuine "rate went from 0 to positive" (that falsely
  // flips a flat/declining route to "up" for its first two weeks). Treat an
  // unavailable prior window as "flat" instead.
  const priorExists = n - 1 - 14 >= 0;
  let trend: Trend = "flat";
  if (priorExists) {
    const prior = windowRate(at(n - 1 - 7), at(n - 1 - 14));
    if (prior <= 0 && recent > 0) trend = "up";
    else if (recent > prior * (1 + DEADBAND)) trend = "up";
    else if (recent < prior * (1 - DEADBAND)) trend = "down";
  }
  return { snaps, trend };
}

export function trendsSummary(): { routes: number } {
  return { routes: trends.size };
}

// --- persistence (atomic, throttled); exit coordinated centrally in index.ts ---
function flushNow(): void {
  if (!dirty) return;
  try {
    const tmp = FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify({ trends: Object.fromEntries(trends) }));
    renameSync(tmp, FILE);
    dirty = false;
  } catch (e: any) {
    console.warn(`[route-trends] flush failed: ${e?.message ?? e}`);
  }
}
const timer = setInterval(flushNow, FLUSH_MS);
timer.unref?.();
process.on("SIGTERM", flushNow);
process.on("SIGINT", flushNow);
