import { test } from "node:test";
import assert from "node:assert/strict";
import { driverResult, type DriverResultInput } from "./liveResult.js";
import type { FeedLeg } from "./liveTypes.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 10, 26, 6, 30);

function leg(name: string, fromMi: number, toMi: number, sinceH: number): FeedLeg {
  return { name, fromMi, toMi, since: T0 + sinceH * HOUR };
}

function input(o: Partial<DriverResultInput> & Pick<DriverResultInput, "legs">): DriverResultInput {
  return { finish: T0 + 10 * HOUR, stopT0: [], stopT1: [], topT: [], topV: [], ...o };
}

test("drivers in order of first appearance, names matched case-blind, the first spelling kept", () => {
  const out = driverResult(input({
    legs: [leg("Joe", 0, 100, 0), leg("Scott", 100, 250, 2), leg(" joe ", 250, 300, 4), leg("", 300, 320, 5), leg("SCOTT", 320, 400, 6)],
  }));
  assert.deepEqual(out.map((d) => d.name), ["Joe", "Scott", "Driver"]);
});

test("moving time: the time at the wheel, each stretch to the next one's start and the last to the finish, less the stops in it", () => {
  const legs = [leg("Joe", 0, 400, 0), leg("Ann", 400, 700, 5)];
  // A 30-minute stop that the change of driver splits: 10 minutes Joe's, 20 Ann's.
  const stopT0 = [T0 + 5 * HOUR - 10 * MIN, T0 + 8 * HOUR];
  const stopT1 = [T0 + 5 * HOUR + 20 * MIN, T0 + 8 * HOUR + 15 * MIN];
  const [joe, ann] = driverResult(input({ legs, stopT0, stopT1, finish: T0 + 9 * HOUR }));
  assert.equal(joe.movingS, 5 * 3600 - 10 * 60);
  assert.equal(ann.movingS, 4 * 3600 - 20 * 60 - 15 * 60);
  assert.equal(joe.avgMph, Math.round((400 / ((5 * 3600 - 600) / 3600)) * 10) / 10);
  assert.equal(ann.avgMph, Math.round((300 / ((4 * 3600 - 2100) / 3600)) * 10) / 10);
  // A stop after the finish counts for nobody.
  const later = driverResult(input({ legs, finish: T0 + 9 * HOUR, stopT0: [T0 + 9 * HOUR + MIN], stopT1: [T0 + 10 * HOUR] }));
  assert.deepEqual(later.map((d) => d.movingS), [5 * 3600, 4 * 3600]);
});

test("two turns of one driver add up", () => {
  const out = driverResult(input({ legs: [leg("Joe", 0, 100, 0), leg("Ann", 100, 220, 1.5), leg("Joe", 220, 400, 3)], finish: T0 + 5 * HOUR }));
  assert.deepEqual(out.map((d) => [d.name, d.movingS]), [["Joe", 3.5 * 3600], ["Ann", 1.5 * 3600]]);
  assert.equal(out[0].avgMph, Math.round((280 / 3.5) * 10) / 10);
});

test("no average under five minutes or two miles", () => {
  const out = driverResult(input({
    legs: [leg("Joe", 0, 300, 0), leg("Ann", 300, 310, 4), leg("Bob", 310, 311.5, 4.5)],
    finish: T0 + 4.5 * HOUR + 4 * MIN,
  }));
  assert.deepEqual(out.map((d) => d.avgMph), [75, 20, null]);
  const short = driverResult(input({ legs: [leg("Joe", 0, 5, 0)], finish: T0 + 4 * MIN }));
  assert.equal(short[0].avgMph, null);
});

test("top speed: ranks only, the highest held speed first, equal ones (to 0.1 mph) sharing a rank", () => {
  const legs = [leg("Joe", 0, 300, 0), leg("Ann", 300, 600, 4), leg("Bob", 600, 900, 8), leg("Cy", 900, 950, 9.5)];
  const topT = [T0 + 1 * HOUR, T0 + 3 * HOUR, T0 + 5 * HOUR, T0 + 6 * HOUR, T0 + 8.5 * HOUR];
  const topV = [96.04, 101.2, 88.1, 101.23, 101.24];
  const out = driverResult(input({ legs, topT, topV }));
  // Joe 101.2, Ann 101.23 (101.2), Bob 101.24 (101.2): one rank; Cy has no reading.
  assert.deepEqual(out.map((d) => [d.name, d.topRank]), [["Joe", 1], ["Ann", 1], ["Bob", 1], ["Cy", null]]);

  const ranked = driverResult(input({ legs: legs.slice(0, 3), topT: [T0 + HOUR, T0 + 5 * HOUR, T0 + 9 * HOUR], topV: [90, 110, 100] }));
  assert.deepEqual(ranked.map((d) => d.topRank), [3, 1, 2]);
  // A reading at the very moment a stretch begins is that stretch's.
  const edge = driverResult(input({ legs: legs.slice(0, 2), topT: [T0 + 4 * HOUR], topV: [120] }));
  assert.deepEqual(edge.map((d) => d.topRank), [null, 1]);
  // Readings after the finish count for nobody.
  const after = driverResult(input({ legs: legs.slice(0, 1), finish: T0 + HOUR, topT: [T0 + 2 * HOUR], topV: [150] }));
  assert.equal(after[0].topRank, null);
});

test("what leaves: a name, moving seconds, an average and a rank, and never a top speed", () => {
  const out = driverResult(input({ legs: [leg("Joe", 0, 500, 0)], topT: [T0 + HOUR], topV: [123.4] }));
  assert.deepEqual(Object.keys(out[0]).sort(), ["avgMph", "movingS", "name", "topRank"]);
  assert.ok(!JSON.stringify(out).includes("123"), "the top speed itself is not in the result");
});

test("no legs: no drivers", () => {
  assert.deepEqual(driverResult(input({ legs: [] })), []);
});
