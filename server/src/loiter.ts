/**
 * Server port of app/src/loiter.ts `isOrbiting` — pure geometry over a position
 * trail, using haversineNm + a local bearingDeg. Same thresholds as the app so the
 * client and server agree on what "circling" means. The caller pre-filters to
 * airborne aircraft (no onGround coupling here).
 */
import { haversineNm } from "./cache.js";

export interface Coord {
  lat: number;
  lon: number;
}

const MIN_POINTS = 5;
const MIN_TOTAL_TURN_DEG = 200;
const MAX_DISPLACEMENT_RATIO = 0.5;
const MIN_PATH_NM = 0.4;

/** Initial compass bearing (degrees) from a → b. */
export function bearingDeg(a: Coord, b: Coord): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const toDeg = (r: number) => (r * 180) / Math.PI;
  const p1 = toRad(a.lat);
  const p2 = toRad(b.lat);
  const dl = toRad(b.lon - a.lon);
  const y = Math.sin(dl) * Math.cos(p2);
  const x =
    Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** Is this trail a circling/loitering pattern? Large cumulative heading change with
 *  small net displacement relative to path length. */
export function isOrbiting(trail: Coord[]): boolean {
  if (!trail || trail.length < MIN_POINTS) return false;
  let pathNm = 0;
  let totalTurn = 0;
  let prevBearing: number | null = null;
  for (let i = 1; i < trail.length; i++) {
    const seg = haversineNm(
      trail[i - 1].lat,
      trail[i - 1].lon,
      trail[i].lat,
      trail[i].lon
    );
    if (seg < 1e-4) continue; // ignore duplicate samples
    pathNm += seg;
    const b = bearingDeg(trail[i - 1], trail[i]);
    if (prevBearing != null) {
      let d = Math.abs(b - prevBearing);
      if (d > 180) d = 360 - d; // shortest angular delta
      totalTurn += d;
    }
    prevBearing = b;
  }
  if (pathNm < MIN_PATH_NM) return false;
  const netNm = haversineNm(
    trail[0].lat,
    trail[0].lon,
    trail[trail.length - 1].lat,
    trail[trail.length - 1].lon
  );
  return (
    totalTurn >= MIN_TOTAL_TURN_DEG && netNm / pathNm <= MAX_DISPLACEMENT_RATIO
  );
}
