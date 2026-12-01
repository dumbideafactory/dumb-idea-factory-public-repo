/**
 * Budgeted route monitor. On an always-on instance (gated by ROUTE_MONITOR_ENABLED),
 * on each tick every feed that is due samples ONE segment of the deduped union of all
 * saved-route corridors — the next one in that feed's own rotation (see takeCell) — and
 * only while its provider has headroom above a reserve, so the live app's quota is never
 * starved. A full pass spreads over hours: accumulation, not real-time.
 *
 * Per sampled segment:
 *   - ADS-B  → recordAircraft (heat) + feedTracks (orbit/patrol detection)
 *   - Waze   → police incidents → corridor-filter → recordPoliceIncidents (heat)
 *             (only every Nth tick, and only within the monthly + hourly reserve)
 *   - TomTom+HERE incidents, and TomTom Flow → every Nth tick each, on their own phases
 *
 * Also builds a route's polyline from its waypoints (Apple has no native waypoints).
 */
import { fetchDirections, fetchEta, appleConfigured } from "./providers/applemaps.js";
import { fetchGoogleEta, googleRoutesConfigured } from "./providers/googleRoutes.js";
import { externalTti, etaDeviation, horizonBlend } from "./etaExternal.js";
import { fetchAircraft, adsbxRemaining } from "./providers/adsbx.js";
import {
  fetchWazePoliceIncidents,
  fetchRoadIncidents,
  incidentSample,
  fetchTrafficCongestion,
  filterToCorridor,
  wazeActive,
  wazeRemaining,
  tomtomConfigured,
  hereConfigured,
  tomtomRemaining,
  hereRemaining,
  tomtomFlowConfigured,
  flowRemaining,
  ttiFromSpeedRatio,
} from "./providers/traffic.js";
import { recordAircraft, recordPoliceIncidents } from "./heat.js";
import { feedTracks } from "./tracks.js";
import { listRoutes, type Coord } from "./routes.js";
import { haversineNm } from "./cache.js";
import { wazeMonitorBudgetOk } from "./wazeBudget.js";
import {
  recordAirSample,
  recordGroundSample,
  recordIncidentSample,
  recordFeedAgreement,
  detectionShare,
  recordTrafficSample,
  recordTripProxy,
  observedTripProxies,
  routeSegmentKeys,
  getSegStat,
  N_BUCKETS,
} from "./routeStats.js";
import {
  getLiveEtaInflations,
  recalibrateEta,
} from "./etaCalibrationState.js";
import { isNight } from "./sun.js";
import {
  scoreRoute,
  scoreChannel,
  scoreChannelTimed,
  scoreTrafficTti,
  scoreTrafficTtiTimed,
  etaDelayMeasured,
  expectedIncidentDelaySec,
  scoreWeatherAxis,
  aggregateAxes,
  etaDelayFactor,
  resolveWeights,
  confidenceLabel,
  axisHealth,
  indexRoutes,
  TRAFFIC_PRIOR_MEAN,
  type AxisHealth,
  type AxisWeights,
  type WeatherChannel,
} from "./routeRisk.js";
import {
  arrivalBuckets,
  airSamplesAt,
  airHitsAt,
  groundSamplesAt,
  groundHitsAt,
  accidentSamplesOf,
  accidentHitsOf,
  roadworksSamplesOf,
  roadworksHitsOf,
  accidentSamplesAt,
  accidentHitsAt,
  roadworksSamplesAt,
  roadworksHitsAt,
  trafficSamplesAt,
  trafficHitsAt,
  trafficTtiSumAt,
  trafficTtiCntAt,
} from "./routeEta.js";
import { recordSnapshot } from "./routeTrends.js";
import {
  getClimoBin,
  doyBinOf,
  ensureClimatology,
  ensureAllSeasons,
} from "./weatherClimatology.js";
import {
  lookupForecast,
  summarizeForecast,
  ensureForecast,
  weatherConfigured,
  FORECAST_OFF,
  type ForecastCoverage,
  type ForecastLookup,
  type ForecastSeg,
} from "./weatherForecast.js";

const ENABLED =
  String(process.env.ROUTE_MONITOR_ENABLED ?? "").toLowerCase() === "true";
const TICK_MS = Number(process.env.ROUTE_MONITOR_TICK_MS ?? 60_000);
const SAMPLE_CELL_DEG = Number(process.env.ROUTE_SAMPLE_CELL_DEG ?? 0.5); // ~30 nm
const RESERVE_FRACTION = Number(process.env.ROUTE_MONITOR_RESERVE_FRACTION ?? 0.5);
/** A "sample every Nth tick" setting: a whole number of ticks, at least 1. Anything else
 *  (unset, 0, negative, not a number) falls back to the default rather than silently
 *  switching the feed off — `tick % 0` and `tick % NaN` are never equal to anything. Pure. */
export function everyNth(raw: string | undefined, fallback: number): number {
  const n = Math.floor(Number(raw ?? fallback));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}
// Default 1 = sample the saved-route corridors EVERY tick (full-time polling) so they
// accumulate the richest history; raise via env to throttle if Waze budget gets tight.
const WAZE_SAMPLE_EVERY = everyNth(process.env.ROUTE_WAZE_SAMPLE_EVERY, 1);
// Road incidents (TomTom+HERE) sampled every Nth tick, phase-offset from Waze so the
// two heavy fetches never land on the same tick.
const GROUND_SAMPLE_EVERY = everyNth(process.env.ROUTE_GROUND_SAMPLE_EVERY, 5);
// Traffic flow sampled every Nth tick, phase-offset 4 (Waze=0, incidents=2, flow=4)
// so the three heavy fetches never land on the same tick.
const TRAFFIC_SAMPLE_EVERY = everyNth(process.env.ROUTE_TRAFFIC_SAMPLE_EVERY, 5);
const ADSBX_CAP = Number(process.env.ADSBX_HOURLY_CAP ?? 300);
const WAZE_HOURLY_CAP = Number(process.env.WAZE_HOURLY_CAP ?? 60);
// Viewport Waze sampling (the patrol-heat layer's "everywhere you look" coverage, on top
// of the full-time corridor polling). Disabled by setting HEAT_VIEWPORT_WAZE=false.
const HEAT_VIEWPORT_WAZE = String(process.env.HEAT_VIEWPORT_WAZE ?? "true") !== "false";
// Only sample when zoomed in enough to be useful (a wider view → rely on corridor data).
const HEAT_VIEWPORT_MAX_SPAN_DEG = Number(process.env.HEAT_VIEWPORT_MAX_SPAN_DEG ?? 1.5);
// Don't re-sample the same coarse area more than once per cooldown.
const HEAT_VIEWPORT_COOLDOWN_MS = Number(process.env.HEAT_VIEWPORT_WAZE_COOLDOWN_MS ?? 600_000);
// Floor on the gap between ANY two viewport samples, to bound the call rate under panning.
const HEAT_VIEWPORT_MIN_GAP_MS = Number(process.env.HEAT_VIEWPORT_WAZE_MIN_GAP_MS ?? 15_000);
const TOMTOM_CAP = Number(process.env.TOMTOM_HOURLY_CAP ?? 80);
const HERE_CAP = Number(process.env.HERE_HOURLY_CAP ?? 120);
const TOMTOM_FLOW_CAP = Number(process.env.TOMTOM_FLOW_CAP ?? 80);
const DOWNSAMPLE_NM = 1.74; // ~2 statute miles between kept polyline points
// External ETA baseline (Apple /v1/etas): sample one saved route per this many ticks, so the
// learned-vs-live deviation stays fresh at a handful of Apple calls/hour (≤3 routes).
const EXTERNAL_ETA_SAMPLE_EVERY = everyNth(process.env.ROUTE_EXTERNAL_ETA_SAMPLE_EVERY, 30);
// Cap on the on-corridor incident delay recorded per sample (s) — bounds a single freak
// closure's pull on a segment's running mean delay.
const INCIDENT_DELAY_SAMPLE_CAP_S = Number(
  process.env.ROUTE_INCIDENT_DELAY_CAP_S ?? 3600
);
// How long an external ETA sample stays fresh before a warm re-fetches it. Forward (typical-
// traffic) ETAs for a fixed date are stable, so they refresh slowly; "now" refreshes faster.
const EXTERNAL_WARM_TTL_MS = Number(process.env.ROUTE_EXTERNAL_WARM_TTL_MS ?? 10 * 60_000);
const EXTERNAL_WARM_TTL_FWD_MS = Number(
  process.env.ROUTE_EXTERNAL_WARM_TTL_FWD_MS ?? 6 * 3600_000
);

interface Segment {
  key: string;
  lat: number; // cell-center lat
  lon: number; // cell-center lon
  // A representative point that actually lies ON a saved route inside this cell. The
  // cell CENTER can fall miles off the highway in rural stretches, and TomTom's
  // single-point Flow API returns no segment there → the traffic axis never sampled.
  // Point fetches (traffic flow) use this; area fetches (ADS-B radius, Waze/incident
  // bbox) keep using the center since they already cover the whole cell.
  routeLat: number;
  routeLon: number;
  // The turn on which each feed last took this cell (0 = never). One counter per feed, so
  // each walks all the cells at its own pace — see takeCell.
  turn: Record<SampleFeed, number>;
}

/** The feeds the monitor rotates through the corridor cells. */
export type SampleFeed = "air" | "waze" | "incident" | "flow";
const neverTaken = (): Record<SampleFeed, number> => ({ air: 0, waze: 0, incident: 0, flow: 0 });

/** Hand `feed` the cell it sampled longest ago — a never-sampled cell first, ties in list
 *  order — and mark it taken on `turn` (any number larger than the last one used).
 *
 *  Each feed has its OWN rotation because they run at different cadences behind different
 *  quota gates. They used to share one, advanced only by a successful ADS-B fetch, which
 *  went wrong two ways: a feed sampled every 5th tick only ever reached every 5th cell
 *  whenever the cell count was a multiple of 5, and every feed sat on a single cell for as
 *  long as ADS-B was failing or held back for the live app. Pure apart from the mark. */
export function takeCell<T extends { turn: Record<SampleFeed, number> }>(
  cells: T[],
  feed: SampleFeed,
  turn: number
): T | undefined {
  let pick: T | undefined;
  for (const c of cells) if (!pick || c.turn[feed] < pick.turn[feed]) pick = c;
  if (pick) pick.turn[feed] = turn;
  return pick;
}

export interface SampleCadence {
  waze: number; // sample every Nth tick
  incident: number;
  flow: number;
}
const CADENCE: SampleCadence = {
  waze: WAZE_SAMPLE_EVERY,
  incident: GROUND_SAMPLE_EVERY,
  flow: TRAFFIC_SAMPLE_EVERY,
};

/** Which of the paced feeds are due on a tick (ADS-B is every tick). Waze takes phase 0 of
 *  its cycle, road incidents phase 2, traffic flow phase 4, so with the default 5-tick
 *  cycles the heavy fetches never share a tick. A phase is taken modulo the cycle length:
 *  compared raw, a cycle shorter than its phase never came due at all (a 3-tick flow cycle
 *  has no tick 4), so shortening a cycle to sample MORE often switched the feed off. Pure. */
export function feedsDue(
  tickCount: number,
  cadence: SampleCadence = CADENCE
): { waze: boolean; incident: boolean; flow: boolean } {
  const due = (every: number, phase: number) => tickCount % every === phase % every;
  return {
    waze: due(cadence.waze, 0),
    incident: due(cadence.incident, 2),
    flow: due(cadence.flow, 4),
  };
}

let union: Segment[] = [];
let unionStale = true;
let cursor = 0; // index of the cell ADS-B took last (reported by monitorStatus)
let turnSeq = 0; // source of takeCell turns: strictly increasing across feeds and ticks
let tickCount = 0;
// External ETA baselines keyed by `routeId|departureBucket` (bucket 0 = "now", else the
// departure hour) so a forward Thanksgiving-date query and the live "now" query don't collide.
// Google is the primary forward predictor; Apple is the cross-check. Refreshed by warmExternalEtas.
interface ExtSample {
  expectedSec: number;
  staticSec: number;
  tti: number;
  proxy?: boolean; // (Google) true when a nearest-weekday proxy was used for a far-future date
}
interface ExtEntry {
  google?: ExtSample;
  apple?: ExtSample;
  departMs: number | null; // the future departure this was fetched for (null = "now")
  ts: number;
}
const externalEtas = new Map<string, ExtEntry>();

/** Resolve a future departISO (only if > ~now) to its epoch-ms; else null ("now"). */
function departMsOf(departISO?: string): number | null {
  const ms = departISO ? Date.parse(departISO) : NaN;
  return Number.isFinite(ms) && ms > Date.now() + 60_000 ? ms : null;
}
/** Map (route, departure) to the external-ETA cache key: hourly bucket for a future date, 0 for now. */
function extKey(routeId: string, departISO?: string): string {
  const dm = departMsOf(departISO);
  return `${routeId}|${dm != null ? Math.floor(dm / 3600_000) : 0}`;
}
let lastTickAt = 0;
let lastSnapDay = ""; // UTC day of the last daily trend snapshot
// Re-entrancy guard for the off-critical-path weather warm: true while a warm is
// still running so the next tick doesn't start an overlapping one (no pile-up).
let weatherWarming = false;

// --- waypoint polyline build (one fetchDirections per consecutive leg) ---
export async function buildPolyline(
  waypoints: Coord[]
): Promise<{ polyline: Coord[]; distanceMeters: number; durationSeconds: number }> {
  const full: Coord[] = [];
  let distanceMeters = 0;
  let durationSeconds = 0;
  for (let i = 1; i < waypoints.length; i++) {
    const { route } = await fetchDirections(
      waypoints[i - 1],
      waypoints[i],
      "Automobile"
    );
    distanceMeters += route.distanceMeters ?? 0;
    durationSeconds += route.durationSeconds ?? 0;
    for (const p of route.polyline as Coord[]) {
      const last = full[full.length - 1];
      if (last && last.lat === p.lat && last.lon === p.lon) continue; // drop joint dup
      full.push({ lat: p.lat, lon: p.lon });
    }
  }
  return { polyline: downsample(full), distanceMeters, durationSeconds };
}

function downsample(poly: Coord[]): Coord[] {
  if (poly.length <= 2) return poly;
  const out: Coord[] = [poly[0]];
  let last = poly[0];
  for (let i = 1; i < poly.length - 1; i++) {
    if (haversineNm(last.lat, last.lon, poly[i].lat, poly[i].lon) >= DOWNSAMPLE_NM) {
      out.push(poly[i]);
      last = poly[i];
    }
  }
  out.push(poly[poly.length - 1]);
  return out;
}

// --- deduped union of corridor cells across all saved routes ---
function rebuildUnion(): void {
  const map = new Map<string, Segment>();
  for (const r of listRoutes()) {
    for (const p of r.polyline) {
      const cy = Math.floor(p.lat / SAMPLE_CELL_DEG);
      const cx = Math.floor(p.lon / SAMPLE_CELL_DEG);
      const key = `${cy}:${cx}`;
      if (!map.has(key)) {
        map.set(key, {
          key,
          lat: (cy + 0.5) * SAMPLE_CELL_DEG,
          lon: (cx + 0.5) * SAMPLE_CELL_DEG,
          // First polyline vertex seen in this cell → guaranteed on-route point.
          routeLat: p.lat,
          routeLon: p.lon,
          turn: neverTaken(),
        });
      }
    }
  }
  // Cells that persisted across the rebuild keep their place in every feed's rotation
  // (a cell new to the union starts at "never" and is therefore sampled first).
  for (const seg of union) {
    const cur = map.get(seg.key);
    if (cur) cur.turn = seg.turn;
  }
  union = [...map.values()];
  unionStale = false;
  if (cursor >= union.length) cursor = 0;
}

export function invalidateUnion(): void {
  unionStale = true;
}

// Nearest saved-route polyline to a point (to corridor-filter its police incidents).
function nearestRoutePolyline(lat: number, lon: number): Coord[] | null {
  let best: Coord[] | null = null;
  let bestD = Infinity;
  for (const r of listRoutes()) {
    for (const p of r.polyline) {
      const d = haversineNm(lat, lon, p.lat, p.lon);
      if (d < bestD) {
        bestD = d;
        best = r.polyline;
      }
    }
  }
  return best;
}

// Radius (nm) that generously covers a SAMPLE_CELL_DEG cell from its center.
function segmentRadiusNm(): number {
  const halfLatNm = (SAMPLE_CELL_DEG / 2) * 60;
  return Math.min(250, Math.ceil(halfLatNm * 1.6));
}

// Weather lookup (injected into the pure scorer): seasonal baseline for a segment's
// pass-time. The live forecast is read per route in scoreAllSavedRoutes, where the same
// reads also produce the route's forecast-coverage counts.
const weatherBaseline = (key: string, atMs: number, lon: number) => {
  const b = getClimoBin(key, doyBinOf(atMs, lon));
  return b ? { adverseProb: b.adverseProb, years: b.years } : null;
};

// TTI proxy: drive time grows with congestion + weather. observedSec is ESTIMATED from the
// per-route eta multiplier (etaDelayFactor) — the SAME multiplier the app now applies to its
// ETAs — so the calibration scaffolding and the live multiplier can never drift. NOTE: still
// derived from the model's own samples, so NOT an independent label; a real observed duration
// should replace it before these rows are used to calibrate weights.

/** Score + index + rank all saved routes across FIVE axes (police / accident /
 *  construction / traffic / weather) + an aggregate. Shared by the recommendation
 *  endpoint and the daily snapshot. The TOP-LEVEL fields stay POLICE-flat (so the
 *  daily snapshot + existing client keep their meaning); the axes live under `axes`
 *  and the fused ranking under `overall`. With `opts.departISO`, the monitor-sampled
 *  axes are time-of-day-weighted by each segment's arrival bucket; weather is ALWAYS
 *  keyed to the per-segment arrival time (departISO or now). `opts.profile` selects
 *  the aggregate weight set. Ranking is by the aggregate `overall.scoreIndex`. */
export function scoreAllSavedRoutes(opts?: { departISO?: string; profile?: string }) {
  const weatherEnabled = weatherConfigured();
  const baseWeights = resolveWeights(opts?.profile);
  const nowMs = Date.now();
  const nowISO = new Date(nowMs).toISOString();
  // Live, calibrated ETA inflation slopes (env defaults until enough real runs exist), so the
  // time/fuel + live-run ETAs reflect what observed runs have taught us, not the guesses.
  const etaInf = getLiveEtaInflations();

  const rows = listRoutes().map((r) => {
    const segKeys = routeSegmentKeys(r.polyline);
    const police = scoreRoute(segKeys, getSegStat); // RouteRiskRaw (unchanged, flat)
    let policeExp = police.expectedEncounters;
    let policeConf = police.confidence;
    let policeSegCount = police.segCount; // for the per-segment severity in aggregateAxes
    let accident = scoreChannel(segKeys, getSegStat, accidentSamplesOf, accidentHitsOf);
    let construction = scoreChannel(segKeys, getSegStat, roadworksSamplesOf, roadworksHitsOf);
    let traffic = scoreChannel(
      segKeys,
      getSegStat,
      (s) => s.trafficSamples,
      (s) => s.trafficHits,
      TRAFFIC_PRIOR_MEAN
    );
    // Continuous congestion magnitude (mean Travel-Time Index) — the measured slowdown the
    // binary `traffic` channel drops. Flat by default; recomputed time-of-day-resolved in the
    // departISO branch below so a fixed future departure reads the speeds measured at that hour.
    // This DRIVES the ETA (etaDelayMeasured) — A1's signal finally used, not just surfaced.
    let trafficTti = scoreTrafficTti(
      segKeys,
      getSegStat,
      (s) => s.trafficTtiSum ?? 0,
      (s) => s.trafficTtiCount ?? 0
    );
    // Measured expected incident delay (seconds) for a traversal — surfaced additively,
    // separate from the multiplicative ETA factor (advisory; not folded into the calibrated
    // total, to keep the calibration target clean). Averaged over the samples that actually
    // MEASURED delay (incidentDelaySamples), not over every incident sample.
    const incidentDelaySec = expectedIncidentDelaySec(
      segKeys,
      getSegStat,
      (s) => s.incidentDelaySum ?? 0,
      (s) => s.incidentDelaySamples ?? 0
    );
    // Night fraction: share of the traversal driven in darkness at each segment's pass time
    // (departISO-anchored, else now). Advisory awareness variable — slower/riskier driving.
    const nightSegs = arrivalBuckets(
      r.polyline,
      opts?.departISO ?? nowISO,
      r.distanceMeters,
      r.durationSeconds
    );
    let nightFraction = 0;
    if (nightSegs.length) {
      let n = 0;
      for (const s of nightSegs)
        if (s.lat != null && s.lon != null && s.atMs != null && isNight(s.lat, s.lon, s.atMs))
          n += 1;
      nightFraction = n / nightSegs.length;
    }
    let timed = false;
    if (opts?.departISO) {
      const segs = arrivalBuckets(
        r.polyline,
        opts.departISO,
        r.distanceMeters,
        r.durationSeconds
      );
      if (segs.length) {
        timed = true;
        const airT = scoreChannelTimed(
          segs,
          getSegStat,
          (s) => s.airSamples,
          (s) => s.airHits,
          airSamplesAt,
          airHitsAt
        );
        const groundT = scoreChannelTimed(
          segs,
          getSegStat,
          (s) => s.groundSamples,
          (s) => s.groundHits,
          groundSamplesAt,
          groundHitsAt
        );
        policeExp = airT.expected + groundT.expected; // mirror scoreRoute (air∪ground)
        policeConf = airT.confidence; // mirror scoreRoute's air-based confidence
        policeSegCount = airT.segCount; // timed segment count (== segs.length)
        accident = scoreChannelTimed(
          segs,
          getSegStat,
          accidentSamplesOf,
          accidentHitsOf,
          accidentSamplesAt,
          accidentHitsAt
        );
        construction = scoreChannelTimed(
          segs,
          getSegStat,
          roadworksSamplesOf,
          roadworksHitsOf,
          roadworksSamplesAt,
          roadworksHitsAt
        );
        traffic = scoreChannelTimed(
          segs,
          getSegStat,
          (s) => s.trafficSamples,
          (s) => s.trafficHits,
          trafficSamplesAt,
          trafficHitsAt,
          TRAFFIC_PRIOR_MEAN
        );
        // Time-of-day-resolved measured TTI for the departure — the bucket's measured speed
        // when dense, else the flat mean. Drives etaDelayMeasured below.
        trafficTti = scoreTrafficTtiTimed(
          segs,
          getSegStat,
          (s) => s.trafficTtiSum ?? 0,
          (s) => s.trafficTtiCount ?? 0,
          trafficTtiSumAt,
          trafficTtiCntAt
        );
      }
    }
    // Weather: per-segment arrival times for the real departure (or now), so the
    // seasonal baseline + live forecast are keyed to WHEN each place is passed.
    let weather: WeatherChannel | null = null;
    let forecast: ForecastCoverage = FORECAST_OFF;
    if (weatherEnabled) {
      const wsegs = arrivalBuckets(
        r.polyline,
        opts?.departISO ?? nowISO,
        r.distanceMeters,
        r.durationSeconds
      )
        .filter((s) => s.atMs != null && s.lon != null)
        .map((s) => ({ key: s.key, lon: s.lon as number, atMs: s.atMs as number }));
      // Read the forecast cache ONCE per segment, at one instant, and hand the scorer
      // those same reads — so the counts reported beside the score (how many segment-days
      // had a forecast, how many are still loading) describe exactly what it was built on.
      const looks = new Map<string, ForecastLookup>();
      for (const s of wsegs) looks.set(s.key, lookupForecast(s.key, s.atMs, nowMs));
      weather = scoreWeatherAxis(wsegs, weatherBaseline, (key) => {
        const l = looks.get(key);
        return l?.state === "ok" ? l.prob : null;
      });
      forecast = summarizeForecast([...looks.values()]);
    }
    return {
      r,
      police,
      policeExp,
      policeConf,
      policeSegCount,
      accident,
      construction,
      traffic,
      trafficTti,
      incidentDelaySec,
      nightFraction,
      weather,
      forecast,
      timed,
    };
  });

  // ── Provider health + fusion safeguard ────────────────────────────────────
  // An axis is "down" (provider configured but ZERO usable samples → broken) or "off"
  // (no provider configured). Either way it must NOT weight the fused score or drag the
  // Overall confidence down — so zero its weight and let the power-mean renormalize over
  // the working axes (generalizes the old weather-only drop). Health is computed from
  // TOTALS across all routes: a provider outage is global, so every route reports the
  // same health and the cross-route ranking stays fair.
  const incidentsCfg = tomtomConfigured() || hereConfigured();
  const tot = (f: (x: (typeof rows)[number]) => number) =>
    rows.reduce((a, x) => a + f(x), 0);
  const health: Record<keyof AxisWeights, AxisHealth> = {
    police: axisHealth(true, tot((x) => x.police.airSamples + x.police.groundSamples)),
    accident: axisHealth(incidentsCfg, tot((x) => x.accident.samples)),
    construction: axisHealth(incidentsCfg, tot((x) => x.construction.samples)),
    traffic: axisHealth(tomtomFlowConfigured(), tot((x) => x.traffic.samples)),
    weather: axisHealth(weatherEnabled, tot((x) => x.weather?.samples ?? 0)),
  };
  const liveWeights: AxisWeights = { ...baseWeights };
  for (const k of Object.keys(liveWeights) as (keyof AxisWeights)[]) {
    if (health[k] !== "ok") liveWeights[k] = 0;
  }

  const aggs = rows.map((x) =>
    aggregateAxes(
      {
        police: { expected: x.policeExp, confidence: x.policeConf, segCount: x.policeSegCount },
        accident: {
          expected: x.accident.expected,
          confidence: x.accident.confidence,
          segCount: x.accident.segCount,
        },
        construction: {
          expected: x.construction.expected,
          confidence: x.construction.confidence,
          segCount: x.construction.segCount,
        },
        traffic: {
          expected: x.traffic.expected,
          confidence: x.traffic.confidence,
          segCount: x.traffic.segCount,
        },
        weather: {
          expected: x.weather?.expected ?? 0,
          confidence: x.weather?.confidence ?? 0,
          segCount: x.weather?.segCount ?? 0,
        },
      },
      liveWeights
    )
  );

  // Normalize per-axis + the aggregate to 0–100 across the routes (each via indexRoutes).
  const idx = (xs: { expectedEncounters: number; confidence: number }[]) =>
    indexRoutes(xs);
  const pI = idx(rows.map((x) => ({ expectedEncounters: x.policeExp, confidence: x.policeConf })));
  const aI = idx(rows.map((x) => ({ expectedEncounters: x.accident.expected, confidence: x.accident.confidence })));
  const cI = idx(rows.map((x) => ({ expectedEncounters: x.construction.expected, confidence: x.construction.confidence })));
  const tI = idx(rows.map((x) => ({ expectedEncounters: x.traffic.expected, confidence: x.traffic.confidence })));
  const wI = idx(rows.map((x) => ({ expectedEncounters: x.weather?.expected ?? 0, confidence: x.weather?.confidence ?? 0 })));
  const oI = idx(aggs.map((a) => ({ expectedEncounters: a.expectedWeighted, confidence: a.confidence })));

  const out = rows.map((x, i) => ({
    id: x.r.id,
    name: x.r.name,
    distanceMeters: x.r.distanceMeters,
    // top-level POLICE-flat fields (back-compat: daily snapshot + existing client)
    ...x.police,
    scoreIndex: pI[i].scoreIndex,
    confidenceLabel: pI[i].confidenceLabel,
    timed: x.timed,
    axes: {
      police: {
        expected: x.policeExp,
        confidence: x.policeConf,
        scoreIndex: pI[i].scoreIndex,
        confidenceLabel: confidenceLabel(x.policeConf),
        health: health.police,
      },
      accident: {
        ...x.accident,
        scoreIndex: aI[i].scoreIndex,
        confidenceLabel: confidenceLabel(x.accident.confidence),
        health: health.accident,
      },
      construction: {
        ...x.construction,
        scoreIndex: cI[i].scoreIndex,
        confidenceLabel: confidenceLabel(x.construction.confidence),
        health: health.construction,
      },
      traffic: {
        ...x.traffic,
        scoreIndex: tI[i].scoreIndex,
        confidenceLabel: confidenceLabel(x.traffic.confidence),
        health: health.traffic,
        // Continuous magnitude (additive; older clients ignore it). meanTti 1.0 = free-flow.
        meanTti: x.trafficTti.meanTti,
        ttiConfidence: x.trafficTti.confidence,
        ttiSamples: x.trafficTti.count,
      },
      // Weather is ALWAYS present now (even when off/down) so the app can render its
      // health dot; when no provider is configured the fields are zeros + health "off".
      weather: {
        ...(x.weather ?? {
          expected: 0,
          coverage: 0,
          depth: 0,
          confidence: 0,
          samples: 0,
          hits: 0,
          rate: 0,
          segCount: 0,
          sampledSegCount: 0,
          delta: null,
          horizon: false,
        }),
        scoreIndex: x.weather ? wI[i].scoreIndex : 0,
        confidenceLabel: confidenceLabel(x.weather?.confidence ?? 0),
        health: health.weather,
        // How much of this route's weather score rests on a live forecast for THIS
        // departure: segment-days scored with one, without one, and why. Lets a client
        // tell "forecast still loading" (status "loading" — ask again) from "no forecast
        // for that date" ("beyond-horizon") from "no weather at all" ("off").
        forecast: x.forecast,
      },
    },
    // Fused, preference-weighted RANKING score — NOT a calibrated probability or an
    // encounter count. `expectedWeighted` is the [0,1] power-mean of the commensurable
    // per-axis severities (traffic residualized on its causes); `scoreIndex` normalizes
    // it across the candidate routes. `confidence` is data-sufficiency, not accuracy.
    overall: {
      scoreIndex: oI[i].scoreIndex,
      expectedEncounters: aggs[i].expectedWeighted,
      confidence: aggs[i].confidence,
      confidenceLabel: confidenceLabel(aggs[i].confidence),
    },
    // Dimensionless travel-time multiplier (≥ 1) the app applies to its free-flow ETAs so
    // they reflect this route's learned traffic + weather. Profile-independent, police-free,
    // confidence-gated to ~1 at cold start. Uses the timed axes when departISO was given.
    // ETA: prefer the MEASURED traffic slowdown (A1's continuous speed, time-resolved) — no
    // run-calibrated inflation constant. Fall back to the binary severity × inflation only for
    // segments that predate A1 (no TTI samples yet); that path fades as TTI data accumulates.
    eta: {
      ...(x.trafficTti.count > 0
        ? etaDelayMeasured(
            {
              trafficMeanTti: x.trafficTti.meanTti,
              trafficConfidence: x.trafficTti.confidence,
              weather: {
                expected: x.weather?.expected ?? 0,
                confidence: x.weather?.confidence ?? 0,
                segCount: x.weather?.segCount ?? 0,
              },
            },
            etaInf.weatherInflation
          )
        : etaDelayFactor(
            {
              traffic: {
                expected: x.traffic.expected,
                confidence: x.traffic.confidence,
                segCount: x.traffic.segCount,
              },
              weather: {
                expected: x.weather?.expected ?? 0,
                confidence: x.weather?.confidence ?? 0,
                segCount: x.weather?.segCount ?? 0,
              },
              accident: {
                expected: x.accident.expected,
                confidence: x.accident.confidence,
                segCount: x.accident.segCount,
              },
              construction: {
                expected: x.construction.expected,
                confidence: x.construction.confidence,
                segCount: x.construction.segCount,
              },
            },
            etaInf.trafficInflation,
            etaInf.weatherInflation
          )),
      // Whether this ETA used the measured-speed path (vs the transitional binary fallback).
      measured: x.trafficTti.count > 0,
      // Measured route-mean Travel-Time Index that drove it (≥1; 1 = free-flow).
      meanTti: Math.round(x.trafficTti.meanTti * 100) / 100,
      // Measured advisory incident delay (s) — additive, surfaced alongside the factor.
      incidentDelaySec: Math.round(x.incidentDelaySec),
      // Fraction of the traversal driven after dark (0–1), advisory.
      nightFraction: Math.round(x.nightFraction * 100) / 100,
    },
  }));

  // Horizon-aware blend toward the FORWARD external ETA for the requested departure: far out,
  // our recent data isn't representative of that date so the external typical-traffic ETA leads;
  // near the date (and when our data is confident) our measured live conditions take over. Sets
  // eta.blendedFactor (the forward prediction) WITHOUT overwriting eta.factor (the live one), so
  // the planner can use the blend while the live tracker keeps the measured factor.
  const daysUntil = (() => {
    const dm = departMsOf(opts?.departISO);
    return dm != null ? (dm - Date.now()) / 864e5 : 0;
  })();
  for (const o of out) {
    const ext = externalEtas.get(extKey(o.id, opts?.departISO));
    const primary = ext?.google ?? ext?.apple; // Google primary, Apple fallback
    if (!primary) continue;
    const hb = horizonBlend(o.eta.factor, o.eta.confidence, primary.tti, daysUntil);
    const e = o.eta as {
      blendedFactor?: number;
      externalTti?: number;
      externalProvider?: string;
      externalWeight?: number;
      externalCrossCheckBand?: string;
    };
    e.blendedFactor = Math.round(hb.factor * 1000) / 1000;
    e.externalTti = Math.round(primary.tti * 1000) / 1000;
    e.externalProvider = ext?.google ? "google" : "apple";
    e.externalWeight = Math.round(hb.weight * 100) / 100;
    if (ext?.google && ext?.apple)
      e.externalCrossCheckBand = etaDeviation(ext.google.tti, ext.apple.tti).band;
  }

  return out.sort(
    (a, b) =>
      a.overall.scoreIndex - b.overall.scoreIndex ||
      a.overall.expectedEncounters - b.overall.expectedEncounters ||
      a.distanceMeters - b.distanceMeters
  );
}

/** Per-route external-baseline panel for /api/monitor/diag: every cached external ETA (now +
 *  any forward departure), Google (primary) vs Apple (cross-check), with the model factor and a
 *  banded model-vs-external deviation. One row per cache entry (routeId|bucket). */
export function externalEtaDiag() {
  const byId = new Map(scoreAllSavedRoutes().map((r) => [r.id, r]));
  const rows: any[] = [];
  for (const [key, e] of externalEtas) {
    const routeId = key.slice(0, key.lastIndexOf("|"));
    const r = byId.get(routeId);
    const primary = e.google ?? e.apple;
    rows.push({
      routeId,
      departMs: e.departMs,
      forward: e.departMs != null,
      modelFactor: r?.eta.factor ?? null,
      googleTti: e.google ? Math.round(e.google.tti * 1000) / 1000 : null,
      googleProxy: e.google?.proxy ?? null, // true = nearest-weekday proxy (target too far out)
      appleTti: e.apple ? Math.round(e.apple.tti * 1000) / 1000 : null,
      primaryProvider: e.google ? "google" : e.apple ? "apple" : null,
      crossCheckBand:
        e.google && e.apple ? etaDeviation(e.google.tti, e.apple.tti).band : null,
      modelVsExternal:
        primary && r ? etaDeviation(r.eta.factor, primary.tti).band : null,
      ageSec: Math.round((Date.now() - e.ts) / 1000),
    });
  }
  return rows;
}

/** Refresh the external ETA baselines (Google primary + Apple cross-check) for every saved
 *  route at the given departure (a future date → forward typical-traffic prediction; omitted →
 *  "now"). Fire-and-forget from the recommendation endpoint and the monitor tick; freshness-
 *  guarded so it only actually calls when the cached entry is stale. Safe (never throws). */
export async function warmExternalEtas(departISO?: string): Promise<void> {
  if (!googleRoutesConfigured() && !appleConfigured()) return;
  const departMs = departMsOf(departISO);
  const ttl = departMs != null ? EXTERNAL_WARM_TTL_FWD_MS : EXTERNAL_WARM_TTL_MS;
  const now = Date.now();
  for (const r of listRoutes()) {
    const poly = r.polyline;
    if (!poly || poly.length < 2) continue;
    const key = extKey(r.id, departISO);
    const prev = externalEtas.get(key);
    if (prev && now - prev.ts < ttl) continue; // still fresh
    const o = poly[0];
    const d = poly[poly.length - 1];
    const entry: ExtEntry = { ...(prev ?? {}), departMs, ts: now };
    try {
      if (googleRoutesConfigured()) {
        const g = await fetchGoogleEta(o, d, departISO);
        if (g) {
          const tti = externalTti(g.expectedTravelTimeSeconds, g.staticTravelTimeSeconds);
          if (tti != null)
            entry.google = {
              expectedSec: g.expectedTravelTimeSeconds,
              staticSec: g.staticTravelTimeSeconds,
              tti,
              proxy: g.proxy,
            };
        }
      }
      if (appleConfigured()) {
        const a = await fetchEta(o, d, departISO);
        if (a) {
          const tti = externalTti(a.expectedTravelTimeSeconds, a.staticTravelTimeSeconds);
          if (tti != null)
            entry.apple = {
              expectedSec: a.expectedTravelTimeSeconds,
              staticSec: a.staticTravelTimeSeconds,
              tti,
            };
        }
      }
      externalEtas.set(key, entry);
    } catch (e: any) {
      console.error(`[monitor] external-ETA warm failed: ${e?.message ?? e}`);
    }
  }
}

/** Per-route data readiness for the prediction — how much of each route has MEASURED speed
 *  data, and how well each local time-of-day bucket is covered. Lets you watch the model
 *  "fill in" over the months toward the run, and see which departure hours are well-sampled.
 *  (Recency decay is left at its default so the retained window naturally reflects the recent
 *  season as the date nears; the forward Google ETA carries the long-range day/season signal.) */
export function routeReadiness() {
  const DENSE = 8; // BUCKET_MIN_SAMPLES — a bucket is "covered" once it has this many TTI samples
  return listRoutes().map((r) => {
    const segKeys = routeSegmentKeys(r.polyline);
    const flat = scoreTrafficTti(
      segKeys,
      getSegStat,
      (s) => s.trafficTtiSum ?? 0,
      (s) => s.trafficTtiCount ?? 0
    );
    const bucketCoveredSegs = new Array(N_BUCKETS).fill(0);
    for (const k of segKeys) {
      const s = getSegStat(k);
      if (!s) continue;
      for (let b = 0; b < N_BUCKETS; b++)
        if ((s.trafficTtiCntB?.[b] ?? 0) >= DENSE) bucketCoveredSegs[b] += 1;
    }
    const segCount = segKeys.length;
    return {
      routeId: r.id,
      name: r.name,
      segCount,
      ttiCoverage: Math.round(flat.coverage * 100) / 100, // fraction of segments with any TTI
      ttiConfidence: flat.confidence, // 0–100 (coverage × depth)
      meanTti: Math.round(flat.meanTti * 100) / 100,
      // Per 4-hour local time-of-day bucket: fraction of segments with DENSE measured speed —
      // i.e. how ready the model is for a departure passing each area at that hour.
      bucketCoverage: bucketCoveredSegs.map((n) =>
        segCount ? Math.round((n / segCount) * 100) / 100 : 0
      ),
    };
  });
}

/** Warm the weather climatology baseline + live forecast for every saved route's
 *  per-segment arrival times (departISO, or now). Bounded per call; fire-and-forget
 *  from the endpoint, awaited from the monitor. Safe (never throws). */
export async function warmWeatherForRoutes(departISO?: string): Promise<void> {
  if (!weatherConfigured()) return;
  const iso = departISO ?? new Date().toISOString();
  // Forecast targets: one list PER ROUTE, in travel order. The warmer deals its per-call
  // budget out across the routes, so it has to know which segments belong to which.
  const perRoute: ForecastSeg[][] = [];
  // Climatology targets: keyed by (cell, half-month bin), so a cell two routes pass in the
  // same bin is one build — a single list, deduped across the routes.
  const climo: ForecastSeg[] = [];
  const seenBin = new Set<string>();
  for (const r of listRoutes()) {
    const segs: ForecastSeg[] = [];
    for (const t of arrivalBuckets(r.polyline, iso, r.distanceMeters, r.durationSeconds)) {
      if (t.atMs == null || t.lat == null || t.lon == null) continue;
      const seg = { key: t.key, lat: t.lat, lon: t.lon, atMs: t.atMs };
      segs.push(seg);
      const id = `${t.key}:${doyBinOf(t.atMs, t.lon)}`;
      if (seenBin.has(id)) continue;
      seenBin.add(id);
      climo.push(seg);
    }
    perRoute.push(segs);
  }
  try {
    // Forecast first: it is what a caller is waiting on, it is one cheap request per cell
    // run a few at a time, and a slow multi-year climatology build must not hold it up.
    await ensureForecast(perRoute);
    await ensureClimatology(climo);
  } catch (e: any) {
    console.error(`[monitor] weather warm failed: ${e?.message ?? e}`);
  }
}

/** One monitor tick. Exported so tests can drive the sampler directly; in service it is
 *  only ever called by startMonitor's interval. */
export async function tick(): Promise<void> {
  if (unionStale) rebuildUnion();
  if (!union.length) return;
  lastTickAt = Date.now();
  tickCount++;
  const due = feedsDue(tickCount);
  // Each feed that runs this tick takes the next cell in ITS rotation, and takes it when
  // it tries — whatever the fetch then does — so one feed failing or being held back by
  // its quota neither stalls its own walk nor anyone else's.
  const next = (feed: SampleFeed): Segment => takeCell(union, feed, ++turnSeq) as Segment;

  // --- ADS-B (reserve-gated) ---
  if (adsbxRemaining() > ADSBX_CAP * RESERVE_FRACTION) {
    const seg = next("air");
    cursor = union.indexOf(seg);
    try {
      const { aircraft, cached } = await fetchAircraft(
        seg.lat,
        seg.lon,
        segmentRadiusNm()
      );
      if (!cached) {
        recordAircraft(aircraft);
        // Sample denominator + air "hit" = ≥1 airborne police aircraft in the set.
        const airHit = aircraft.some(
          (a) => !a.onGround && a.classes?.includes("police")
        );
        recordAirSample(seg.lat, seg.lon, airHit);
      }
      feedTracks(aircraft);
    } catch (e: any) {
      console.error(`[monitor] adsbx sample failed: ${e?.message ?? e}`);
    }
  }

  // --- Waze police (full-time by default; hourly + monthly reserve-gated) ---
  if (
    due.waze &&
    wazeActive() &&
    wazeMonitorBudgetOk() &&
    wazeRemaining() > WAZE_HOURLY_CAP * RESERVE_FRACTION
  ) {
    const seg = next("waze");
    try {
      const pad = SAMPLE_CELL_DEG / 2 + 0.05;
      const bbox = {
        minLat: seg.lat - pad,
        maxLat: seg.lat + pad,
        minLon: seg.lon - pad,
        maxLon: seg.lon + pad,
      };
      const police = await fetchWazePoliceIncidents(bbox);
      const poly = nearestRoutePolyline(seg.lat, seg.lon);
      const onRoute = poly ? filterToCorridor(police, poly) : police;
      // Pass the stable report id so heat.ts de-dups a standing report across polls.
      recordPoliceIncidents(
        onRoute.map((i) => ({ id: i.id, lat: i.lat, lon: i.lon }))
      );
      recordGroundSample(seg.lat, seg.lon, onRoute.length > 0);
    } catch (e: any) {
      console.error(`[monitor] waze sample failed: ${e?.message ?? e}`);
    }
  }

  // --- Road incidents (TomTom+HERE; every Nth tick, phase-offset from Waze; reserve-
  // gated; NOT pay-per-call so no monthly budget). Feeds the accident + construction
  // axes, and the mean incident delay. ---
  if (
    due.incident &&
    (tomtomConfigured() || hereConfigured()) &&
    (tomtomRemaining() > TOMTOM_CAP * RESERVE_FRACTION ||
      hereRemaining() > HERE_CAP * RESERVE_FRACTION)
  ) {
    const seg = next("incident");
    try {
      const pad = SAMPLE_CELL_DEG / 2 + 0.05;
      const bbox = {
        minLat: seg.lat - pad,
        maxLat: seg.lat + pad,
        minLon: seg.lon - pad,
        maxLon: seg.lon + pad,
      };
      const fetched = await fetchRoadIncidents(bbox);
      const poly = nearestRoutePolyline(seg.lat, seg.lon);
      const onRoute = poly ? filterToCorridor(fetched.incidents, poly) : fetched.incidents;
      // A sample is only what a feed actually reported. Nothing is recorded when neither
      // answered. The delay (TomTom seconds, capped so one freak closure can't dominate the
      // segment's running mean) is recorded only when TomTom did — a HERE-only answer leaves
      // the mean delay untouched instead of counting as "zero delay". And a look with one
      // of the two feeds missing counts toward the accident/roadworks rates only for the
      // share of the pair's hits that the answering feed itself reports.
      const sample = incidentSample(fetched, onRoute, INCIDENT_DELAY_SAMPLE_CAP_S, detectionShare);
      if (sample) {
        recordIncidentSample(
          seg.lat,
          seg.lon,
          sample.accidentHit,
          sample.roadworksHit,
          sample.delaySec,
          sample.weight
        );
        // Both feeds answered: note which of them saw each hit, which is what those shares
        // are learned from.
        if (sample.byFeed) {
          recordFeedAgreement("accident", sample.byFeed.accident);
          recordFeedAgreement("roadworks", sample.byFeed.roadworks);
        }
      }
    } catch (e: any) {
      console.error(`[monitor] road-incident sample failed: ${e?.message ?? e}`);
    }
  }

  // --- Traffic flow (TomTom Flow; every Nth tick, phase-offset 4 from Waze/incidents;
  // reserve-gated; NOT pay-per-call). One point fetch → congested? → traffic axis. ---
  if (
    due.flow &&
    tomtomFlowConfigured() &&
    flowRemaining() > TOMTOM_FLOW_CAP * RESERVE_FRACTION
  ) {
    const seg = next("flow");
    try {
      // Query (and record) at the ON-ROUTE point, not the cell center — TomTom Flow is
      // a single-point lookup and returns nothing for an off-highway coordinate. The
      // on-route point is inside this cell, so it maps to the same stats segment key.
      const fLat = seg.routeLat ?? seg.lat;
      const fLon = seg.routeLon ?? seg.lon;
      const flow = await fetchTrafficCongestion(fLat, fLon);
      // Record BOTH the binary congested hit (unchanged) and the continuous magnitude
      // (Travel-Time Index = freeFlow/current) so the ETA model can use the real slowdown.
      if (flow)
        recordTrafficSample(
          fLat,
          fLon,
          flow.congested,
          ttiFromSpeedRatio(flow.speedRatio)
        );
    } catch (e: any) {
      console.error(`[monitor] traffic-flow sample failed: ${e?.message ?? e}`);
    }
  }

  // --- External ETA baselines (Google primary + Apple cross-check) for "now", phase-offset 2.
  // Freshness-guarded inside warmExternalEtas, so this is cheap; the FORWARD (Thanksgiving-date)
  // baselines are warmed from the recommendation endpoint with that departISO. Fire-and-forget
  // so a slow upstream can't delay the next tick. ---
  if (
    tickCount % EXTERNAL_ETA_SAMPLE_EVERY === 2 % EXTERNAL_ETA_SAMPLE_EVERY &&
    (googleRoutesConfigured() || appleConfigured())
  ) {
    void warmExternalEtas().catch((e) =>
      console.error(`[monitor] external-ETA warm failed: ${e?.message ?? e}`)
    );
  }

  // --- Weather warm (climatology baseline + near-term forecast). Cheap once built
  // (cache hits); bounded per call so the first build spreads over ticks. Run it
  // OFF the sampling-critical path: a cold or 429'ing Visual Crossing does many
  // serial fetches (each on a 15s timeout), and awaiting that here would delay the
  // NEXT tick's ADS-B/police sampling (or overlap two ticks). Fire-and-forget,
  // guarded so a still-running warm isn't restarted. Cadence is unchanged (kicked
  // every tick), so climatology/forecast collection is NOT slowed — it just no
  // longer blocks the sampler. Climatology fetches stay serial; the forecast runs a
  // few at a time under its own hourly cap (weatherForecast.ts). Because this warm
  // is for a departure NOW, it touches every cell of every saved route — which keeps
  // the whole forecast cache fresh, so a planned departure is normally already warm.
  if (weatherConfigured() && !weatherWarming) {
    weatherWarming = true;
    const cells = union.map((s) => ({ key: s.key, lat: s.routeLat, lon: s.routeLon }));
    void (async () => {
      try {
        await warmWeatherForRoutes(); // current-season baseline + live forecast (priority)
        // Then backfill EVERY season's baseline for the corridor cells so the
        // departure-date picker can shift the weather axis for any month (not just
        // the season being passed now). Idles cheaply once the climatology is built.
        await ensureAllSeasons(cells);
      } catch (e: any) {
        console.error(`[monitor] weather warm failed: ${e?.message ?? e}`);
      } finally {
        weatherWarming = false;
      }
    })();
  }

  // Daily trend snapshot on UTC day rollover (recordSnapshot is idempotent per day,
  // so a restart mid-day just refreshes today's entry rather than duplicating it).
  const today = new Date().toISOString().slice(0, 10);
  if (today !== lastSnapDay) {
    lastSnapDay = today;
    const routesById = new Map(listRoutes().map((rt) => [rt.id, rt]));
    for (const r of scoreAllSavedRoutes()) {
      recordSnapshot(r.id, {
        day: today,
        scoreIndex: r.scoreIndex,
        expectedEncounters: r.expectedEncounters,
        confidence: r.confidence,
        airSamples: r.airSamples,
        airHits: r.airHits,
        groundSamples: r.groundSamples,
        groundHits: r.groundHits,
      });
      // Record the monitor's OWN predicted figure as a "model" row — explicitly NOT a ground
      // truth: observedSec here is freeFlow × the model's own factor, so this can never be a
      // calibration label. The calibrator reads only "observed" rows (real runs via
      // POST /api/route-observation), so tagging this "model" closes the old circular loop
      // while keeping the row for history/diag continuity.
      const raw = routesById.get(r.id);
      const freeFlowSec = raw?.durationSeconds ?? 0;
      if (raw && freeFlowSec > 0) {
        recordTripProxy(r.id, freeFlowSec, freeFlowSec * r.eta.factor, undefined, "model");
      }
    }
    // Recalibrate the ETA inflation slopes from accumulated REAL runs (observed rows only;
    // the "model" rows above are excluded). Cheap, once per UTC-day rollover; shrinks to the
    // env defaults until ≥ MIN_SAMPLES observed runs exist, so it's a no-op early on.
    recalibrateEta(
      observedTripProxies().map((t) => ({
        tti: t.tti,
        tC: t.tC ?? NaN,
        wC: t.wC ?? NaN,
      })),
      Date.now()
    );
  }
}

// Per-coarse-bbox cooldown for viewport Waze sampling (key rounded to ~0.1°).
const viewportWazeSeen = new Map<string, number>();
let lastViewportWazeAt = 0;

/** Opportunistically sample Waze police reports for the area the app is VIEWING (called
 *  fire-and-forget from /api/aircraft-heat), so the patrol-heat layer accumulates data
 *  everywhere the user looks — not just along saved corridors. Heavily guarded: feature
 *  flag, Waze active + budget reserve, zoomed-in enough, a global min-gap, and a
 *  per-coarse-area cooldown so panning doesn't burn the budget. Safe: never throws. */
export async function sampleWazeViewport(bbox: {
  minLat: number;
  minLon: number;
  maxLat: number;
  maxLon: number;
}): Promise<void> {
  if (!HEAT_VIEWPORT_WAZE) return;
  if (!wazeActive() || !wazeMonitorBudgetOk()) return;
  if (wazeRemaining() <= WAZE_HOURLY_CAP * RESERVE_FRACTION) return;
  // Too broad a view → skip (rely on the always-on corridor history instead).
  if (
    bbox.maxLat - bbox.minLat > HEAT_VIEWPORT_MAX_SPAN_DEG ||
    bbox.maxLon - bbox.minLon > HEAT_VIEWPORT_MAX_SPAN_DEG
  )
    return;
  const now = Date.now();
  if (now - lastViewportWazeAt < HEAT_VIEWPORT_MIN_GAP_MS) return; // global rate floor
  const cKey = `${Math.round(((bbox.minLat + bbox.maxLat) / 2) * 10)}:${Math.round(
    ((bbox.minLon + bbox.maxLon) / 2) * 10
  )}`;
  const last = viewportWazeSeen.get(cKey);
  if (last !== undefined && now - last < HEAT_VIEWPORT_COOLDOWN_MS) return; // recently sampled here
  lastViewportWazeAt = now;
  viewportWazeSeen.set(cKey, now);
  // Prune the cooldown map opportunistically so it can't grow unbounded.
  if (viewportWazeSeen.size > 500)
    for (const [k, t] of viewportWazeSeen)
      if (now - t > HEAT_VIEWPORT_COOLDOWN_MS) viewportWazeSeen.delete(k);
  try {
    const police = await fetchWazePoliceIncidents(bbox);
    // No corridor filter — this is general-area coverage.
    recordPoliceIncidents(police.map((i) => ({ id: i.id, lat: i.lat, lon: i.lon })));
  } catch (e: any) {
    console.error(`[monitor] viewport waze sample failed: ${e?.message ?? e}`);
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
export function startMonitor(): void {
  if (!ENABLED) {
    console.log("[monitor] disabled (set ROUTE_MONITOR_ENABLED=true to enable)");
    return;
  }
  console.log(
    `[monitor] ON — tick ${TICK_MS}ms, cell ${SAMPLE_CELL_DEG}°, reserve ${RESERVE_FRACTION}`
  );
  timer = setInterval(() => {
    tick().catch((e) => console.error(`[monitor] tick error: ${e?.message ?? e}`));
  }, TICK_MS);
  timer.unref?.();
}

export function monitorStatus(): {
  enabled: boolean;
  unionCells: number;
  cursor: number;
  tickCount: number;
  lastTickAt: number;
  adsbxRemaining: number;
  wazeRemaining: number;
  tomtomRemaining: number;
  hereRemaining: number;
  flowRemaining: number;
  groundSampleEvery: number;
  trafficSampleEvery: number;
} {
  if (unionStale && ENABLED) rebuildUnion();
  return {
    enabled: ENABLED,
    unionCells: union.length,
    cursor,
    tickCount,
    lastTickAt,
    adsbxRemaining: adsbxRemaining(),
    wazeRemaining: wazeRemaining(),
    tomtomRemaining: tomtomRemaining(),
    hereRemaining: hereRemaining(),
    flowRemaining: flowRemaining(),
    groundSampleEvery: GROUND_SAMPLE_EVERY,
    trafficSampleEvery: TRAFFIC_SAMPLE_EVERY,
  };
}
