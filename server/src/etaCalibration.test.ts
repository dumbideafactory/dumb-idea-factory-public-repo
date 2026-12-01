import { test } from "node:test";
import assert from "node:assert/strict";
import { fitEtaInflations, type EtaCalRow } from "./etaCalibration.js";

const PRIOR = { trafficInflation: 0.8, weatherInflation: 0.25 };
const near = (a: number, b: number, eps: number) =>
  assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b} (±${eps})`);

// Deterministic synthetic rows: y = tti - 1 = bT·tC + bW·wC (+ bias), tC/wC varied
// non-collinearly by index so the design is well-conditioned. No RNG (keeps it pure/stable).
function synth(n: number, bT: number, bW: number, bias = 0): EtaCalRow[] {
  const rows: EtaCalRow[] = [];
  for (let i = 0; i < n; i++) {
    const tC = (i % 10) / 10; // 0..0.9
    const wC = ((i * 7) % 10) / 10; // cycles independently of tC
    rows.push({ tti: 1 + bias + bT * tC + bW * wC, tC, wC });
  }
  return rows;
}

test("fitEtaInflations: below minSamples → prior verbatim (usingDefaults)", () => {
  const out = fitEtaInflations(synth(5, 0.5, 0.3), PRIOR, 1, 30);
  assert.equal(out.usingDefaults, true);
  assert.equal(out.trafficInflation, PRIOR.trafficInflation);
  assert.equal(out.weatherInflation, PRIOR.weatherInflation);
  assert.equal(out.n, 5);
});

test("fitEtaInflations: recovers known slopes from clean synthetic data", () => {
  // Truth (0.5, 0.3) differs from the prior (0.8, 0.25); a small ridge lets the data win.
  const out = fitEtaInflations(synth(80, 0.5, 0.3), PRIOR, 0.1, 30);
  assert.equal(out.usingDefaults, false);
  near(out.trafficInflation, 0.5, 0.06);
  near(out.weatherInflation, 0.3, 0.06);
  near(out.bias, 0, 0.04);
});

test("fitEtaInflations: clamps an out-of-band slope to the cap", () => {
  // Truth slope 5 exceeds BT_MAX (2.0) → result is clamped, never absurd.
  const out = fitEtaInflations(synth(80, 5, 0, 0), PRIOR, 0.01, 30);
  assert.equal(out.trafficInflation, 2.0);
});

test("fitEtaInflations: degenerate design (no contribution variance) → prior slopes, no crash", () => {
  // Every row has tC=wC=0 (cold-start-like): slopes are unidentifiable, ridge holds them at
  // the prior; only the intercept can move. Must not throw or NaN.
  const rows: EtaCalRow[] = Array.from({ length: 40 }, () => ({
    tti: 1.2,
    tC: 0,
    wC: 0,
  }));
  const out = fitEtaInflations(rows, PRIOR, 1, 30);
  assert.equal(out.usingDefaults, false);
  near(out.trafficInflation, PRIOR.trafficInflation, 1e-9);
  near(out.weatherInflation, PRIOR.weatherInflation, 1e-9);
  assert.ok(Number.isFinite(out.bias));
});

test("fitEtaInflations: non-finite rows are dropped before the count check", () => {
  const good = synth(30, 0.5, 0.3);
  const dirty: EtaCalRow[] = [
    ...good,
    { tti: NaN, tC: 0.5, wC: 0.5 },
    { tti: 1.3, tC: Infinity, wC: 0 },
  ];
  const out = fitEtaInflations(dirty, PRIOR, 0.1, 30);
  assert.equal(out.n, 30); // the two junk rows excluded
  assert.equal(out.usingDefaults, false);
});
