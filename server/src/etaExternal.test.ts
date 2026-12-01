import { test } from "node:test";
import assert from "node:assert/strict";
import { externalTti, etaDeviation, blendFactor, horizonBlend } from "./etaExternal.js";

const approx = (a: number, b: number, eps = 1e-9) =>
  assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);

test("externalTti: expected/static ratio, floored at 1, NaN-safe", () => {
  approx(externalTti(1200, 1000)!, 1.2);
  approx(externalTti(900, 1000)!, 1); // faster-than-free-flow clamps to 1
  assert.equal(externalTti(1200, 0), null);
  assert.equal(externalTti(NaN, 1000), null);
});

test("etaDeviation: bands by absolute delta (default 0.10 / 0.25)", () => {
  assert.equal(etaDeviation(1.2, 1.22).band, "ok"); // Δ 0.02
  assert.equal(etaDeviation(1.2, 1.35).band, "warn"); // Δ 0.15
  assert.equal(etaDeviation(1.2, 1.5).band, "alert"); // Δ 0.30
  approx(etaDeviation(1.2, 1.5).absDelta, 0.3);
});

test("blendFactor: alpha 0 → pure model (today's behavior)", () => {
  approx(blendFactor(1.4, 2.0, 30, 0), 1.4);
});

test("blendFactor: high model confidence → barely pulled; low confidence → pulled toward external", () => {
  const ext = 2.0;
  const lowConf = blendFactor(1.4, ext, 0, 0.5); // w = 0.5·1 = 0.5 → midway
  approx(lowConf, 1.7);
  const highConf = blendFactor(1.4, ext, 100, 0.5); // w = 0 → no pull
  approx(highConf, 1.4);
});

test("blendFactor: result is bounded at ≥ 1", () => {
  assert.ok(blendFactor(1.0, 0.5 /* shouldn't happen, but */, 0, 1) >= 1);
});

// ── horizonBlend (Workstream F: forward-date prediction) ─────────────────────
test("horizonBlend: far out → the external (typical-traffic) ETA dominates", () => {
  // 30 days out (≥ fullDays 14) → weight 1 → factor == external, regardless of model confidence.
  const r = horizonBlend(1.2, 100, 1.6, 30, 14);
  approx(r.weight, 1);
  approx(r.factor, 1.6);
});

test("horizonBlend: near the date + confident model → our measured factor dominates", () => {
  const r = horizonBlend(1.2, 100, 1.6, 0, 14); // daysUntil 0, full confidence
  approx(r.weight, 0);
  approx(r.factor, 1.2);
});

test("horizonBlend: near the date but LOW confidence → still leans external", () => {
  const r = horizonBlend(1.2, 0, 1.6, 0, 14); // no confidence → trust external even live
  approx(r.weight, 1);
  approx(r.factor, 1.6);
});

test("horizonBlend: mid-horizon, confident → halfway", () => {
  const r = horizonBlend(1.2, 100, 1.6, 7, 14); // 7/14 = 0.5
  approx(r.weight, 0.5);
  approx(r.factor, 1.4);
});

test("horizonBlend: no external → pure model, weight 0", () => {
  const r = horizonBlend(1.2, 50, NaN, 30, 14);
  approx(r.factor, 1.2);
  approx(r.weight, 0);
});
