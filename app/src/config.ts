import Constants from "expo-constants";
import { AircraftClass, Coords, IncidentKind, PlaceResult } from "./types";
import { color } from "./theme";

// A developer's computer serves the app's server on this port.
const DEV_SERVER_PORT = 8787;

/** How the app came to know where its server is. */
export type ServerSource = "setting" | "dev-computer" | "none";

/**
 * Where the team's server is.
 *  1. EXPO_PUBLIC_API_BASE_URL, built into the app when it was made.
 *  2. While developing (Expo serves the app from a computer), that same computer: the
 *     server normally runs there too.
 *  3. Otherwise nowhere. A build made without the setting says so on screen and makes no
 *     requests. It never guesses an address.
 */
export function resolveServer(
  setting: string | undefined,
  devHostUri: string | null | undefined
): { baseUrl: string; source: ServerSource } {
  const explicit = (setting ?? "").trim();
  if (explicit) return { baseUrl: explicit.replace(/\/+$/, ""), source: "setting" };
  const host = String(devHostUri ?? "").split(":")[0];
  if (host) return { baseUrl: `http://${host}:${DEV_SERVER_PORT}`, source: "dev-computer" };
  return { baseUrl: "", source: "none" };
}

const server = resolveServer(
  process.env.EXPO_PUBLIC_API_BASE_URL,
  Constants.expoConfig?.hostUri ??
    // @ts-ignore — older manifest shape, still seen in Expo Go
    Constants.expoGoConfig?.debuggerHost
);

export const API_BASE_URL = server.baseUrl;
export const SERVER_SOURCE: ServerSource = server.source;
/** False in a build that was made without a server address. */
export const SERVER_CONFIGURED = server.source !== "none";
/** What every request answers in such a build (no request is made). */
export const NO_SERVER_MESSAGE = "This build has no server set up.";

// Sent to the server as X-API-Key. It is built into the app, so anyone who has the app can
// read it: it keeps strangers off the server, it is not a secret. Empty = no header sent.
export const API_KEY = (process.env.EXPO_PUBLIC_API_KEY ?? "").trim();

// True while the server address was taken from the computer that serves the app.
export const IS_LAN_DEV = server.source === "dev-computer";

/** The app's name as the build was given it (app.config.ts). */
export const APP_NAME: string =
  (Constants.expoConfig?.name as string | undefined) ?? "Route Manager";

// US-only busy/interesting airspace presets for the "simulate location" override.
// DC and San Diego are good for seeing government/military/police traffic.
export const TEST_LOCATIONS: { key: string; label: string; coords: Coords }[] = [
  { key: "LAX", label: "LAX", coords: { lat: 33.9416, lon: -118.4085 } },
  { key: "JFK", label: "JFK", coords: { lat: 40.6413, lon: -73.7781 } },
  { key: "DC", label: "Wash DC", coords: { lat: 38.9, lon: -77.0 } },
  { key: "SAN", label: "San Diego", coords: { lat: 32.73, lon: -117.19 } },
];

export const DEFAULT_RADIUS_NM = 25;
export const MIN_RADIUS_NM = 1;
export const MAX_RADIUS_NM = 250;
export const POLL_INTERVAL_MS = 15000;

// --- Cannonball ------------------------------------------------------------
// The traditional Cannonball finish line. Fixed destination for the trip
// tracker (Menu → Cannonball). The saved NYC→LA routes end at downtown LA, ~25 mi
// short of here, so the tracker appends this as a final virtual vertex to each
// route polyline before measuring remaining distance.
export const CANNONBALL_DESTINATION: PlaceResult = {
  name: "Portofino Hotel & Marina",
  address: "260 Portofino Way, Redondo Beach, CA 90277",
  lat: 33.84488,
  lon: -118.39537,
};
// How far the driver can drift off a saved route's polyline before that route is
// considered no longer reachable (a "decision point" passed) → it's frozen + grayed.
// Generous so highways that run roughly parallel for a stretch don't drop early.
export const CANNONBALL_CORRIDOR_NM = 12;

// Alert distance — the boundary used for ALERTS, kept SEPARATE from the display
// radius above. Decoupling means panning/zooming or dragging the radius slider no
// longer moves the alert trigger; the alert ring is stable and user-tunable.
export const DEFAULT_ALERT_DISTANCE_NM = 15;
export const MIN_ALERT_DISTANCE_NM = 1;
export const MAX_ALERT_DISTANCE_NM = 100;
// Background polling uses a fixed radius (there is no slider in the background) to
// bound the ADSBExchange hourly quota + battery and keep the task deterministic.
export const BACKGROUND_RADIUS_NM = 40;
// "Ahead on route" alert mode: how far off the active route polyline an aircraft can
// be (corridor half-width) and still count as on-route ahead of you.
export const ROUTE_ALERT_CORRIDOR_NM = 8;
// Re-announce a tracked watched aircraft once it closes to this fraction of the
// distance it was last called out at (so a steadily inbound contact is re-flagged).
export const RE_ANNOUNCE_RATIO = 0.5;

// Red awareness halo drawn around each police aircraft on the map. This is the
// nominal ring radius (nm) at the DEFAULT view radius; FlightMap scales it
// proportionally with the current radius so the ring stays a constant, clearly
// visible size on screen at every zoom (tiny radius → small ring, huge radius →
// large ring), rather than vanishing at the 250 nm max.
export const POLICE_HALO_NM = 3;

// Altitude→color bands for map markers + list dots, shared with the in-app
// legend so the two can never drift. On-ground is handled separately (gray).
export const ON_GROUND_COLOR = color.altitude.onGround;
export const ALT_BANDS: { max: number; color: string; label: string }[] = [
  { max: 5000, color: color.altitude.low, label: "Below 5,000 ft" },
  { max: 18000, color: color.altitude.mid, label: "5,000–18,000 ft" },
  { max: 30000, color: color.altitude.high, label: "18,000–30,000 ft" },
  { max: Infinity, color: color.altitude.veryHigh, label: "Above 30,000  ft" },
];

// Situational-awareness overlays.
export const TRAIL_MAX_POINTS = 8; // recent positions kept per aircraft for trails
export const VECTOR_MINUTES = 1; // heading-vector projection lookahead (minutes)
// Cluster non-police aircraft into a grid when the on-screen count exceeds this.
export const CLUSTER_THRESHOLD = 40;
export const CLUSTER_GRID = 12; // cells per axis across the visible region

// Progressive declutter — thresholds on the CONTINUOUS visible latitudeDelta
// (region.latitudeDelta from onRegionChangeComplete). These are NOT preset zoom
// levels: behavior ramps smoothly as the user pinches. Larger delta = zoomed OUT.
// As you zoom out, detail sheds in this order: point incidents + heat first, then
// planes cluster sooner, then clusters collapse to a single count. The radius
// circle, the driving/saved route lines, and police aircraft + halos always draw.
export const DECLUTTER = {
  // Above this visible span, drop fine point-incident pins (noise across a region;
  // also matches the server's 3° incident fetch guard).
  INCIDENT_HIDE_SPAN_DEG: 3,
  // Above this span, drop the patrol/police heat grids (also the heat fetch guard).
  HEAT_HIDE_SPAN_DEG: 6,
  // Cluster threshold ramps DOWN from CLUSTER_THRESHOLD (at/below NEAR span) toward
  // ~CLUSTER_FAR_MIN (at/above FAR span), so a busy sky collapses earlier when wide.
  CLUSTER_NEAR_SPAN_DEG: 0.8, // tighter than this → always individual markers
  CLUSTER_FAR_SPAN_DEG: 4, // wider than this → most aggressive clustering
  CLUSTER_FAR_MIN: 8, // floor the ramped threshold doesn't drop below
  // Above this span, collapse the whole (non-police) fleet to ONE count marker
  // instead of painting a grid of clusters across a continent.
  PLANES_COLLAPSE_SPAN_DEG: 8,
} as const;

// Road-incident overlay along an active route (TomTom + HERE).
export const ROUTE_CONDITIONS_PADDING_DEG = 0.03;
export const ROUTE_CONDITIONS_REFETCH_MS = 120_000;

// Viewport incident overlay. Incidents for the VISIBLE map area are fetched via the
// GET bbox endpoint whenever the view is zoomed in enough that the box fits the
// server's 3° limit — independent of whether a route is set (when a route IS set its
// corridor incidents merge in too). Debounced + grid-snapped to protect upstream
// quota (esp. pay-per-call Waze): small pans reuse the same key → server 90s cache hit.
export const VIEWPORT_INCIDENT_MAX_SPAN_DEG = 3; // max visible-box span to fetch (= server guard); wider view = no fetch
export const VIEWPORT_INCIDENT_DEBOUNCE_MS = 600; // outlasts iOS momentum settle
export const VIEWPORT_INCIDENT_SNAP_DEG = 0.05; // ~5.5 km grid → cache-friendly bbox key
// Historical patrol-risk heat overlay: how often to refetch the grid for the visible
// area (cheap — served from the proxy's local store, no upstream API cost).
export const HEAT_REFETCH_MS = 120_000;
export const HEAT_MAX_SPAN_DEG = 6; // matches the server's bbox guard for the heat endpoint
// Patrol heat is colored by an ABSOLUTE Waze report rate (per day), not relative to the
// busiest cell in view — so a given spot keeps its color as you pan. These thresholds also
// seed the server's risk buckets (HEAT_RATE_*_PER_DAY env) and the Layers legend copy, so
// text + coloring never drift. Numbers are illustrative — tune once real data accumulates.
export const HEAT_RATE_YELLOW_PER_DAY = 1; // ≥ this/day → "frequent"
export const HEAT_RATE_RED_PER_DAY = 5; // ≥ this/day → "very frequent"
// Translucent fills for the three heat bands (alpha keeps the map readable underneath).
export const HEAT_COLORS = {
  green: "rgba(120,190,60,0.26)",
  yellow: "rgba(255,200,0,0.33)",
  red: "rgba(255,45,40,0.42)",
};
// Cap total incident markers so a dense metro (a 0.4° box over LA can return 200+)
// doesn't drop hundreds of custom-view markers and lag iOS. Route-corridor incidents
// are always kept; viewport extras fill the rest, highest-severity first.
export const MAX_VIEWPORT_INCIDENTS = 80;
// kind → marker glyph + accent color (closure/jam polyline), shared with the legend.
export const INCIDENT_STYLE: Record<
  IncidentKind,
  { glyph: string; color: string; label: string }
> = {
  accident: { glyph: "💥", color: color.incident.accident, label: "Accident" },
  jam: { glyph: "🐌", color: color.incident.jam, label: "Congestion" },
  closure: { glyph: "⛔", color: color.incident.closure, label: "Road closed" },
  roadworks: { glyph: "🚧", color: color.incident.roadworks, label: "Roadworks" },
  hazard: { glyph: "⚠️", color: color.incident.hazard, label: "Hazard" },
  weather: { glyph: "🌧️", color: color.incident.weather, label: "Weather" },
  police: { glyph: "🚓", color: color.incident.police, label: "Police" },
  event: { glyph: "📅", color: color.incident.event, label: "Event" },
};

// Base (flowing) route line — a calm light blue so traffic colors read over it.
export const ROUTE_LINE_COLOR = color.mapOverlay.routeLine;
// Congestion severity → green→red, drawn as a thick line on top of the route.
export const SEVERITY_COLOR: Record<string, string> = {
  low: color.severity.low, // green
  minor: color.severity.minor, // yellow
  major: color.severity.major, // orange
  critical: color.severity.critical, // red
};

// --- Gas stations along the route -----------------------------------------
// Brands the user can prefer-filter to. `key` is the persisted toggle id; `match`
// holds the TomTom brand-name strings sent in brandSet (and matched against a
// station's returned brand for marker coloring). A couple carry aliases so e.g.
// Pilot Flying J matches either name.
export const FUEL_BRANDS: {
  key: string;
  label: string;
  color: string;
  match: string[];
}[] = [
  { key: "shell", label: "Shell", color: "#F7B500", match: ["Shell"] },
  { key: "chevron", label: "Chevron", color: "#1F4E9D", match: ["Chevron"] },
  { key: "bp", label: "BP", color: "#1B9E3E", match: ["BP", "Amoco"] },
  { key: "flyingj", label: "Flying J", color: "#E2231A", match: ["Flying J", "Pilot Flying J"] },
  { key: "pilot", label: "Pilot", color: "#C8102E", match: ["Pilot", "Pilot Flying J"] },
  { key: "bucees", label: "Buc-ee's", color: "#B8242A", match: ["Buc-ee's", "Buc-ees", "Buc-ee’s"] },
];
export const FUEL_MARKER_GLYPH = "⛽";
const FUEL_DEFAULT_COLOR = "#2E7D32"; // neutral green for an unrecognized brand
// A station's brand string → its chip/marker color (falls back to neutral green).
export function fuelBrandColor(brand: string | null): string {
  if (!brand) return FUEL_DEFAULT_COLOR;
  const b = brand.toLowerCase();
  const hit = FUEL_BRANDS.find(
    (x) =>
      b.includes(x.label.toLowerCase()) ||
      x.match.some((m) => b.includes(m.toLowerCase()))
  );
  return hit?.color ?? FUEL_DEFAULT_COLOR;
}
// Selected brand KEYS → the brand-name strings the server's brandSet expects.
// Empty in → empty out (server returns all brands).
export function fuelBrandMatches(keys: string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const b = FUEL_BRANDS.find((x) => x.key === k);
    if (b) out.push(...b.match);
  }
  return out;
}
// How often to refetch fuel along the route (cheap, server-cached; keep in step
// with the route-conditions cadence).
export const FUEL_REFETCH_MS = 5 * 60_000;

// Minimum-altitude filter presets. These are filter cutoffs only — independent of
// the marker color bands in format.ts (which stay at 5k/18k/30k).
export const ALT_PRESETS: { label: string; value: number }[] = [
  { label: "Any alt", value: 0 },
  { label: "1k+", value: 1000 },
  { label: "5k+", value: 5000 },
  { label: "10k+", value: 10000 },
  { label: "18k+", value: 18000 },
  { label: "30k+", value: 30000 },
];

// Predefined aircraft categories — shared by the filter chips, the watch/alert
// UI, and the map/list badges so labels and colors stay consistent.
export const CATEGORIES: {
  key: AircraftClass;
  chip: string;
  emoji: string;
  color: string;
}[] = [
  { key: "military", chip: "Military", emoji: "🪖", color: color.category.military },
  { key: "police", chip: "Police", emoji: "🚓", color: color.category.police },
  { key: "government", chip: "Gov", emoji: "🏛", color: color.category.government },
  { key: "interesting", chip: "Notable", emoji: "⭐", color: color.category.interesting },
];

// Route alert-type filter — one toggle chip per IncidentKind. Order puts the
// high-signal types first. Labels/colors/emoji come straight from INCIDENT_STYLE
// so the chips, map markers, and legend never drift. `police` only ever comes from
// Waze reports, so its chip shows only while the server has Waze on (MenuDrawer).
const INCIDENT_FILTER_ORDER: IncidentKind[] = [
  "police",
  "accident",
  "closure",
  "roadworks",
  "hazard",
  "weather",
  "jam",
  "event",
];
export const INCIDENT_CATEGORIES: {
  key: IncidentKind;
  chip: string;
  emoji: string;
  color: string;
}[] = INCIDENT_FILTER_ORDER.map((key) => ({
  key,
  chip: INCIDENT_STYLE[key].label,
  emoji: INCIDENT_STYLE[key].glyph,
  color: INCIDENT_STYLE[key].color,
}));

// Default-on set for the route alert filter. Closures are OPT-IN — Waze surfaces
// many long-lived/persistent road closures, which clutters the map — so they
// start OFF; every other kind shows by default. (Closure is still a one-tap chip.)
export const DEFAULT_INCIDENT_KINDS: IncidentKind[] = INCIDENT_FILTER_ORDER.filter(
  (k) => k !== "closure"
);
