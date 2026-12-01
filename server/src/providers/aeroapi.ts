/**
 * FlightAware AeroAPI — on-demand enrichment.
 * Called ONLY when the user taps a specific flight, to keep the free-tier
 * cost/quota low. Looks up route, airline, aircraft, and scheduled times.
 */
import {
  TTLCache,
  RateGuard,
  SingleFlight,
  fetchWithTimeout,
  redactSecrets,
} from "../cache.js";

export interface FlightDetail {
  ident: string;
  registration: string | null;
  aircraftType: string | null;
  airline: string | null;
  origin: Airport | null;
  destination: Airport | null;
  scheduledOut: string | null; // gate departure
  estimatedOut: string | null;
  scheduledIn: string | null; // gate arrival
  estimatedIn: string | null;
  status: string | null;
  progressPercent: number | null;
}

interface Airport {
  code: string | null;
  name: string | null;
  city: string | null;
}

// 5-min TTL: route/airline/origin/destination are stable over a flight, and
// tap-to-enrich doesn't need second-level freshness (progressPercent is the only
// fast-moving field). Longer TTL collapses repeated taps of the same flight within
// a viewing session onto one paid call.
const cache = new TTLCache<FlightDetail | null>(5 * 60_000);
// Coalesce concurrent identical taps onto one in-flight upstream call so two users
// (or a double-tap) tapping the same flight consume a single AeroAPI quota unit.
const inflight = new SingleFlight<FlightDetail | null>();
const guard = new RateGuard(Number(process.env.AEROAPI_HOURLY_CAP ?? 100));

function airport(a: any): Airport | null {
  if (!a) return null;
  return {
    code: a.code ?? a.code_iata ?? a.code_icao ?? null,
    name: a.name ?? null,
    city: a.city ?? null,
  };
}

export async function fetchFlightDetail(
  ident: string
): Promise<FlightDetail | null> {
  const key = ident.toUpperCase();
  const hit = cache.get(key);
  if (hit !== undefined) return hit; // null is a valid cached "no data"

  return inflight.run(key, async () => {
    // Re-check inside the single-flight: a concurrent caller may have populated the
    // cache while we waited for the lock, so we don't burn a second quota unit.
    const cached = cache.get(key);
    if (cached !== undefined) return cached;

    if (!guard.tryConsume()) {
      throw Object.assign(new Error("AeroAPI hourly request cap reached"), {
        status: 429,
      });
    }

    const apiKey = process.env.AEROAPI_KEY;
    if (!apiKey) {
      throw Object.assign(new Error("AEROAPI_KEY not configured in server/.env"), {
        status: 500,
      });
    }

    const url = `https://aeroapi.flightaware.com/aeroapi/flights/${encodeURIComponent(
      ident
    )}`;
    const res = await fetchWithTimeout(url, { headers: { "x-apikey": apiKey } });

    if (res.status === 404) {
      cache.set(key, null);
      return null;
    }
    if (!res.ok) {
      const body = await res.text();
      console.error(`[aeroapi] ${res.status}: ${redactSecrets(body).slice(0, 500)}`);
      throw Object.assign(new Error("AeroAPI request failed"), { status: 502 });
    }

    const data: any = await res.json();
    const flights: any[] = data.flights ?? [];
    if (!flights.length) {
      cache.set(key, null);
      return null;
    }

    // Prefer an active/known flight over a scheduled-only stub.
    const f =
      flights.find((x) => !x.cancelled && (x.actual_off || x.estimated_off)) ??
      flights[0];

    const detail: FlightDetail = {
      ident: f.ident ?? ident,
      registration: f.registration ?? null,
      aircraftType: f.aircraft_type ?? null,
      airline: f.operator ?? f.operator_iata ?? null,
      origin: airport(f.origin),
      destination: airport(f.destination),
      scheduledOut: f.scheduled_out ?? null,
      estimatedOut: f.estimated_out ?? null,
      scheduledIn: f.scheduled_in ?? null,
      estimatedIn: f.estimated_in ?? null,
      status: f.status ?? null,
      progressPercent:
        typeof f.progress_percent === "number" ? f.progress_percent : null,
    };

    cache.set(key, detail);
    return detail;
  });
}

export function aeroapiRemaining(): number {
  return guard.remaining;
}
