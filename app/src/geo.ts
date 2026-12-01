import { Coords } from "./types";

// Small client-side geo helpers (the server has its own copy in cache.ts; this
// keeps the app self-contained for the heading vector + spoken-alert bearing).
const R_NM = 3440.065; // Earth radius in nautical miles
const toRad = (d: number) => (d * Math.PI) / 180;
const toDeg = (r: number) => (r * 180) / Math.PI;

/**
 * Project a point `distNm` nautical miles ahead from (lat,lon) along
 * `bearingDeg` (standard destination-point formula). Used for the heading vector.
 */
export function projectAhead(
  lat: number,
  lon: number,
  bearingDeg: number,
  distNm: number
): Coords {
  const d = distNm / R_NM; // angular distance (radians)
  const t = toRad(bearingDeg);
  const p1 = toRad(lat);
  const l1 = toRad(lon);
  const sinP2 = Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(t);
  const p2 = Math.asin(sinP2);
  const y = Math.sin(t) * Math.sin(d) * Math.cos(p1);
  const x = Math.cos(d) - Math.sin(p1) * sinP2;
  const l2 = l1 + Math.atan2(y, x);
  return { lat: toDeg(p2), lon: ((toDeg(l2) + 540) % 360) - 180 };
}

/** Great-circle distance in nautical miles between two points (haversine). Shared
 *  by loiter/orbit detection and the "ahead on route" alert mode. */
export function distanceNm(from: Coords, to: Coords): number {
  const p1 = toRad(from.lat);
  const p2 = toRad(to.lat);
  const dp = toRad(to.lat - from.lat);
  const dl = toRad(to.lon - from.lon);
  const a =
    Math.sin(dp / 2) * Math.sin(dp / 2) +
    Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
  return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(a)));
}

export interface RouteProgress {
  /** Index of the polyline vertex nearest `pos` (search starts at `fromIdx`). */
  nearestIdx: number;
  /** Distance (nm) from `pos` to that nearest vertex — i.e. how far off-route you are. */
  offRouteNm: number;
  /** Great-circle length (nm) remaining from the nearest vertex to the end of the poly. */
  remainingNm: number;
}

/**
 * Where `pos` sits relative to a route polyline: the nearest vertex, how far off the
 * line you are, and the distance still to run to the end. Generalizes the nearest-vertex
 * scan in App's `aheadOnRoute` so the Cannonball tracker can, per saved route, decide
 * whether a route is still reachable (offRouteNm within a corridor) and show its ETA.
 *
 * `fromIdx` pins the search to vertices at/after a previous nearest index so progress
 * stays monotonic forward — a route that passes near its own earlier path won't snap the
 * nearest point backwards.
 */
export function routeProgress(
  poly: Coords[],
  pos: Coords,
  fromIdx = 0
): RouteProgress {
  if (poly.length === 0)
    return { nearestIdx: 0, offRouteNm: Infinity, remainingNm: 0 };
  const start = Math.min(Math.max(0, fromIdx), poly.length - 1);
  let nearestIdx = start;
  let best = Infinity;
  for (let i = start; i < poly.length; i++) {
    const d = distanceNm(pos, poly[i]);
    if (d < best) {
      best = d;
      nearestIdx = i;
    }
  }
  let remainingNm = 0;
  for (let i = nearestIdx; i < poly.length - 1; i++) {
    remainingNm += distanceNm(poly[i], poly[i + 1]);
  }
  return { nearestIdx, offRouteNm: best, remainingNm };
}

/** Initial compass bearing (degrees) from `from` to `to`. */
export function bearingDeg(from: Coords, to: Coords): number {
  const p1 = toRad(from.lat);
  const p2 = toRad(to.lat);
  const dl = toRad(to.lon - from.lon);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

const CARDINALS = [
  "north",
  "northeast",
  "east",
  "southeast",
  "south",
  "southwest",
  "west",
  "northwest",
];

/** 8-point cardinal name for the bearing from `from` to `to` (for spoken alerts). */
export function bearingCardinal(from: Coords, to: Coords): string {
  return CARDINALS[Math.round(bearingDeg(from, to) / 45) % 8];
}
