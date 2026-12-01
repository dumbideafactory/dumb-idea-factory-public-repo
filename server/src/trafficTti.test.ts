import { test } from "node:test";
import assert from "node:assert/strict";
import { ttiFromSpeedRatio } from "./providers/traffic.js";
import {
  scoreTrafficTti,
  scoreTrafficTtiTimed,
  expectedIncidentDelaySec,
} from "./routeRisk.js";

const approx = (a: number, b: number, eps = 1e-9) =>
  assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);

test("ttiFromSpeedRatio: free-flow (ratio ≥ 1) → 1.0 (no delay, never < 1)", () => {
  approx(ttiFromSpeedRatio(1), 1);
  approx(ttiFromSpeedRatio(1.2), 1); // moving faster than free-flow still clamps to 1
});

test("ttiFromSpeedRatio: congestion is the inverse speed ratio", () => {
  approx(ttiFromSpeedRatio(0.5), 2); // half speed → twice the time
  approx(ttiFromSpeedRatio(0.8), 1.25);
});

test("ttiFromSpeedRatio: closure / stop / non-finite → ceiling, and ceiling clamps", () => {
  assert.equal(ttiFromSpeedRatio(0), 8); // roadClosure speedRatio 0 → ceiling
  assert.equal(ttiFromSpeedRatio(-1), 8);
  assert.equal(ttiFromSpeedRatio(NaN), 8);
  assert.equal(ttiFromSpeedRatio(0.05), 8); // 1/0.05 = 20 → clamped to ceiling
  assert.equal(ttiFromSpeedRatio(0.05, 12), 12); // custom ceiling honored
});

// ── scoreTrafficTti ─────────────────────────────────────────────────────────
type TtiStat = { sum: number; count: number };
const lk = (m: Record<string, TtiStat>) => (k: string) => m[k];
const sumOf = (s: TtiStat) => s.sum;
const cntOf = (s: TtiStat) => s.count;

test("scoreTrafficTti: no samples → meanTti 1.0, confidence 0", () => {
  const r = scoreTrafficTti(["a", "b"], lk({}), sumOf, cntOf);
  approx(r.meanTti, 1);
  assert.equal(r.confidence, 0);
  assert.equal(r.coverage, 0);
  assert.equal(r.count, 0);
});

test("scoreTrafficTti: mean is sample-weighted across segments", () => {
  // seg a: 2 samples summing to 3.0 (avg 1.5); seg b: 1 sample of 1.0 → 4.0/3 ≈ 1.333
  const r = scoreTrafficTti(
    ["a", "b"],
    lk({ a: { sum: 3.0, count: 2 }, b: { sum: 1.0, count: 1 } }),
    sumOf,
    cntOf
  );
  approx(r.meanTti, 4 / 3);
  assert.equal(r.count, 3);
  assert.equal(r.sampledSegCount, 2);
  assert.equal(r.segCount, 2);
});

test("scoreTrafficTti: meanTti is decay-invariant (sum & count scale together)", () => {
  const base = { a: { sum: 3.0, count: 2 }, b: { sum: 1.0, count: 1 } };
  const factor = 0.5 ** (40 / 75); // an arbitrary decay factor
  const decayed = {
    a: { sum: 3.0 * factor, count: 2 * factor },
    b: { sum: 1.0 * factor, count: 1 * factor },
  };
  const m0 = scoreTrafficTti(["a", "b"], lk(base), sumOf, cntOf).meanTti;
  const m1 = scoreTrafficTti(["a", "b"], lk(decayed), sumOf, cntOf).meanTti;
  approx(m0, m1);
});

test("scoreTrafficTti: unsampled segments lower coverage but not the mean", () => {
  const r = scoreTrafficTti(
    ["a", "b", "c", "d"], // only a is sampled → coverage 0.25
    lk({ a: { sum: 1.4, count: 1 } }),
    sumOf,
    cntOf
  );
  approx(r.meanTti, 1.4);
  approx(r.coverage, 0.25);
  assert.equal(r.sampledSegCount, 1);
});

// ── expectedIncidentDelaySec (C#4) ──────────────────────────────────────────
type DelayStat = { sum: number; samples: number };
const dlk = (m: Record<string, DelayStat>) => (k: string) => m[k];
const dSum = (s: DelayStat) => s.sum;
const dN = (s: DelayStat) => s.samples;

test("expectedIncidentDelaySec: sums per-segment mean delay; no samples → 0", () => {
  assert.equal(expectedIncidentDelaySec(["a", "b"], dlk({}), dSum, dN), 0);
  // seg a mean 600/4=150s; seg b mean 300/2=150s → 300s total expected for the traversal.
  approx(
    expectedIncidentDelaySec(
      ["a", "b"],
      dlk({ a: { sum: 600, samples: 4 }, b: { sum: 300, samples: 2 } }),
      dSum,
      dN
    ),
    300
  );
});

test("expectedIncidentDelaySec: zero-sample segments contribute nothing", () => {
  approx(
    expectedIncidentDelaySec(
      ["a", "b", "c"],
      dlk({ a: { sum: 120, samples: 3 }, b: { sum: 999, samples: 0 } }),
      dSum,
      dN
    ),
    40 // only a: 120/3; b has 0 samples (skip), c absent
  );
});

test("expectedIncidentDelaySec: decay-invariant (sum & samples scale together)", () => {
  const f = 0.5 ** (40 / 75);
  const base = { a: { sum: 600, samples: 4 } };
  const decayed = { a: { sum: 600 * f, samples: 4 * f } };
  approx(
    expectedIncidentDelaySec(["a"], dlk(base), dSum, dN),
    expectedIncidentDelaySec(["a"], dlk(decayed), dSum, dN)
  );
});

// ── scoreTrafficTtiTimed (Workstream E: time-of-day-resolved measured speed) ──
type TimedTtiStat = {
  flatSum: number;
  flatCnt: number;
  bSum: number[];
  bCnt: number[];
};
const tlk = (s: TimedTtiStat) => () => s;
const tFlatSum = (s: TimedTtiStat) => s.flatSum;
const tFlatCnt = (s: TimedTtiStat) => s.flatCnt;
const tbSum = (s: TimedTtiStat, b: number) => s.bSum[b] ?? 0;
const tbCnt = (s: TimedTtiStat, b: number) => s.bCnt[b] ?? 0;

test("scoreTrafficTtiTimed: a DENSE arrival bucket overrides the flat mean", () => {
  // Flat mean 1.1 (4 samples), but bucket 2 measured 1.8 over 10 samples (≥ 8 threshold).
  const stat: TimedTtiStat = {
    flatSum: 4.4,
    flatCnt: 4,
    bSum: [0, 0, 18, 0, 0, 0],
    bCnt: [0, 0, 10, 0, 0, 0],
  };
  const r = scoreTrafficTtiTimed([{ key: "a", bucket: 2 }], tlk(stat), tFlatSum, tFlatCnt, tbSum, tbCnt);
  approx(r.meanTti, 1.8); // the 3pm-ish bucket's measured speed, not the all-hours average
});

test("scoreTrafficTtiTimed: a SPARSE arrival bucket falls back to the flat mean", () => {
  const stat: TimedTtiStat = {
    flatSum: 4.4,
    flatCnt: 4, // flat mean 1.1
    bSum: [0, 0, 18, 0, 0, 0],
    bCnt: [0, 0, 10, 0, 0, 3], // bucket 5 has only 3 (< 8) → fall back to flat
  };
  const r = scoreTrafficTtiTimed([{ key: "a", bucket: 5 }], tlk(stat), tFlatSum, tFlatCnt, tbSum, tbCnt);
  approx(r.meanTti, 1.1);
});

test("scoreTrafficTtiTimed: never worse than flat — no data anywhere → meanTti 1.0", () => {
  const r = scoreTrafficTtiTimed(
    [{ key: "a", bucket: 0 }],
    () => undefined,
    tFlatSum,
    tFlatCnt,
    tbSum,
    tbCnt
  );
  approx(r.meanTti, 1);
  assert.equal(r.confidence, 0);
});
