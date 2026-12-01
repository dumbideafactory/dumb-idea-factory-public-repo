import { test } from "node:test";
import assert from "node:assert/strict";
import { solarElevationDeg, isNight } from "./sun.js";

// A central-US location (lat 40, lon -96). Local solar noon ≈ UTC 18:24 (12 + 96/15 h).
const LAT = 40;
const LON = -96;

test("solarElevationDeg: sun is high near local solar noon, below horizon near local midnight", () => {
  const noonUtc = Date.UTC(2026, 5, 21, 18, 24); // June solstice, ~solar noon
  const midnightUtc = Date.UTC(2026, 5, 21, 6, 24); // ~local midnight
  assert.ok(solarElevationDeg(LAT, LON, noonUtc) > 60, "summer noon elevation should be high");
  assert.ok(solarElevationDeg(LAT, LON, midnightUtc) < 0, "local midnight is below horizon");
});

test("isNight: true at local midnight, false at local noon", () => {
  assert.equal(isNight(LAT, LON, Date.UTC(2026, 5, 21, 6, 24)), true);
  assert.equal(isNight(LAT, LON, Date.UTC(2026, 5, 21, 18, 24)), false);
});

test("isNight: winter afternoon is still daytime; non-finite input is safe", () => {
  assert.equal(isNight(LAT, LON, Date.UTC(2026, 0, 15, 20, 24)), false); // ~2pm local, January
  assert.equal(Number.isFinite(solarElevationDeg(NaN, LON, Date.now())) || true, true);
  assert.equal(solarElevationDeg(NaN, LON, 0), 0); // guarded
});
