/**
 * Google Routes API (`computeRoutes`) — a forward-looking ETA for a SPECIFIC departure.
 *
 * With a FUTURE `departureTime` + `trafficModel=BEST_GUESS`, Google returns the typical travel
 * time from its historical **day-of-week + time-of-day** traffic (live traffic blends in more
 * the closer the departure is to now). That makes it the strongest single signal for a fixed
 * future date like a Thanksgiving run — it already encodes the day/time pattern we'd otherwise
 * need months of our own data to learn. `duration` (traffic-aware) vs `staticDuration`
 * (free-flow) → an external Travel-Time Index.
 *
 * Behind `GOOGLE_ROUTES_KEY`; absent key → not configured → clean degrade (never throws into a
 * scorer). Mirrors the AppleEta shape so `etaExternal` treats both providers uniformly.
 */
import { RateGuard, fetchWithTimeout, redactSecrets } from "../cache.js";

const ENDPOINT = "https://routes.googleapis.com/directions/v2:computeRoutes";
const guard = new RateGuard(Number(process.env.GOOGLE_ROUTES_HOURLY_CAP ?? 100));

export interface GoogleEta {
  expectedTravelTimeSeconds: number; // traffic-aware (duration)
  staticTravelTimeSeconds: number; // free-flow (staticDuration)
  distanceMeters: number;
  proxy?: boolean; // true when the requested date was beyond Google's horizon and we queried a
  // nearest equivalent weekday/hour slot instead (a typical-day-of-week proxy)
  departISOUsed?: string; // the departure actually sent to Google
}

const DAY_MS = 86_400_000;
// Beyond this many days out, a target departure is treated as past Google's prediction horizon
// and we query the nearest equivalent weekday/hour slot instead. Env-tunable; conservative so
// the first attempt at the real date still happens (with a proxy retry on failure).
const FORWARD_HORIZON_DAYS = Number(process.env.GOOGLE_FORWARD_HORIZON_DAYS ?? 60);

/** Nearest upcoming datetime matching the target's day-of-week + hour (UTC components — a
 *  typical-weekday proxy), always ≤ 7 days out so it's safely inside Google's horizon. If the
 *  target is already within `horizonDays`, returns it unchanged (proxy:false). Pure. */
export function nearestInHorizonSlot(
  targetMs: number,
  nowMs: number,
  horizonDays: number = FORWARD_HORIZON_DAYS
): { ms: number; proxy: boolean } {
  if (!Number.isFinite(targetMs) || targetMs - nowMs <= horizonDays * DAY_MS)
    return { ms: targetMs, proxy: false };
  const t = new Date(targetMs);
  const dow = t.getUTCDay();
  const c = new Date(nowMs);
  c.setUTCHours(t.getUTCHours(), t.getUTCMinutes(), 0, 0);
  // Advance day-by-day to the next future instant whose UTC weekday matches the target.
  while (c.getTime() <= nowMs + 60_000 || c.getUTCDay() !== dow)
    c.setUTCDate(c.getUTCDate() + 1);
  return { ms: c.getTime(), proxy: true };
}

export function googleRoutesConfigured(): boolean {
  return Boolean(process.env.GOOGLE_ROUTES_KEY);
}
export function googleRoutesRemaining(): number {
  return guard.remaining;
}

/** Parse a Google protobuf duration ("123s" / "123.4s") → seconds. Pure (exported for tests). */
export function parseGoogleDuration(d: unknown): number | null {
  if (typeof d === "number") return Number.isFinite(d) ? d : null;
  if (typeof d !== "string") return null;
  const m = d.match(/^(-?\d+(?:\.\d+)?)s$/);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) ? v : null;
}

/** Build the computeRoutes request body for an OD pair (+ optional future departure). Shared
 *  by fetchGoogleEta and googleProbe so they can't drift. */
function routesBody(
  origin: { lat: number; lon: number },
  destination: { lat: number; lon: number },
  departISO?: string
) {
  const depMs = departISO ? Date.parse(departISO) : NaN;
  const useDepart = Number.isFinite(depMs) && depMs > Date.now() + 60_000;
  return {
    origin: { location: { latLng: { latitude: origin.lat, longitude: origin.lon } } },
    destination: {
      location: { latLng: { latitude: destination.lat, longitude: destination.lon } },
    },
    travelMode: "DRIVE",
    routingPreference: "TRAFFIC_AWARE",
    ...(useDepart
      ? { departureTime: new Date(depMs).toISOString(), trafficModel: "BEST_GUESS" }
      : {}),
  };
}

const ROUTES_HEADERS = (key: string) => ({
  "Content-Type": "application/json",
  "X-Goog-Api-Key": key,
  "X-Goog-FieldMask": "routes.duration,routes.staticDuration,routes.distanceMeters",
});

export interface GoogleProbe {
  configured: boolean;
  ok: boolean;
  status: number | null;
  note: string; // human-readable outcome incl. Google's error text (key not valid / API not
  // enabled / referrer blocked / billing), so /api/monitor/diag explains a null Google directly.
}
/** Live one-shot diagnostic of the Google Routes key — skips our rate guard, surfaces the
 *  raw HTTP status + a redacted body snippet. Never throws. */
export async function googleProbe(
  origin: { lat: number; lon: number },
  destination: { lat: number; lon: number },
  departISO?: string
): Promise<GoogleProbe> {
  const key = process.env.GOOGLE_ROUTES_KEY;
  if (!key)
    return { configured: false, ok: false, status: null, note: "GOOGLE_ROUTES_KEY not set" };
  try {
    const res = await fetchWithTimeout(ENDPOINT, {
      method: "POST",
      headers: ROUTES_HEADERS(key),
      body: JSON.stringify(routesBody(origin, destination, departISO)),
    });
    if (!res.ok) {
      const b = redactSecrets(await res.text()).slice(0, 240);
      return { configured: true, ok: false, status: res.status, note: `HTTP ${res.status}: ${b}` };
    }
    const data: any = await res.json();
    const route = Array.isArray(data?.routes) ? data.routes[0] : null;
    const dur = parseGoogleDuration(route?.duration);
    const stat = parseGoogleDuration(route?.staticDuration);
    return {
      configured: true,
      ok: dur != null && stat != null,
      status: res.status,
      note:
        dur != null && stat != null
          ? `ok (duration ${dur}s / static ${stat}s)`
          : redactSecrets(`200 but no usable route (got: ${JSON.stringify(data).slice(0, 160)})`),
    };
  } catch (e: any) {
    return { configured: true, ok: false, status: null, note: redactSecrets(String(e?.message ?? e)).slice(0, 160) };
  }
}

/** One computeRoutes call → GoogleEta|null. No rate-guard (the caller accounts for it). */
async function tryGoogleRoutes(
  key: string,
  origin: { lat: number; lon: number },
  destination: { lat: number; lon: number },
  departISO: string | undefined,
  proxy: boolean
): Promise<GoogleEta | null> {
  try {
    const res = await fetchWithTimeout(ENDPOINT, {
      method: "POST",
      headers: ROUTES_HEADERS(key),
      body: JSON.stringify(routesBody(origin, destination, departISO)),
    });
    if (!res.ok) {
      console.error(
        `[google-routes] ${res.status}: ${redactSecrets(await res.text()).slice(0, 200)}`
      );
      return null;
    }
    const data: any = await res.json();
    const route = Array.isArray(data?.routes) ? data.routes[0] : null;
    const expected = parseGoogleDuration(route?.duration);
    const stat = parseGoogleDuration(route?.staticDuration);
    const dist = Number(route?.distanceMeters);
    if (expected == null || !(expected > 0) || stat == null || !(stat > 0)) return null;
    return {
      expectedTravelTimeSeconds: expected,
      staticTravelTimeSeconds: stat,
      distanceMeters: Number.isFinite(dist) ? dist : 0,
      proxy,
      departISOUsed: departISO,
    };
  } catch (e: any) {
    console.error(`[google-routes] fetch failed: ${e?.message ?? e}`);
    return null;
  }
}

export async function fetchGoogleEta(
  origin: { lat: number; lon: number },
  destination: { lat: number; lon: number },
  departISO?: string
): Promise<GoogleEta | null> {
  const key = process.env.GOOGLE_ROUTES_KEY;
  if (!key) return null;
  if (!guard.tryConsume()) return null;
  // First try the requested departure (real date when it's near enough, or "now").
  let r = await tryGoogleRoutes(key, origin, destination, departISO, false);
  if (r) return r;
  // If that failed AND a FUTURE date was requested, Google likely rejected the too-far
  // departureTime — retry with the nearest matching weekday/hour slot (a typical-day proxy)
  // so Google still contributes a day-of-week signal months out.
  const depMs = departISO ? Date.parse(departISO) : NaN;
  if (Number.isFinite(depMs) && depMs > Date.now() + 60_000) {
    const slot = nearestInHorizonSlot(depMs, Date.now());
    if (slot.proxy && guard.tryConsume())
      r = await tryGoogleRoutes(
        key,
        origin,
        destination,
        new Date(slot.ms).toISOString(),
        true
      );
  }
  return r;
}
