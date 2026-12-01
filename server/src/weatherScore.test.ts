import { test } from "node:test";
import assert from "node:assert/strict";
import { weatherAdverseProb, reduceDays } from "./weatherScore.js";

const between01 = (x: number) => x >= 0 && x <= 1;

test("clear day → ~0 adverse risk", () => {
  const r = weatherAdverseProb({ precipMm: 0, snowCm: 0, windKmh: 5, visKm: 16 });
  assert.ok(r < 0.05);
  assert.ok(between01(r));
});

test("snow dominates and reads high", () => {
  const snowy = weatherAdverseProb({ snowCm: 8, precipMm: 6, freezing: true, windKmh: 10 });
  assert.ok(snowy > 0.8);
  // a dusting still registers meaningfully
  const dusting = weatherAdverseProb({ snowCm: 1 });
  assert.ok(dusting > 0.4 && dusting < snowy);
});

test("freezing + precip = ice risk even without measured snow", () => {
  const ice = weatherAdverseProb({ precipMm: 3, freezing: true, snowCm: 0 });
  const wet = weatherAdverseProb({ precipMm: 3, freezing: false, snowCm: 0 });
  assert.ok(ice > wet);
});

test("heavy rain > light rain; both bounded", () => {
  const heavy = weatherAdverseProb({ precipMm: 20 });
  const light = weatherAdverseProb({ precipMm: 1 });
  assert.ok(heavy > light);
  assert.ok(between01(heavy) && between01(light));
});

test("a second adverse factor pushes the score up but stays ≤ 1", () => {
  const snowOnly = weatherAdverseProb({ snowCm: 4 });
  const snowAndWind = weatherAdverseProb({ snowCm: 4, windKmh: 90 });
  assert.ok(snowAndWind >= snowOnly);
  assert.ok(snowAndWind <= 1);
});

test("low visibility (fog) adds risk under 5 km only", () => {
  assert.ok(weatherAdverseProb({ visKm: 0.5 }) > weatherAdverseProb({ visKm: 4 }));
  assert.equal(weatherAdverseProb({ visKm: 10 }), weatherAdverseProb({ visKm: 16 }));
});

test("nulls/undefined are treated as benign", () => {
  const r = weatherAdverseProb({ precipMm: null, snowCm: null, windKmh: null, visKm: null });
  assert.equal(r, 0);
});

test("reduceDays: averages adverse + fractions over the window", () => {
  const days = [
    { precipMm: 0, snowCm: 0, windKmh: 5, visKm: 16, freezing: false },
    { precipMm: 10, snowCm: 5, windKmh: 20, visKm: 2, freezing: true },
  ];
  const r = reduceDays(days);
  assert.equal(r.days, 2);
  assert.equal(r.pSnow, 0.5); // one of two days had snow
  assert.equal(r.pPrecip, 0.5);
  assert.equal(r.lowVisFrac, 0.5);
  assert.ok(r.adverseProb > 0 && r.adverseProb < 1);
  assert.ok(Math.abs(r.meanWindKmh - 12.5) < 1e-9);
});

test("reduceDays: empty → zeros (no NaN)", () => {
  const r = reduceDays([]);
  for (const v of [r.adverseProb, r.pPrecip, r.pSnow, r.meanWindKmh, r.lowVisFrac])
    assert.ok(Number.isFinite(v));
  assert.equal(r.days, 0);
});
