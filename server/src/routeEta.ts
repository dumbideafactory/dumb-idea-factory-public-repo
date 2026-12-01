/**
 * Pure ETA helper: given a route polyline + a departure time, roughly compute which
 * local time-of-day bucket the traveler is in when passing each 0.5° segment. Feeds
 * the time-weighted risk score (routeRisk.scoreChannelTimed) so activity that peaks
 * at a different hour than your pass-through is down-weighted.
 *
 * No I/O, no store import (only the pure segKey/localBucket helpers) → unit-testable.
 */
import { haversineNm } from "./cache.js";
import { segKey, localBucket, type SegStat } from "./routeStats.js";
import type { TimedSeg } from "./routeRisk.js";
import type { Coord } from "./routes.js";

const NM_TO_M = 1852;
// Default cross-country average incl. stops (~55 mph). Env-tunable.
const DEFAULT_AVG_MPS = Number(process.env.ROUTE_AVG_SPEED_MPS ?? 24.6);

/** Walk the polyline accumulating distance; convert cumulative distance → elapsed
 *  seconds (prefer a known total duration pro-rated by distance fraction, else
 *  distance ÷ average speed); add to the departure epoch; bucket by LOCAL time at
 *  each point. Returns ONE TimedSeg per distinct 0.5° segment (first arrival wins),
 *  aligning with routeSegmentKeys' set semantics. Invalid input → []. Pure. */
export function arrivalBuckets(
  poly: Coord[],
  departISO: string,
  totalDistanceMeters?: number,
  totalDurationSeconds?: number,
  avgSpeedMps: number = DEFAULT_AVG_MPS
): TimedSeg[] {
  const departMs = Date.parse(departISO);
  if (!Number.isFinite(departMs) || !poly || poly.length === 0) return [];

  const totalNm = totalDistanceMeters ? totalDistanceMeters / NM_TO_M : null;
  // segment key → first arrival (bucket + absolute pass-time + the point coords, so
  // the weather axis can resolve day-of-year + forecast at that place/time).
  const seen = new Map<string, TimedSeg>();
  let cumNm = 0;
  for (let i = 0; i < poly.length; i++) {
    if (i > 0) {
      cumNm += haversineNm(
        poly[i - 1].lat,
        poly[i - 1].lon,
        poly[i].lat,
        poly[i].lon
      );
    }
    let elapsedSec: number;
    if (totalDurationSeconds && totalNm && totalNm > 0) {
      elapsedSec = totalDurationSeconds * (cumNm / totalNm); // pro-rate stored ETA
    } else {
      elapsedSec = (cumNm * NM_TO_M) / Math.max(1, avgSpeedMps); // distance ÷ speed
    }
    const atMs = departMs + elapsedSec * 1000;
    const k = segKey(poly[i].lat, poly[i].lon);
    if (!seen.has(k)) {
      seen.set(k, {
        key: k,
        bucket: localBucket(poly[i].lon, atMs),
        atMs,
        lat: poly[i].lat,
        lon: poly[i].lon,
      });
    }
  }
  return [...seen.values()];
}

// Bucket accessors over a SegStat (defensive `?? 0` for the optional arrays). Shared
// by the timed scorers in scoreAllSavedRoutes so the field wiring lives in one place.
export const airSamplesAt = (s: SegStat, b: number) => s.airSamplesB?.[b] ?? 0;
export const airHitsAt = (s: SegStat, b: number) => s.airHitsB?.[b] ?? 0;
export const groundSamplesAt = (s: SegStat, b: number) => s.groundSamplesB?.[b] ?? 0;
export const groundHitsAt = (s: SegStat, b: number) => s.groundHitsB?.[b] ?? 0;
// Road-incident axes. Each rate has its OWN sample count (accidentSamples /
// roadworksSamples, flat and per bucket): a sample taken while one of the two feeds was
// missing counts for less than 1 there (routeStats.recordIncidentSample). Rows from before
// those counts existed fall back to the shared raw count. Hits are capped at the samples,
// so a run of down-weighted samples that all hit can never read as a rate above 1.
export const accidentSamplesOf = (s: SegStat) => s.accidentSamples ?? s.incidentSamples;
export const roadworksSamplesOf = (s: SegStat) => s.roadworksSamples ?? s.incidentSamples;
export const accidentHitsOf = (s: SegStat) => Math.min(s.accidentHits, accidentSamplesOf(s));
export const roadworksHitsOf = (s: SegStat) => Math.min(s.roadworksHits, roadworksSamplesOf(s));
export const accidentSamplesAt = (s: SegStat, b: number) =>
  s.accidentSamplesB?.[b] ?? s.incidentSamplesB?.[b] ?? 0;
export const roadworksSamplesAt = (s: SegStat, b: number) =>
  s.roadworksSamplesB?.[b] ?? s.incidentSamplesB?.[b] ?? 0;
export const accidentHitsAt = (s: SegStat, b: number) =>
  Math.min(s.accidentHitsB?.[b] ?? 0, accidentSamplesAt(s, b));
export const roadworksHitsAt = (s: SegStat, b: number) =>
  Math.min(s.roadworksHitsB?.[b] ?? 0, roadworksSamplesAt(s, b));
export const trafficSamplesAt = (s: SegStat, b: number) =>
  s.trafficSamplesB?.[b] ?? 0;
export const trafficHitsAt = (s: SegStat, b: number) => s.trafficHitsB?.[b] ?? 0;
// Continuous Travel-Time-Index accumulators (sum + count) per bucket — for a future
// departISO-weighted mean TTI; the flat scoreTrafficTti is what the monitor uses today.
export const trafficTtiSumAt = (s: SegStat, b: number) => s.trafficTtiSumB?.[b] ?? 0;
export const trafficTtiCntAt = (s: SegStat, b: number) => s.trafficTtiCntB?.[b] ?? 0;
