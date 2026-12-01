import { API_BASE_URL, API_KEY, NO_SERVER_MESSAGE, SERVER_CONFIGURED } from "./config";
import {
  AircraftPhoto,
  AircraftResponse,
  Coords,
  FlightDetail,
  FuelResponse,
  HeatResponse,
  PlaceSearchResponse,
  RouteConditions,
  RouteObservation,
  RoutePoliceResponse,
  RouteRecommendation,
  RouteResult,
  RouteTrend,
  SavedRoute,
} from "./types";

// Node fetch / RN fetch never time out on their own. The free-tier proxy can take
// ~30 s to wake from sleep, so the cap must comfortably exceed that — a shorter
// timeout would kill every cold request. Manual AbortController (RN lacks
// AbortSignal.timeout on Hermes).
const REQUEST_TIMEOUT_MS = 40_000;

/** A build with no server address makes no request at all: it says so instead. */
function requireServer(): void {
  if (!SERVER_CONFIGURED) throw new Error(NO_SERVER_MESSAGE);
}

async function getJson<T>(url: string): Promise<T> {
  requireServer();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: API_KEY ? { "X-API-Key": API_KEY } : undefined,
      signal: controller.signal,
    });
  } catch (e: any) {
    if (e?.name === "AbortError") {
      throw new Error("Server timed out — it may be waking up; try again.");
    }
    throw new Error(e?.message ?? "Network request failed");
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as any)?.error ?? `Server responded ${res.status}`);
  }
  return res.json() as Promise<T>;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  requireServer();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(API_KEY ? { "X-API-Key": API_KEY } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e: any) {
    if (e?.name === "AbortError") {
      throw new Error("Server timed out — it may be waking up; try again.");
    }
    throw new Error(e?.message ?? "Network request failed");
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as any)?.error ?? `Server responded ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export function fetchAircraft(
  center: Coords,
  radiusNm: number
): Promise<AircraftResponse> {
  const url = `${API_BASE_URL}/api/aircraft?lat=${center.lat}&lon=${center.lon}&radius=${Math.round(
    radiusNm
  )}`;
  return getJson<AircraftResponse>(url);
}

export function fetchFlightDetail(ident: string): Promise<FlightDetail> {
  const url = `${API_BASE_URL}/api/flight/${encodeURIComponent(ident)}`;
  return getJson<FlightDetail>(url);
}

export function fetchAircraftPhoto(hex: string): Promise<AircraftPhoto> {
  return getJson<AircraftPhoto>(
    `${API_BASE_URL}/api/aircraft/${encodeURIComponent(hex)}/photo`
  );
}

export function fetchRouteConditions(
  polyline: Coords[],
  // Optional server-side alert-type filter. The app normally filters client-side
  // (instant, no refetch) and omits this, but the endpoint supports it for other
  // callers / future use.
  kinds?: string[]
): Promise<RouteConditions> {
  return postJson<RouteConditions>(`${API_BASE_URL}/api/route-conditions`, {
    polyline,
    ...(kinds && kinds.length ? { kinds } : {}),
  });
}

// Incidents within a map-viewport bounding box (GET variant — no route corridor
// filter; returns everything in the box). Used for the "show what's happening in
// the visible area" overlay while a route is active. Like the route path, the app
// filters by kind client-side, so kinds is omitted here.
export function fetchAreaConditions(bbox: {
  minLat: number;
  minLon: number;
  maxLat: number;
  maxLon: number;
}): Promise<RouteConditions> {
  const { minLat, minLon, maxLat, maxLon } = bbox;
  return getJson<RouteConditions>(
    `${API_BASE_URL}/api/route-conditions?minLat=${minLat}&minLon=${minLon}&maxLat=${maxLat}&maxLon=${maxLon}`
  );
}

// Gas stations along the active route. `brands` is the list of TomTom brand-name
// strings to filter to (empty = all). Returns { stations, configured }; configured
// is false until the TomTom Search product is enabled, so the UI can stay quiet.
export function fetchRouteFuel(
  polyline: Coords[],
  brands?: string[]
): Promise<FuelResponse> {
  return postJson<FuelResponse>(`${API_BASE_URL}/api/route-fuel`, {
    polyline,
    ...(brands && brands.length ? { brands } : {}),
  });
}

export function fetchHealth(): Promise<unknown> {
  return getJson(`${API_BASE_URL}/api/health`);
}

export interface ChangelogEntry {
  version: string;
  date: string;
  notes: string[];
}

/** A data provider the server is set up to use. */
export interface Credit {
  id: string;
  name: string;
  /** What the server uses it for. */
  use: string;
  url: string;
}

export interface VersionInfo {
  serverVersion: string;
  changelog: ChangelogEntry[];
  /** Missing from an older server. It is the server's word, not the app's: check it before use. */
  credits?: Credit[];
}

/** Server version + changelog — drives the "What's New" card for backend updates. */
export function fetchVersion(): Promise<VersionInfo> {
  return getJson<VersionInfo>(`${API_BASE_URL}/api/version`);
}

async function sendJson<T>(
  method: string,
  url: string,
  body?: unknown
): Promise<T> {
  requireServer();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(API_KEY ? { "X-API-Key": API_KEY } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (e: any) {
    if (e?.name === "AbortError")
      throw new Error("Server timed out — it may be waking up; try again.");
    throw new Error(e?.message ?? "Network request failed");
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const b = await res.json().catch(() => ({}));
    throw new Error((b as any)?.error ?? `Server responded ${res.status}`);
  }
  return res.json() as Promise<T>;
}

// --- Saved monitored routes + their accumulated police-presence heat ---
export function fetchRoutes(): Promise<{ routes: SavedRoute[]; max: number }> {
  return getJson(`${API_BASE_URL}/api/routes`);
}
export function putRoute(
  id: string,
  name: string,
  waypoints: Coords[]
): Promise<{ route: SavedRoute }> {
  return sendJson("PUT", `${API_BASE_URL}/api/routes/${encodeURIComponent(id)}`, {
    name,
    waypoints,
  });
}
export function deleteRoute(id: string): Promise<{ deleted: boolean }> {
  return sendJson("DELETE", `${API_BASE_URL}/api/routes/${encodeURIComponent(id)}`);
}
export function fetchRoutePolicePresence(
  id: string
): Promise<RoutePoliceResponse> {
  return getJson(
    `${API_BASE_URL}/api/route-police-presence?id=${encodeURIComponent(id)}`
  );
}
export function fetchRouteRecommendation(
  departISO?: string,
  profile?: string
): Promise<RouteRecommendation> {
  const params = new URLSearchParams();
  if (departISO) params.set("departISO", departISO);
  if (profile) params.set("profile", profile);
  const q = params.toString();
  return getJson(
    `${API_BASE_URL}/api/route-recommendation${q ? `?${q}` : ""}`
  );
}
export function fetchRouteTrend(id: string): Promise<RouteTrend> {
  return getJson(
    `${API_BASE_URL}/api/route-trend?id=${encodeURIComponent(id)}`
  );
}

// Report a real measured run so the server can calibrate its ETA model against ground truth.
// Best-effort, called at run end; the server derives the free-flow baseline from the route.
export function postRouteObservation(
  o: RouteObservation
): Promise<{ ok: boolean; tti: number; source: string }> {
  return postJson(`${API_BASE_URL}/api/route-observation`, o);
}

// Cannonball live-map upload (one batch of GPS fixes, trip events and phone health; see
// cannonballUplink.ts for the message shape). Unlike every helper above, this one NEVER
// throws and hands back the HTTP status: the uplink's retry rules are keyed off the status
// (drop the batch only on 400, split on 413, keep it on every other status or no network), and
// it runs inside the background location task, where an escaped rejection must not happen.
// A network error or a timeout comes back as status 0. The timeout is short (12 s, not the
// 40 s above) because a batch that misses its turn is simply retried with the next one.
export async function postTrackBatch(
  body: unknown,
  timeoutMs = 12_000
): Promise<{ status: number; json: any | null }> {
  // No server in this build: the same answer as "no connection", so the uplink keeps what
  // it has (it drops a batch only on a 400) and nothing is sent anywhere.
  if (!SERVER_CONFIGURED) return { status: 0, json: null };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${API_BASE_URL}/api/track/ingest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(API_KEY ? { "X-API-Key": API_KEY } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    // Error replies carry JSON too ({ ok: false, error }); a body that isn't JSON is null.
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  } catch {
    return { status: 0, json: null };
  } finally {
    clearTimeout(timer);
  }
}

// Historical patrol-risk heat for the visible map area. Pass `near` (current GPS) to
// also get the risk level for the cell you're in. Served from the proxy's local grid
// (no upstream cost), so it's cheap to refetch as the map follows you.
export function fetchAircraftHeat(
  bbox: { minLat: number; minLon: number; maxLat: number; maxLon: number },
  near?: Coords,
  // When true, ask the server for ONLY the current-cell risk (no cell grid) — used
  // when the visual heat layer is off but the very-frequent-reports alert needs the risk.
  riskOnly?: boolean
): Promise<HeatResponse> {
  const { minLat, minLon, maxLat, maxLon } = bbox;
  const at = near ? `&lat=${near.lat}&lon=${near.lon}` : "";
  const ro = riskOnly ? "&riskOnly=1" : "";
  return getJson<HeatResponse>(
    `${API_BASE_URL}/api/aircraft-heat?minLat=${minLat}&minLon=${minLon}&maxLat=${maxLat}&maxLon=${maxLon}${at}${ro}`
  );
}

export function searchPlaces(
  q: string,
  near?: Coords
): Promise<PlaceSearchResponse> {
  const bias = near ? `&lat=${near.lat}&lon=${near.lon}` : "";
  return getJson<PlaceSearchResponse>(
    `${API_BASE_URL}/api/place/search?q=${encodeURIComponent(q)}${bias}`
  );
}

export function fetchDirections(
  origin: Coords,
  dest: Coords,
  mode = "Automobile"
): Promise<RouteResult> {
  return getJson<RouteResult>(
    `${API_BASE_URL}/api/directions?olat=${origin.lat}&olon=${origin.lon}&dlat=${dest.lat}&dlon=${dest.lon}&mode=${mode}`
  );
}
