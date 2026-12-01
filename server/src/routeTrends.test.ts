import { test } from "node:test";
import assert from "node:assert/strict";
import { recordSnapshot, getTrend, dropTrend } from "./routeTrends.js";

let seq = 0;
const uid = () => `__test_trend_${seq++}`;

// Seed `days` cumulative daily snapshots for a route. `samples`/`hits` give the
// CUMULATIVE totals at day i (windowRate works off deltas of these).
function seed(
  id: string,
  days: number,
  samples: (i: number) => number,
  hits: (i: number) => number
) {
  for (let i = 0; i < days; i++) {
    recordSnapshot(id, {
      day: `2026-01-${String(i + 1).padStart(2, "0")}`,
      scoreIndex: 0,
      expectedEncounters: 0,
      confidence: 0,
      airSamples: samples(i),
      airHits: hits(i),
      groundSamples: 0,
      groundHits: 0,
    });
  }
}

const cumSamples = (i: number) => 100 * (i + 1); // constant 100/day

test("getTrend: flat constant rate with <15 days is 'flat' (was falsely 'up')", () => {
  const id = uid();
  seed(id, 8, cumSamples, (i) => 10 * (i + 1)); // constant rate 0.1
  assert.equal(getTrend(id).trend, "flat");
  dropTrend(id);
});

test("getTrend: a declining route with <15 days is not reported 'up'", () => {
  const id = uid();
  // high early daily hits, tapering — but with only 8 days the prior window
  // can't be computed, so the honest answer is 'flat', never 'up'.
  seed(id, 8, cumSamples, (i) => 10 + 20 * Math.min(i, 4) + 2 * Math.max(0, i - 4));
  assert.notEqual(getTrend(id).trend, "up");
  dropTrend(id);
});

test("getTrend: 15-day genuinely rising rate → 'up'", () => {
  const id = uid();
  // prior window (days 0..7) rate ≈ 0.02, recent window (days 7..14) rate ≈ 0.2
  const hits = (i: number) => 10 + 2 * Math.min(i, 7) + 20 * Math.max(0, i - 7);
  seed(id, 15, cumSamples, hits);
  assert.equal(getTrend(id).trend, "up");
  dropTrend(id);
});

test("getTrend: 15-day genuinely falling rate → 'down'", () => {
  const id = uid();
  // prior window rate ≈ 0.2, recent window rate ≈ 0.02
  const hits = (i: number) => 10 + 20 * Math.min(i, 7) + 2 * Math.max(0, i - 7);
  seed(id, 15, cumSamples, hits);
  assert.equal(getTrend(id).trend, "down");
  dropTrend(id);
});

test("getTrend: 15-day constant rate → 'flat'", () => {
  const id = uid();
  seed(id, 15, cumSamples, (i) => 10 * (i + 1)); // constant rate 0.1 throughout
  assert.equal(getTrend(id).trend, "flat");
  dropTrend(id);
});

test("getTrend: fewer than 3 snapshots → 'flat'", () => {
  const id = uid();
  seed(id, 2, cumSamples, (i) => 10 * (i + 1));
  assert.equal(getTrend(id).trend, "flat");
  dropTrend(id);
});
