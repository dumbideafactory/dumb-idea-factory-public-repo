import { test } from "node:test";
import assert from "node:assert/strict";
import { cannonballPriors, withinPlausibility } from "./cannonballPriors.js";

test("cannonballPriors: exposes the records' reference figures", () => {
  const p = cannonballPriors();
  assert.equal(p.routeMiles, 2816);
  // Average speed while moving: the median of the three records that give one (95, 105, 112).
  // A reference figure, not a pace the planner assumes.
  assert.equal(p.drivingMph, 105);
  assert.equal(p.overallMphMedian, 87.5);
  assert.deepEqual(p.overallMphRange, [79.8, 112.06]);
  assert.equal(p.fuelStopsMedian, 5);
  assert.ok(p.elapsedHoursRange[0] < p.elapsedHoursMedian);
  assert.ok(p.elapsedHoursMedian < p.elapsedHoursRange[1]);
});

test("withinPlausibility: bands a predicted total against the records' elapsed range", () => {
  const median = 33.53 * 3600;
  assert.equal(withinPlausibility(median), "ok");
  assert.equal(withinPlausibility(10 * 3600), "fast"); // 10h is implausibly fast
  assert.equal(withinPlausibility(60 * 3600), "slow"); // 60h is implausibly slow
  // Just inside the record (25.65h) with default 15% slack is still "ok".
  assert.equal(withinPlausibility(24 * 3600), "ok");
});
