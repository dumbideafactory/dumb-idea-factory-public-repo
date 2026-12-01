export interface Coords {
  lat: number;
  lon: number;
}

// Aircraft list / map filters. Relocated here (from the retired SearchPanel) so the
// new map-first surfaces can share it.
export interface Filters {
  search: string;
  hideOnGround: boolean;
  minAltFt: number; // 0 = any
  classes: string[]; // selected aircraft category filters; [] = show all
  // Route alert kinds to SHOW on an active route. Each chip is a per-kind toggle
  // (unlike `classes`, an empty list here means "show none"). Defaults to all on.
  incidentKinds: string[];
  // Gas-station layer (along the active route). Off by default to keep the busy
  // map clean. `fuelBrands` holds selected brand KEYS (see FUEL_BRANDS); empty =
  // show all brands.
  fuelEnabled: boolean;
  fuelBrands: string[];
}

// How aircraft trails are drawn: none / just the selected one / every visible one.
export type TrailsMode = "off" | "selected" | "all";

export type AircraftClass =
  | "military"
  | "police"
  | "government"
  | "interesting";

// How the foreground/background alert decides whether a watched aircraft within the
// alert distance should fire: `radius` = anything inside; `approaching` = only when
// it's closing on you; `route` = only when it's near/ahead on the active drive.
export type AlertMode = "radius" | "approaching" | "route";

// What an alert plays: `off` = silent (banner + haptic only); `chime` = the system
// notification sound; `voice` = spoken distance/bearing; `both` = chime + voice.
export type AudioMode = "off" | "chime" | "voice" | "both";

export interface Aircraft {
  id: string;
  callsign: string | null;
  registration: string | null;
  type: string | null;
  lat: number;
  lon: number;
  altFt: number | null;
  groundSpeedKt: number | null;
  trackDeg: number | null;
  squawk: string | null;
  onGround: boolean;
  distanceNm: number;
  seenSec: number | null;
  classes: AircraftClass[];
  operator: string | null;
  airframe: "fixed" | "rotor" | "unknown";
}

export interface AircraftResponse {
  // The proxy trims the envelope to these two fields: the app derives center/
  // radius/count itself (it supplied them), so they're no longer sent.
  cached: boolean;
  aircraft: Aircraft[];
}

export interface PlaceResult {
  name: string;
  address: string;
  lat: number;
  lon: number;
}

export interface PlaceSearchResponse {
  query: string;
  count: number;
  cached: boolean;
  results: PlaceResult[];
}

export interface RouteResult {
  polyline: Coords[];
  distanceMeters: number;
  durationSeconds: number;
  origin: Coords;
  destination: Coords;
  hasTolls: boolean;
  cached?: boolean;
}

export interface Airport {
  code: string | null;
  name: string | null;
  city: string | null;
}

export interface FlightDetail {
  ident: string;
  registration: string | null;
  aircraftType: string | null;
  airline: string | null;
  origin: Airport | null;
  destination: Airport | null;
  scheduledOut: string | null;
  estimatedOut: string | null;
  scheduledIn: string | null;
  estimatedIn: string | null;
  status: string | null;
  progressPercent: number | null;
}

export interface AircraftPhoto {
  url: string;
  photographer: string;
  link: string;
}

export type IncidentKind =
  | "accident"
  | "jam"
  | "closure"
  | "roadworks"
  | "hazard"
  | "weather"
  | "police"
  | "event";

export type IncidentSource = "tomtom" | "here" | "waze";

export interface RoadIncident {
  id: string;
  kind: IncidentKind;
  severity: "low" | "minor" | "major" | "critical";
  lat: number;
  lon: number;
  description: string;
  sources: IncidentSource[];
  geometry?: Coords[];
}

export interface RouteConditions {
  incidents: RoadIncident[];
  sources: { tomtom: boolean; here: boolean; waze: boolean };
  attribution: string[];
}

// Gas stations along the active route (TomTom Search "Along Route").
export interface FuelStation {
  id: string;
  name: string;
  brand: string | null;
  lat: number;
  lon: number;
  detourMin: number; // minutes off-route to reach it
}
export interface FuelResponse {
  stations: FuelStation[];
  configured: boolean; // false when the TomTom Search product isn't enabled yet
}

// Historical patrol-risk heat (server-accumulated grid of notable-aircraft sightings).
export type PatrolRisk = "none" | "low" | "medium" | "high";

export interface HeatCell {
  lat: number;
  lon: number;
  intensity: number; // decayed "effective recent sightings" (used server-side for sort/max)
  rate?: number; // approximate Waze police sightings per day — drives the absolute color
}

export interface HeatResponse {
  cells: HeatCell[];
  max: number;
  // Enforcement-presence risk for the queried point's cell, when lat/lon were sent.
  risk?: PatrolRisk;
}

// Saved monitored routes (server-side; ≤3) + detected police-flight events.
export interface RouteEvent {
  hex: string;
  kind: "orbit" | "patrol";
  lat: number;
  lon: number;
  t: number;
}
export interface SavedRoute {
  id: string;
  name: string;
  waypoints: Coords[];
  polyline: Coords[];
  distanceMeters: number;
  builtAt: number;
  events: RouteEvent[];
}

// A real measured run, POSTed at the end of a Cannonball run so the server can calibrate its
// ETA model against ground truth. `freeFlowSec` is optional — the server derives it from the
// route's stored Apple duration × the driven fraction (`miles`) when omitted.
export interface RouteObservation {
  routeId: string;
  departISO?: string;
  observedSec: number;
  miles?: number;
  freeFlowSec?: number;
}
export interface RoutePoliceResponse {
  cells: HeatCell[];
  max: number;
  events: RouteEvent[];
}

export type ConfidenceLabel = "Low" | "Med" | "High";
// Per-axis operational health (newer servers): "ok" = working; "down" = provider
// configured but returning no data (broken → red); "off" = provider not set up
// (optional → orange). Drives the indicator dot AND the server-side score safeguard.
export type AxisHealth = "ok" | "down" | "off";
// One scored axis (police / accident / construction). police carries the core 4
// fields; accident/construction also carry their channel samples/hits/rate.
export interface AxisScore {
  scoreIndex: number; // 0–100, lower = safer (normalized across routes)
  expected: number; // expected sightings/incidents per traversal
  confidence: number; // 0–100
  confidenceLabel: ConfidenceLabel;
  samples?: number;
  hits?: number;
  rate?: number;
  coverage?: number;
  health?: AxisHealth; // undefined on older servers → treat as "ok"
}
// Weather axis adds a "vs seasonal normal" delta (from the live forecast) on top of
// the standard axis fields. delta null = beyond the forecast horizon (baseline only).
export interface WeatherAxisScore extends AxisScore {
  delta?: "up" | "down" | "flat" | null;
  horizon?: boolean; // true when a live forecast was available for the trip window
}
export interface OverallScore {
  scoreIndex: number;
  expectedEncounters: number;
  confidence: number;
  confidenceLabel: ConfidenceLabel;
}
export interface RouteScore {
  id: string;
  name: string;
  distanceMeters: number;
  score: number; // = expectedEncounters (back-compat)
  scoreIndex: number; // 0–100, lower = safer (POLICE; back-compat)
  expectedEncounters: number; // expected police sightings per traversal
  confidence: number; // 0–100
  confidenceLabel: ConfidenceLabel;
  coverage: number; // 0–1
  samples: { air: number; ground: number };
  hits: { air: number; ground: number };
  rate: { air: number; ground: number };
  segCount: number;
  sampledSegCount: number;
  // --- additive multi-axis fields (present on newer servers) ---
  timed?: boolean; // true when scores were time-of-day-weighted
  axes?: {
    police: AxisScore;
    accident: AxisScore;
    construction: AxisScore;
    traffic?: AxisScore; // newer servers
    weather?: WeatherAxisScore; // newer servers, only when a weather provider is configured
  };
  overall?: OverallScore; // fused aggregate ranking
  // Dimensionless travel-time multiplier (≥ 1) from the route's learned traffic + weather.
  // The Time & Fuel planner and live-run ETAs scale a free-flow drive time by this so the
  // predictions reflect the statistical model, not just raw distance. Absent on older
  // servers → treat as 1 (free-flow). confidence is data sufficiency, 0–100.
  eta?: {
    factor: number;
    trafficContribution?: number;
    weatherContribution?: number;
    confidence?: number;
    // True when the factor came from MEASURED live speed (A1) rather than the binary fallback.
    measured?: boolean;
    // Measured route-mean Travel-Time Index that drove the factor (≥1; 1 = free-flow).
    meanTti?: number;
    // Measured expected delay (s) from road incidents on the route — advisory, additive,
    // surfaced separately from the multiplicative factor. Absent on older servers.
    incidentDelaySec?: number;
    // Fraction of the traversal (0–1) driven after dark, for the chosen departure. Advisory.
    nightFraction?: number;
    // Forward prediction: model factor horizon-blended toward the external ETA for the chosen
    // departure (external dominates far-out, our measured data near the date). Use this for a
    // future-dated planner estimate; `factor` stays the live measured value for the tracker.
    blendedFactor?: number;
    externalTti?: number; // the external (Google primary / Apple) Travel-Time Index used
    externalProvider?: "google" | "apple";
    externalWeight?: number; // 0–1 weight the external ETA got in the blend
    externalCrossCheckBand?: "ok" | "warn" | "alert"; // Google vs Apple agreement
  };
}
// Reference figures from public records of past runs (modern, same route): pace, elapsed
// time and fuel stops, and the band the planner's estimate is checked against. Reference
// only: the planner asks for the user's own pace and never takes one from here.
export interface CannonballPriors {
  routeMiles: number;
  drivingMph: number;
  overallMphMedian: number;
  overallMphRange: [number, number];
  elapsedHoursMedian: number;
  elapsedHoursRange: [number, number];
  recordHours: number;
  fuelStopsMedian: number;
  fuelStopsRange: [number, number];
  sampleSize: number;
  source: string;
}
// User-selectable weighting profiles (the app sends ?profile=; server defaults to time).
export type WeightProfile = "time" | "balanced" | "radar";
export interface RouteRecommendation {
  routes: RouteScore[];
  recommended: string | null;
  timed?: boolean;
  profile?: string; // active weighting profile the server used
  weights?: {
    police: number;
    accident: number;
    construction: number;
    traffic?: number;
    weather?: number;
  };
  cannonballPriors?: CannonballPriors; // newer servers
}
export interface DailySnap {
  day: string;
  scoreIndex: number;
  expectedEncounters: number;
  confidence: number;
  airSamples: number;
  airHits: number;
  groundSamples: number;
  groundHits: number;
}
export interface RouteTrend {
  snaps: DailySnap[];
  trend: "up" | "down" | "flat";
}
