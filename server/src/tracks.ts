/**
 * Bounded, in-memory per-ICAO track store for POLICE-tagged aircraft, plus the two
 * server-side detectors that feed the patrol heat layer:
 *   - orbit   — circling in place (ports isOrbiting from loiter.ts)
 *   - patrol  — pacing back-and-forth within a saved route's corridor
 *
 * Tracks are transient detection state and are NEVER persisted (only the resulting
 * heat + per-route events persist, via heat.ts / routes.ts). Bounded by point count,
 * track count, and a TTL so memory stays flat on a long-lived instance.
 */
import { isOrbiting, type Coord } from "./loiter.js";
import { haversineNm } from "./cache.js";
import { recordPatrol } from "./heat.js";
import { listRoutes, addRouteEvent } from "./routes.js";

const MAX_TRACK_POINTS = 24; // ring buffer per aircraft
const MAX_TRACKS = 500; // cap distinct tracked aircraft (LRU-evicted)
const TRACK_TTL_MS = 2 * 3_600_000; // forget a track unseen for 2h
const MIN_MOVE_NM = 0.05; // ignore near-duplicate samples
const EVENT_DEBOUNCE_MS = 10 * 60_000; // ≤1 logged event per hex per route / 10 min
const PATROL_HEAT_DEBOUNCE_MS = 5 * 60_000; // ≤1 heat bump per hex / 5 min

const PATROL_MIN_SECONDS = Number(process.env.ROUTE_PATROL_MIN_SECONDS ?? 600);
const PATROL_MIN_POINTS = 6;
const PATROL_CORRIDOR_NM = Number(process.env.ROUTE_PATROL_CORRIDOR_NM ?? 4.3);

interface TrackPoint {
  lat: number;
  lon: number;
  t: number;
}
interface Track {
  hex: string;
  pts: TrackPoint[];
  firstSeen: number;
  lastSeen: number;
  lastPatrolAt: number; // last heat bump (debounce)
  lastEvent: Map<string, number>; // routeId → last event time (debounce)
}

type AircraftLite = {
  id: string;
  lat: number;
  lon: number;
  onGround: boolean;
  classes: string[];
};

const tracks = new Map<string, Track>();

// --- planar projection of a point onto a route polyline (few-nm scale) ---
function projectToRoute(
  pt: Coord,
  poly: Coord[]
): { distNm: number; sNm: number } {
  const kx = 60 * Math.max(Math.cos((pt.lat * Math.PI) / 180), 0.01); // nm/°lon
  const ky = 60; // nm/°lat
  const px = pt.lon * kx;
  const py = pt.lat * ky;
  let best = Infinity;
  let bestS = 0;
  let acc = 0;
  for (let i = 1; i < poly.length; i++) {
    const ax = poly[i - 1].lon * kx;
    const ay = poly[i - 1].lat * ky;
    const dx = poly[i].lon * kx - ax;
    const dy = poly[i].lat * ky - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const ex = px - (ax + t * dx);
    const ey = py - (ay + t * dy);
    const d = Math.sqrt(ex * ex + ey * ey);
    const segLen = Math.sqrt(len2);
    if (d < best) {
      best = d;
      bestS = acc + t * segLen;
    }
    acc += segLen;
  }
  return { distNm: best, sNm: bestS };
}

/** Route ids whose corridor contains a point (for logging orbit events). */
function routesContaining(pt: Coord): string[] {
  const ids: string[] = [];
  for (const r of listRoutes()) {
    if (r.polyline.length < 2) continue;
    if (projectToRoute(pt, r.polyline).distNm <= PATROL_CORRIDOR_NM) ids.push(r.id);
  }
  return ids;
}

/** Is this track a sustained back-and-forth patrol within some saved route's
 *  corridor? Returns the matched route id, else null. */
function corridorPatrolRoute(t: Track): string | null {
  if (t.pts.length < PATROL_MIN_POINTS) return null;
  if ((t.lastSeen - t.firstSeen) / 1000 < PATROL_MIN_SECONDS) return null;
  const coords: Coord[] = t.pts.map((p) => ({ lat: p.lat, lon: p.lon }));
  for (const r of listRoutes()) {
    if (r.polyline.length < 2) continue;
    const proj = coords.map((c) => projectToRoute(c, r.polyline));
    const within = proj.filter((p) => p.distNm <= PATROL_CORRIDOR_NM).length;
    if (within < coords.length * 0.7) continue; // mostly off this route
    const s = proj.map((p) => p.sNm);
    let advances = false;
    let reverses = false;
    let pathS = 0;
    for (let i = 1; i < s.length; i++) {
      const ds = s[i] - s[i - 1];
      if (ds > 0.2) advances = true;
      if (ds < -0.2) reverses = true;
      pathS += Math.abs(ds);
    }
    const netS = Math.abs(s[s.length - 1] - s[0]);
    const elongated = pathS >= 3; // covered a few nm along the route
    // Patrol = paces the corridor in BOTH directions, or holds along it (small net
    // along-route displacement vs path) — distinct from a one-pass transit.
    if (elongated && ((advances && reverses) || netS / Math.max(pathS, 0.001) <= 0.5))
      return r.id;
  }
  return null;
}

function detect(t: Track, now: number): void {
  const coords: Coord[] = t.pts.map((p) => ({ lat: p.lat, lon: p.lon }));
  const orbit = isOrbiting(coords);
  const patrolRouteId = orbit ? null : corridorPatrolRoute(t);
  if (!orbit && !patrolRouteId) return;
  const kind: "orbit" | "patrol" = orbit ? "orbit" : "patrol";
  const latest = t.pts[t.pts.length - 1];

  // Heat: debounced so a long stationary orbit doesn't spike one cell every poll.
  if (now - t.lastPatrolAt >= PATROL_HEAT_DEBOUNCE_MS) {
    recordPatrol(latest.lat, latest.lon);
    t.lastPatrolAt = now;
  }
  // Per-route event log, debounced per route.
  const routeIds = patrolRouteId ? [patrolRouteId] : routesContaining(latest);
  for (const rid of routeIds) {
    if (now - (t.lastEvent.get(rid) ?? 0) < EVENT_DEBOUNCE_MS) continue;
    t.lastEvent.set(rid, now);
    addRouteEvent(rid, { hex: t.hex, kind, lat: latest.lat, lon: latest.lon, t: now });
  }
}

function evictOldest(): void {
  let oldestKey: string | undefined;
  let oldest = Infinity;
  for (const [k, t] of tracks)
    if (t.lastSeen < oldest) {
      oldest = t.lastSeen;
      oldestKey = k;
    }
  if (oldestKey) tracks.delete(oldestKey);
}
function pruneOld(now: number): void {
  for (const [k, t] of tracks) if (now - t.lastSeen > TRACK_TTL_MS) tracks.delete(k);
}

/** Feed a batch of live/sampled aircraft; tracks + detects POLICE-tagged ones. */
export function feedTracks(list: AircraftLite[]): void {
  const now = Date.now();
  for (const a of list) {
    if (a.onGround) continue;
    if (!a.classes?.includes("police")) continue;
    if (!Number.isFinite(a.lat) || !Number.isFinite(a.lon)) continue;
    let t = tracks.get(a.id);
    if (!t) {
      if (tracks.size >= MAX_TRACKS) evictOldest();
      t = {
        hex: a.id,
        pts: [],
        firstSeen: now,
        lastSeen: now,
        lastPatrolAt: 0,
        lastEvent: new Map(),
      };
      tracks.set(a.id, t);
    }
    const last = t.pts[t.pts.length - 1];
    if (!last || haversineNm(last.lat, last.lon, a.lat, a.lon) >= MIN_MOVE_NM) {
      t.pts.push({ lat: a.lat, lon: a.lon, t: now });
      if (t.pts.length > MAX_TRACK_POINTS)
        t.pts.splice(0, t.pts.length - MAX_TRACK_POINTS);
    }
    t.lastSeen = now;
    detect(t, now);
  }
  pruneOld(now);
}

export function trackStats(): { tracked: number } {
  return { tracked: tracks.size };
}
