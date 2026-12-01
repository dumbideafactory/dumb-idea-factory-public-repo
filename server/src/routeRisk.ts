/**
 * Pure risk-scoring math (no I/O, no clock) so it's fully unit-testable.
 *
 * Each 0.5° segment is a Bernoulli-ish process: each monitor sample either sees
 * police (hit) or not. We estimate the per-segment hit probability with a
 * Beta-Binomial posterior under a rare-event prior, so low-sample segments are
 * pulled toward a low base rate (no wild 1.0s) and the estimate converges to the
 * empirical rate as samples accumulate. A route's score sums its segments'
 * posterior means (expected police sightings per traversal); confidence comes from
 * how much of the route is sampled and how deeply.
 */

// Rare-event Beta prior: mean 0.05 (police presence ~5% of samples), strength 4
// pseudo-samples. α0 = mean*strength, β0 = strength - α0. Env-tunable.
const PRIOR_MEAN = Number(process.env.ROUTE_RISK_PRIOR_MEAN ?? 0.05);
const PRIOR_STRENGTH = Number(process.env.ROUTE_RISK_PRIOR_STRENGTH ?? 4);
const N_TARGET = Number(process.env.ROUTE_RISK_TARGET_SAMPLES ?? 30);
// Congestion is NOT a rare event like police sightings, so the traffic channel
// passes a higher base rate as smoothedRate's priorMean (else cold-start traffic is
// badly understated by the 0.05 rare-event prior).
export const TRAFFIC_PRIOR_MEAN = Number(process.env.ROUTE_TRAFFIC_PRIOR_MEAN ?? 0.25);
// Adverse-weather prior for an unknown segment (declared here so the fusion below can
// use it as the weather axis's severity baseline; also used by scoreWeatherAxis).
const WEATHER_PRIOR = Number(process.env.ROUTE_WEATHER_PRIOR ?? 0.12);

// ── Fusion tunables (see aggregateAxes). All env-tunable, all UNCALIBRATED defaults. ──
// Traffic is a downstream OUTCOME of accident/construction/weather, so fusing it next
// to its own causes double-counts the shared risk. LAMBDA is the share of congestion
// that is non-recurrent / cause-driven — FHWA "Sources of Congestion" (FHWA-HOP-08-031):
// incidents 25% + weather 15% + work zones 10% ≈ 50–55% — used to deflate traffic by
// the live cause pressure on a route so the overlap is counted once.
export const TRAFFIC_MEDIATION_LAMBDA = Number(
  process.env.ROUTE_TRAFFIC_MEDIATION_LAMBDA ?? 0.55
);
// Power for the axis-fusion mean. p>1 penalizes imbalance (one severe axis isn't masked
// by calm ones); p=1 is the plain weighted arithmetic mean.
export const FUSION_POWER = Number(process.env.ROUTE_FUSION_POWER ?? 2);

export const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

export interface SegSample {
  airSamples: number;
  airHits: number;
  groundSamples: number;
  groundHits: number;
}

export interface RouteRiskRaw {
  expectedAir: number;
  expectedGround: number;
  expectedEncounters: number;
  coverage: number; // 0..1 — fraction of route segments sampled ≥1
  depth: number; // 0..1 — median samples/segment ÷ N_TARGET (saturating)
  confidence: number; // 0..100
  airSamples: number;
  airHits: number;
  groundSamples: number;
  groundHits: number;
  rateAir: number; // empirical hits/samples (for display)
  rateGround: number;
  segCount: number;
  sampledSegCount: number;
}

export type ConfidenceLabel = "Low" | "Med" | "High";

/** Posterior-mean hit probability for a segment-channel: (hits+α0)/(samples+strength),
 *  α0 = priorMean·strength. N=0 → prior mean; converges to hits/samples as N grows.
 *  priorMean defaults to the rare-event 0.05; the traffic channel passes a higher one. */
export function smoothedRate(
  hits: number,
  samples: number,
  priorMean: number = PRIOR_MEAN
): number {
  return (hits + priorMean * PRIOR_STRENGTH) / (samples + PRIOR_STRENGTH);
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const ZERO: SegSample = {
  airSamples: 0,
  airHits: 0,
  groundSamples: 0,
  groundHits: 0,
};

/** Aggregate a route's segments into a rate-based risk + confidence. `lookup`
 *  returns the stats for a segment key (undefined → never sampled → prior). */
export function scoreRoute(
  segKeys: string[],
  lookup: (k: string) => SegSample | undefined
): RouteRiskRaw {
  let expectedAir = 0;
  let expectedGround = 0;
  let airSamples = 0;
  let airHits = 0;
  let groundSamples = 0;
  let groundHits = 0;
  let sampledSegCount = 0;
  const depthSamples: number[] = [];
  for (const k of segKeys) {
    const s = lookup(k) ?? ZERO;
    expectedAir += smoothedRate(s.airHits, s.airSamples);
    expectedGround += smoothedRate(s.groundHits, s.groundSamples);
    airSamples += s.airSamples;
    airHits += s.airHits;
    groundSamples += s.groundSamples;
    groundHits += s.groundHits;
    if (s.airSamples >= 1) {
      sampledSegCount += 1;
      depthSamples.push(s.airSamples);
    }
  }
  const segCount = segKeys.length;
  const coverage = segCount ? sampledSegCount / segCount : 0;
  const depth = depthSamples.length
    ? Math.min(1, median(depthSamples) / N_TARGET)
    : 0;
  const confidence = Math.round(100 * coverage * depth);
  return {
    expectedAir,
    expectedGround,
    expectedEncounters: expectedAir + expectedGround,
    coverage,
    depth,
    confidence,
    airSamples,
    airHits,
    groundSamples,
    groundHits,
    rateAir: airSamples ? airHits / airSamples : 0,
    rateGround: groundSamples ? groundHits / groundSamples : 0,
    segCount,
    sampledSegCount,
  };
}

export function confidenceLabel(confidence: number): ConfidenceLabel {
  if (confidence >= 67) return "High";
  if (confidence >= 34) return "Med";
  return "Low";
}

// Per-axis operational health — drives BOTH the UI indicator (orange/red) and the
// fusion safeguard (a non-"ok" axis is dropped from the weighted mean so a broken or
// absent provider can't drag the Overall confidence/score). Distinct from confidence:
// confidence says "how much data," health says "is this provider working at all."
export type AxisHealth = "ok" | "down" | "off";

/** Classify an axis:
 *   off  — provider not configured (optional / not set up)        → 🟠 orange, weight 0
 *   down — provider configured but ZERO usable samples (broken)   → 🔴 red,    weight 0
 *   ok   — has ≥1 sample (the confidence % conveys how thin it is)
 *  "Still gathering" is NOT down — that's a healthy axis with low confidence. Pure. */
export function axisHealth(configured: boolean, samples: number): AxisHealth {
  if (!configured) return "off";
  return samples > 0 ? "ok" : "down";
}

/** Attach a 0–100 scoreIndex (normalized across the given routes; lower = safer) +
 *  the confidence label. Does not sort — the caller ranks (with a distance tiebreak). */
export function indexRoutes<
  T extends { expectedEncounters: number; confidence: number }
>(raws: T[]): (T & { scoreIndex: number; confidenceLabel: ConfidenceLabel })[] {
  const maxExp = Math.max(0, ...raws.map((r) => r.expectedEncounters));
  return raws.map((r) => ({
    ...r,
    scoreIndex: maxExp > 0 ? Math.round((100 * r.expectedEncounters) / maxExp) : 0,
    confidenceLabel: confidenceLabel(r.confidence),
  }));
}

// ───────────────────────────────────────────────────────────────────────────
// Multi-axis extension (accident / construction) + aggregate + time-of-day.
// All additive; scoreRoute above (police) is intentionally left unchanged so its
// unit tests can't regress. The new axes reuse the SAME smoothedRate + the same
// coverage×depth confidence formula, applied to a single channel each.
// ───────────────────────────────────────────────────────────────────────────

export interface ChannelRisk {
  expected: number; // Σ smoothedRate(hits, samples) over the route's segments
  coverage: number; // 0..1 — fraction of segs with ≥1 sample on THIS channel
  depth: number; // 0..1 — median samples/segment ÷ N_TARGET (saturating)
  confidence: number; // 0..100 = round(100·coverage·depth)  (same formula as police)
  samples: number;
  hits: number;
  rate: number; // empirical hits/samples (display)
  segCount: number;
  sampledSegCount: number;
}

/** Generic single-channel risk: `samplesOf`/`hitsOf` pull this channel's counters
 *  from a segment stat. Undefined lookup → 0/0 → prior mean (same as scoreRoute).
 *  Pure. Used for the accident + construction axes (and re-derivable for police). */
export function scoreChannel<S>(
  segKeys: string[],
  lookup: (k: string) => S | undefined,
  samplesOf: (s: S) => number,
  hitsOf: (s: S) => number,
  priorMean?: number
): ChannelRisk {
  let expected = 0;
  let samples = 0;
  let hits = 0;
  let sampledSegCount = 0;
  const depthSamples: number[] = [];
  for (const k of segKeys) {
    const s = lookup(k);
    const n = s ? samplesOf(s) : 0;
    const h = s ? hitsOf(s) : 0;
    expected += smoothedRate(h, n, priorMean);
    samples += n;
    hits += h;
    if (n >= 1) {
      sampledSegCount += 1;
      depthSamples.push(n);
    }
  }
  const segCount = segKeys.length;
  const coverage = segCount ? sampledSegCount / segCount : 0;
  const depth = depthSamples.length
    ? Math.min(1, median(depthSamples) / N_TARGET)
    : 0;
  return {
    expected,
    coverage,
    depth,
    confidence: Math.round(100 * coverage * depth),
    samples,
    hits,
    rate: samples ? hits / samples : 0,
    segCount,
    sampledSegCount,
  };
}

export interface TrafficTtiChannel {
  meanTti: number; // sample-weighted mean observed Travel-Time Index (≥1; 1 = free-flow)
  segCount: number;
  sampledSegCount: number;
  count: number; // total flow samples contributing to the mean
  coverage: number; // 0..1 — fraction of segs with ≥1 TTI sample
  depth: number; // 0..1 — median samples/segment ÷ N_TARGET (saturating)
  confidence: number; // 0..100 = round(100·coverage·depth) (same formula as the channels)
}

/** Continuous traffic congestion as a route-level mean Travel-Time Index, from the
 *  per-segment Σtti + count accumulators (routeStats trafficTtiSum/Count). Unlike
 *  scoreChannel — which collapses each sample to a binary congested/not hit-rate — this
 *  preserves the delay MAGNITUDE: meanTti = ΣΣtti / Σcount over the sampled segments (1.0 =
 *  free-flow, 1.4 = ~40% slower, …). Confidence reuses the channels' coverage×depth.
 *  Undefined lookup / zero count → segment contributes nothing; no samples → meanTti 1.0.
 *  Pure — no clock, no I/O. */
export function scoreTrafficTti<S>(
  segKeys: string[],
  lookup: (k: string) => S | undefined,
  ttiSumOf: (s: S) => number,
  ttiCountOf: (s: S) => number
): TrafficTtiChannel {
  let sumTti = 0;
  let count = 0;
  let sampledSegCount = 0;
  const depthSamples: number[] = [];
  for (const k of segKeys) {
    const s = lookup(k);
    const c = s ? ttiCountOf(s) : 0;
    // c > 0 (not ≥ 1): recency decay scales counts to fractional values, so a sum/count
    // mean stays decay-invariant and lossless only if every positive-count segment counts.
    // A near-fully-decayed segment is naturally down-weighted by its small sum & count.
    if (c > 0) {
      sumTti += s ? ttiSumOf(s) : 0;
      count += c;
      sampledSegCount += 1;
      depthSamples.push(c);
    }
  }
  const segCount = segKeys.length;
  const coverage = segCount ? sampledSegCount / segCount : 0;
  const depth = depthSamples.length
    ? Math.min(1, median(depthSamples) / N_TARGET)
    : 0;
  return {
    meanTti: count > 0 ? sumTti / count : 1,
    segCount,
    sampledSegCount,
    count,
    coverage,
    depth,
    confidence: Math.round(100 * coverage * depth),
  };
}

/** Route-level EXPECTED incident delay (seconds) for one traversal: Σ over segments of the
 *  mean measured on-corridor incident delay (incidentDelaySum ÷ incidentDelaySamples — the
 *  samples in which a delay-reporting feed answered, NOT every incident sample). This is the
 *  measured magnitude the binary accident/construction hits drop — surfaced as an additive,
 *  advisory delay separate from the multiplicative ETA factor. Segments with no delay
 *  samples contribute 0. Pure. */
export function expectedIncidentDelaySec<S>(
  segKeys: string[],
  lookup: (k: string) => S | undefined,
  delaySumOf: (s: S) => number,
  samplesOf: (s: S) => number
): number {
  let total = 0;
  for (const k of segKeys) {
    const s = lookup(k);
    if (!s) continue;
    const n = samplesOf(s);
    if (n > 0) total += delaySumOf(s) / n;
  }
  return total;
}

/** Time-of-day-resolved continuous traffic TTI: per segment, use the arrival bucket's
 *  measured (Σtti, count) when it has ≥ BUCKET_MIN_SAMPLES, else the flat all-bucket pair — so
 *  a departISO score sharpens as buckets fill but is never worse than the untimed one. Same
 *  mean/coverage/confidence shape as scoreTrafficTti. This is what lets a fixed future
 *  departure (e.g. a Thanksgiving 3pm leave) read the speeds we measured at that time of day,
 *  not the all-hours average. Pure. */
export function scoreTrafficTtiTimed<S>(
  segs: TimedSeg[],
  lookup: (k: string) => S | undefined,
  flatSumOf: (s: S) => number,
  flatCntOf: (s: S) => number,
  bucketSumOf: (s: S, b: number) => number,
  bucketCntOf: (s: S, b: number) => number
): TrafficTtiChannel {
  let sumTti = 0;
  let count = 0;
  let sampledSegCount = 0;
  const depthSamples: number[] = [];
  for (const { key, bucket } of segs) {
    const s = lookup(key);
    let c = 0;
    let sm = 0;
    if (s) {
      const bc = bucketCntOf(s, bucket);
      if (bc >= BUCKET_MIN_SAMPLES) {
        c = bc;
        sm = bucketSumOf(s, bucket);
      } else {
        c = flatCntOf(s);
        sm = flatSumOf(s);
      }
    }
    if (c > 0) {
      sumTti += sm;
      count += c;
      sampledSegCount += 1;
      depthSamples.push(c);
    }
  }
  const segCount = segs.length;
  const coverage = segCount ? sampledSegCount / segCount : 0;
  const depth = depthSamples.length
    ? Math.min(1, median(depthSamples) / N_TARGET)
    : 0;
  return {
    meanTti: count > 0 ? sumTti / count : 1,
    segCount,
    sampledSegCount,
    count,
    coverage,
    depth,
    confidence: Math.round(100 * coverage * depth),
  };
}

// Five-axis aggregate weights. The route goal is "fastest time," so traffic/weather/
// construction dominate; police is awareness, not delay. Profiles are user-selectable
// from the app (?profile=); env ROUTE_W_* override the DEFAULT profile only.
export interface AxisWeights {
  police: number;
  accident: number;
  construction: number;
  traffic: number;
  weather: number;
}
export const WEIGHT_PROFILES: Record<string, AxisWeights> = {
  time: { police: 0.08, accident: 0.12, construction: 0.15, traffic: 0.4, weather: 0.25 },
  balanced: { police: 0.2, accident: 0.2, construction: 0.2, traffic: 0.2, weather: 0.2 },
  radar: { police: 0.6, accident: 0.13, construction: 0.1, traffic: 0.1, weather: 0.07 },
};
export const DEFAULT_PROFILE =
  WEIGHT_PROFILES[String(process.env.ROUTE_WEIGHT_PROFILE ?? "time")]
    ? String(process.env.ROUTE_WEIGHT_PROFILE ?? "time")
    : "time";

// The default profile with any per-axis env overrides applied (back-compat export).
export const AXIS_WEIGHTS: AxisWeights = {
  police: Number(process.env.ROUTE_W_POLICE ?? WEIGHT_PROFILES[DEFAULT_PROFILE].police),
  accident: Number(process.env.ROUTE_W_ACCIDENT ?? WEIGHT_PROFILES[DEFAULT_PROFILE].accident),
  construction: Number(
    process.env.ROUTE_W_CONSTRUCTION ?? WEIGHT_PROFILES[DEFAULT_PROFILE].construction
  ),
  traffic: Number(process.env.ROUTE_W_TRAFFIC ?? WEIGHT_PROFILES[DEFAULT_PROFILE].traffic),
  weather: Number(process.env.ROUTE_W_WEATHER ?? WEIGHT_PROFILES[DEFAULT_PROFILE].weather),
};

/** Resolve a request profile name to its weight set. Unknown/absent → the env-tuned
 *  default; the default profile returns AXIS_WEIGHTS (so env overrides apply). */
export function resolveProfile(profile?: string): string {
  return profile && WEIGHT_PROFILES[profile] ? profile : DEFAULT_PROFILE;
}
export function resolveWeights(profile?: string): AxisWeights {
  const name = resolveProfile(profile);
  return name === DEFAULT_PROFILE ? AXIS_WEIGHTS : WEIGHT_PROFILES[name];
}

export interface AxisInput {
  expected: number;
  confidence: number;
  segCount: number; // route segments scored on this axis (for the per-segment mean)
}
export interface FiveAxes {
  police: AxisInput;
  accident: AxisInput;
  construction: AxisInput;
  traffic: AxisInput;
  weather: AxisInput;
}
export interface Aggregate {
  expectedWeighted: number;
  confidence: number;
}

/** Per-segment severity in [0,1], measured as EXCESS OVER this axis's own prior. Each
 *  axis's `expected` is Σ smoothedRate over the route's segments, so `expected/segCount`
 *  is the mean per-segment posterior rate — but that rate is floored at the axis's
 *  prior, and priors differ (police 0.05, traffic 0.25, weather 0.12). Dividing by
 *  segCount alone is therefore NOT commensurable: a cold-start traffic axis would read
 *  0.25 while a cold police axis reads 0.05. Subtracting the prior and normalizing by
 *  headroom (1 - prior) puts every axis on a common 0-at-baseline scale, so the profile
 *  weights finally mean "share of importance." `channels` divides out axes whose
 *  `expected` sums multiple sub-channels (police = air + ground → channels 2) so they
 *  stay in [0,1]. Pure. */
export function axisSeverity(
  expected: number,
  segCount: number,
  prior: number,
  channels = 1
): number {
  const meanRate = expected / (Math.max(1, segCount) * Math.max(1, channels));
  return clamp01((meanRate - prior) / (1 - prior));
}

/** Traffic congestion is a DOWNSTREAM mediator of accident/construction/weather, so
 *  additively fusing it next to its own causes double-counts the shared risk. Deflate
 *  the traffic severity by the live cause pressure on this route — the noisy-OR
 *  probability that ≥1 visible cause is active — but only as far as the cause axes are
 *  actually sampled (confidence-gated), and never below 0. When the causes are quiet or
 *  unsampled the traffic severity passes through unchanged (a clear-weather demand jam
 *  is genuinely independent); when they're firing hard the overlap is removed and that
 *  risk is left to the accident/construction/weather axes that already carry it.
 *  Asymmetric by design: residualize traffic on its causes ONLY — never the reverse,
 *  never police (police is exogenous to delay). Pure. */
export function trafficResidual(
  sevTraffic: number,
  sevAccident: number,
  sevConstruction: number,
  sevWeather: number,
  confAccident: number,
  confConstruction: number,
  confWeather: number,
  lambda: number = TRAFFIC_MEDIATION_LAMBDA
): number {
  // P(≥1 visible cause active) via noisy-OR — NOT the intra-weather max+0.25·rest blend,
  // which is only valid across facets of one phenomenon, not independent axes.
  const pCause =
    1 -
    (1 - clamp01(sevAccident)) *
      (1 - clamp01(sevConstruction)) *
      (1 - clamp01(sevWeather));
  // Trust the deflation only as far as the causes are sampled: a cause axis with no
  // data (confidence 0) must not deflate traffic on phantom evidence.
  const confs = [confAccident, confConstruction, confWeather].filter((c) => c > 0);
  const meanConf = confs.length ? confs.reduce((a, c) => a + c, 0) / confs.length : 0;
  const lambdaEff = lambda * (meanConf / 100);
  return clamp01(sevTraffic - lambdaEff * Math.min(clamp01(sevTraffic), pCause));
}

/** Weighted power mean of axis severities over the PRESENT axes (weight > 0), with the
 *  weights renormalized to the present set. p>1 penalizes imbalance (one severe axis is
 *  not masked by calm ones); p=1 is the plain weighted arithmetic mean. Bounded [0,1],
 *  monotone, and — unlike a weighted noisy-OR with convex weights — dropping an axis
 *  RAISES the remaining axes' shares instead of shrinking every term, so graceful
 *  degradation (e.g. weather unconfigured) is meaningful. Pure. */
export function powerMean(parts: { w: number; sev: number }[], p: number): number {
  const present = parts.filter((x) => x.w > 0);
  const wSum = present.reduce((a, x) => a + x.w, 0);
  if (wSum <= 0) return 0;
  const pp = p > 0 ? p : 1;
  const acc = present.reduce(
    (a, x) => a + (x.w / wSum) * Math.pow(clamp01(x.sev), pp),
    0
  );
  return clamp01(Math.pow(acc, 1 / pp));
}

/** Fuse the five axes into ONE [0,1] preference-weighted risk index + ONE confidence.
 *  This is a relative RANKING score, NOT a calibrated probability (indexRoutes then
 *  normalizes it across the candidate routes). Pipeline that fixes the three fusion
 *  defects: (1) put each axis on a commensurable per-segment severity (excess over its
 *  prior) so the weights mean share-of-importance instead of silently amplifying the
 *  high-base-rate axis; (2) residualize traffic on its live causes so the shared
 *  accident/construction/weather risk is counted once; (3) combine the decorrelated,
 *  commensurable severities with a weighted power mean over the present axes (bounded
 *  and monotone — the old weighted SUM was only its small-probability Taylor approx and
 *  super-added on traffic). Confidence stays the weighted AVERAGE of per-axis
 *  confidences over present axes (not min — a barely-sampled axis must not drag a
 *  well-sampled route to Low). */
export function aggregateAxes(
  axes: FiveAxes,
  weights: AxisWeights = AXIS_WEIGHTS
): Aggregate {
  const w = weights;
  const sevPolice = axisSeverity(axes.police.expected, axes.police.segCount, PRIOR_MEAN, 2);
  const sevAccident = axisSeverity(axes.accident.expected, axes.accident.segCount, PRIOR_MEAN);
  const sevConstruction = axisSeverity(
    axes.construction.expected,
    axes.construction.segCount,
    PRIOR_MEAN
  );
  const sevWeather = axisSeverity(axes.weather.expected, axes.weather.segCount, WEATHER_PRIOR);
  const sevTraffic = trafficResidual(
    axisSeverity(axes.traffic.expected, axes.traffic.segCount, TRAFFIC_PRIOR_MEAN),
    sevAccident,
    sevConstruction,
    sevWeather,
    axes.accident.confidence,
    axes.construction.confidence,
    axes.weather.confidence
  );
  const parts = [
    { w: w.police, sev: sevPolice, conf: axes.police.confidence },
    { w: w.accident, sev: sevAccident, conf: axes.accident.confidence },
    { w: w.construction, sev: sevConstruction, conf: axes.construction.confidence },
    { w: w.traffic, sev: sevTraffic, conf: axes.traffic.confidence },
    { w: w.weather, sev: sevWeather, conf: axes.weather.confidence },
  ];
  const expectedWeighted = powerMean(parts, FUSION_POWER);
  const present = parts.filter((x) => x.w > 0);
  const wSum = present.reduce((a, x) => a + x.w, 0) || 1;
  const confidence = Math.round(present.reduce((a, x) => a + x.w * x.conf, 0) / wSum);
  return { expectedWeighted, confidence };
}

// ── ETA delay model ─────────────────────────────────────────────────────────
// A per-route, DIMENSIONLESS travel-time multiplier (≥ 1.0) the app multiplies into a
// free-flow drive time so the Fuel-tab / live-run ETAs reflect the SAME traffic + weather
// the risk model has learned — instead of ranking routes by raw distance alone. It is, by
// deliberate design:
//   • profile-INDEPENDENT — it predicts TIME, not the user's risk preference (no AXIS_WEIGHTS),
//   • police-FREE — police presence is awareness, not delay (see trafficResidual),
//   • confidence-GATED so sparse data → ~1.0 (predict free-flow, never fabricate a jam),
//   • double-count-SAFE — accident/construction enter ONLY through trafficResidual (the share
//     of measured congestion they cause is removed from traffic, not re-added), and weather is
//     added back exactly once (it also has cold-start climatology when traffic has 0 samples).
// Reuses axisSeverity + trafficResidual so it tracks the fusion. ETA_TRAFFIC_INFLATION shares
// the inert TTI proxy's env var so the live multiplier and the calibration scaffolding stay
// identical. All UNCALIBRATED defaults; env-tunable.
export const ETA_TRAFFIC_INFLATION = Number(process.env.ROUTE_TRIP_JAM_INFLATION ?? 0.8);
export const ETA_WEATHER_INFLATION = Number(process.env.ROUTE_ETA_WEATHER_INFLATION ?? 0.25);
// Confidence (0–100) at which an axis's slowdown is trusted in FULL; below it the
// contribution scales linearly (conf / ETA_CONF_FULL, saturating at 1), so cold start ≈ 1.0.
export const ETA_CONF_FULL = Number(process.env.ROUTE_ETA_CONF_FULL ?? 60);

export interface EtaDelayInput {
  traffic: AxisInput;
  weather: AxisInput;
  accident: AxisInput; // cause axes: used ONLY to residualize traffic (never added)
  construction: AxisInput;
}
export interface EtaDelay {
  factor: number; // ≥ 1.0 — multiply a free-flow drive time by this
  trafficContribution: number; // residualized traffic severity actually applied [0,1]
  weatherContribution: number; // weather severity actually applied [0,1]
  confidence: number; // 0–100, data sufficiency of the time-affecting axes
}

/** Per-route travel-time multiplier from the time-affecting axes (traffic + weather), with
 *  accident/construction folded in only via trafficResidual. factor ≥ 1, monotone in traffic
 *  and weather severity, = 1 when both axes have zero confidence. Pure. See block above. */
export function etaDelayFactor(
  input: EtaDelayInput,
  trafficInflation: number = ETA_TRAFFIC_INFLATION,
  weatherInflation: number = ETA_WEATHER_INFLATION,
  confFull: number = ETA_CONF_FULL
): EtaDelay {
  const sevAccident = axisSeverity(input.accident.expected, input.accident.segCount, PRIOR_MEAN);
  const sevConstruction = axisSeverity(
    input.construction.expected,
    input.construction.segCount,
    PRIOR_MEAN
  );
  const sevWeather = axisSeverity(input.weather.expected, input.weather.segCount, WEATHER_PRIOR);
  const sevTraffic = trafficResidual(
    axisSeverity(input.traffic.expected, input.traffic.segCount, TRAFFIC_PRIOR_MEAN),
    sevAccident,
    sevConstruction,
    sevWeather,
    input.accident.confidence,
    input.construction.confidence,
    input.weather.confidence
  );
  // Trust each axis's slowdown only as far as it is sampled (gate → 0 at no data, 1 at full).
  const gate = (c: number) => clamp01(c / Math.max(1, confFull));
  const trafficContribution = sevTraffic * gate(input.traffic.confidence);
  const weatherContribution = sevWeather * gate(input.weather.confidence);
  const factor =
    1 + trafficInflation * trafficContribution + weatherInflation * weatherContribution;
  // Data sufficiency = mean of the present time-axes' confidences (0 when neither sampled).
  const confs = [input.traffic.confidence, input.weather.confidence].filter((c) => c > 0);
  const confidence = confs.length
    ? Math.round(confs.reduce((a, c) => a + c, 0) / confs.length)
    : 0;
  return { factor, trafficContribution, weatherContribution, confidence };
}

export interface MeasuredEtaInput {
  trafficMeanTti: number; // measured route-mean Travel-Time Index (≥1) from scoreTrafficTti(Timed)
  trafficConfidence: number; // 0–100 (coverage×depth of the TTI samples)
  weather: AxisInput;
}
/** ETA multiplier driven by the MEASURED traffic slowdown (meanTti − 1) instead of the binary
 *  severity × an uncalibrated inflation constant — i.e. the A1 continuous-speed signal finally
 *  DRIVING the prediction. The measured fractional slowdown is trusted in proportion to its
 *  sample coverage (gate), so sparse data → ~free-flow. Weather stays a severity × inflation
 *  term (it's an adverse PROBABILITY, not a measured travel time). factor ≥ 1; = 1 when the
 *  route has no measured slowdown and no weather. Pure. No dependence on run-calibrated traffic
 *  inflation — that's the point. */
export function etaDelayMeasured(
  input: MeasuredEtaInput,
  weatherInflation: number = ETA_WEATHER_INFLATION,
  confFull: number = ETA_CONF_FULL
): EtaDelay {
  const gate = (c: number) => clamp01(c / Math.max(1, confFull));
  const sevWeather = axisSeverity(input.weather.expected, input.weather.segCount, WEATHER_PRIOR);
  const trafficContribution =
    Math.max(0, input.trafficMeanTti - 1) * gate(input.trafficConfidence);
  const weatherContribution = sevWeather * gate(input.weather.confidence);
  const factor = 1 + trafficContribution + weatherInflation * weatherContribution;
  const confs = [input.trafficConfidence, input.weather.confidence].filter((c) => c > 0);
  const confidence = confs.length
    ? Math.round(confs.reduce((a, c) => a + c, 0) / confs.length)
    : 0;
  return { factor, trafficContribution, weatherContribution, confidence };
}

// ── Weather axis — climatology baseline + live forecast (a different model than the
// monitor-sampled channels). Per segment we use the LIVE forecast adverse-prob when
// it's within the forecast horizon, else the seasonal BASELINE for that day-of-year.
// `expected` = Σ per-segment 0–1 adverse-weather probability → same units/shape as
// the other channels' expected, so it fuses + normalizes identically. Pure: the
// baseline + forecast lookups are injected (no I/O, no store import here). ──

export interface WeatherSeg {
  key: string;
  lon: number;
  atMs: number; // epoch the traveler passes this segment
}
export interface WeatherChannel extends ChannelRisk {
  delta: "up" | "down" | "flat" | null; // live vs seasonal-normal (null = beyond horizon)
  horizon: boolean; // at least one segment had a live forecast
}
const WEATHER_TARGET_YEARS = Math.max(1, Number(process.env.WEATHER_CLIMO_YEARS ?? 5));
const WEATHER_DEADBAND = 0.1;

export function scoreWeatherAxis(
  segs: WeatherSeg[],
  baseline: (key: string, atMs: number, lon: number) => { adverseProb: number; years: number } | null,
  forecast: (key: string, atMs: number) => number | null
): WeatherChannel {
  let expected = 0;
  let baseSum = 0;
  let liveSum = 0;
  let anyLive = false;
  let sampledSegCount = 0;
  let yearsSum = 0;
  for (const s of segs) {
    const base = baseline(s.key, s.atMs, s.lon);
    const live = forecast(s.key, s.atMs);
    if (base || live != null) {
      const b = base ? base.adverseProb : (live as number);
      expected += live != null ? live : b;
      baseSum += b;
      liveSum += live != null ? live : b;
      if (live != null) anyLive = true;
      sampledSegCount += 1;
      yearsSum += base ? base.years : WEATHER_TARGET_YEARS;
    } else {
      expected += WEATHER_PRIOR; // unknown segment → neutral, doesn't count to coverage
    }
  }
  const segCount = segs.length;
  const coverage = segCount ? sampledSegCount / segCount : 0;
  const depth = sampledSegCount
    ? Math.min(1, yearsSum / sampledSegCount / WEATHER_TARGET_YEARS)
    : 0;
  let delta: "up" | "down" | "flat" | null = null;
  if (anyLive && baseSum > 0) {
    if (liveSum > baseSum * (1 + WEATHER_DEADBAND)) delta = "up";
    else if (liveSum < baseSum * (1 - WEATHER_DEADBAND)) delta = "down";
    else delta = "flat";
  }
  return {
    expected,
    coverage,
    depth,
    confidence: Math.round(100 * coverage * depth),
    samples: sampledSegCount,
    hits: 0,
    rate: 0,
    segCount,
    sampledSegCount,
    delta,
    horizon: anyLive,
  };
}

// A bucket needs at least this many samples before it overrides the flat rate.
const BUCKET_MIN_SAMPLES = Number(process.env.ROUTE_BUCKET_MIN_SAMPLES ?? 8);

/** A route segment + the local time-of-day bucket the traveler is expected to be in
 *  when passing it (from routeEta.arrivalBuckets). `atMs`/`lat`/`lon` (first arrival)
 *  are added for the weather axis; the timed scorers only read key+bucket. */
export interface TimedSeg {
  key: string;
  bucket: number;
  atMs?: number;
  lat?: number;
  lon?: number;
}

/** Time-weighted single-channel score. Per segment, if the arrival bucket has
 *  ≥ BUCKET_MIN_SAMPLES samples use that bucket's (hits, samples); else fall back to
 *  the flat all-bucket counters — so a `departISO` score is never WORSE than the
 *  untimed one, only sharper as buckets fill. Pure. */
export function scoreChannelTimed<S>(
  segs: TimedSeg[],
  lookup: (k: string) => S | undefined,
  flatSamplesOf: (s: S) => number,
  flatHitsOf: (s: S) => number,
  bucketSamplesOf: (s: S, b: number) => number,
  bucketHitsOf: (s: S, b: number) => number,
  priorMean?: number
): ChannelRisk {
  let expected = 0;
  let samples = 0;
  let hits = 0;
  let sampledSegCount = 0;
  const depthSamples: number[] = [];
  for (const { key, bucket } of segs) {
    const s = lookup(key);
    let n = 0;
    let h = 0;
    if (s) {
      const bn = bucketSamplesOf(s, bucket);
      if (bn >= BUCKET_MIN_SAMPLES) {
        n = bn;
        h = bucketHitsOf(s, bucket);
      } else {
        n = flatSamplesOf(s);
        h = flatHitsOf(s);
      }
    }
    expected += smoothedRate(h, n, priorMean);
    samples += n;
    hits += h;
    if (n >= 1) {
      sampledSegCount += 1;
      depthSamples.push(n);
    }
  }
  const segCount = segs.length;
  const coverage = segCount ? sampledSegCount / segCount : 0;
  const depth = depthSamples.length
    ? Math.min(1, median(depthSamples) / N_TARGET)
    : 0;
  return {
    expected,
    coverage,
    depth,
    confidence: Math.round(100 * coverage * depth),
    samples,
    hits,
    rate: samples ? hits / samples : 0,
    segCount,
    sampledSegCount,
  };
}
