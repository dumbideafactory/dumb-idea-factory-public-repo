/**
 * The wall clock and daylight where the car is, for the public "time at the car" line
 * (Feed.local). Pure: no I/O and no time-zone database.
 *
 * Zones come from a handful of longitude lines that change with latitude. They are placed
 * where the run's three routes actually cross from one zone to the next (I-70 and I-80 in
 * Indiana, I-40 in Tennessee, I-80 in Nebraska, I-40 at the Texas/New Mexico line, I-10 west
 * of Van Horn, I-40 and I-10 at the Colorado River, I-15 at the Nevada line) and are only
 * roughly right elsewhere, which
 * is all a one-line display needs. liveLocal.test.ts walks every route in the plan file and
 * requires the zones to come in order with exactly three changes.
 *
 * Sunrise and sunset use the usual low-order solar formulas (mean anomaly, equation of
 * centre, -0.833 degrees for refraction and the sun's radius): good to a minute or two at
 * these latitudes.
 */
import type { FeedLocal } from "./liveTypes.js";

const RAD = Math.PI / 180;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export type ZoneAbbr = "ET" | "CT" | "MT" | "PT";

/** Standard-time offsets, minutes east of UTC. */
const STANDARD: Record<ZoneAbbr, number> = { ET: -300, CT: -360, MT: -420, PT: -480 };

/** West of this longitude the clock is Central rather than Eastern. */
function easternCentralLon(lat: number): number {
  if (lat >= 41.15) return -86.5; // Indiana Toll Road: LaPorte County and west are Central
  if (lat >= 38.0) return -87.53; // Indiana / Illinois state line (I-70 at Terre Haute)
  if (lat >= 36.7) return -85.6; // Kentucky (rough; no route crosses here)
  return -84.75; // Tennessee: Roane / Cumberland county line on I-40
}

/** West of this longitude the clock is Mountain rather than Central. */
function centralMountainLon(lat: number): number {
  if (lat >= 43.0) return -101.0; // the Dakotas (rough; no route crosses here)
  if (lat >= 40.0) return -101.25; // Nebraska: Lincoln / Keith county line on I-80
  if (lat >= 37.0) return -101.45; // Kansas: its four western counties
  if (lat >= 32.0) return -103.04; // Texas and the Oklahoma panhandle / New Mexico line (I-40 at Glenrio)
  return -104.92; // far west Texas: Hudspeth County and El Paso are Mountain (I-10 west of Van Horn)
}

/** West of this longitude the clock is Pacific rather than Mountain. */
function mountainPacificLon(lat: number): number {
  if (lat >= 42.0) return -117.03; // Idaho / Oregon (rough; no route crosses here)
  if (lat >= 36.0) return -114.045; // Utah and Arizona / Nevada line (I-15 at Mesquite)
  if (lat >= 35.1) return -114.6; // Colorado River below Hoover Dam (rough)
  if (lat >= 34.5) return -114.5; // Colorado River at Topock, where I-40 enters California
  return -114.53; // Colorado River at Ehrenberg / Blythe, where I-10 enters California
}

/** Which of the four continental zones a point is in. */
export function zoneAbbrAt(lat: number, lon: number): ZoneAbbr {
  if (lon >= easternCentralLon(lat)) return "ET";
  if (lon >= centralMountainLon(lat)) return "CT";
  if (lon >= mountainPacificLon(lat)) return "MT";
  return "PT";
}

/** Arizona keeps Mountain Standard Time all year (the Navajo Nation aside, ignored here). */
function inArizona(lat: number, lon: number): boolean {
  return lat >= 31.3 && lat <= 37.0 && lon >= -114.82 && lon <= -109.045;
}

/** UTC ms of 02:00 local standard time on the n-th Sunday (1-based) of a month. */
function nthSundayAt2(year: number, month0: number, n: number, standardOffsetMin: number): number {
  const first = new Date(Date.UTC(year, month0, 1)).getUTCDay(); // 0 = Sunday
  const day = 1 + ((7 - first) % 7) + (n - 1) * 7;
  return Date.UTC(year, month0, day, 2, 0, 0) - standardOffsetMin * 60_000;
}

/**
 * True while US daylight time is in force for a zone: from 02:00 on the second Sunday of
 * March to 02:00 (daylight time, so 01:00 standard) on the first Sunday of November.
 */
function usDaylightTime(atMs: number, standardOffsetMin: number): boolean {
  const year = new Date(atMs + standardOffsetMin * 60_000).getUTCFullYear();
  const starts = nthSundayAt2(year, 2, 2, standardOffsetMin);
  const ends = nthSundayAt2(year, 10, 1, standardOffsetMin) - HOUR_MS;
  return atMs >= starts && atMs < ends;
}

/** Zone label and UTC offset (daylight time included) for a place and instant. */
export function zoneAt(lat: number, lon: number, atMs: number): { offsetMin: number; abbr: ZoneAbbr } {
  const abbr = zoneAbbrAt(lat, lon);
  const standard = STANDARD[abbr];
  const dst = !inArizona(lat, lon) && usDaylightTime(atMs, standard);
  return { offsetMin: standard + (dst ? 60 : 0), abbr };
}

/**
 * Sunrise and sunset (UTC ms) for the solar day whose noon is nearest `atMs` at this
 * longitude; null where the sun does not rise or set that day.
 */
export function sunRiseSet(lat: number, lon: number, atMs: number): { rise: number; set: number } | null {
  const julian = atMs / DAY_MS + 2440587.5;
  // Day number whose local solar noon is nearest this instant (lon is east-positive).
  const n = Math.round(julian - 2451545.0 + lon / 360);
  const jStar = n - lon / 360;
  const M = (((357.5291 + 0.98560028 * jStar) % 360) + 360) % 360;
  const C = 1.9148 * Math.sin(M * RAD) + 0.02 * Math.sin(2 * M * RAD) + 0.0003 * Math.sin(3 * M * RAD);
  const lambda = (((M + C + 180 + 102.9372) % 360) + 360) % 360;
  const transit = 2451545.0 + jStar + 0.0053 * Math.sin(M * RAD) - 0.0069 * Math.sin(2 * lambda * RAD);
  const sinDecl = Math.sin(lambda * RAD) * Math.sin(23.4397 * RAD);
  const cosDecl = Math.cos(Math.asin(sinDecl));
  const cosOmega = (Math.sin(-0.833 * RAD) - Math.sin(lat * RAD) * sinDecl) / (Math.cos(lat * RAD) * cosDecl);
  if (!Number.isFinite(cosOmega) || cosOmega < -1 || cosOmega > 1) return null;
  const omega = Math.acos(cosOmega) / RAD;
  const toMs = (j: number) => Math.round((j - 2440587.5) * DAY_MS);
  return { rise: toMs(transit - omega / 360), set: toMs(transit + omega / 360) };
}

/** Whether the sun is up, and when it next sets (if up) or rises (if down). */
export function sunAt(lat: number, lon: number, atMs: number): { daylight: boolean; nextSun: number | null } {
  const days = [-1, 0, 1, 2].map((d) => sunRiseSet(lat, lon, atMs + d * DAY_MS));
  const daylight = days.some((d) => d !== null && atMs >= d.rise && atMs < d.set);
  let nextSun: number | null = null;
  for (const d of days) {
    if (d === null) continue;
    const t = daylight ? d.set : d.rise;
    if (t > atMs && (nextSun === null || t < nextSun)) nextSun = t;
  }
  return { daylight, nextSun };
}

/** Everything Feed.local carries, or null for a position that is not a finite lat/lon. */
export function localAt(lat: number, lon: number, atMs: number): FeedLocal | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(atMs)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const zone = zoneAt(lat, lon, atMs);
  const sun = sunAt(lat, lon, atMs);
  return { offsetMin: zone.offsetMin, abbr: zone.abbr, daylight: sun.daylight, nextSun: sun.nextSun };
}
