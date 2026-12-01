/**
 * Road incidents along a route — AGGREGATED from TomTom + HERE (+ optionally
 * Waze). All configured providers are queried in parallel for a bounding box,
 * normalized to a common shape, and de-duplicated (an incident reported by more
 * than one source → one entry carrying every source). Degrades gracefully: a
 * missing key or a failed upstream just drops that provider; only if every
 * CONFIGURED provider fails do we 502.
 *
 * TomTom and HERE carry no police reports. The Waze source (off by default, gated
 * by WAZE_ENABLED; see the Waze section below) adds drivers' police and hazard
 * reports. When it fails, the other feeds still answer.
 */
import {
  TTLCache,
  RateGuard,
  SingleFlight,
  haversineNm,
  fetchWithTimeout,
  redactSecrets,
} from "../cache.js";
import { recordWazeCalls } from "../wazeBudget.js";

export type IncidentKind =
  | "accident"
  | "jam"
  | "closure"
  | "roadworks"
  | "hazard"
  | "weather"
  | "police"
  | "event";
export type Severity = "low" | "minor" | "major" | "critical";
export type IncidentSource = "tomtom" | "here" | "waze";

export interface RoadIncident {
  id: string;
  kind: IncidentKind;
  severity: Severity;
  lat: number;
  lon: number;
  description: string;
  sources: IncidentSource[];
  geometry?: { lat: number; lon: number }[]; // for closures/jams with a line shape
  delaySec?: number; // TomTom-reported expected delay (s) for this incident, when known
}

export interface BBox {
  minLat: number;
  minLon: number;
  maxLat: number;
  maxLon: number;
}

// 90 s. At most 40 areas here and in roadCache below: an entry holds every incident of its box
// with its line, the cache never drops an expired one by itself, and a map that follows the car
// makes a new box every 0.05 degree, so 200 could grow to hundreds of megabytes. Two phones look
// at a handful of boxes in 90 s, and nothing here reads an entry after that.
const INCIDENT_CACHE_MAX = 40;
const cache = new TTLCache<RoadIncident[]>(90_000, INCIDENT_CACHE_MAX);
const inflight = new SingleFlight<RoadIncident[]>();
const tomtomGuard = new RateGuard(Number(process.env.TOMTOM_HOURLY_CAP ?? 80));
const hereGuard = new RateGuard(Number(process.env.HERE_HOURLY_CAP ?? 120));
const wazeGuard = new RateGuard(Number(process.env.WAZE_HOURLY_CAP ?? 60));
// Traffic FLOW (congestion) — separate from the incident feed above, with its own
// hourly cap so flow sampling can't starve incident sampling (shared TomTom account).
const flowGuard = new RateGuard(Number(process.env.TOMTOM_FLOW_CAP ?? 80));
const flowCache = new TTLCache<TrafficFlow>(60_000, 300);
const flowInflight = new SingleFlight<TrafficFlow | null>();
const TRAFFIC_JAM_RATIO = Number(process.env.ROUTE_TRAFFIC_JAM_RATIO ?? 0.6);
// Jam color bands keyed off the REAL delay (seconds) the provider reports, not the
// coarse magnitudeOfDelay enum — that enum graded routine slowdowns as "major"
// (orange), which painted long routes orange almost end-to-end. All env-tunable.
const JAM_MINOR_DELAY_S = Number(process.env.ROUTE_JAM_MINOR_DELAY_S ?? 180); // ≥3 min → yellow
const JAM_MAJOR_DELAY_S = Number(process.env.ROUTE_JAM_MAJOR_DELAY_S ?? 600); // ≥10 min → orange
const JAM_CRITICAL_DELAY_S = Number(process.env.ROUTE_JAM_CRITICAL_DELAY_S ?? 1500); // ≥25 min → red
// Jams with a KNOWN delay below this are dropped (not drawn) so brief slowdowns
// don't paint the route. 0 disables dropping; unknown-delay jams are always kept.
const JAM_MIN_DRAW_DELAY_S = Number(process.env.ROUTE_JAM_MIN_DELAY_S ?? 0);
// Set ROUTE_JAM_DEBUG=true to log each incident's kind/magnitude/delay/severity so
// the delay bands above can be tuned from real route data, then turn it back off.
const JAM_DEBUG = String(process.env.ROUTE_JAM_DEBUG ?? "").toLowerCase() === "true";
// Corridor half-width: incidents within this many nm of the route line are kept
// (and the fetch bbox is padded to match). ~4.3 nm ≈ 5 statute miles. Tune via
// the ROUTE_CORRIDOR_NM env var without a code change.
const CORRIDOR_NM = Number(process.env.ROUTE_CORRIDOR_NM ?? 4.3);

export function tomtomConfigured(): boolean {
  return Boolean(process.env.TOMTOM_KEY);
}
export function hereConfigured(): boolean {
  return Boolean(process.env.HERE_API_KEY);
}
export function tomtomRemaining(): number {
  return tomtomGuard.remaining;
}
export function hereRemaining(): number {
  return hereGuard.remaining;
}

// --- Feed health ---
// What each licensed incident feed has actually done since boot. "skipped" = its hourly
// cap refused the call, so the feed was never asked; "failed" = asked, and it errored.
// Kept so a caller can tell "no incidents" from "nobody answered", and so
// /api/monitor/diag can show a feed that is down (e.g. a provider that answers every call
// with 403) directly, instead of leaving it to be inferred from a score that quietly drifts.
export interface FeedHealth {
  ok: number;
  failed: number;
  skipped: number;
  lastOkAt: number | null;
  lastFailAt: number | null;
  lastStatus: number | null; // HTTP status of the latest call (null = it never got one)
  lastError: string | null; // redacted note from the latest failure
}
const newFeedHealth = (): FeedHealth => ({
  ok: 0,
  failed: 0,
  skipped: 0,
  lastOkAt: null,
  lastFailAt: null,
  lastStatus: null,
  lastError: null,
});
const tomtomHealth = newFeedHealth();
const hereHealth = newFeedHealth();

/** Since-boot record of the two licensed incident feeds, all callers combined. */
export function incidentFeedHealth(): { tomtom: FeedHealth; here: FeedHealth } {
  return { tomtom: { ...tomtomHealth }, here: { ...hereHealth } };
}

/** Run one feed call under its hourly cap and record the outcome. Resolves null when the
 *  cap refused the call — the feed was NOT asked, which is different from "asked, and
 *  found nothing" ([]). Rethrows the feed's own error when the call failed. */
async function viaFeed(
  health: FeedHealth,
  guard: RateGuard,
  call: () => Promise<RoadIncident[]>
): Promise<RoadIncident[] | null> {
  if (!guard.tryConsume()) {
    health.skipped += 1;
    return null;
  }
  try {
    const out = await call();
    health.ok += 1;
    health.lastOkAt = Date.now();
    health.lastStatus = 200;
    return out;
  } catch (e: any) {
    health.failed += 1;
    health.lastFailAt = Date.now();
    health.lastStatus = typeof e?.upstreamStatus === "number" ? e.upstreamStatus : null;
    health.lastError = redactSecrets(String(e?.upstreamNote ?? e?.message ?? e)).slice(0, 200);
    throw e;
  }
}

// --- Traffic-flow (congestion) config + result shape ---
export interface TrafficFlow {
  congested: boolean; // currentSpeed below ROUTE_TRAFFIC_JAM_RATIO × free-flow (or closed)
  speedRatio: number; // currentSpeed / freeFlowSpeed (0 = closed/stopped)
}
// Ceiling on the per-sample Travel-Time Index so a stopped/closed segment (ratio→0) can't
// blow up the accumulated mean. ~8× free-flow is already a total standstill in practice.
const FLOW_TTI_CEILING = Number(process.env.ROUTE_FLOW_TTI_CEILING ?? 8);
/** Per-sample Travel-Time Index from a Flow speed ratio: freeFlow ÷ current = 1/ratio,
 *  clamped to [1, ceiling]. ratio ≥ 1 (at/above free-flow) → 1.0 (no delay); ratio ≤ 0 or
 *  non-finite (closed/stopped) → ceiling. This is the CONTINUOUS congestion magnitude that
 *  the binary `congested` flag discards — the direct per-segment delay signal for ETA. Pure. */
export function ttiFromSpeedRatio(
  speedRatio: number,
  ceiling: number = FLOW_TTI_CEILING
): number {
  if (!Number.isFinite(speedRatio) || speedRatio <= 0) return ceiling;
  const tti = 1 / speedRatio;
  return tti < 1 ? 1 : tti > ceiling ? ceiling : tti;
}
/** Flow can use a DEDICATED TomTom key (TOMTOM_TRAFFIC_KEY) so the Traffic Flow
 *  product has its own quota, falling back to the incident feed's TOMTOM_KEY. */
function tomtomFlowKey(): string | undefined {
  return process.env.TOMTOM_TRAFFIC_KEY || process.env.TOMTOM_KEY || undefined;
}
export function tomtomFlowConfigured(): boolean {
  return Boolean(tomtomFlowKey());
}
/** Which TomTom keys are configured, and whether Flow uses a SEPARATE TOMTOM_TRAFFIC_KEY:
 *  the usual cause of Flow 401-ing while Incidents 200 on the same account. Says only
 *  whether each key is set: never a value, nor anything worked out from one (a length, or
 *  whether two keys are equal). The live probes answer the rest. */
export function tomtomKeyDiag() {
  const trafficKeySet = Boolean(process.env.TOMTOM_TRAFFIC_KEY);
  return {
    tomtomKeySet: Boolean(process.env.TOMTOM_KEY),
    trafficKeySet,
    flowUsesSeparateTrafficKey: trafficKeySet,
  };
}
export function flowRemaining(): number {
  return flowGuard.remaining;
}

// --- Waze flag helpers ---
// All read process.env at CALL time (not module load) so the feature can be
// toggled on the host (e.g. Render env var) and take effect on the next request
// with no code deploy.
/** Master on/off switch — read per-request. */
export function wazeEnabled(): boolean {
  return String(process.env.WAZE_ENABLED ?? "").toLowerCase() === "true";
}
/** A reseller key is required. The endpoint URL defaults to OpenWeb Ninja's, so
 *  only the key is needed. Independent of the on/off switch. */
export function wazeConfigured(): boolean {
  return Boolean(process.env.WAZE_API_KEY);
}
/** True only when the source will actually be queried this request. */
export function wazeActive(): boolean {
  return wazeEnabled() && wazeConfigured();
}
export function wazeRemaining(): number {
  return wazeGuard.remaining;
}

const SEV_RANK: Record<Severity, number> = {
  low: 0,
  minor: 1,
  major: 2,
  critical: 3,
};

function num(v: unknown): number | null {
  const n = typeof v === "string" ? parseFloat(v) : (v as number);
  return Number.isFinite(n) ? n : null;
}

// --- TomTom Traffic Incident Details v5 ---
const TOMTOM_KIND: Record<number, IncidentKind> = {
  1: "accident",
  2: "weather", // fog
  3: "hazard", // dangerous conditions
  4: "weather", // rain
  5: "weather", // ice
  6: "jam",
  7: "closure", // lane closed
  8: "closure", // road closed
  9: "roadworks",
  10: "weather", // wind
  11: "weather", // flooding
  14: "hazard", // broken-down vehicle
};
function delayToSeverity(delaySec: number): Severity {
  if (delaySec >= JAM_CRITICAL_DELAY_S) return "critical";
  if (delaySec >= JAM_MAJOR_DELAY_S) return "major";
  if (delaySec >= JAM_MINOR_DELAY_S) return "minor";
  return "low";
}
function tomtomSeverity(
  kind: IncidentKind,
  mag: number | null,
  delaySec: number | null
): Severity {
  // magnitudeOfDelay: 0 unknown, 1 minor, 2 moderate, 3 major, 4 undefined.
  // A closed road/lane is always notable regardless of the reported delay.
  if (kind === "closure") return "major";
  if (kind === "jam") {
    // Prefer TomTom's actual delay (seconds); fall back to the coarse magnitude
    // enum only when delay is absent, and lean conservative there so an
    // unknown-magnitude jam never reads orange on its own.
    if (delaySec != null) return delayToSeverity(delaySec);
    if (mag === 3) return "minor";
    return "low";
  }
  // Non-congestion incidents (accident/roadworks/hazard/weather): keep the
  // magnitude grading, but only the top magnitude reads orange.
  if (mag === 3) return "major";
  if (mag === 2) return "minor";
  return "low";
}

/** TomTom incidents for a bbox, or null when the hourly cap refused the call. */
function fetchTomTom(bbox: BBox): Promise<RoadIncident[] | null> {
  return viaFeed(tomtomHealth, tomtomGuard, () => requestTomTom(bbox));
}

async function requestTomTom(bbox: BBox): Promise<RoadIncident[]> {
  const key = process.env.TOMTOM_KEY!;
  const fields = encodeURIComponent(
    "{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,delay,events{description}}}}"
  );
  const url =
    `https://api.tomtom.com/traffic/services/5/incidentDetails?key=${key}` +
    `&bbox=${bbox.minLon},${bbox.minLat},${bbox.maxLon},${bbox.maxLat}` +
    `&fields=${fields}&language=en-GB&timeValidityFilter=present`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) {
    const body = redactSecrets(await res.text()).slice(0, 300);
    console.error(`[tomtom] ${res.status}: ${body}`);
    throw Object.assign(new Error("TomTom traffic request failed"), {
      status: 502,
      upstreamStatus: res.status,
      upstreamNote: `HTTP ${res.status}: ${body.slice(0, 160)}`,
    });
  }
  const data: any = await res.json();
  const out: RoadIncident[] = [];
  for (const inc of data.incidents ?? []) {
    const p = inc.properties ?? {};
    const kind = TOMTOM_KIND[p.iconCategory] ?? "hazard";
    const geom = inc.geometry ?? {};
    let lat: number | null = null;
    let lon: number | null = null;
    let line: { lat: number; lon: number }[] | undefined;
    if (geom.type === "Point" && Array.isArray(geom.coordinates)) {
      // GeoJSON is [lon, lat]
      lon = num(geom.coordinates[0]);
      lat = num(geom.coordinates[1]);
    } else if (geom.type === "LineString" && Array.isArray(geom.coordinates)) {
      line = geom.coordinates
        .map((c: any) => ({ lat: num(c[1]), lon: num(c[0]) }))
        .filter(
          (c: any): c is { lat: number; lon: number } =>
            c.lat != null && c.lon != null
        );
      const mid = line![Math.floor(line!.length / 2)];
      if (mid) {
        lat = mid.lat;
        lon = mid.lon;
      }
    }
    if (lat == null || lon == null) continue;
    const delaySec = num(p.delay);
    // Drop confirmed-trivial jams (known delay below the floor) so brief
    // slowdowns don't paint the route; unknown-delay jams are always kept.
    if (
      kind === "jam" &&
      JAM_MIN_DRAW_DELAY_S > 0 &&
      delaySec != null &&
      delaySec < JAM_MIN_DRAW_DELAY_S
    ) {
      continue;
    }
    const severity = tomtomSeverity(kind, num(p.magnitudeOfDelay), delaySec);
    if (JAM_DEBUG) {
      console.log(
        `[jam-debug] tomtom kind=${kind} mag=${p.magnitudeOfDelay ?? "?"} delay=${
          delaySec ?? "?"
        }s sev=${severity}`
      );
    }
    out.push({
      id: `tt-${p.id ?? `${lat.toFixed(4)},${lon.toFixed(4)}`}`,
      kind,
      severity,
      lat,
      lon,
      description: String(p.events?.[0]?.description ?? ""),
      sources: ["tomtom"],
      geometry: line && line.length > 1 ? line : undefined,
      delaySec: delaySec ?? undefined, // measured magnitude, for the ETA incident-delay term
    });
  }
  return out;
}

// --- HERE Traffic API v7 ---
const HERE_KIND: Record<string, IncidentKind> = {
  accident: "accident",
  disabledVehicle: "accident",
  congestion: "jam",
  roadClosure: "closure",
  laneRestriction: "closure",
  construction: "roadworks",
  roadHazard: "hazard",
  weather: "weather",
  massTransit: "hazard",
  plannedEvent: "event",
  other: "hazard",
};
function hereSeverity(c: unknown): Severity {
  // HERE Traffic v7 `criticality` may arrive as a string enum
  // ("critical"/"major"/"minor"/"low") OR a numeric code (0 critical, 1 major,
  // 2 minor, 3 low). Handle both so a numeric payload doesn't silently fall
  // through to "low" and make every HERE jam invisible.
  if (typeof c === "number") {
    if (c <= 0) return "critical";
    if (c === 1) return "major";
    if (c === 2) return "minor";
    return "low";
  }
  const s = String(c ?? "").toLowerCase();
  if (s === "critical") return "critical";
  if (s === "major") return "major";
  if (s === "minor") return "minor";
  return "low";
}

/** HERE incidents for a bbox, or null when the hourly cap refused the call. */
function fetchHere(bbox: BBox): Promise<RoadIncident[] | null> {
  return viaFeed(hereHealth, hereGuard, () => requestHere(bbox));
}

async function requestHere(bbox: BBox): Promise<RoadIncident[]> {
  const key = process.env.HERE_API_KEY!;
  // NOTE: assumes apiKey= query auth; if HERE returns 401, switch to OAuth
  // client-credentials with a cached token (mirror applemaps getAccessToken).
  const url =
    `https://data.traffic.hereapi.com/v7/incidents` +
    `?in=bbox:${bbox.minLon},${bbox.minLat},${bbox.maxLon},${bbox.maxLat}` +
    `&locationReferencing=shape&apiKey=${key}`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) {
    const body = redactSecrets(await res.text()).slice(0, 300);
    console.error(`[here] ${res.status}: ${body}`);
    throw Object.assign(new Error("HERE traffic request failed"), {
      status: 502,
      upstreamStatus: res.status,
      upstreamNote: `HTTP ${res.status}: ${body.slice(0, 160)}`,
    });
  }
  const data: any = await res.json();
  const out: RoadIncident[] = [];
  for (const item of data.results ?? []) {
    const d = item.incidentDetails ?? {};
    const kind = HERE_KIND[d.type] ?? "hazard";
    // Defensive shape parse — nesting may vary across HERE responses.
    const line: { lat: number; lon: number }[] = [];
    for (const lk of item.location?.shape?.links ?? []) {
      for (const pt of lk.points ?? []) {
        const lat = num(pt.lat);
        const lon = num(pt.lng ?? pt.lon);
        if (lat != null && lon != null) line.push({ lat, lon });
      }
    }
    if (!line.length) continue;
    const mid = line[Math.floor(line.length / 2)];
    out.push({
      id: `he-${d.id ?? `${mid.lat.toFixed(4)},${mid.lon.toFixed(4)}`}`,
      kind,
      severity: hereSeverity(d.criticality),
      lat: mid.lat,
      lon: mid.lon,
      description: String(d.description?.value ?? d.summary?.value ?? ""),
      sources: ["here"],
      geometry: line.length > 1 ? line : undefined,
    });
  }
  return out;
}

// --- Waze reports (off by default) ---
// The warning that goes with Waze reports. index.ts prints it at start-up when Waze is
// switched on and configured, and the Waze block of server/.env.example opens with the
// same words (wazeNotice.test.ts checks that the two still match).
export const WAZE_NOTICE =
  "Waze reports come from a third-party reseller of Waze data, not from Waze. " +
  "They are not licensed or endorsed by Waze. " +
  "Switching them on uses your own account with that reseller, at your own risk, " +
  "under its terms and Waze's; you are responsible for following them. " +
  "The server keeps counts, never the reports themselves, in DATA_DIR (./.data by default). " +
  "aircraft-heat.json keeps a count and a fading rate of police reports for each grid cell " +
  "about 5 km across. " +
  "It also keeps the time of each cell's latest report. " +
  "With the route monitor on (ROUTE_MONITOR_ENABLED=true), route-stats.json keeps how often " +
  "each route segment had a police report, as counts that halve every 75 days. " +
  "The monitor also keeps the last 90 daily totals of those counts for each saved route, " +
  "in route-trends.json. " +
  "These counts stay in those files until you delete them. " +
  "While the server keeps updating a file, it drops grid cells with nothing new for 120 days " +
  "and route segments with no sample for 180 days. " +
  "To delete the counts, stop the server and delete those three files. " +
  "This also deletes the aircraft and route counts kept in them.";
//
// Wired for OpenWeb Ninja's Waze API (api.openwebninja.com/waze/alerts-and-jams)
// — see wazeUrl()/wazeHeaders() to retarget another vendor.
// We fetch ALERTS ONLY (not jams): congestion is already covered by TomTom/HERE,
// and skipping jams avoids Waze's ~800-jam cap and roughly halves the payload.
//
// Tile any fetch box wider than WAZE_TILE_DEG so dense metros stay under Waze's
// ~200-alert per-request cap; capped at MAX_WAZE_TILES to bound request latency
// (and reseller call count). A small throttle spaces multi-tile fetches out.
const WAZE_TILE_DEG = 0.4;
const MAX_WAZE_TILES = 6;
const WAZE_THROTTLE_MS = 700;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Waze alert type/subtype → canonical kind. Returns null for non-road chatter.
function wazeKind(type: string, subtype: string): IncidentKind | null {
  const t = (type || "").toUpperCase();
  const s = (subtype || "").toUpperCase();
  if (t === "POLICE") return "police";
  if (t === "ACCIDENT") return "accident";
  if (t === "JAM") return "jam";
  if (t === "ROAD_CLOSED") {
    if (s.includes("CONSTRUCTION")) return "roadworks";
    if (s.includes("EVENT")) return "event";
    return "closure";
  }
  if (t === "CONSTRUCTION") return "roadworks";
  if (t === "WEATHERHAZARD") return "weather";
  if (t === "HAZARD") {
    if (s.includes("WEATHER")) return "weather";
    if (s.includes("CONSTRUCTION")) return "roadworks";
    return "hazard";
  }
  if (t === "MISC") return "hazard";
  return null; // CHIT_CHAT / unknown
}

function wazeSeverity(kind: IncidentKind): Severity {
  if (kind === "accident" || kind === "closure") return "major";
  return "minor";
}

function wazeDescription(a: any): string {
  const parts: string[] = [];
  const label = String(a.subtype || a.type || "")
    .replace(/_/g, " ")
    .toLowerCase()
    .trim();
  if (label) parts.push(label);
  if (a.street) parts.push(String(a.street));
  return parts.join(" · ");
}

// Split a bbox into a grid of tiles no wider than WAZE_TILE_DEG on either axis.
function wazeTiles(bbox: BBox): BBox[] {
  const latSpan = bbox.maxLat - bbox.minLat;
  const lonSpan = bbox.maxLon - bbox.minLon;
  const rows = Math.max(1, Math.ceil(latSpan / WAZE_TILE_DEG));
  const cols = Math.max(1, Math.ceil(lonSpan / WAZE_TILE_DEG));
  // Too many tiles for one route → one full-box fetch (the corridor filter trims
  // it, and police/hazard alerts are sparse enough that the 200-cap rarely bites).
  if (rows * cols > MAX_WAZE_TILES) return [bbox];
  const tiles: BBox[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      tiles.push({
        minLat: bbox.minLat + (latSpan * r) / rows,
        maxLat: bbox.minLat + (latSpan * (r + 1)) / rows,
        minLon: bbox.minLon + (lonSpan * c) / cols,
        maxLon: bbox.minLon + (lonSpan * (c + 1)) / cols,
      });
    }
  }
  return tiles;
}

function wazeUrl(tile: BBox): string {
  // Shaped for OpenWeb Ninja's Waze API (WAZE_WRAPPER_URL =
  // https://api.openwebninja.com/waze/alerts-and-jams): a bbox as
  // bottom_left/top_right "lat,lon" pairs. max_alerts maxes the per-call cap;
  // max_jams=0 since we only want alerts (TomTom/HERE already cover congestion).
  const base =
    process.env.WAZE_WRAPPER_URL ??
    "https://api.openwebninja.com/waze/alerts-and-jams";
  const sep = base.includes("?") ? "&" : "?";
  return (
    `${base}${sep}bottom_left=${tile.minLat},${tile.minLon}` +
    `&top_right=${tile.maxLat},${tile.maxLon}` +
    `&max_alerts=200&max_jams=0`
  );
}

function wazeHeaders(): Record<string, string> {
  // OpenWeb Ninja authenticates with x-api-key. (If you ever point
  // WAZE_WRAPPER_URL at a RapidAPI-hosted variant instead, add x-rapidapi-key +
  // x-rapidapi-host here.)
  return {
    "x-api-key": process.env.WAZE_API_KEY ?? "",
    Accept: "application/json",
  };
}

async function fetchWazeTile(tile: BBox): Promise<RoadIncident[]> {
  const res = await fetchWithTimeout(wazeUrl(tile), { headers: wazeHeaders() });
  if (!res.ok) {
    console.error(`[waze] ${res.status}: ${redactSecrets(await res.text()).slice(0, 200)}`);
    throw Object.assign(new Error("Waze request failed"), { status: 502 });
  }
  const data: any = await res.json();
  // OpenWeb Ninja wraps payload in `data` → data.data.alerts. Fall back to the
  // raw live-map shape (top-level `alerts`, location.x/y) so the parser still
  // works if WAZE_WRAPPER_URL ever points at a differently-shaped vendor.
  const alerts: any[] = data.data?.alerts ?? data.alerts ?? [];
  const out: RoadIncident[] = [];
  for (const a of alerts) {
    const kind = wazeKind(a.type, a.subtype);
    if (!kind) continue;
    const lat = num(a.latitude ?? a.location?.y ?? a.lat);
    const lon = num(a.longitude ?? a.location?.x ?? a.lon ?? a.lng);
    if (lat == null || lon == null) continue;
    out.push({
      id: `wz-${a.alert_id ?? a.uuid ?? a.id ?? `${lat.toFixed(4)},${lon.toFixed(4)}`}`,
      kind,
      severity: wazeSeverity(kind),
      lat,
      lon,
      description: wazeDescription(a),
      sources: ["waze"],
    });
  }
  return out;
}

async function fetchWaze(bbox: BBox): Promise<RoadIncident[]> {
  const tiles = wazeTiles(bbox);
  const byId = new Map<string, RoadIncident>();
  let ok = 0;
  let failed = 0;
  for (let i = 0; i < tiles.length; i++) {
    if (!wazeGuard.tryConsume()) break; // hourly cap reached → stop early
    recordWazeCalls(1); // count this reseller call against the monthly budget
    try {
      for (const inc of await fetchWazeTile(tiles[i])) {
        if (!byId.has(inc.id)) byId.set(inc.id, inc);
      }
      ok++;
    } catch (e: any) {
      failed++;
      console.error(`[waze] tile ${i + 1}/${tiles.length} failed: ${e?.message}`);
    }
    if (i < tiles.length - 1) await sleep(WAZE_THROTTLE_MS); // be polite (~1 req/s)
  }
  // Surface an error only if EVERY attempted tile failed; a partial result is
  // fine. A thrown error is caught by the aggregator, which drops Waze and still
  // returns TomTom/HERE — so a Waze outage degrades silently.
  if (ok === 0 && failed > 0) {
    throw Object.assign(new Error("Waze unavailable"), { status: 502 });
  }
  return [...byId.values()];
}

// --- aggregate + dedupe ---
const DEDUPE_NM = 0.12; // ~220 m
function dedupe(list: RoadIncident[]): RoadIncident[] {
  const merged: RoadIncident[] = [];
  if (!list.length) return merged;
  // Spatial hash: compare each incident only against nearby same-kind entries
  // (its cell + 8 neighbors) instead of scanning the whole merged list — keeps
  // this ~O(n) on a dense metro box. Cells are sized to DEDUPE_NM of GROUND
  // distance on BOTH axes (longitude corrected by cos(lat)) so a ±1-neighbor scan
  // is guaranteed to find any entry within DEDUPE_NM — same matches as the old
  // O(n²) scan, just without blocking the event loop on large boxes.
  let sumLat = 0;
  for (const p of list) sumLat += p.lat;
  const cosLat = Math.max(
    Math.cos(((sumLat / list.length) * Math.PI) / 180),
    0.01
  );
  const latCell = DEDUPE_NM / 60;
  const lonCell = latCell / cosLat;
  const buckets = new Map<string, RoadIncident[]>();
  for (const inc of list) {
    const cx = Math.floor(inc.lat / latCell);
    const cy = Math.floor(inc.lon / lonCell);
    let hit: RoadIncident | undefined;
    for (let dx = -1; dx <= 1 && !hit; dx++)
      for (let dy = -1; dy <= 1 && !hit; dy++) {
        const b = buckets.get(`${cx + dx},${cy + dy}`);
        if (b)
          hit = b.find(
            (m) =>
              m.kind === inc.kind &&
              haversineNm(m.lat, m.lon, inc.lat, inc.lon) <= DEDUPE_NM
          );
      }
    if (!hit) {
      const copy = { ...inc, sources: [...inc.sources] };
      merged.push(copy);
      const k = `${cx},${cy}`;
      const arr = buckets.get(k);
      if (arr) arr.push(copy);
      else buckets.set(k, [copy]);
      continue;
    }
    for (const s of inc.sources) if (!hit.sources.includes(s)) hit.sources.push(s);
    if (SEV_RANK[inc.severity] > SEV_RANK[hit.severity]) hit.severity = inc.severity;
    if (!hit.geometry && inc.geometry) hit.geometry = inc.geometry;
    if (inc.description.length > hit.description.length)
      hit.description = inc.description;
  }
  return merged;
}

function bboxKey(b: BBox): string {
  return `${b.minLat.toFixed(2)},${b.minLon.toFixed(2)},${b.maxLat.toFixed(
    2
  )},${b.maxLon.toFixed(2)}`;
}

export async function fetchRouteIncidents(bbox: BBox): Promise<{
  incidents: RoadIncident[];
  sources: { tomtom: boolean; here: boolean; waze: boolean };
  cached: boolean;
}> {
  const sources = {
    tomtom: tomtomConfigured(),
    here: hereConfigured(),
    waze: wazeActive(),
  };
  // Bucket the cache by Waze state so toggling the flag never serves a cached
  // result whose contents disagree with the reported `sources.waze`.
  const key = bboxKey(bbox) + (sources.waze ? "|w" : "");
  const hit = cache.get(key);
  if (hit) return { incidents: hit, sources, cached: true };

  const incidents = await inflight.run(key, async () => {
    const active: { name: string; run: () => Promise<RoadIncident[] | null> }[] = [];
    if (sources.tomtom) active.push({ name: "tomtom", run: () => fetchTomTom(bbox) });
    if (sources.here) active.push({ name: "here", run: () => fetchHere(bbox) });
    if (sources.waze) active.push({ name: "waze", run: () => fetchWaze(bbox) });

    const settled = await Promise.allSettled(active.map((a) => a.run()));
    const got: RoadIncident[] = [];
    let ok = 0;
    settled.forEach((r, i) => {
      if (r.status === "fulfilled") {
        // A feed its hourly cap skipped (null) still counts as "did not fail" here, as it
        // always has: the app gets what the other feeds returned rather than a 502.
        ok++;
        got.push(...(r.value ?? []));
      } else {
        console.error(`[traffic] ${active[i].name} failed: ${r.reason?.message}`);
      }
    });
    // All configured providers failed → surface an error; none configured → empty is fine.
    if (active.length > 0 && ok === 0) {
      throw Object.assign(new Error("traffic providers unavailable"), {
        status: 502,
      });
    }
    const merged = dedupe(got);
    cache.set(key, merged);
    return merged;
  });

  return { incidents, sources, cached: false };
}

/** Waze-ONLY police incidents for a bbox — lets the route monitor sample police
 *  presence WITHOUT burning TomTom/HERE quota (they carry no police data). Counts
 *  against the hourly + monthly Waze budgets via fetchWaze; safe (never throws). */
export async function fetchWazePoliceIncidents(
  bbox: BBox
): Promise<RoadIncident[]> {
  if (!wazeActive()) return [];
  try {
    const all = await fetchWaze(bbox);
    return all.filter((i) => i.kind === "police");
  } catch {
    return [];
  }
}

export interface RoadIncidentsResult {
  incidents: RoadIncident[];
  /** Which feeds ANSWERED this fetch — were asked and returned a usable response.
   *  false = not configured, refused by its hourly cap, or the request failed. An empty
   *  `incidents` only means "nothing there" for a feed that is true here. */
  answered: { tomtom: boolean; here: boolean };
  /** Which feeds were configured when this was fetched — the ones a COMPLETE look at the
   *  cell needs. expected && !answered = that feed is missing from this result. */
  expected: { tomtom: boolean; here: boolean };
}

// The monitor's own 90s cache + single-flight (same freshness the app path uses), kept
// apart from the app's so a result is always stored with the feeds that produced it.
const roadCache = new TTLCache<RoadIncidentsResult>(90_000, INCIDENT_CACHE_MAX);
const roadInflight = new SingleFlight<RoadIncidentsResult>();

/** TomTom+HERE road incidents for a bbox (NO Waze) — lets the route monitor sample
 *  accident/roadworks presence from the authoritative feeds WITHOUT touching the
 *  pay-per-call Waze budget. Deduped; safe (never throws). Returns what succeeded AND
 *  which feeds that was, because the two are not interchangeable: only TomTom reports a
 *  delay figure, so a HERE-only answer says nothing about delay (see incidentSample). */
export async function fetchRoadIncidents(bbox: BBox): Promise<RoadIncidentsResult> {
  const expected = { tomtom: tomtomConfigured(), here: hereConfigured() };
  if (!expected.tomtom && !expected.here)
    return { incidents: [], answered: { tomtom: false, here: false }, expected };
  const key = bboxKey(bbox);
  const hit = roadCache.get(key);
  if (hit) return hit;
  return roadInflight.run(key, async () => {
    const [tt, he] = await Promise.allSettled([
      expected.tomtom ? fetchTomTom(bbox) : Promise.resolve(null),
      expected.here ? fetchHere(bbox) : Promise.resolve(null),
    ]);
    const got: RoadIncident[] = [];
    const answered = { tomtom: false, here: false };
    // TomTom first, so that when both report the same incident the merged entry is
    // TomTom's — the one carrying delaySec.
    if (tt.status === "fulfilled" && tt.value) {
      answered.tomtom = true;
      got.push(...tt.value);
    }
    if (he.status === "fulfilled" && he.value) {
      answered.here = true;
      got.push(...he.value);
    }
    const result: RoadIncidentsResult = { incidents: dedupe(got), answered, expected };
    // Nothing answered → nothing worth keeping; let the next sample ask again.
    if (answered.tomtom || answered.here) roadCache.set(key, result);
    return result;
  });
}

/** What one road-incident fetch lets the monitor record for a cell. */
export interface IncidentSample {
  accidentHit: boolean; // ≥1 on-corridor accident, from whichever feeds answered
  roadworksHit: boolean;
  /** Summed on-corridor incident delay (s), or null when no feed that reports delay
   *  answered: not measured, which is not the same as zero. */
  delaySec: number | null;
  /** How much of a full look this was, per rate: 1 when every expected feed answered;
   *  otherwise the answering feed's detection share (the fraction of the pair's hits that
   *  feed itself reports). */
  weight: { accident: number; roadworks: number };
  /** Only when BOTH feeds answered: which of them reported each kind of incident — the
   *  evidence detection shares are learned from. null otherwise. */
  byFeed: {
    accident: { tomtom: boolean; here: boolean };
    roadworks: { tomtom: boolean; here: boolean };
  } | null;
}

/** Turn one fetch (who answered, who was expected, what was on the corridor) into what may
 *  be recorded — or null when no feed answered, in which case nothing was observed and
 *  nothing may be recorded (the empty list a failed fetch leaves behind is not "no
 *  incidents").
 *
 *  Delay: summed and capped at `delayCapS`, but only when the feed that REPORTS delay
 *  answered. That is TomTom alone (HERE's incidents carry no delay figure), so with TomTom
 *  down, out of credits or rate-capped the delay is null.
 *
 *  Rates: a look with an expected feed missing sees fewer hits than a full one, so it is
 *  weighted by `shareOf(axis, the feed that did answer)` instead of 1. With no `shareOf`
 *  every sample is a full one. Pure. */
export function incidentSample(
  feeds: Pick<RoadIncidentsResult, "answered" | "expected">,
  onRoute: RoadIncident[],
  delayCapS: number,
  shareOf: (axis: "accident" | "roadworks", feed: "tomtom" | "here") => number = () => 1
): IncidentSample | null {
  const { answered, expected } = feeds;
  if (!answered.tomtom && !answered.here) return null;
  const reported = (kind: IncidentKind, feed?: IncidentSource) =>
    onRoute.some((i) => i.kind === kind && (!feed || i.sources.includes(feed)));
  // An expected feed that did not answer makes this a partial look — and then exactly one
  // feed did answer.
  const partial =
    (expected.tomtom && !answered.tomtom) || (expected.here && !answered.here);
  const only = answered.tomtom ? "tomtom" : "here";
  const weightOf = (axis: "accident" | "roadworks") => (partial ? shareOf(axis, only) : 1);
  return {
    accidentHit: reported("accident"),
    roadworksHit: reported("roadworks"),
    delaySec: answered.tomtom
      ? Math.max(
          0,
          Math.min(
            delayCapS,
            onRoute.reduce((a, i) => a + (i.delaySec ?? 0), 0)
          )
        )
      : null,
    weight: { accident: weightOf("accident"), roadworks: weightOf("roadworks") },
    byFeed:
      answered.tomtom && answered.here
        ? {
            accident: { tomtom: reported("accident", "tomtom"), here: reported("accident", "here") },
            roadworks: { tomtom: reported("roadworks", "tomtom"), here: reported("roadworks", "here") },
          }
        : null,
  };
}

/** Real-time TRAFFIC CONGESTION at a point via TomTom Traffic Flow (Segment Data):
 *  currentSpeed vs freeFlowSpeed → speedRatio; "congested" when the segment is
 *  moving below ROUTE_TRAFFIC_JAM_RATIO of free-flow (or fully closed). One cheap
 *  point call — fits the monitor's one-segment-per-tick cadence. Cached 60s, hourly
 *  reserve-gated, single-flighted. Safe: returns null on any failure / cap reached. */
export async function fetchTrafficCongestion(
  lat: number,
  lon: number
): Promise<TrafficFlow | null> {
  if (!tomtomFlowConfigured()) return null;
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  const cached = flowCache.get(key);
  if (cached) return cached;
  return flowInflight.run(key, async () => {
    if (!flowGuard.tryConsume()) return flowCache.getStale(key, 5 * 60_000) ?? null;
    const k = tomtomFlowKey()!;
    const url =
      `https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/10/json` +
      `?key=${k}&point=${lat.toFixed(5)},${lon.toFixed(5)}&unit=KMPH`;
    try {
      const res = await fetchWithTimeout(url);
      if (!res.ok) {
        console.error(
          `[tomtom-flow] ${res.status}: ${redactSecrets(await res.text()).slice(0, 200)}`
        );
        return null;
      }
      const data: any = await res.json();
      const f = data.flowSegmentData ?? {};
      if (f.roadClosure === true) {
        const v: TrafficFlow = { congested: true, speedRatio: 0 };
        flowCache.set(key, v);
        return v;
      }
      const cur = num(f.currentSpeed);
      const free = num(f.freeFlowSpeed);
      if (cur == null || free == null || free <= 0) return null;
      const speedRatio = cur / free;
      const v: TrafficFlow = { congested: speedRatio < TRAFFIC_JAM_RATIO, speedRatio };
      flowCache.set(key, v);
      return v;
    } catch (e: any) {
      console.error(`[tomtom-flow] fetch failed: ${e?.message ?? e}`);
      return null;
    }
  });
}

/** Live one-shot diagnostic of the TomTom Flow endpoint at a point — skips our cache
 *  and rate guard so it always asks the API, and surfaces the raw HTTP status +
 *  a redacted body snippet. Used by /api/monitor/diag to answer "does the existing
 *  TomTom key actually work for Traffic Flow?" without exposing the key. */
export interface FlowProbe {
  ok: boolean;
  configured: boolean;
  status: number | null; // HTTP status, or null if the request threw / not configured
  currentSpeed: number | null;
  freeFlowSpeed: number | null;
  speedRatio: number | null;
  roadClosure: boolean | null;
  note: string; // human-readable outcome
}
export async function flowProbe(
  lat: number,
  lon: number,
  keyOverride?: string
): Promise<FlowProbe> {
  const k0 = keyOverride ?? tomtomFlowKey();
  const base: FlowProbe = {
    ok: false,
    configured: Boolean(k0),
    status: null,
    currentSpeed: null,
    freeFlowSpeed: null,
    speedRatio: null,
    roadClosure: null,
    note: "",
  };
  if (!k0) return { ...base, note: "no TomTom Flow key configured" };
  const k = k0;
  const url =
    `https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/10/json` +
    `?key=${k}&point=${lat.toFixed(5)},${lon.toFixed(5)}&unit=KMPH`;
  try {
    const res = await fetchWithTimeout(url);
    base.status = res.status;
    if (!res.ok) {
      const body = redactSecrets(await res.text()).slice(0, 160);
      return { ...base, note: `HTTP ${res.status}: ${body}` };
    }
    const data: any = await res.json();
    const f = data.flowSegmentData ?? {};
    const cur = num(f.currentSpeed);
    const free = num(f.freeFlowSpeed);
    base.currentSpeed = cur;
    base.freeFlowSpeed = free;
    base.roadClosure = f.roadClosure === true;
    if (f.roadClosure === true) return { ...base, ok: true, speedRatio: 0, note: "road closed" };
    if (cur == null || free == null || free <= 0)
      return { ...base, note: "200 OK but no currentSpeed/freeFlowSpeed in body" };
    base.speedRatio = cur / free;
    return { ...base, ok: true, note: "ok" };
  } catch (e: any) {
    return { ...base, note: `fetch threw: ${redactSecrets(String(e?.message ?? e)).slice(0, 120)}` };
  }
}

/** Live one-shot diagnostic of the TomTom *incident* endpoint with the SAME key — so
 *  /api/monitor/diag can tell whether TOMTOM_KEY works for incidents but not Flow (a
 *  product-entitlement gap) vs is rejected everywhere (a bad key). Skips our rate guard. */
export interface TomTomProbe {
  ok: boolean;
  configured: boolean;
  status: number | null;
  note: string;
}
export async function tomtomIncidentProbe(lat: number, lon: number): Promise<TomTomProbe> {
  const configured = Boolean(process.env.TOMTOM_KEY);
  if (!configured) return { ok: false, configured, status: null, note: "no TOMTOM_KEY" };
  const key = process.env.TOMTOM_KEY!;
  const fields = encodeURIComponent("{incidents{type}}");
  const d = 0.1;
  const url =
    `https://api.tomtom.com/traffic/services/5/incidentDetails?key=${key}` +
    `&bbox=${lon - d},${lat - d},${lon + d},${lat + d}` +
    `&fields=${fields}&language=en-GB&timeValidityFilter=present`;
  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) {
      const body = redactSecrets(await res.text()).slice(0, 160);
      return { ok: false, configured, status: res.status, note: `HTTP ${res.status}: ${body}` };
    }
    return { ok: true, configured, status: res.status, note: "ok" };
  } catch (e: any) {
    return {
      ok: false,
      configured,
      status: null,
      note: `fetch threw: ${redactSecrets(String(e?.message ?? e)).slice(0, 120)}`,
    };
  }
}

/** Bounding box covering a polyline, padded a touch so incidents at the route
 *  ends are captured before corridor filtering. */
export function bboxFromPolyline(
  poly: { lat: number; lon: number }[],
  padDeg = CORRIDOR_NM / 60 + 0.01 // pad the fetch box to cover the corridor
): BBox {
  let minLat = Infinity;
  let minLon = Infinity;
  let maxLat = -Infinity;
  let maxLon = -Infinity;
  for (const p of poly) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lon < minLon) minLon = p.lon;
    if (p.lon > maxLon) maxLon = p.lon;
  }
  return {
    minLat: minLat - padDeg,
    minLon: minLon - padDeg,
    maxLat: maxLat + padDeg,
    maxLon: maxLon + padDeg,
  };
}

// Keep only incidents within CORRIDOR_NM of the actual route line. A grid of the
// cells the route passes through (+ 8 neighbors) is a cheap O(points+incidents)
// pre-filter; survivors are then confirmed with an exact distance to the nearest
// route SEGMENT, so the corridor half-width is truly CORRIDOR_NM in EVERY
// direction. Longitude degrees shrink by cos(lat), so both the grid and the
// distance math correct for it — otherwise the E-W reach is too short at higher
// latitudes and real on-route incidents get silently dropped.
export function filterToCorridor(
  incidents: RoadIncident[],
  poly: { lat: number; lon: number }[]
): RoadIncident[] {
  if (poly.length < 2) return incidents;
  let sumLat = 0;
  for (const p of poly) sumLat += p.lat;
  const cosLat = Math.max(
    Math.cos(((sumLat / poly.length) * Math.PI) / 180),
    0.01
  );

  // Cheap grid pre-filter: cells ~CORRIDOR_NM of ground distance on each axis.
  const latCell = CORRIDOR_NM / 60; // ° latitude per corridor width
  const lonCell = latCell / cosLat; // wider in ° to span the same ground distance
  const cells = new Set<string>();
  for (const p of poly) {
    const cx = Math.floor(p.lat / latCell);
    const cy = Math.floor(p.lon / lonCell);
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++) cells.add(`${cx + dx},${cy + dy}`);
  }
  const inCell = (lat: number, lon: number) =>
    cells.has(`${Math.floor(lat / latCell)},${Math.floor(lon / lonCell)}`);

  // Exact confirm: planar (equirectangular) point-to-segment distance in nm,
  // accurate at the few-nm corridor scale.
  const kx = 60 * cosLat; // nm per ° longitude
  const ky = 60; // nm per ° latitude
  const nearLine = (lat: number, lon: number): boolean => {
    const px = lon * kx;
    const py = lat * ky;
    for (let i = 1; i < poly.length; i++) {
      const ax = poly[i - 1].lon * kx;
      const ay = poly[i - 1].lat * ky;
      const dx = poly[i].lon * kx - ax;
      const dy = poly[i].lat * ky - ay;
      const len2 = dx * dx + dy * dy;
      let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = px - (ax + t * dx);
      const ey = py - (ay + t * dy);
      if (Math.sqrt(ex * ex + ey * ey) <= CORRIDOR_NM) return true;
    }
    return false;
  };

  return incidents.filter((inc) => {
    const pts =
      inc.geometry && inc.geometry.length
        ? [{ lat: inc.lat, lon: inc.lon }, ...inc.geometry]
        : [{ lat: inc.lat, lon: inc.lon }];
    // Grid reject first; only run the segment scan on grid-passing points.
    if (!pts.some((c) => inCell(c.lat, c.lon))) return false;
    return pts.some((c) => nearLine(c.lat, c.lon));
  });
}
