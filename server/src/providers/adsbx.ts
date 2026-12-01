/**
 * ADSBExchange (via RapidAPI) — primary live feed.
 * Radius-native endpoint: /v2/lat/{lat}/lon/{lon}/dist/{nm}
 * Returns every aircraft currently within {nm} nautical miles of the point.
 */
import {
  TTLCache,
  RateGuard,
  SingleFlight,
  haversineNm,
  fetchWithTimeout,
  redactSecrets,
} from "../cache.js";
import { classify, type AircraftClass } from "../classify.js";

export interface Aircraft {
  id: string; // ICAO 24-bit hex (stable identifier)
  callsign: string | null;
  registration: string | null;
  type: string | null; // ICAO aircraft type code, e.g. "B738"
  lat: number;
  lon: number;
  altFt: number | null; // barometric altitude in feet (0 when on ground)
  groundSpeedKt: number | null;
  trackDeg: number | null; // heading 0-359 for marker rotation
  squawk: string | null;
  onGround: boolean;
  distanceNm: number; // computed from the query center
  seenSec: number | null; // seconds since last ADS-B message
  classes: AircraftClass[]; // military / police / government / interesting
  operator: string | null; // operator name from plane-alert-db when matched
  airframe: "fixed" | "rotor" | "unknown"; // from ADS-B emitter category + ICAO type
}

// Cache must live at least as long as the client poll interval, or every poll is
// a guaranteed cache miss + paid upstream call. Default 16s sits just above the
// app's 15s POLL_INTERVAL_MS so consecutive polls coalesce onto one call and a
// 2nd viewer of the same area rides the cached response.
const TTL_MS = Number(process.env.ADSBX_TTL_MS ?? 16_000);
// On a cap hit / upstream blip, serve the last good response up to this old (with
// stale:true) rather than erroring — a couple-minutes-old map beats a red banner.
const STALE_GRACE_MS = Number(process.env.ADSBX_STALE_GRACE_MS ?? 180_000);
// At most 60 areas: an entry can hold every aircraft within 250 nm and a moving phone makes a
// new one about every kilometre, so the default of 500 could grow to hundreds of megabytes.
const cache = new TTLCache<Aircraft[]>(TTL_MS, 60);
const inflight = new SingleFlight<Aircraft[]>();
const guard = new RateGuard(Number(process.env.ADSBX_HOURLY_CAP ?? 300));

function num(v: unknown): number | null {
  const n = typeof v === "string" ? parseFloat(v) : (v as number);
  return Number.isFinite(n) ? n : null;
}

// Common rotorcraft ICAO type designators — a fallback for helicopters that
// broadcast a weak/blank emitter category (many do). The A7 emitter category is
// the primary, authoritative signal; this list only catches the gaps.
const ROTOR_TYPES = new Set([
  "EC20", "EC25", "EC30", "EC35", "EC45", "EC55", "EC75",
  "H125", "H135", "H145", "H160", "H175", "H500", "H47", "H60",
  "A109", "A119", "A139", "A169", "A189",
  "AS50", "AS55", "AS65", "AS32", "B06", "B06T",
  "B407", "B412", "B429", "B430", "B505", "B427",
  "R22", "R44", "R66", "S76", "S92", "S70", "UH60", "EXPL", "MI8",
]);

/**
 * Classify an airframe as fixed-wing vs rotorcraft from the ADS-B emitter
 * category (DO-260B): "A7" = rotorcraft; "A1"–"A6" = fixed-wing weight classes.
 * "A0"/"C0" mean "no category info"; the C-series (C1, C2, …) are ground
 * vehicles/obstacles, NOT aircraft — never call those fixed-wing. Falls back to
 * the ICAO type designator, then "unknown".
 */
function airframeOf(category: unknown, type: string | null): "fixed" | "rotor" | "unknown" {
  const cat = typeof category === "string" ? category.toUpperCase() : "";
  if (cat === "A7") return "rotor";
  if (type && ROTOR_TYPES.has(type.toUpperCase())) return "rotor";
  if (/^A[1-6]$/.test(cat)) return "fixed";
  return type ? "fixed" : "unknown";
}

// A text field, or null. The installed app renders these as they are and has nothing to catch
// the error an object causes there, so what is not text must not get that far. A number is taken
// as its digits.
function text(v: unknown): string | null {
  if (typeof v === "number") return String(v);
  return typeof v === "string" ? v : null;
}

function normalize(raw: any, centerLat: number, centerLon: number): Aircraft {
  const altRaw = raw.alt_baro;
  const onGround = altRaw === "ground";
  const lat = num(raw.lat) ?? NaN;
  const lon = num(raw.lon) ?? NaN;
  const id = (text(raw.hex) ?? "").trim().toLowerCase();
  const flight = text(raw.flight);
  const type = text(raw.t);
  // dbFlags (ADSBExchange bitmask: bit0=military, bit1=interesting) is consumed
  // here by classify() and folded into `classes`. It is NOT carried on the
  // returned object or sent to the app — the app reads `classes`, never dbFlags.
  const dbFlags = num(raw.dbFlags);
  const { classes, operator } = classify(id, dbFlags);
  return {
    id,
    callsign: flight ? flight.trim() : null,
    registration: text(raw.r),
    type,
    lat,
    lon,
    altFt: onGround ? 0 : num(altRaw),
    groundSpeedKt: num(raw.gs),
    trackDeg: num(raw.track),
    squawk: text(raw.squawk),
    onGround,
    distanceNm: haversineNm(centerLat, centerLon, lat, lon),
    seenSec: num(raw.seen),
    classes,
    operator,
    airframe: airframeOf(raw.category, type),
  };
}

async function fetchUpstream(
  lat: number,
  lon: number,
  radiusNm: number,
  key: string
): Promise<Aircraft[]> {
  if (!guard.tryConsume()) {
    throw Object.assign(new Error("ADSBExchange hourly request cap reached"), {
      status: 429,
    });
  }

  const apiKey = process.env.RAPIDAPI_KEY;
  const host = process.env.RAPIDAPI_HOST ?? "adsbexchange-com1.p.rapidapi.com";
  if (!apiKey) {
    throw Object.assign(new Error("RAPIDAPI_KEY not configured in server/.env"), {
      status: 500,
    });
  }

  const dist = Math.min(Math.max(Math.round(radiusNm), 1), 250);
  const url = `https://${host}/v2/lat/${lat}/lon/${lon}/dist/${dist}/`;
  const res = await fetchWithTimeout(url, {
    headers: { "X-RapidAPI-Key": apiKey, "X-RapidAPI-Host": host },
  });
  if (!res.ok) {
    const body = await res.text();
    console.error(`[adsbx] ${res.status}: ${redactSecrets(body).slice(0, 500)}`);
    throw Object.assign(new Error("ADSBExchange request failed"), { status: 502 });
  }

  const data: any = await res.json();
  const list: any[] = data.ac ?? data.aircraft ?? [];
  const ids = new Set<string>();
  const aircraft = list
    .filter((r) => r !== null && typeof r === "object") // one null used to cost the whole list
    .map((r) => normalize(r, lat, lon))
    // NaN fails these too. A distance that is not a number is null by the time it reaches the
    // app, which calls toFixed on it.
    .filter(
      (a) =>
        a.id &&
        Math.abs(a.lat) <= 90 &&
        Math.abs(a.lon) <= 180 &&
        Number.isFinite(a.distanceNm)
    )
    .sort((a, b) => a.distanceNm - b.distanceNm)
    // The app keys its markers and its list by id, so an id may come only once: the nearest.
    .filter((a) => !ids.has(a.id) && ids.add(a.id));

  cache.set(key, aircraft);
  return aircraft;
}

export async function fetchAircraft(
  lat: number,
  lon: number,
  radiusNm: number
): Promise<{ aircraft: Aircraft[]; cached: boolean; stale: boolean }> {
  // Round the cache key so small GPS jitter reuses a recent response.
  const key = `${lat.toFixed(2)}:${lon.toFixed(2)}:${Math.round(radiusNm)}`;
  const hit = cache.get(key);
  if (hit) return { aircraft: hit, cached: true, stale: false };

  try {
    // Coalesce concurrent identical misses onto one upstream call / quota unit.
    const aircraft = await inflight.run(key, () =>
      fetchUpstream(lat, lon, radiusNm, key)
    );
    return { aircraft, cached: false, stale: false };
  } catch (e: any) {
    // Cap hit or upstream blip → serve last-known-good (a few minutes old) if we
    // have it, so the map keeps showing positions instead of a red error banner.
    const stale = cache.getStale(key, STALE_GRACE_MS);
    if (stale) return { aircraft: stale, cached: true, stale: true };
    throw e;
  }
}

export function adsbxRemaining(): number {
  return guard.remaining;
}

/**
 * One-shot connectivity/credentials check, run at server boot so a bad key,
 * corrupted host, or missing subscription is obvious immediately — instead of
 * only surfacing later as "Network request failed" in the app.
 */
export async function selfCheck(): Promise<{ ok: boolean; detail: string }> {
  const apiKey = process.env.RAPIDAPI_KEY;
  const host = process.env.RAPIDAPI_HOST ?? "adsbexchange-com1.p.rapidapi.com";
  if (!apiKey) return { ok: false, detail: "RAPIDAPI_KEY not set in server/.env" };
  try {
    const url = `https://${host}/v2/lat/33.94/lon/-118.40/dist/1/`;
    const res = await fetchWithTimeout(url, {
      headers: { "X-RapidAPI-Key": apiKey, "X-RapidAPI-Host": host },
    });
    if (!res.ok) {
      const body = await res.text();
      return {
        ok: false,
        detail: `HTTP ${res.status}: ${redactSecrets(body).slice(0, 120)}`,
      };
    }
    const data: any = await res.json();
    const n = (data.ac ?? data.aircraft ?? []).length;
    return { ok: true, detail: `reachable (test query returned ${n} aircraft)` };
  } catch (e: any) {
    return { ok: false, detail: e?.message ?? "request failed" };
  }
}
