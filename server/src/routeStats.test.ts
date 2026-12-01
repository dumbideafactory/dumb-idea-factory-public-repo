import { test } from "node:test";
import assert from "node:assert/strict";
import { decayFactor } from "./routeStats.js";

const DAY_MS = 864e5;
const approx = (a: number, b: number, eps = 1e-9) =>
  assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);

test("decayFactor: no elapsed time → 1 (no-op)", () => {
  approx(decayFactor(0, 75), 1);
  approx(decayFactor(-DAY_MS, 75), 1); // future timestamp guarded
});

test("decayFactor: halves every half-life", () => {
  approx(decayFactor(75 * DAY_MS, 75), 0.5);
  approx(decayFactor(150 * DAY_MS, 75), 0.25);
  approx(decayFactor(300 * DAY_MS, 75), 0.0625);
});

test("decayFactor: disabled (half-life ∞ / 0 / NaN) → 1 (exact no-op, legacy behavior)", () => {
  approx(decayFactor(1000 * DAY_MS, Infinity), 1);
  approx(decayFactor(1000 * DAY_MS, 0), 1);
  approx(decayFactor(1000 * DAY_MS, NaN), 1);
});

test("decayFactor: composes — decaying in two steps equals one (idempotent trajectory)", () => {
  // Aging by 30d then 45d must equal aging by 75d in one shot (exp law); this is why
  // applying decay on both read and write paths can't double-count.
  approx(decayFactor(30 * DAY_MS, 75) * decayFactor(45 * DAY_MS, 75), decayFactor(75 * DAY_MS, 75), 1e-12);
});
