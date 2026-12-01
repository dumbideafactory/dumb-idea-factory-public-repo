import { Aircraft, Coords } from "./types";
import { bearingDeg, distanceNm } from "./geo";

// Loiter/orbit detection — purely geometric over the recent position trail kept in
// App.tsx (TRAIL_MAX_POINTS positions, lat/lon only). We don't need timestamps, only
// the SHAPE of the track: a circling aircraft keeps turning while staying put.
//
// Tunables (heuristics — adjust if false positives/negatives show up in testing):
const MIN_POINTS = 5; // need a few legs before the shape is meaningful
const MIN_TOTAL_TURN_DEG = 200; // cumulative heading change that signals circling
const MAX_DISPLACEMENT_RATIO = 0.5; // net travel ÷ path length; low = it stayed put
const MIN_PATH_NM = 0.4; // rules out GPS jitter on a near-stationary contact

/**
 * Is this aircraft loitering/orbiting? A circling pattern is typical of police,
 * news, surveillance, or a medevac holding — exactly the traffic this app cares
 * about. True when the recent trail shows a large cumulative heading change AND a
 * small net displacement relative to the distance flown (it kept returning near
 * where it started), with enough ground covered to rule out jitter.
 */
export function isOrbiting(trail: Coords[] | undefined, a: Aircraft): boolean {
  if (a.onGround) return false;
  if (!trail || trail.length < MIN_POINTS) return false;

  let pathNm = 0;
  let totalTurn = 0;
  let prevBearing: number | null = null;
  for (let i = 1; i < trail.length; i++) {
    const seg = distanceNm(trail[i - 1], trail[i]);
    if (seg < 1e-4) continue; // ignore duplicate/near-identical samples
    pathNm += seg;
    const b = bearingDeg(trail[i - 1], trail[i]);
    if (prevBearing != null) {
      let d = Math.abs(b - prevBearing);
      if (d > 180) d = 360 - d; // shortest angular difference between legs
      totalTurn += d;
    }
    prevBearing = b;
  }
  if (pathNm < MIN_PATH_NM) return false;

  const netNm = distanceNm(trail[0], trail[trail.length - 1]);
  const displacementRatio = netNm / pathNm;
  return (
    totalTurn >= MIN_TOTAL_TURN_DEG &&
    displacementRatio <= MAX_DISPLACEMENT_RATIO
  );
}
