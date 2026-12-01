/**
 * Gas stations along a driving route — via TomTom Search "Along Route Search".
 * Reuses the existing TOMTOM_KEY: TomTom keys carry a set of "assigned products" and
 * default keys are created with ALL APIs assigned, so the key already doing Traffic
 * Incidents + Flow almost certainly covers Search too — no separate enablement step.
 * (If it 403s, check the key's assigned products in the TomTom dashboard.) Optional
 * brandSet filtering (Shell/Chevron/Pilot/…) keeps the marker count down BEFORE
 * results reach the map, so the already-busy display stays clean. Degrades
 * gracefully: a missing key, a cap, a 403, or any upstream failure just yields an
 * empty list — the rest of the app is unaffected.
 *
 * One POST call per fetch: the route polyline (downsampled) goes in the body and
 * TomTom returns up to `limit` stations spread along it, each carrying a detourTime
 * so off-route results are bounded by maxDetourTime. The destination-overlay route
 * this serves is regional (the /api/route-fuel handler enforces the same ≤3° span
 * cap as /api/route-conditions), so a single call with spreadingMode=auto covers it.
 */
import {
  TTLCache,
  RateGuard,
  SingleFlight,
  fetchWithTimeout,
  redactSecrets,
} from "../cache.js";

export interface FuelStation {
  id: string;
  name: string;
  brand: string | null;
  lat: number;
  lon: number;
  detourMin: number; // minutes off the route to reach it (TomTom detourTime)
}

const FUEL_CATEGORY = "7311"; // TomTom "Petrol/Gasoline Station" category code
const FUEL_LIMIT = Math.min(20, Number(process.env.TOMTOM_FUEL_LIMIT ?? 20)); // TomTom caps at 20
const FUEL_MAX_DETOUR_S = Math.min(
  3600,
  Number(process.env.TOMTOM_FUEL_MAX_DETOUR_S ?? 600)
); // ≤10 min off-route by default (TomTom hard max 3600)
const FUEL_ROUTE_MAX_POINTS = Number(process.env.TOMTOM_FUEL_ROUTE_POINTS ?? 100);

const fuelGuard = new RateGuard(Number(process.env.TOMTOM_FUEL_CAP ?? 60));
const fuelCache = new TTLCache<FuelStation[]>(5 * 60_000, 120); // 5 min
const fuelInflight = new SingleFlight<FuelStation[]>();

/** Fuel search can use a dedicated key (TOMTOM_SEARCH_KEY) so the Search product has
 *  its own quota, falling back to the shared TOMTOM_KEY. */
function fuelKey(): string | undefined {
  return process.env.TOMTOM_SEARCH_KEY || process.env.TOMTOM_KEY || undefined;
}
export function fuelConfigured(): boolean {
  return Boolean(fuelKey());
}
export function fuelRemaining(): number {
  return fuelGuard.remaining;
}

function num(v: unknown): number | null {
  const n = typeof v === "string" ? parseFloat(v) : (v as number);
  return Number.isFinite(n) ? n : null;
}

/** Reduce a dense polyline to ≤ maxPoints evenly-spaced points (keeps both ends).
 *  Bounds the request body and keeps the route within TomTom's point budget. */
function downsample(
  poly: { lat: number; lon: number }[],
  maxPoints: number
): { lat: number; lon: number }[] {
  if (poly.length <= maxPoints) return poly;
  const step = Math.ceil(poly.length / maxPoints);
  const out: { lat: number; lon: number }[] = [];
  for (let i = 0; i < poly.length; i += step) out.push(poly[i]);
  const last = poly[poly.length - 1];
  if (out[out.length - 1] !== last) out.push(last);
  return out;
}

/** Normalize/clean the brand list the client sent into TomTom brandSet entries. */
function normalizeBrands(brands: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const b of brands) {
    const s = String(b ?? "").trim();
    if (!s || s.length > 40) continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
    if (out.length >= 12) break;
  }
  return out;
}

function cacheKey(
  route: { lat: number; lon: number }[],
  brandSet: string[]
): string {
  const a = route[0];
  const z = route[route.length - 1];
  return (
    `${a.lat.toFixed(2)},${a.lon.toFixed(2)}|${z.lat.toFixed(2)},${z.lon.toFixed(2)}` +
    `|${route.length}|${brandSet.map((b) => b.toLowerCase()).sort().join(",")}`
  );
}

function dedupe(list: FuelStation[]): FuelStation[] {
  const byId = new Map<string, FuelStation>();
  for (const s of list) if (!byId.has(s.id)) byId.set(s.id, s);
  return [...byId.values()];
}

async function searchAlongRoute(
  route: { lat: number; lon: number }[],
  brandSet: string[]
): Promise<FuelStation[]> {
  const k = fuelKey()!;
  const params = new URLSearchParams({
    key: k,
    maxDetourTime: String(FUEL_MAX_DETOUR_S),
    limit: String(FUEL_LIMIT),
    categorySet: FUEL_CATEGORY,
    spreadingMode: "auto", // spread results along the route, not clustered at the start
  });
  if (brandSet.length) params.set("brandSet", brandSet.join(","));
  // {query} is required in the path; the categorySet constrains to fuel POIs.
  const url = `https://api.tomtom.com/search/2/searchAlongRoute/fuel.json?${params.toString()}`;
  const body = JSON.stringify({
    route: { points: route.map((p) => ({ lat: p.lat, lon: p.lon })) },
  });
  try {
    const res = await fetchWithTimeout(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    if (!res.ok) {
      console.error(
        `[tomtom-fuel] ${res.status}: ${redactSecrets(await res.text()).slice(0, 300)}`
      );
      return [];
    }
    const data: any = await res.json();
    const out: FuelStation[] = [];
    for (const r of data.results ?? []) {
      const lat = num(r.position?.lat);
      const lon = num(r.position?.lon);
      if (lat == null || lon == null) continue;
      const brand = r.poi?.brands?.[0]?.name
        ? String(r.poi.brands[0].name)
        : null;
      out.push({
        id: `tt-fuel-${r.id ?? `${lat.toFixed(5)},${lon.toFixed(5)}`}`,
        name: String(r.poi?.name ?? brand ?? "Gas station"),
        brand,
        lat,
        lon,
        detourMin: Math.max(0, Math.round((num(r.detourTime) ?? 0) / 60)),
      });
    }
    return dedupe(out);
  } catch (e: any) {
    console.error(
      `[tomtom-fuel] fetch failed: ${redactSecrets(String(e?.message ?? e))}`
    );
    return [];
  }
}

/** Gas stations along the route, optionally filtered to the given brands. Cached
 *  5 min, hourly-capped, single-flighted. Safe: returns [] on any failure. */
export async function fetchFuelAlongRoute(
  polyline: { lat: number; lon: number }[],
  brands: string[] = []
): Promise<FuelStation[]> {
  if (!fuelConfigured() || polyline.length < 2) return [];
  const route = downsample(polyline, FUEL_ROUTE_MAX_POINTS);
  const brandSet = normalizeBrands(brands);
  const key = cacheKey(route, brandSet);
  const cached = fuelCache.get(key);
  if (cached) return cached;
  return fuelInflight.run(key, async () => {
    if (!fuelGuard.tryConsume()) return fuelCache.getStale(key, 5 * 60_000) ?? [];
    const out = await searchAlongRoute(route, brandSet);
    fuelCache.set(key, out);
    return out;
  });
}
