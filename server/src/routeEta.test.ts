import { test } from "node:test";
import assert from "node:assert/strict";
import { arrivalBuckets } from "./routeEta.js";
import { localBucket } from "./routeStats.js";

// All times explicit UTC ('Z'); local time is approximated by round(lon/15) hours.
// lon -75 → offset -5h. 4h buckets: bucket = floor(localHour / 4).

test("localBucket: longitude-approx local time, with wraparound", () => {
  // UTC 17:00 at lon -75 → local 12:00 → bucket 3
  assert.equal(localBucket(-75, Date.parse("2026-01-01T17:00:00Z")), 3);
  // UTC 02:00 at lon -75 → local 21:00 (wrap) → bucket 5
  assert.equal(localBucket(-75, Date.parse("2026-01-01T02:00:00Z")), 5);
  // west coast lon -120 → offset -8; UTC 08:00 → local 00:00 → bucket 0
  assert.equal(localBucket(-120, Date.parse("2026-01-01T08:00:00Z")), 0);
});

test("arrivalBuckets: a later segment lands in a later local bucket", () => {
  // Two points at the same longitude (constant offset), 4° lat apart (~240 nm).
  const poly = [
    { lat: 40, lon: -75 },
    { lat: 44, lon: -75 },
  ];
  // Depart UTC 12:00 (local 07:00 → bucket 1); a 6h drive → arrive local 13:00 → bucket 3.
  const out = arrivalBuckets(poly, "2026-01-01T12:00:00Z", 240 * 1852, 6 * 3600);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((s) => s.bucket), [1, 3]);
});

test("arrivalBuckets: pro-rated duration == distance ÷ avg speed when consistent", () => {
  const poly = [
    { lat: 40, lon: -75 },
    { lat: 44, lon: -75 },
  ];
  const distanceMeters = 240 * 1852;
  const avg = 24.6;
  const withDuration = arrivalBuckets(
    poly,
    "2026-01-01T12:00:00Z",
    distanceMeters,
    distanceMeters / avg
  );
  const withSpeed = arrivalBuckets(
    poly,
    "2026-01-01T12:00:00Z",
    distanceMeters,
    undefined,
    avg
  );
  assert.deepEqual(
    withDuration.map((s) => s.bucket),
    withSpeed.map((s) => s.bucket)
  );
});

test("arrivalBuckets: dedups to one entry per 0.5° segment (first arrival wins)", () => {
  // Two points inside the same 0.5° cell → one TimedSeg.
  const poly = [
    { lat: 40.1, lon: -75 },
    { lat: 40.2, lon: -75 },
  ];
  const out = arrivalBuckets(poly, "2026-01-01T12:00:00Z", 10 * 1852, 600);
  assert.equal(out.length, 1);
});

test("arrivalBuckets: invalid input → []", () => {
  assert.deepEqual(arrivalBuckets([], "2026-01-01T12:00:00Z"), []);
  assert.deepEqual(arrivalBuckets([{ lat: 40, lon: -75 }], "not-a-date"), []);
});

test("arrivalBuckets: exposes per-segment pass-time + coords (for the weather axis)", () => {
  const poly = [
    { lat: 40, lon: -75 },
    { lat: 44, lon: -75 },
  ];
  const depart = Date.parse("2026-01-01T12:00:00Z");
  const out = arrivalBuckets(poly, "2026-01-01T12:00:00Z", 240 * 1852, 6 * 3600);
  assert.equal(out.length, 2);
  // first segment is passed at departure; the later one strictly after.
  assert.equal(out[0].atMs, depart);
  assert.ok((out[1].atMs ?? 0) > (out[0].atMs ?? 0));
  assert.equal(out[0].lat, 40);
  assert.equal(out[0].lon, -75);
});
