/**
 * Per-segment SAMPLING stats — the denominator the risk score needs.
 *
 * The monitor records one sample here every time it FRESHLY fetches a segment (air
 * via ADS-B, ground via Waze), plus whether police were present that sample. From
 * (hits, samples) pairs, routeRisk.ts derives a smoothed rate per segment and a
 * confidence that grows as samples accumulate. Keyed by the SAME 0.5° grid the
 * monitor's union uses (so a sampled segment maps 1:1 and route→segment aggregation
 * uses identical keys). Persisted to DATA_DIR; flush-only on shutdown (central exit
 * in index.ts). Mirrors the heat.ts store pattern.
 */
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";

// MUST match monitor.ts SAMPLE_CELL_DEG (both read the same env, same default).
const SEG_DEG = Number(process.env.ROUTE_SAMPLE_CELL_DEG ?? 0.5);
const FLUSH_MS = 60_000;
const DAY_MS = 864e5;
const PRUNE_MS = 180 * DAY_MS; // drop segments unseen ~180 days

// Wall-clock recency decay. Non-stationary conditions (construction zones, patrol
// patterns, recurring congestion) change on a weeks-to-months scale, but counts here
// otherwise accumulate indefinitely and a segment freezes after a year. Before each
// read/write we age the stored conjugate counts by 0.5^(Δdays / H), H = half-life in
// days, so the estimate tracks the last ~H of evidence (steady-state effective sample
// size ≈ 1/(1-γ); the 180-day prune then falls out naturally as counts decay to ~0).
// H not finite / ≤ 0 disables decay → counts accumulate forever (legacy behavior, an
// exact no-op). Decay is keyed to each segment's `lastDecay`, defaulted to load time on
// legacy files so existing accumulated evidence is preserved (decay starts at deploy,
// not retroactively).
const DECAY_HALFLIFE_DAYS = Number(process.env.ROUTE_DECAY_HALFLIFE_DAYS ?? 75);
const DECAY_ENABLED = Number.isFinite(DECAY_HALFLIFE_DAYS) && DECAY_HALFLIFE_DAYS > 0;

// Inert trip-proxy ring (Travel Time Index = observed ÷ free-flow drive time). Does not
// affect scoring; accumulates so the uncalibrated fusion weights/λ can be validated and
// calibrated later. Capped, persisted in its own file (PROXY_FILE defined with FILE).
const PROXY_MAX = Number(process.env.ROUTE_TRIP_PROXY_MAX ?? 5000);
// Time-of-day buckets: 6 × 4-hour windows by LOCAL time, indexed floor(localHour/4).
// 4-hour width keeps, for example, 3am and 6am in different buckets.
export const N_BUCKETS = 6;

const DATA_DIR = process.env.DATA_DIR || join(process.cwd(), ".data");
const FILE = join(DATA_DIR, "route-stats.json");
const PROXY_FILE = join(DATA_DIR, "route-trip-proxy.json");

export interface SegStat {
  key: string; // "cy:cx" at SEG_DEG
  lat: number; // segment-center lat
  lon: number; // segment-center lon
  // --- flat police channels (UNCHANGED; all-bucket totals + historical) ---
  airSamples: number;
  airHits: number;
  groundSamples: number;
  groundHits: number;
  // --- road incidents (TomTom+HERE): raw sample count + per-axis hits (flat) ---
  incidentSamples: number; // one TomTom+HERE fetch of this segment (every sample counts 1)
  accidentHits: number; // ≥1 on-corridor accident that sample
  roadworksHits: number; // ≥1 on-corridor roadworks that sample
  // What the two rates are divided by. Like incidentSamples, except that a sample taken
  // while one of the two feeds was missing counts for LESS than 1: for the share of the
  // pair's hits that the answering feed itself reports (see recordIncidentSample). One
  // count per axis, because that share differs between accidents and roadworks.
  accidentSamples?: number;
  roadworksSamples?: number;
  // Σ measured on-corridor incident delay (s) and the number of samples it was measured
  // in; the magnitude the binary hits drop. Mean = incidentDelaySum / incidentDelaySamples
  // (both decay together). The count is NOT incidentSamples: only a feed that reports
  // delay can measure it (TomTom; HERE carries none), so a sample taken while that feed
  // was down adds to incidentSamples but leaves this mean alone. See recordIncidentSample.
  incidentDelaySum?: number;
  incidentDelaySamples?: number;
  // --- traffic-flow congestion channel (TomTom Flow; own denominator) ---
  trafficSamples: number; // one flow fetch of this segment
  trafficHits: number; // that sample was congested (speedRatio < jam ratio)
  // --- continuous traffic magnitude: Σ Travel-Time Index (freeFlow/current, ≥1) + count,
  // the magnitude the binary trafficHits drops. Optional + lazy so old files load compact;
  // sum & count decay together so the recovered mean (sum/count) stays stable. ---
  trafficTtiSum?: number;
  trafficTtiCount?: number;
  // --- per-axis time-of-day histograms (number[N_BUCKETS]); populated GOING FORWARD.
  // Optional so old files load compact + lazily created on first new-path sample.
  // The flat counters above stay the source of truth for the untimed score. ---
  airSamplesB?: number[];
  airHitsB?: number[];
  groundSamplesB?: number[];
  groundHitsB?: number[];
  incidentSamplesB?: number[];
  accidentSamplesB?: number[];
  roadworksSamplesB?: number[];
  accidentHitsB?: number[];
  roadworksHitsB?: number[];
  trafficSamplesB?: number[];
  trafficHitsB?: number[];
  trafficTtiSumB?: number[];
  trafficTtiCntB?: number[];
  firstSampled: number;
  lastSampled: number;
  lastDecay?: number; // epoch ms the counts were last aged (recency decay); see decaySeg
}

const segs = new Map<string, SegStat>();
let dirty = false;

// ── Feed detection shares ────────────────────────────────────────────────────
// The accident and roadworks rates are defined on what TomTom and HERE report BETWEEN
// them. A sample only one of the two answered can still see a hit, but it sees fewer: only
// the share of the pair's hits that this feed itself reports. Counted as a full sample it
// understates the rate for as long as the other feed is out. So that share is learned —
// per axis, per feed, across all segments, from the samples in which both answered — and
// a one-feed sample then counts for that share of a sample (recordIncidentSample's
// `weight`), which keeps hits ÷ samples an unbiased estimate of the two-feed rate.
export type IncidentAxis = "accident" | "roadworks";
export type IncidentFeed = "tomtom" | "here";
interface AxisDetection {
  union: number; // two-feed samples in which either feed reported a hit
  tomtom: number; // ...of those, the ones TomTom reported
  here: number; // ...of those, the ones HERE reported
}
// Until SHARE_PRIOR_HITS two-feed hits say otherwise, a feed is taken to see everything the
// pair sees (share 1 — which is how every sample was counted before shares existed). A
// share is never taken below SHARE_FLOOR, so one partial sample can never count for less
// than a quarter of a sample (nor its hit, in effect, for more than four).
const SHARE_PRIOR_HITS = 10;
const SHARE_FLOOR = 0.25;
const detection: Record<IncidentAxis, AxisDetection> = {
  accident: { union: 0, tomtom: 0, here: 0 },
  roadworks: { union: 0, tomtom: 0, here: 0 },
};
let detectionDecayedAt = Date.now();

// --- TTI proxy ring (Travel Time Index = observed ÷ free-flow). "observed" rows are REAL
// measured runs and ARE read by the ETA calibrator (etaCalibration); "model" rows are the
// monitor's own predicted figure (kept for history/diag, NOT independent → never calibrated
// against). ---
export type TripProxySource = "observed" | "model" | "external";
export interface TripProxy {
  routeId: string;
  tti: number; // observedSec / freeFlowSec (Travel Time Index)
  freeFlowSec: number;
  observedSec: number;
  departISO?: string;
  ts: number; // epoch ms recorded
  source?: TripProxySource; // legacy rows → "model" on load (see below)
  miles?: number; // observed route distance (real runs)
  tC?: number; // model trafficContribution [0,1] at trip time (paired at ingest, for calibration)
  wC?: number; // model weatherContribution [0,1] at trip time
  splits?: { key: string; observedSec: number; freeFlowSec: number }[]; // optional per-segment
}
const tripProxies: TripProxy[] = [];
let proxyDirty = false;

export function segKey(lat: number, lon: number): string {
  return `${Math.floor(lat / SEG_DEG)}:${Math.floor(lon / SEG_DEG)}`;
}
function centerOf(lat: number, lon: number): { lat: number; lon: number } {
  const cy = Math.floor(lat / SEG_DEG);
  const cx = Math.floor(lon / SEG_DEG);
  return { lat: (cy + 0.5) * SEG_DEG, lon: (cx + 0.5) * SEG_DEG };
}

/** Distinct 0.5° segment keys a route's polyline passes through. */
export function routeSegmentKeys(poly: { lat: number; lon: number }[]): string[] {
  const set = new Set<string>();
  for (const p of poly) set.add(segKey(p.lat, p.lon));
  return [...set];
}

/** Approximate LOCAL-time bucket (0..N_BUCKETS-1, 4h each) for a longitude at a UTC
 *  instant — timezone ≈ round(lon/15) hours. Lets "6am at a place" mean local 6am
 *  along the cross-country corridor without a tz database. Pure. */
export function localBucket(lon: number, atMs: number = Date.now()): number {
  const offsetHours = Math.round(lon / 15);
  const utcHour = new Date(atMs).getUTCHours();
  const localHour = (((utcHour + offsetHours) % 24) + 24) % 24;
  return Math.floor(localHour / (24 / N_BUCKETS));
}

// --- load on boot ---
try {
  mkdirSync(DATA_DIR, { recursive: true });
  if (existsSync(FILE)) {
    const loadNow = Date.now();
    const raw = JSON.parse(readFileSync(FILE, "utf8")) as {
      segs?: SegStat[];
      detection?: Partial<Record<IncidentAxis, Partial<AxisDetection>>> & { lastDecay?: number };
    };
    for (const axis of ["accident", "roadworks"] as const) {
      for (const k of ["union", "tomtom", "here"] as const) {
        const v = raw.detection?.[axis]?.[k];
        if (typeof v === "number" && Number.isFinite(v) && v >= 0) detection[axis][k] = v;
      }
    }
    const decayedAt = raw.detection?.lastDecay;
    if (typeof decayedAt === "number" && Number.isFinite(decayedAt)) detectionDecayedAt = decayedAt;
    for (const s of raw.segs ?? []) {
      if (s?.key) {
        s.airSamples ??= 0;
        s.airHits ??= 0;
        s.groundSamples ??= 0;
        s.groundHits ??= 0;
        s.incidentSamples ??= 0;
        s.accidentHits ??= 0;
        s.roadworksHits ??= 0;
        s.incidentDelaySum ??= 0;
        // Files written before the delay mean had its own count divided the sum by
        // incidentSamples. Seeding the new count with that same number carries the stored
        // mean over unchanged; from here on only delay-capable samples move it.
        s.incidentDelaySamples ??= s.incidentSamples;
        // Likewise the per-axis sample counts: before they existed every sample counted 1
        // toward both rates, which is exactly incidentSamples (and its time-of-day buckets).
        s.accidentSamples ??= s.incidentSamples;
        s.roadworksSamples ??= s.incidentSamples;
        if (s.incidentSamplesB) {
          s.accidentSamplesB ??= [...s.incidentSamplesB];
          s.roadworksSamplesB ??= [...s.incidentSamplesB];
        }
        s.trafficSamples ??= 0;
        s.trafficHits ??= 0;
        s.trafficTtiSum ??= 0;
        s.trafficTtiCount ??= 0;
        // Legacy files have no lastDecay: start the decay clock at load time so existing
        // accumulated evidence is preserved (decay applies going forward, not retroactively).
        s.lastDecay ??= loadNow;
        // bucket arrays intentionally left undefined on old files (lazily created)
        segs.set(s.key, s);
      }
    }
    console.log(`[route-stats] loaded ${segs.size} segments from ${FILE}`);
  }
} catch (e: any) {
  console.warn(`[route-stats] could not load: ${e?.message ?? e}`);
}

// load the trip-proxy ring on boot (separate try so a corrupt proxy file can't block stats)
try {
  if (existsSync(PROXY_FILE)) {
    const raw = JSON.parse(readFileSync(PROXY_FILE, "utf8")) as { trips?: TripProxy[] };
    for (const t of raw.trips ?? [])
      if (t?.routeId) {
        // Pre-provenance rows were the monitor's own predictions → "model" (never a ground
        // truth), so the calibrator (which reads only "observed") can't be fooled by them.
        t.source ??= "model";
        tripProxies.push(t);
      }
    if (tripProxies.length > PROXY_MAX)
      tripProxies.splice(0, tripProxies.length - PROXY_MAX);
    if (tripProxies.length)
      console.log(`[route-stats] loaded ${tripProxies.length} trip-proxy rows`);
  }
} catch (e: any) {
  console.warn(`[route-stats] could not load trip proxies: ${e?.message ?? e}`);
}

/** Age a segment's conjugate counts by 0.5^(Δdays / H) of wall-clock since its last
 *  decay, then stamp `lastDecay`. Applied on BOTH the write path (segAt, before a new
 *  sample is added at full weight) and the read path (getSegStat/allSegStats), so the
 *  effective counts are consistent regardless of access order and there's no read/write
 *  path-dependence. Idempotent: a second call at the same instant is a no-op (Δ ≈ 0), and
 *  decaying then reloading reproduces the same trajectory. Returns true iff it scaled the
 *  counts. No-op when decay is disabled (H not finite / ≤ 0). */
/** Multiplicative decay factor for `elapsedMs` of wall-clock at a given half-life.
 *  factor(0)=1, factor(H days)=0.5, factor(2H)=0.25. Half-life not finite / ≤ 0 → 1
 *  (decay disabled). Pure — exported for unit tests. */
export function decayFactor(
  elapsedMs: number,
  halflifeDays: number = DECAY_HALFLIFE_DAYS
): number {
  if (!(halflifeDays > 0) || !Number.isFinite(halflifeDays)) return 1;
  const dtDays = elapsedMs / DAY_MS;
  if (!(dtDays > 0)) return 1; // also guards NaN / future timestamps
  return Math.pow(0.5, dtDays / halflifeDays);
}

function decaySeg(s: SegStat, now: number): boolean {
  if (!DECAY_ENABLED) return false;
  const last = s.lastDecay ?? s.firstSampled;
  const factor = decayFactor(now - last);
  if (!(factor < 1)) {
    s.lastDecay = now;
    return false;
  }
  s.airSamples *= factor;
  s.airHits *= factor;
  s.groundSamples *= factor;
  s.groundHits *= factor;
  s.incidentSamples *= factor;
  s.accidentSamples = (s.accidentSamples ?? 0) * factor;
  s.roadworksSamples = (s.roadworksSamples ?? 0) * factor;
  s.accidentHits *= factor;
  s.roadworksHits *= factor;
  // sum & its own count scale by the same factor → the mean delay is decay-invariant.
  s.incidentDelaySum = (s.incidentDelaySum ?? 0) * factor;
  s.incidentDelaySamples = (s.incidentDelaySamples ?? 0) * factor;
  s.trafficSamples *= factor;
  s.trafficHits *= factor;
  // sum & count scale by the same factor → recovered mean (sum/count) is decay-invariant.
  s.trafficTtiSum = (s.trafficTtiSum ?? 0) * factor;
  s.trafficTtiCount = (s.trafficTtiCount ?? 0) * factor;
  for (const arr of [
    s.airSamplesB,
    s.airHitsB,
    s.groundSamplesB,
    s.groundHitsB,
    s.incidentSamplesB,
    s.accidentSamplesB,
    s.roadworksSamplesB,
    s.accidentHitsB,
    s.roadworksHitsB,
    s.trafficSamplesB,
    s.trafficHitsB,
    s.trafficTtiSumB,
    s.trafficTtiCntB,
  ]) {
    if (arr) for (let i = 0; i < arr.length; i++) arr[i] *= factor;
  }
  s.lastDecay = now;
  return true;
}

function segAt(lat: number, lon: number, now: number): SegStat {
  const k = segKey(lat, lon);
  let s = segs.get(k);
  if (!s) {
    const ctr = centerOf(lat, lon);
    s = {
      key: k,
      lat: ctr.lat,
      lon: ctr.lon,
      airSamples: 0,
      airHits: 0,
      groundSamples: 0,
      groundHits: 0,
      incidentSamples: 0,
      accidentSamples: 0,
      roadworksSamples: 0,
      accidentHits: 0,
      roadworksHits: 0,
      incidentDelaySum: 0,
      incidentDelaySamples: 0,
      trafficSamples: 0,
      trafficHits: 0,
      trafficTtiSum: 0,
      trafficTtiCount: 0,
      firstSampled: now,
      lastSampled: now,
      lastDecay: now,
    };
    segs.set(k, s);
  } else {
    decaySeg(s, now); // age existing counts before this fresh sample is added at full weight
  }
  return s;
}

/** One ADS-B sample of a segment (hit = the fetched set contained police presence). */
export function recordAirSample(lat: number, lon: number, hit: boolean): void {
  const now = Date.now();
  const s = segAt(lat, lon, now);
  s.airSamples += 1;
  if (hit) s.airHits += 1;
  const b = localBucket(s.lon, now);
  (s.airSamplesB ??= new Array(N_BUCKETS).fill(0))[b] += 1;
  if (hit) (s.airHitsB ??= new Array(N_BUCKETS).fill(0))[b] += 1;
  s.lastSampled = now;
  dirty = true;
}

/** One Waze sample of a segment (hit = ≥1 on-corridor police report found). */
export function recordGroundSample(lat: number, lon: number, hit: boolean): void {
  const now = Date.now();
  const s = segAt(lat, lon, now);
  s.groundSamples += 1;
  if (hit) s.groundHits += 1;
  const b = localBucket(s.lon, now);
  (s.groundSamplesB ??= new Array(N_BUCKETS).fill(0))[b] += 1;
  if (hit) (s.groundHitsB ??= new Array(N_BUCKETS).fill(0))[b] += 1;
  s.lastSampled = now;
  dirty = true;
}

/** One TomTom+HERE sample of a segment. The hit flags are independent (a sample can
 *  be both an accident hit and a roadworks hit, or neither).
 *
 *  `weight` says how much of a full observation this sample is for each rate. Omitted (or
 *  1) when every configured feed answered. When only one of the two did, pass that feed's
 *  detection share (detectionShare): the sample then adds its hit as usual but only that
 *  fraction of a sample to the rate's denominator, so hits ÷ samples keeps estimating what
 *  the two feeds report between them instead of sagging while one is out.
 *
 *  `delaySec` is the on-corridor incident delay MEASURED in this sample, and says whether
 *  there was a measurement at all:
 *    a number ≥ 0   a feed that reports delay answered. 0 is a real reading ("it answered,
 *                   nothing is delaying traffic") and pulls the segment's mean delay down.
 *    null / omitted no such feed answered (down, out of quota, rate-capped, or not
 *                   configured). The sample still counts toward the accident/roadworks
 *                   rates, but the delay mean is left exactly where it was — counting it
 *                   as "zero delay" would bleed the mean away during an outage. */
export function recordIncidentSample(
  lat: number,
  lon: number,
  accidentHit: boolean,
  roadworksHit: boolean,
  delaySec?: number | null,
  weight?: { accident: number; roadworks: number }
): void {
  const now = Date.now();
  const s = segAt(lat, lon, now);
  const wA = sampleWeight(weight?.accident);
  const wR = sampleWeight(weight?.roadworks);
  s.incidentSamples += 1;
  s.accidentSamples = (s.accidentSamples ?? 0) + wA;
  s.roadworksSamples = (s.roadworksSamples ?? 0) + wR;
  if (accidentHit) s.accidentHits += 1;
  if (roadworksHit) s.roadworksHits += 1;
  if (delaySec != null && Number.isFinite(delaySec) && delaySec >= 0) {
    s.incidentDelaySum = (s.incidentDelaySum ?? 0) + delaySec;
    s.incidentDelaySamples = (s.incidentDelaySamples ?? 0) + 1;
  }
  const b = localBucket(s.lon, now);
  (s.incidentSamplesB ??= new Array(N_BUCKETS).fill(0))[b] += 1;
  (s.accidentSamplesB ??= new Array(N_BUCKETS).fill(0))[b] += wA;
  (s.roadworksSamplesB ??= new Array(N_BUCKETS).fill(0))[b] += wR;
  if (accidentHit) (s.accidentHitsB ??= new Array(N_BUCKETS).fill(0))[b] += 1;
  if (roadworksHit) (s.roadworksHitsB ??= new Array(N_BUCKETS).fill(0))[b] += 1;
  s.lastSampled = now;
  dirty = true;
}

/** A sample's weight, kept in [SHARE_FLOOR, 1]; anything unusable counts as a full sample. */
function sampleWeight(w: number | undefined): number {
  if (w == null || !Number.isFinite(w)) return 1;
  return Math.min(1, Math.max(SHARE_FLOOR, w));
}

function decayDetection(now: number): void {
  if (!DECAY_ENABLED) return;
  const factor = decayFactor(now - detectionDecayedAt);
  detectionDecayedAt = now;
  if (!(factor < 1)) return;
  for (const d of Object.values(detection)) {
    d.union *= factor;
    d.tomtom *= factor;
    d.here *= factor;
  }
}

/** Learn from one sample in which BOTH feeds answered which of them reported the hit on
 *  `axis`. A sample with no hit teaches nothing about detection and is ignored. Aged with
 *  the same half-life as the segment counts, so the shares follow the feeds as they change. */
export function recordFeedAgreement(
  axis: IncidentAxis,
  hit: { tomtom: boolean; here: boolean }
): void {
  if (!hit.tomtom && !hit.here) return;
  decayDetection(Date.now());
  const d = detection[axis];
  d.union += 1;
  if (hit.tomtom) d.tomtom += 1;
  if (hit.here) d.here += 1;
  dirty = true;
}

/** The share of the pair's hits on `axis` that `feed` itself reports (whether or not the
 *  other feed reports them too), in
 *  [SHARE_FLOOR, 1]: (its hits + prior) ÷ (two-feed hits + prior). Reads 1 until two-feed
 *  samples have shown otherwise. */
export function detectionShare(axis: IncidentAxis, feed: IncidentFeed): number {
  decayDetection(Date.now());
  const d = detection[axis];
  const share = (d[feed] + SHARE_PRIOR_HITS) / (d.union + SHARE_PRIOR_HITS);
  return Math.min(1, Math.max(SHARE_FLOOR, share));
}

/** The learned shares and the evidence behind them, for /api/monitor/diag. */
export function detectionSummary(): Record<
  IncidentAxis,
  { twoFeedHits: number; tomtomShare: number; hereShare: number }
> {
  decayDetection(Date.now());
  const one = (axis: IncidentAxis) => ({
    twoFeedHits: detection[axis].union,
    tomtomShare: detectionShare(axis, "tomtom"),
    hereShare: detectionShare(axis, "here"),
  });
  return { accident: one("accident"), roadworks: one("roadworks") };
}

/** One TomTom-Flow sample of a segment (hit = the segment was congested this fetch). The
 *  optional `tti` is the continuous Travel-Time Index (freeFlow/current, ≥1) for the same
 *  sample — accumulated alongside the binary hit so the delay MAGNITUDE is preserved. The
 *  arg is optional so existing callers/tests are unaffected; a value <1 / non-finite is
 *  ignored (a clean free-flow sample is tti≈1 and is counted). */
export function recordTrafficSample(
  lat: number,
  lon: number,
  hit: boolean,
  tti?: number
): void {
  const now = Date.now();
  const s = segAt(lat, lon, now);
  s.trafficSamples += 1;
  if (hit) s.trafficHits += 1;
  const b = localBucket(s.lon, now);
  (s.trafficSamplesB ??= new Array(N_BUCKETS).fill(0))[b] += 1;
  if (hit) (s.trafficHitsB ??= new Array(N_BUCKETS).fill(0))[b] += 1;
  if (tti != null && Number.isFinite(tti) && tti >= 1) {
    s.trafficTtiSum = (s.trafficTtiSum ?? 0) + tti;
    s.trafficTtiCount = (s.trafficTtiCount ?? 0) + 1;
    (s.trafficTtiSumB ??= new Array(N_BUCKETS).fill(0))[b] += tti;
    (s.trafficTtiCntB ??= new Array(N_BUCKETS).fill(0))[b] += 1;
  }
  s.lastSampled = now;
  dirty = true;
}

export function getSegStat(key: string): SegStat | undefined {
  const s = segs.get(key);
  if (s && decaySeg(s, Date.now())) dirty = true;
  return s;
}
export function allSegStats(): SegStat[] {
  if (DECAY_ENABLED) {
    const now = Date.now();
    for (const s of segs.values()) if (decaySeg(s, now)) dirty = true;
  }
  return [...segs.values()];
}

/** Append a Travel Time Index proxy row. `source` distinguishes a REAL measured run
 *  ("observed" — calibration ground truth) from the monitor's own prediction ("model" —
 *  kept for history but never calibrated against) or a third-party baseline ("external").
 *  `extra` pairs the model's decomposition (tC/wC) + distance/splits with the row at ingest.
 *  Capped ring, persisted on the shared throttle. */
export function recordTripProxy(
  routeId: string,
  freeFlowSec: number,
  observedSec: number,
  departISO?: string,
  source: TripProxySource = "model",
  extra?: { miles?: number; tC?: number; wC?: number; splits?: TripProxy["splits"] }
): void {
  if (!(freeFlowSec > 0) || !(observedSec > 0)) return;
  const row: TripProxy = {
    routeId,
    tti: observedSec / freeFlowSec,
    freeFlowSec,
    observedSec,
    departISO,
    ts: Date.now(),
    source,
  };
  if (extra?.miles != null) row.miles = extra.miles;
  if (extra?.tC != null) row.tC = extra.tC;
  if (extra?.wC != null) row.wC = extra.wC;
  if (extra?.splits) row.splits = extra.splits;
  tripProxies.push(row);
  if (tripProxies.length > PROXY_MAX)
    tripProxies.splice(0, tripProxies.length - PROXY_MAX);
  proxyDirty = true;
}
export function allTripProxies(): TripProxy[] {
  return [...tripProxies];
}
/** Only the REAL measured runs — the calibrator's training set (excludes "model"/"external"). */
export function observedTripProxies(): TripProxy[] {
  return tripProxies.filter((t) => t.source === "observed");
}
export function routeStatsSummary(): {
  segments: number;
  file: string;
  incidentSamples: number;
  incidentDelaySamples: number;
} {
  let incidentSamples = 0;
  let incidentDelaySamples = 0;
  for (const s of segs.values()) {
    incidentSamples += s.incidentSamples ?? 0;
    incidentDelaySamples += s.incidentDelaySamples ?? 0;
  }
  // incidentDelaySamples trailing well behind incidentSamples = the delay feed has been
  // missing from a share of the samples (see /api/monitor/diag → incidentDelay).
  return { segments: segs.size, file: FILE, incidentSamples, incidentDelaySamples };
}

// --- persistence (atomic, throttled); exit coordinated centrally in index.ts ---
function prune(now: number): void {
  for (const [k, s] of segs) if (now - s.lastSampled > PRUNE_MS) segs.delete(k);
}
function flushNow(): void {
  if (dirty) {
    try {
      prune(Date.now());
      const tmp = FILE + ".tmp";
      writeFileSync(
        tmp,
        JSON.stringify({
          segs: [...segs.values()],
          detection: { ...detection, lastDecay: detectionDecayedAt },
        })
      );
      renameSync(tmp, FILE);
      dirty = false;
    } catch (e: any) {
      console.warn(`[route-stats] flush failed: ${e?.message ?? e}`);
    }
  }
  if (proxyDirty) {
    try {
      const tmp = PROXY_FILE + ".tmp";
      writeFileSync(tmp, JSON.stringify({ trips: tripProxies }));
      renameSync(tmp, PROXY_FILE);
      proxyDirty = false;
    } catch (e: any) {
      console.warn(`[route-stats] trip-proxy flush failed: ${e?.message ?? e}`);
    }
  }
}
/** Write any pending changes to disk now. In service the timer and the shutdown handlers
 *  below do this; exported so a test can check what actually reaches the file. */
export function flushRouteStats(): void {
  flushNow();
}
const timer = setInterval(flushNow, FLUSH_MS);
timer.unref?.();
process.on("SIGTERM", flushNow);
process.on("SIGINT", flushNow);
