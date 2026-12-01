/**
 * Unit tests for the Waze rolling-rate patrol-heat model in heat.ts.
 *
 * heat.ts loads its on-disk store + reads its tuning env at import time, so we set
 * DATA_DIR (a throwaway temp dir) and the tuning knobs BEFORE the dynamic import, and
 * mock the Date clock so decay is deterministic. A short half-life (1 day) keeps the
 * per-day-rate math tractable: with H=1, perDay = effective · ln2 ≈ 0.693 · effective.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "heat-test-"));
process.env.HEAT_WAZE_HALFLIFE_DAYS = "1";
process.env.HEAT_WAZE_DEDUP_MIN = "30";
process.env.HEAT_RATE_RED_PER_DAY = "5";
process.env.HEAT_RATE_YELLOW_PER_DAY = "1";

const { recordPoliceIncidents, queryWazeHeat, wazeRiskAt } = await import("./heat.js");

// Freeze the clock at t=0 so decay only happens when we advance it explicitly.
mock.timers.enable({ apis: ["Date"] });

const BOX = { minLat: 40, minLon: -75, maxLat: 41, maxLon: -74 };
const DAY = 86_400_000;

// Distinct cells per concern so tests don't contaminate each other.
const A = { lat: 40.1, lon: -74.5 };
const B = { lat: 40.3, lon: -74.5 };

test("a fresh sighting gives the cell a positive rate", () => {
  recordPoliceIncidents([{ id: "a1", ...A }]);
  const cell = queryWazeHeat(BOX).cells.find(
    (c) => Math.abs(c.lat - 40.125) < 0.03
  );
  assert.ok(cell, "the cell at A should appear in the heat");
  assert.ok(cell!.rate > 0, "rate should be positive after a sighting");
});

test("the same report id within the cooldown does NOT increment", () => {
  const before = queryWazeHeat(BOX).cells.find((c) => Math.abs(c.lat - 40.125) < 0.03)!.rate;
  recordPoliceIncidents([{ id: "a1", ...A }]); // same id, same frozen instant → ignored
  const after = queryWazeHeat(BOX).cells.find((c) => Math.abs(c.lat - 40.125) < 0.03)!.rate;
  assert.equal(after, before, "deduped report must not change the rate");
});

test("enough distinct sightings push the cell to high risk", () => {
  for (let i = 0; i < 10; i++) recordPoliceIncidents([{ id: `b${i}`, ...B }]);
  // effective ≈ 10 → perDay ≈ 6.9/day, above the RED threshold (5/day).
  assert.equal(wazeRiskAt(B.lat, B.lon), "high");
});

test("a spot that goes quiet cools off and drops out of the heat", () => {
  assert.ok(queryWazeHeat(BOX).cells.length > 0, "cells present before the time jump");
  mock.timers.setTime(25 * DAY); // 25 half-lives → effective ≈ 0 for every cell
  const after = queryWazeHeat(BOX);
  assert.equal(after.cells.length, 0, "cooled-off cells disappear from the heat layer");
  assert.equal(wazeRiskAt(B.lat, B.lon), "none", "risk decays back to none");
});
