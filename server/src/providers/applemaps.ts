/**
 * Apple Maps Server API — place search + driving directions.
 * Holds the MapKit private key (never shipped to the app): signs an ES256 JWT
 * "auth token", exchanges it at /v1/token for a short-lived access token, then
 * calls /v1/search and /v1/directions. Directions geometry comes back as
 * already-decoded {latitude, longitude} arrays in `stepPaths`, which we flatten
 * into a polyline the app draws.
 *
 * Docs: https://developer.apple.com/documentation/applemapsserverapi
 */
import jwt from "jsonwebtoken";
import {
  TTLCache,
  RateGuard,
  fetchWithTimeout,
  redactSecrets,
  haversineNm,
} from "../cache.js";

const BASE = "https://maps-api.apple.com";
// Cross-country average incl. stops (~55 mph) — only a fallback when Apple omits a duration.
const DEFAULT_DRIVE_MPS = Number(process.env.ROUTE_AVG_SPEED_MPS ?? 24.6);

export interface PlaceResult {
  name: string;
  address: string;
  lat: number;
  lon: number;
}

export interface RoutePoint {
  lat: number;
  lon: number;
}

export interface RouteResult {
  polyline: RoutePoint[];
  distanceMeters: number;
  durationSeconds: number;
  origin: RoutePoint;
  destination: RoutePoint;
  hasTolls: boolean;
}

const placesCache = new TTLCache<PlaceResult[]>(60_000);
// 30-min TTL: the driving polyline for a given (rounded) origin→destination is a
// stable artifact (roads don't change mid-trip); only the live-traffic ETA drifts,
// and this endpoint returns free-flow geometry/duration, not a live ETA. A longer
// TTL lets a phone that lingers in the same ~1.1km origin cell ride the cache
// instead of re-billing Apple. Also used by the monitor's per-leg buildPolyline.
// At most 12 routes: a coast-to-coast line is tens of thousands of points, so the default of
// 500 entries could use up the instance's memory.
const directionsCache = new TTLCache<RouteResult>(30 * 60_000, 12);
// Short TTL: unlike directions geometry, the live-traffic `expectedTravelTimeSeconds` drifts,
// so we don't want a stale external ETA. ~8 min balances freshness against the Apple cap.
const etasCache = new TTLCache<AppleEta>(Number(process.env.APPLE_ETA_TTL_MS ?? 8 * 60_000));
const guard = new RateGuard(Number(process.env.APPLE_HOURLY_CAP ?? 1000));

export interface AppleEta {
  expectedTravelTimeSeconds: number; // traffic-aware travel time
  staticTravelTimeSeconds: number; // free-flow travel time (no traffic)
  distanceMeters: number;
  cached: boolean;
}

export function appleConfigured(): boolean {
  return Boolean(
    process.env.APPLE_MAPS_KEY_ID &&
      process.env.APPLE_MAPS_TEAM_ID &&
      process.env.APPLE_MAPS_PRIVATE_KEY
  );
}

function privateKeyPem(): string {
  // Render (and most secret stores) keep env values single-line; restore the
  // PEM newlines that were stored as literal "\n".
  return String(process.env.APPLE_MAPS_PRIVATE_KEY ?? "").replace(/\\n/g, "\n");
}

/**
 * Validate that the restored .p8 looks like a PEM private key. Catches the most
 * common deploy mistake (newlines not escaped as "\n", or a truncated paste)
 * with a clear message at startup instead of a cryptic jwt.sign throw later.
 */
export function applePemValid(): boolean {
  const pem = privateKeyPem();
  // The marker lines of a PEM key, made from parts so that a scan for pasted keys does not stop here.
  const marker = (edge: "BEGIN" | "END") => `-----${edge} ${"PRIVATE KEY"}-----`;
  return pem.includes(marker("BEGIN")) && pem.includes(marker("END"));
}

// --- access-token cache (Apple access tokens live ~30 min) ---
let cachedToken: { token: string; expiresAt: number } | null = null;

async function getAccessToken(): Promise<string> {
  if (!appleConfigured()) {
    throw Object.assign(
      new Error(
        "Apple Maps not configured — set APPLE_MAPS_KEY_ID / APPLE_MAPS_TEAM_ID / APPLE_MAPS_PRIVATE_KEY in server/.env"
      ),
      { status: 500 }
    );
  }
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;

  if (!applePemValid()) {
    throw Object.assign(
      new Error(
        "Apple Maps private key is malformed — APPLE_MAPS_PRIVATE_KEY must be the full .p8 PEM with newlines escaped as \\n"
      ),
      { status: 500 }
    );
  }

  // Sign the ES256 auth token: header {alg,typ,kid}, payload {iss,iat,exp}.
  const authToken = jwt.sign({}, privateKeyPem(), {
    algorithm: "ES256",
    keyid: process.env.APPLE_MAPS_KEY_ID,
    issuer: process.env.APPLE_MAPS_TEAM_ID,
    expiresIn: "20m",
  });

  const res = await fetchWithTimeout(`${BASE}/v1/token`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  if (!res.ok) {
    const body = await res.text();
    // 401 here means a bad JWT (key id / team id / key material), which is a
    // server-config problem, not an upstream outage. Log the detail server-side;
    // don't echo the upstream body back to the client.
    console.error(`[applemaps] token ${res.status}: ${redactSecrets(body).slice(0, 500)}`);
    throw Object.assign(new Error("Apple Maps authentication failed"), {
      status: res.status === 401 ? 500 : 502,
    });
  }
  const data: any = await res.json();
  const ttl = Number(data.expiresInSeconds ?? 1800);
  cachedToken = {
    token: String(data.accessToken),
    expiresAt: Date.now() + Math.max(60, ttl - 300) * 1000, // 5-min safety margin
  };
  return cachedToken.token;
}

async function appleGet(path: string): Promise<any> {
  if (!guard.tryConsume()) {
    throw Object.assign(new Error("Apple Maps hourly request cap reached"), {
      status: 429,
    });
  }
  const token = await getAccessToken();
  const res = await fetchWithTimeout(`${BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 401) cachedToken = null; // force a re-mint next call
  if (!res.ok) {
    const body = await res.text();
    console.error(
      `[applemaps] ${res.status} on ${path.split("?")[0]}: ${redactSecrets(body).slice(0, 500)}`
    );
    throw Object.assign(new Error("Apple Maps request failed"), { status: 502 });
  }
  return res.json();
}

/** Place search → list of {name, address, lat, lon}. Biased toward `near` when given. */
export async function searchPlaces(
  q: string,
  near?: { lat: number; lon: number }
): Promise<{ results: PlaceResult[]; cached: boolean }> {
  const key = `${q.toLowerCase()}|${
    near ? `${near.lat.toFixed(2)},${near.lon.toFixed(2)}` : ""
  }`;
  const hit = placesCache.get(key);
  if (hit) return { results: hit, cached: true };

  const params = new URLSearchParams({ q });
  if (near) params.set("userLocation", `${near.lat},${near.lon}`);
  const data = await appleGet(`/v1/search?${params.toString()}`);

  // /v1/search returns coordinate.{latitude,longitude}; normalize defensively in
  // case Apple hands back the autocomplete shape (location.{lat,lng}).
  const results: PlaceResult[] = (data.results ?? [])
    .map((r: any): PlaceResult | null => {
      const c = r.coordinate ?? r.location ?? null;
      const lat = c ? Number(c.latitude ?? c.lat) : NaN;
      const lon = c ? Number(c.longitude ?? c.lng) : NaN;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      const address = Array.isArray(r.formattedAddressLines)
        ? r.formattedAddressLines.join(", ")
        : Array.isArray(r.displayLines)
          ? r.displayLines.slice(1).join(", ")
          : "";
      const name =
        r.name ?? (Array.isArray(r.displayLines) ? r.displayLines[0] : "") ?? "";
      return { name: String(name), address, lat, lon };
    })
    .filter((x: PlaceResult | null): x is PlaceResult => x != null)
    .slice(0, 8);

  placesCache.set(key, results);
  return { results, cached: false };
}

/** Apple `/v1/etas` — traffic-aware (`expectedTravelTimeSeconds`) AND free-flow
 *  (`staticTravelTimeSeconds`) travel time for an origin→destination, anchored to `departISO`
 *  when it's in the future. Their ratio (expected ÷ static) is an INDEPENDENT external
 *  Travel-Time-Index baseline — on the SAME credentials as directions, so no new vendor. Used
 *  to measure how far our learned ETA factor deviates from a third party (sanity-check, and an
 *  optional blend). Returns null on any failure / not configured — never throws into a scorer. */
export async function fetchEta(
  origin: { lat: number; lon: number },
  destination: { lat: number; lon: number },
  departISO?: string
): Promise<AppleEta | null> {
  if (!appleConfigured()) return null;
  // Only anchor to a FUTURE departure (Apple ignores/!rejects past times); bucket to ~10 min
  // so a chosen leaving-time reuses the cache instead of re-billing Apple every call.
  const depMs = departISO ? Date.parse(departISO) : NaN;
  const useDepart = Number.isFinite(depMs) && depMs > Date.now() + 60_000;
  const depBucket = useDepart ? Math.round(depMs / 600_000) : 0;
  const key = `${origin.lat.toFixed(2)},${origin.lon.toFixed(2)}|${destination.lat.toFixed(
    3
  )},${destination.lon.toFixed(3)}|${depBucket}`;
  const hit = etasCache.get(key);
  if (hit) return { ...hit, cached: true };

  const params = new URLSearchParams({
    origin: `${origin.lat},${origin.lon}`,
    destinations: `${destination.lat},${destination.lon}`,
    transportType: "Automobile",
  });
  if (useDepart) params.set("departureDate", new Date(depMs).toISOString());
  try {
    const data = await appleGet(`/v1/etas?${params.toString()}`);
    const e = Array.isArray(data?.etas) ? data.etas[0] : null;
    const expected = Number(e?.expectedTravelTimeSeconds);
    const stat = Number(e?.staticTravelTimeSeconds);
    const dist = Number(e?.distanceMeters);
    if (!Number.isFinite(expected) || !(expected > 0) || !Number.isFinite(stat) || !(stat > 0))
      return null;
    const v: AppleEta = {
      expectedTravelTimeSeconds: expected,
      staticTravelTimeSeconds: stat,
      distanceMeters: Number.isFinite(dist) ? dist : 0,
      cached: false,
    };
    etasCache.set(key, v);
    return v;
  } catch (e: any) {
    console.error(`[applemaps] etas failed: ${e?.message ?? e}`);
    return null;
  }
}

/** Thin a line to at most `max` points (2 or more), evenly, keeping both ends. A line already
 *  that short is returned as it is. The input is never changed: the cache holds it in full. */
export function thinLine(line: RoutePoint[], max: number): RoutePoint[] {
  if (line.length <= max) return line;
  const out: RoutePoint[] = [];
  for (let i = 0; i < max; i++) {
    out.push(line[Math.round((i * (line.length - 1)) / (max - 1))]);
  }
  return out;
}

/** Driving (or walking/cycling) directions → a flattened polyline + distance/ETA. */
export async function fetchDirections(
  origin: { lat: number; lon: number },
  destination: { lat: number; lon: number },
  mode: "Automobile" | "Walking" | "Cycling" = "Automobile"
): Promise<{ route: RouteResult; cached: boolean }> {
  // Coarsen the ORIGIN to ~1.1km (toFixed(2)) so a moving vehicle reuses the
  // cached polyline instead of re-fetching every ~110m; keep the DESTINATION
  // precise since it's a fixed picked place.
  const key = `${origin.lat.toFixed(2)},${origin.lon.toFixed(2)}:${destination.lat.toFixed(
    3
  )},${destination.lon.toFixed(3)}:${mode}`;
  const hit = directionsCache.get(key);
  if (hit) return { route: hit, cached: true };

  const params = new URLSearchParams({
    origin: `${origin.lat},${origin.lon}`,
    destination: `${destination.lat},${destination.lon}`,
    transportType: mode,
  });
  const data = await appleGet(`/v1/directions?${params.toString()}`);

  const route0 = (data.routes ?? [])[0];
  if (!route0) throw Object.assign(new Error("No route found"), { status: 404 });

  const steps: any[] = data.steps ?? [];
  const stepPaths: any[][] = data.stepPaths ?? [];
  const stepIdxs: number[] = Array.isArray(route0.stepIndexes)
    ? route0.stepIndexes
    : steps.map((_, i) => i);

  // Walk this route's steps → their geometry in stepPaths → one flat polyline.
  const polyline: RoutePoint[] = [];
  for (const si of stepIdxs) {
    const step = steps[si];
    if (!step) continue;
    const path = stepPaths[step.stepPathIndex];
    if (!Array.isArray(path)) continue;
    for (const p of path) {
      const lat = Number(p.latitude ?? p.lat);
      const lon = Number(p.longitude ?? p.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const last = polyline[polyline.length - 1];
      if (last && last.lat === lat && last.lon === lon) continue; // dedupe joints
      polyline.push({ lat, lon });
    }
  }

  // A route with no drivable geometry (Apple can return this for non-routable
  // destinations) would otherwise surface in the app as a phantom ETA with no
  // line drawn — treat it as "no route" so the route panel shows its error state.
  if (polyline.length < 2) {
    throw Object.assign(new Error("No drivable route found"), { status: 404 });
  }

  // Apple occasionally omits distance/duration on an otherwise-drivable route. A phantom 0
  // would poison downstream ETA math (the route-recommendation pro-rates by durationSeconds
  // and the time/fuel free-flow baseline divides by it), so derive sane positives from the
  // geometry rather than trusting a 0/NaN.
  let distanceMeters = Number(route0.distanceMeters);
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) {
    let nm = 0;
    for (let i = 1; i < polyline.length; i++)
      nm += haversineNm(
        polyline[i - 1].lat,
        polyline[i - 1].lon,
        polyline[i].lat,
        polyline[i].lon
      );
    distanceMeters = nm * 1852;
  }
  let durationSeconds = Number(route0.durationSeconds);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    durationSeconds = distanceMeters / DEFAULT_DRIVE_MPS; // ~55 mph cross-country avg
  }
  const route: RouteResult = {
    polyline,
    distanceMeters,
    durationSeconds,
    origin,
    destination,
    hasTolls: Boolean(route0.hasTolls),
  };
  directionsCache.set(key, route);
  return { route, cached: false };
}

export function appleRemaining(): number {
  return guard.remaining;
}
