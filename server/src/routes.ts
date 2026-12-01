/**
 * Saved monitored routes (≤3) + a bounded per-route event log of detected
 * police-flight sightings. Persisted to DATA_DIR/saved-routes.json (mirrors the
 * heat.ts store). Pure store — NO provider imports; the monitor builds the polylines
 * and feeds events in. Shutdown flush is coordinated centrally in index.ts.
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
const FILE = join(DATA_DIR, "saved-routes.json");
const FLUSH_MS = 60_000;
export const MAX_ROUTES = 3;
const MAX_EVENTS_PER_ROUTE = 200;

export interface Coord {
  lat: number;
  lon: number;
}
export interface RouteEvent {
  hex: string;
  kind: "orbit" | "patrol";
  lat: number;
  lon: number;
  t: number; // epoch ms
}
export interface SavedRoute {
  id: string;
  name: string;
  waypoints: Coord[]; // user-defined, ordered, >=2
  polyline: Coord[]; // computed (per-leg directions) + downsampled
  distanceMeters: number;
  durationSeconds?: number; // total drive ETA (Apple), for time-of-day weighting
  builtAt: number; // epoch ms of last polyline build
  events: RouteEvent[];
}

const routes = new Map<string, SavedRoute>();
let dirty = false;

// --- load on boot ---
try {
  mkdirSync(DATA_DIR, { recursive: true });
  if (existsSync(FILE)) {
    const raw = JSON.parse(readFileSync(FILE, "utf8")) as { routes?: SavedRoute[] };
    for (const r of raw.routes ?? []) {
      if (r?.id) {
        r.events ??= [];
        routes.set(r.id, r);
      }
    }
    console.log(`[routes] loaded ${routes.size} saved routes from ${FILE}`);
  } else {
    console.log(`[routes] no saved routes yet at ${FILE}`);
  }
} catch (e: any) {
  console.warn(`[routes] could not load store: ${e?.message ?? e}`);
}

export function listRoutes(): SavedRoute[] {
  return [...routes.values()];
}
export function getRoute(id: string): SavedRoute | undefined {
  return routes.get(id);
}
export function routeCount(): number {
  return routes.size;
}

/** Create or replace a route. Enforces the ≤MAX_ROUTES cap for NEW ids; preserves an
 *  existing route's event log on rebuild. Returns the stored route or an error. */
export function upsertRoute(input: {
  id: string;
  name: string;
  waypoints: Coord[];
  polyline: Coord[];
  distanceMeters: number;
  durationSeconds?: number;
}): { ok: boolean; error?: string; route?: SavedRoute } {
  const existing = routes.get(input.id);
  if (!existing && routes.size >= MAX_ROUTES)
    return { ok: false, error: `at most ${MAX_ROUTES} routes allowed` };
  if (!Array.isArray(input.waypoints) || input.waypoints.length < 2)
    return { ok: false, error: "route needs at least 2 waypoints" };
  // Defense-in-depth backstop for the per-leg paid route build (the HTTP handler
  // also caps this); a saved route never needs more than a handful of waypoints.
  if (input.waypoints.length > 25)
    return { ok: false, error: "too many waypoints" };
  const route: SavedRoute = {
    id: input.id,
    name: input.name,
    waypoints: input.waypoints,
    polyline: input.polyline,
    distanceMeters: input.distanceMeters,
    durationSeconds: input.durationSeconds,
    builtAt: Date.now(),
    events: existing?.events ?? [],
  };
  routes.set(route.id, route);
  dirty = true;
  return { ok: true, route };
}

export function deleteRoute(id: string): boolean {
  const had = routes.delete(id);
  if (had) dirty = true;
  return had;
}

/** Append a detected-flight event to a route's ring-buffered log. */
export function addRouteEvent(routeId: string, ev: RouteEvent): void {
  const r = routes.get(routeId);
  if (!r) return;
  r.events.push(ev);
  if (r.events.length > MAX_EVENTS_PER_ROUTE)
    r.events.splice(0, r.events.length - MAX_EVENTS_PER_ROUTE);
  dirty = true;
}

// --- persistence (atomic, throttled); exit coordinated centrally in index.ts ---
function flushNow(): void {
  if (!dirty) return;
  try {
    const tmp = FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify({ routes: [...routes.values()] }));
    renameSync(tmp, FILE);
    dirty = false;
  } catch (e: any) {
    console.warn(`[routes] flush failed: ${e?.message ?? e}`);
  }
}
const timer = setInterval(flushNow, FLUSH_MS);
timer.unref?.();
process.on("SIGTERM", flushNow);
process.on("SIGINT", flushNow);
