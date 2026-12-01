import { test } from "node:test";
import assert from "node:assert/strict";
import {
  smoothedRate,
  scoreRoute,
  scoreChannel,
  scoreChannelTimed,
  scoreWeatherAxis,
  aggregateAxes,
  etaDelayFactor,
  etaDelayMeasured,
  ETA_TRAFFIC_INFLATION,
  ETA_WEATHER_INFLATION,
  ETA_CONF_FULL,
  axisSeverity,
  trafficResidual,
  powerMean,
  clamp01,
  FUSION_POWER,
  resolveWeights,
  AXIS_WEIGHTS,
  WEIGHT_PROFILES,
  TRAFFIC_PRIOR_MEAN,
  indexRoutes,
  confidenceLabel,
  axisHealth,
  type SegSample,
  type WeatherSeg,
} from "./routeRisk.js";

// Build a lookup from a {key: stat} map.
function lookupOf(m: Record<string, Partial<SegSample>>) {
  return (k: string): SegSample | undefined => {
    const s = m[k];
    if (!s) return undefined;
    return {
      airSamples: s.airSamples ?? 0,
      airHits: s.airHits ?? 0,
      groundSamples: s.groundSamples ?? 0,
      groundHits: s.groundHits ?? 0,
    };
  };
}
const approx = (a: number, b: number, eps = 1e-9) =>
  assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);

test("prior at zero samples = 0.05", () => {
  approx(smoothedRate(0, 0), 0.05);
});

test("small sample pulled toward prior (not 1.0)", () => {
  const r = smoothedRate(1, 1); // (1+0.2)/(1+4) = 0.24
  approx(r, 0.24);
  assert.ok(r < 1 && r > 0.05);
});

test("converges to empirical rate as N grows", () => {
  assert.ok(Math.abs(smoothedRate(300, 1000) - 0.3) < 1e-2);
});

test("monotone in hits at fixed N", () => {
  assert.ok(smoothedRate(5, 10) > smoothedRate(1, 10));
});

test("score is independent of sampling VOLUME at equal true rate (headline regression)", () => {
  // Same true rate 0.1, but 100x the samples. A rate-based score must NOT score the
  // heavily-sampled route higher (the old Σ-intensity score would have, 100x).
  const low = scoreRoute(["s"], lookupOf({ s: { airSamples: 10, airHits: 1 } }));
  const high = scoreRoute(["s"], lookupOf({ s: { airSamples: 1000, airHits: 100 } }));
  assert.ok(Math.abs(low.expectedEncounters - high.expectedEncounters) < 0.05);
  assert.ok(high.expectedEncounters <= low.expectedEncounters + 0.05);
});

test("confidence grows with N and crosses Med~15 / High>=30 at full coverage", () => {
  const keys = ["a", "b", "c", "d"];
  const conf = (n: number) =>
    scoreRoute(
      keys,
      lookupOf(Object.fromEntries(keys.map((k) => [k, { airSamples: n, airHits: 1 }])))
    ).confidence;
  const seq = [0, 5, 15, 30, 60].map(conf);
  for (let i = 1; i < seq.length; i++) assert.ok(seq[i] >= seq[i - 1]); // non-decreasing
  assert.equal(conf(0), 0);
  assert.equal(confidenceLabel(conf(15)), "Med"); // depth 0.5 * cov 1 = 50
  assert.equal(confidenceLabel(conf(30)), "High"); // depth 1 * cov 1 = 100
  assert.equal(conf(30), 100);
});

test("coverage scales confidence (half-covered ≈ half)", () => {
  const keys = ["a", "b", "c", "d"];
  const full = scoreRoute(
    keys,
    lookupOf(Object.fromEntries(keys.map((k) => [k, { airSamples: 30, airHits: 1 }])))
  );
  const half = scoreRoute(
    keys,
    lookupOf({ a: { airSamples: 30, airHits: 1 }, b: { airSamples: 30, airHits: 1 } })
  );
  assert.equal(full.confidence, 100);
  assert.equal(half.confidence, 50); // coverage 0.5 * depth 1
});

test("a shared segment contributes identically to two routes", () => {
  const look = lookupOf({
    shared: { airSamples: 50, airHits: 25 },
    onlyA: { airSamples: 50, airHits: 0 },
    onlyB: { airSamples: 50, airHits: 50 },
  });
  const a = scoreRoute(["shared", "onlyA"], look);
  const b = scoreRoute(["shared", "onlyB"], look);
  const sharedContribution = smoothedRate(25, 50) + smoothedRate(0, 0); // air + ground prior
  // Both routes include the same shared-segment air contribution.
  approx(smoothedRate(25, 50), (a.expectedAir - smoothedRate(0, 50)) , 1e-9);
  assert.ok(b.expectedAir > a.expectedAir); // differ only on the non-shared segment
  assert.ok(sharedContribution > 0);
});

test("index normalization + zero/edge guards (no NaN)", () => {
  const allZero = indexRoutes([
    { expectedEncounters: 0, confidence: 0 },
    { expectedEncounters: 0, confidence: 0 },
  ]);
  assert.deepEqual(allZero.map((r) => r.scoreIndex), [0, 0]);
  const ranked = indexRoutes([
    { expectedEncounters: 2, confidence: 80 },
    { expectedEncounters: 1, confidence: 80 },
  ]);
  assert.equal(ranked[0].scoreIndex, 100);
  assert.equal(ranked[1].scoreIndex, 50);
  const empty = scoreRoute([], lookupOf({}));
  assert.equal(empty.confidence, 0);
  assert.equal(empty.expectedEncounters, 0);
  for (const v of [empty.coverage, empty.depth, empty.rateAir, empty.rateGround])
    assert.ok(Number.isFinite(v));
});

// ── Multi-axis extension: scoreChannel / aggregateAxes / scoreChannelTimed ──

test("scoreChannel matches scoreRoute's air component (generic == special-cased)", () => {
  const keys = ["a", "b"];
  const look = lookupOf({
    a: { airSamples: 40, airHits: 8 },
    b: { airSamples: 10, airHits: 0 },
  });
  const ch = scoreChannel(
    keys,
    look,
    (s) => s.airSamples,
    (s) => s.airHits
  );
  approx(ch.expected, scoreRoute(keys, look).expectedAir, 1e-9);
});

test("scoreChannel prior at zero + volume-independence", () => {
  const prior = scoreChannel(["a", "b"], () => undefined, () => 0, () => 0);
  approx(prior.expected, 0.05 * 2); // prior mean per segment
  assert.equal(prior.confidence, 0);
  // Same true rate 0.1, 100x samples → near-identical expected (rate-based, not volume).
  const lo = scoreChannel(
    ["s"],
    lookupOf({ s: { airSamples: 10, airHits: 1 } }),
    (s) => s.airSamples,
    (s) => s.airHits
  );
  const hi = scoreChannel(
    ["s"],
    lookupOf({ s: { airSamples: 1000, airHits: 100 } }),
    (s) => s.airSamples,
    (s) => s.airHits
  );
  assert.ok(Math.abs(lo.expected - hi.expected) < 0.05);
});

test("scoreChannel confidence grows with depth + scales with coverage", () => {
  const keys = ["a", "b", "c", "d"];
  const ch = (m: Record<string, Partial<SegSample>>) =>
    scoreChannel(keys, lookupOf(m), (s) => s.airSamples, (s) => s.airHits);
  const full = ch(Object.fromEntries(keys.map((k) => [k, { airSamples: 30 }])));
  const half = ch({ a: { airSamples: 30 }, b: { airSamples: 30 } });
  assert.equal(full.confidence, 100); // coverage 1 * depth 1
  assert.equal(half.confidence, 50); // coverage 0.5 * depth 1
});

// ── Fusion pipeline: axisSeverity / trafficResidual / powerMean / aggregateAxes ──

test("fusion primitives: clamp01 bounds + FUSION_POWER default", () => {
  approx(clamp01(1.5), 1);
  approx(clamp01(-1), 0);
  approx(clamp01(0.4), 0.4);
  assert.ok(Number.isFinite(FUSION_POWER) && FUSION_POWER > 0);
});

test("axisSeverity: 0 at the prior (cold start), 1 at rate 1, monotone, segCount-averaged", () => {
  approx(axisSeverity(0.05, 1, 0.05), 0); // police/accident/construction prior
  approx(axisSeverity(0.25, 1, 0.25), 0); // traffic prior
  approx(axisSeverity(0.12, 1, 0.12), 0); // weather prior
  approx(axisSeverity(1, 1, 0.05), 1); // a fully-adverse segment → 1
  // 10 segments each summing to the prior → mean rate = prior → severity 0 (length-invariant).
  approx(axisSeverity(0.05 * 10, 10, 0.05), 0);
  assert.ok(axisSeverity(0.5, 1, 0.05) > axisSeverity(0.2, 1, 0.05)); // monotone in expected
  // clamps to [0,1] and never NaN
  approx(axisSeverity(-1, 1, 0.05), 0);
  assert.ok(axisSeverity(5, 1, 0.05) === 1);
});

test("axisSeverity: police air+ground (channels=2) stays in [0,1]", () => {
  // expected = expectedAir + expectedGround, so per-segment can reach ~2; channels=2 averages.
  approx(axisSeverity(0.1, 1, 0.05, 2), 0); // both channels at prior 0.05 → mean 0.05 = prior
  approx(axisSeverity(2, 1, 0.05, 2), 1); // both channels saturated → 1, NOT 2
  assert.ok(axisSeverity(1.5, 1, 0.05, 2) <= 1);
});

test("trafficResidual: full when causes absent/unsampled, deflated when causes fire, ≥0", () => {
  // No cause signal → traffic passes through unchanged.
  approx(trafficResidual(0.6, 0, 0, 0, 0, 0, 0), 0.6);
  // Confidence gate: high cause SEVERITY but zero confidence → still no deflation.
  approx(trafficResidual(0.6, 0.9, 0, 0, 0, 0, 0), 0.6);
  // Confident accident cause → deflate. pCause=0.5, meanConf=80 → λeff=0.55*0.8=0.44.
  approx(trafficResidual(0.6, 0.5, 0, 0, 80, 0, 0), 0.6 - 0.44 * Math.min(0.6, 0.5), 1e-9);
  assert.ok(trafficResidual(0.6, 0.5, 0, 0, 80, 0, 0) < 0.6);
  // A second cause's severity raises pCause (noisy-OR) → more deflation.
  assert.ok(
    trafficResidual(0.6, 0.5, 0.5, 0, 80, 0, 0) < trafficResidual(0.6, 0.5, 0, 0, 80, 0, 0)
  );
  // Clamp at 0 (a custom λ>1 would over-subtract).
  approx(trafficResidual(0.5, 1, 0, 0, 100, 0, 0, 2), 0);
});

test("powerMean: present-axis renormalization — dropping an axis RAISES the others' share", () => {
  // A zero-severity axis WITH weight drags the mean down; removing it (w=0) raises it.
  const withZeroAxis = powerMean([{ w: 1, sev: 0.8 }, { w: 1, sev: 0 }], 1); // 0.4
  const dropped = powerMean([{ w: 1, sev: 0.8 }, { w: 0, sev: 0 }], 1); // 0.8
  approx(withZeroAxis, 0.4, 1e-9);
  approx(dropped, 0.8, 1e-9);
  assert.ok(dropped > withZeroAxis); // graceful degradation is meaningful, not a penalty
  // all-zero-weight → 0, no NaN
  approx(powerMean([{ w: 0, sev: 0.9 }], 2), 0);
});

test("powerMean: p>1 penalizes imbalance; p=1 is the plain arithmetic mean", () => {
  const imbalanced = [{ w: 1, sev: 0.8 }, { w: 1, sev: 0.2 }];
  approx(powerMean(imbalanced, 1), 0.5, 1e-9); // arithmetic mean
  assert.ok(powerMean(imbalanced, 2) > powerMean(imbalanced, 1)); // RMS lifts the imbalanced pair
  const balanced = [{ w: 1, sev: 0.5 }, { w: 1, sev: 0.5 }];
  approx(powerMean(balanced, 2), 0.5, 1e-9); // equal values: any p gives the common value
  // bounded in [0,1]
  for (const p of [1, 2, 3]) {
    const r = powerMean([{ w: 2, sev: 0.9 }, { w: 1, sev: 0.1 }], p);
    assert.ok(r >= 0 && r <= 1);
  }
});

test("aggregateAxes: cold start (every axis at its prior) → 0 risk", () => {
  // expected = prior × segCount for each axis (police is air+ground, so 2×prior×segCount).
  const a = aggregateAxes({
    police: { expected: 0.1, confidence: 0, segCount: 1 }, // 0.1/(1·2)=0.05=prior
    accident: { expected: 0.05, confidence: 0, segCount: 1 },
    construction: { expected: 0.05, confidence: 0, segCount: 1 },
    traffic: { expected: 0.25, confidence: 0, segCount: 1 },
    weather: { expected: 0.12, confidence: 0, segCount: 1 },
  });
  approx(a.expectedWeighted, 0, 1e-9);
});

test("aggregateAxes: traffic is deflated when its causes are present + confident", () => {
  // Same high traffic severity; the only difference is whether the causes are sampled.
  const base = {
    police: { expected: 0.1, confidence: 0, segCount: 1 }, // sev 0
    construction: { expected: 0.05, confidence: 0, segCount: 1 }, // sev 0
    weather: { expected: 0.12, confidence: 0, segCount: 1 }, // sev 0
    traffic: { expected: 1, confidence: 80, segCount: 1 }, // sev = (1-0.25)/0.75 = 1
  };
  // accident firing AND confident → traffic residualized down.
  const withCause = aggregateAxes({
    ...base,
    accident: { expected: 0.5, confidence: 80, segCount: 1 }, // sev = (0.5-0.05)/0.95 ≈ 0.47
  });
  // accident firing but NOT sampled (confidence 0) → no deflation.
  const noConf = aggregateAxes({
    ...base,
    accident: { expected: 0.5, confidence: 0, segCount: 1 },
  });
  assert.ok(withCause.expectedWeighted < noConf.expectedWeighted);
});

test("aggregateAxes: the weight profile shifts the fused risk + weighted-avg confidence", () => {
  // Only police carries signal (sev 1); radar weights police far higher than time.
  const axes = {
    police: { expected: 2, confidence: 50, segCount: 1 }, // sev = 1 (2/(1·2)=1)
    accident: { expected: 0.05, confidence: 50, segCount: 1 }, // sev 0
    construction: { expected: 0.05, confidence: 50, segCount: 1 },
    traffic: { expected: 0.25, confidence: 50, segCount: 1 },
    weather: { expected: 0.12, confidence: 50, segCount: 1 },
  };
  const time = aggregateAxes(axes, WEIGHT_PROFILES.time);
  const radar = aggregateAxes(axes, WEIGHT_PROFILES.radar);
  assert.ok(radar.expectedWeighted > time.expectedWeighted); // police-weighted profile ranks it worse
  assert.equal(time.confidence, 50); // equal confidences → weighted avg is the common value
  // No collapse on a zero axis: one axis with signal still yields a positive fused risk.
  assert.ok(time.expectedWeighted > 0 && radar.expectedWeighted > 0);
});

test("resolveWeights: known profile vs fallback to the env default", () => {
  assert.deepEqual(resolveWeights("balanced"), WEIGHT_PROFILES.balanced);
  assert.deepEqual(resolveWeights("radar"), WEIGHT_PROFILES.radar);
  assert.deepEqual(resolveWeights("nope"), AXIS_WEIGHTS); // unknown → default
  assert.deepEqual(resolveWeights(undefined), AXIS_WEIGHTS);
});

test("traffic prior: congestion uses a higher base rate than the rare-event prior", () => {
  assert.ok(TRAFFIC_PRIOR_MEAN > 0.05);
  approx(smoothedRate(0, 0, TRAFFIC_PRIOR_MEAN), TRAFFIC_PRIOR_MEAN, 1e-9);
  // same observed (5/10), but the traffic prior pulls the estimate higher than 0.05 would.
  assert.ok(smoothedRate(5, 10, TRAFFIC_PRIOR_MEAN) > smoothedRate(5, 10, 0.05));
});

// ── Weather axis: forecast-vs-baseline + horizon + delta deadband ──

test("scoreWeatherAxis: live forecast overrides baseline + sets the vs-normal delta", () => {
  const segs: WeatherSeg[] = [
    { key: "a", lon: -75, atMs: 1 },
    { key: "b", lon: -90, atMs: 2 },
  ];
  const base = () => ({ adverseProb: 0.2, years: 5 });
  const worse = scoreWeatherAxis(segs, base, () => 0.6);
  assert.equal(worse.delta, "up"); // live ≫ baseline
  assert.equal(worse.horizon, true);
  approx(worse.expected, 1.2, 1e-9); // live 0.6 × 2 segs
  const better = scoreWeatherAxis(segs, () => ({ adverseProb: 0.5, years: 5 }), () => 0.1);
  assert.equal(better.delta, "down");
  const flat = scoreWeatherAxis(segs, () => ({ adverseProb: 0.5, years: 5 }), () => 0.5);
  assert.equal(flat.delta, "flat");
});

test("scoreWeatherAxis: beyond horizon → baseline only, delta null, full confidence", () => {
  const segs: WeatherSeg[] = [{ key: "a", lon: -75, atMs: 1 }];
  const r = scoreWeatherAxis(segs, () => ({ adverseProb: 0.3, years: 5 }), () => null);
  approx(r.expected, 0.3, 1e-9);
  assert.equal(r.delta, null);
  assert.equal(r.horizon, false);
  assert.equal(r.coverage, 1);
  assert.ok(r.confidence > 0);
});

test("scoreWeatherAxis: unknown segment uses a neutral prior + lowers coverage", () => {
  const segs: WeatherSeg[] = [
    { key: "a", lon: -75, atMs: 1 },
    { key: "b", lon: -75, atMs: 1 },
  ];
  const r = scoreWeatherAxis(
    segs,
    (k) => (k === "a" ? { adverseProb: 0.4, years: 5 } : null),
    () => null
  );
  assert.equal(r.coverage, 0.5); // only one of two segs had a baseline
  assert.equal(r.delta, null);
  assert.ok(Number.isFinite(r.expected));
});

// ── ETA delay multiplier: traffic + weather → a free-flow time scale (≥ 1) ──

// Zero/cold axis: severity 0 (at/below prior) AND zero confidence → no contribution.
const Z = { expected: 0, confidence: 0, segCount: 0 };
// Traffic axis at a chosen severity (prior 0.25): meanRate = 0.25 + sev·0.75.
const traf = (sev: number, confidence: number, segCount = 10) => ({
  expected: (0.25 + sev * 0.75) * segCount,
  confidence,
  segCount,
});
// Weather axis at a chosen severity (prior 0.12): meanRate = 0.12 + sev·0.88.
const weath = (sev: number, confidence: number, segCount = 10) => ({
  expected: (0.12 + sev * 0.88) * segCount,
  confidence,
  segCount,
});
// Cause axis (accident/construction, prior 0.05): meanRate = 0.05 + sev·0.95.
const cause = (sev: number, confidence: number, segCount = 10) => ({
  expected: (0.05 + sev * 0.95) * segCount,
  confidence,
  segCount,
});

test("etaDelayFactor: cold start (no data) → factor exactly 1", () => {
  const r = etaDelayFactor({ traffic: Z, weather: Z, accident: Z, construction: Z });
  approx(r.factor, 1);
  approx(r.confidence, 0);
});

test("etaDelayFactor: monotone in traffic severity at full confidence", () => {
  const lo = etaDelayFactor({ traffic: traf(0.4, 100), weather: Z, accident: Z, construction: Z });
  const hi = etaDelayFactor({ traffic: traf(0.8, 100), weather: Z, accident: Z, construction: Z });
  assert.ok(hi.factor > lo.factor);
  assert.ok(lo.factor > 1);
});

test("etaDelayFactor: monotone in weather severity at full confidence", () => {
  const lo = etaDelayFactor({ traffic: Z, weather: weath(0.4, 100), accident: Z, construction: Z });
  const hi = etaDelayFactor({ traffic: Z, weather: weath(0.8, 100), accident: Z, construction: Z });
  assert.ok(hi.factor > lo.factor);
  assert.ok(lo.factor > 1);
});

test("etaDelayFactor: confidence gates the contribution (0 → none, half → half, full → all)", () => {
  const none = etaDelayFactor({ traffic: traf(0.8, 0), weather: Z, accident: Z, construction: Z });
  approx(none.factor, 1); // gated out entirely
  const full = etaDelayFactor({
    traffic: traf(0.8, ETA_CONF_FULL),
    weather: Z,
    accident: Z,
    construction: Z,
  });
  const half = etaDelayFactor({
    traffic: traf(0.8, ETA_CONF_FULL / 2),
    weather: Z,
    accident: Z,
    construction: Z,
  });
  approx(half.factor - 1, 0.5 * (full.factor - 1), 1e-9);
});

test("etaDelayFactor: no double-count — confident causes deflate the traffic term", () => {
  // Same high traffic; accident/construction have NO additive term, they only residualize.
  const base = etaDelayFactor({ traffic: traf(0.8, 100), weather: Z, accident: Z, construction: Z });
  const withCauses = etaDelayFactor({
    traffic: traf(0.8, 100),
    weather: Z,
    accident: cause(0.8, 100),
    construction: cause(0.8, 100),
  });
  assert.ok(withCauses.factor < base.factor);
  assert.ok(withCauses.factor >= 1);
});

test("etaDelayFactor: weather contributes even when traffic has zero samples (cold-start climatology)", () => {
  const r = etaDelayFactor({
    traffic: traf(0.8, 0), // gated out
    weather: weath(0.8, 100), // climatology present
    accident: Z,
    construction: Z,
  });
  assert.ok(r.factor > 1);
});

test("etaDelayFactor: factor is bounded in [1, 1 + traffic + weather inflation]", () => {
  const max = etaDelayFactor({
    traffic: traf(1, 100),
    weather: weath(1, 100),
    accident: Z,
    construction: Z,
  });
  assert.ok(max.factor > 1);
  assert.ok(max.factor <= 1 + ETA_TRAFFIC_INFLATION + ETA_WEATHER_INFLATION + 1e-9);
});

test("scoreChannelTimed uses the bucket when dense, falls back to flat when sparse", () => {
  // One segment: hot in bucket 3 (rate 0.5, 20 samples), but flat is huge + cold.
  type S = { flatS: number; flatH: number; bS: number[]; bH: number[] };
  const seg: S = {
    flatS: 1000,
    flatH: 0,
    bS: [1, 0, 0, 20, 0, 0],
    bH: [0, 0, 0, 10, 0, 0],
  };
  const look = (_k: string): S | undefined => seg;
  const timed = (bucket: number) =>
    scoreChannelTimed(
      [{ key: "s", bucket }],
      look,
      (s) => s.flatS,
      (s) => s.flatH,
      (s, b) => s.bS[b] ?? 0,
      (s, b) => s.bH[b] ?? 0
    );
  const hot = timed(3); // bucket 3 has 20 ≥ 8 → use it
  assert.equal(hot.samples, 20);
  approx(hot.rate, 0.5, 1e-9);
  const cold = timed(0); // bucket 0 has 1 < 8 → fall back to flat (1000, 0)
  assert.equal(cold.samples, 1000);
  approx(cold.rate, 0, 1e-9);
  assert.ok(hot.expected > cold.expected);
  // empty / guard
  const empty = scoreChannelTimed([], look, (s) => s.flatS, (s) => s.flatH, (s, b) => s.bS[b], (s, b) => s.bH[b]);
  assert.equal(empty.expected, 0);
  assert.ok(Number.isFinite(empty.coverage));
});

test("axisHealth: off when unconfigured, down when configured-but-no-samples, ok with data", () => {
  // Not configured → "off" regardless of samples (optional / not set up → orange).
  assert.equal(axisHealth(false, 0), "off");
  assert.equal(axisHealth(false, 999), "off");
  // Configured but zero usable samples → "down" (broken → red).
  assert.equal(axisHealth(true, 0), "down");
  // Any real data → "ok" (the confidence % conveys how thin it still is).
  assert.equal(axisHealth(true, 1), "ok");
  assert.equal(axisHealth(true, 5000), "ok");
});

test("safeguard: a down axis dropped to weight 0 lifts confidence to the working axes' average", () => {
  // Mirrors scoreAllSavedRoutes: traffic broken (conf 0) at the heaviest weight.
  const axes = {
    police: { expected: 0.5, confidence: 40, segCount: 10 },
    accident: { expected: 0.5, confidence: 20, segCount: 10 },
    construction: { expected: 0.5, confidence: 20, segCount: 10 },
    traffic: { expected: 0.5, confidence: 0, segCount: 10 },
    weather: { expected: 0.5, confidence: 10, segCount: 10 },
  };
  const w = { police: 0.08, accident: 0.12, construction: 0.15, traffic: 0.4, weather: 0.25 };
  const withTraffic = aggregateAxes(axes, w);
  // Drop the broken axis (health !== "ok") → weight 0, others renormalize.
  const safeguarded = aggregateAxes(axes, { ...w, traffic: 0 });
  assert.ok(
    safeguarded.confidence > withTraffic.confidence,
    `expected dropping the down axis to raise confidence (${withTraffic.confidence} → ${safeguarded.confidence})`
  );
});

// ── etaDelayMeasured (measured speed drives the ETA) ─────────────────────────
const noWeather = { expected: 0, confidence: 0, segCount: 0 };

test("etaDelayMeasured: factor IS the measured slowdown (meanTti−1), no inflation constant", () => {
  // Full confidence, no weather → factor = 1 + (1.4 − 1) = 1.4 exactly. Measured, not guessed:
  // the result does not depend on ETA_TRAFFIC_INFLATION at all (it isn't even a parameter).
  const r = etaDelayMeasured(
    { trafficMeanTti: 1.4, trafficConfidence: 100, weather: noWeather },
    ETA_WEATHER_INFLATION
  );
  approx(r.factor, 1.4);
  approx(r.trafficContribution, 0.4);
});

test("etaDelayMeasured: the measured slowdown is confidence-gated (sparse data → ~free-flow)", () => {
  const r = etaDelayMeasured(
    { trafficMeanTti: 1.4, trafficConfidence: 30, weather: noWeather },
    ETA_WEATHER_INFLATION,
    60
  );
  approx(r.factor, 1.2); // gate 30/60 = 0.5 → 0.4·0.5 = 0.2
});

test("etaDelayMeasured: free-flow meanTti = 1 → factor 1 (and clamps a <1 mean to no speedup)", () => {
  approx(
    etaDelayMeasured({ trafficMeanTti: 1, trafficConfidence: 100, weather: noWeather }).factor,
    1
  );
  approx(
    etaDelayMeasured({ trafficMeanTti: 0.8, trafficConfidence: 100, weather: noWeather }).factor,
    1 // Math.max(0, meanTti−1) — never predicts faster-than-free-flow
  );
});

test("etaDelayMeasured: weather still adds via its inflation term", () => {
  const r = etaDelayMeasured(
    { trafficMeanTti: 1, trafficConfidence: 0, weather: { expected: 1, confidence: 100, segCount: 1 } },
    0.25,
    60
  );
  assert.ok(r.factor > 1, "adverse weather should add slowdown on top of free-flow traffic");
});
