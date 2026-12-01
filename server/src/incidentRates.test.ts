/**
 * The accident and roadworks rates must not sag while one of the two incident feeds is out.
 *
 * Both rates are "hits ÷ samples", where a hit is what TomTom and HERE report BETWEEN them.
 * A sample only one feed answered can still see a hit, but sees fewer — only the share of
 * the pair's hits that this feed itself reports — so counted as a full sample it understates
 * the rate. The fix: learn each feed's share from the samples both answered, and let a
 * one-feed sample count for that share of a sample.
 *
 * Covers the store (per-axis sample counts, the learned shares, what reaches disk), the
 * pure decision of how much a fetch counts (traffic.incidentSample), the scorer's inputs
 * (routeEta accessors), and — with a seeded random source — that the weighted rate really
 * does recover the two-feed rate where the unweighted one does not.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DATA_DIR = mkdtempSync(join(tmpdir(), "cannonballtracker-rates-"));
process.env.DATA_DIR = DATA_DIR;
delete process.env.ROUTE_DECAY_HALFLIFE_DAYS; // default 75-day half-life
delete process.env.ROUTE_SAMPLE_CELL_DEG; // default 0.5° cells
after(() => rmSync(DATA_DIR, { recursive: true, force: true }));

const DAY_MS = 864e5;
const NOW = Date.now();
const LEGACY = { key: "78:-190", lat: 39.25, lon: -94.75 }; // written before per-axis counts
const AGED = { key: "82:-193", lat: 41.25, lon: -96.25 }; // last aged one half-life ago
const FRESH = { key: "70:-204", lat: 35.25, lon: -101.75 }; // never sampled
const OUTAGE = { key: "60:-181", lat: 30.25, lon: -90.25 }; // for the estimator run
const row = (cell: typeof LEGACY, over: Record<string, unknown>) => ({
  key: cell.key, lat: cell.lat, lon: cell.lon,
  airSamples: 0, airHits: 0, groundSamples: 0, groundHits: 0,
  incidentSamples: 0, accidentHits: 0, roadworksHits: 0,
  trafficSamples: 0, trafficHits: 0,
  firstSampled: NOW - 120 * DAY_MS, lastSampled: NOW, lastDecay: NOW,
  ...over,
});
writeFileSync(
  join(DATA_DIR, "route-stats.json"),
  JSON.stringify({
    segs: [
      row(LEGACY, {
        incidentSamples: 40, accidentHits: 4, roadworksHits: 10,
        incidentSamplesB: [0, 0, 10, 20, 10, 0],
        accidentHitsB: [0, 0, 1, 2, 1, 0],
        roadworksHitsB: [0, 0, 2, 6, 2, 0],
      }),
      row(AGED, {
        incidentSamples: 40, accidentSamples: 20, roadworksSamples: 30, accidentHits: 4, roadworksHits: 6,
        lastDecay: NOW - 75 * DAY_MS,
      }),
    ],
    // What an earlier run learned about roadworks: of 30 two-feed hits TomTom reported all
    // 30 and HERE 15. Nothing yet about accidents.
    detection: { roadworks: { union: 30, tomtom: 30, here: 15 }, lastDecay: NOW },
  })
);

const stats = await import("./routeStats.js");
const traffic = await import("./providers/traffic.js");
const eta = await import("./routeEta.js");
type SegStat = NonNullable<ReturnType<typeof stats.getSegStat>>;

const approx = (a: number, b: number, rel = 1e-6) =>
  assert.ok(Math.abs(a - b) <= rel * Math.max(1, Math.abs(b)), `${a} ≈ ${b}`);
const seg = (cell: typeof LEGACY): SegStat => {
  const s = stats.getSegStat(cell.key);
  assert.ok(s, `segment ${cell.key} exists`);
  return s;
};
const record = (
  cell: typeof LEGACY,
  hit: { accident?: boolean; roadworks?: boolean },
  weight?: { accident: number; roadworks: number }
) => stats.recordIncidentSample(cell.lat, cell.lon, !!hit.accident, !!hit.roadworks, null, weight);

// ── the store: per-axis sample counts ───────────────────────────────────────

test("a row from before per-axis counts loads with both equal to its sample count", () => {
  const s = seg(LEGACY);
  approx(s.incidentSamples, 40);
  approx(s.accidentSamples ?? NaN, 40);
  approx(s.roadworksSamples ?? NaN, 40);
  // ...and the same for its time-of-day buckets, so a timed score is unchanged too.
  assert.equal(s.accidentSamplesB?.length, 6);
  [0, 0, 10, 20, 10, 0].forEach((v, b) => {
    approx(s.accidentSamplesB?.[b] ?? NaN, v);
    approx(s.roadworksSamplesB?.[b] ?? NaN, v);
  });
  approx(eta.accidentHitsOf(s) / eta.accidentSamplesOf(s), 4 / 40); // the rate it had before
  approx(eta.roadworksHitsOf(s) / eta.roadworksSamplesOf(s), 10 / 40);
});

test("a full sample counts 1 toward each rate", () => {
  record(FRESH, { accident: true });
  const s = seg(FRESH);
  approx(s.incidentSamples, 1);
  approx(s.accidentSamples ?? NaN, 1);
  approx(s.roadworksSamples ?? NaN, 1);
  approx(s.accidentHits, 1);
  approx(s.roadworksHits, 0);
});

test("a partial sample counts its weight, per rate; its hit and the raw count stay whole", () => {
  record(FRESH, { accident: true, roadworks: true }, { accident: 0.4, roadworks: 0.8 });
  const s = seg(FRESH);
  approx(s.incidentSamples, 2); // every sample is still one sample
  approx(s.accidentSamples ?? NaN, 1.4);
  approx(s.roadworksSamples ?? NaN, 1.8);
  approx(s.accidentHits, 2); // a hit is a hit
  approx(s.roadworksHits, 1);
  // The time-of-day bucket it fell in carries the same weights.
  const sum = (xs?: number[]) => (xs ?? []).reduce((a, b) => a + b, 0);
  approx(sum(s.incidentSamplesB), 2);
  approx(sum(s.accidentSamplesB), 1.4);
  approx(sum(s.roadworksSamplesB), 1.8);
});

test("a weight is kept within [0.25, 1]; an unusable one counts as a full sample", () => {
  const before = { ...seg(FRESH) };
  record(FRESH, {}, { accident: 0.01, roadworks: 7 });
  record(FRESH, {}, { accident: NaN, roadworks: -3 });
  const s = seg(FRESH);
  approx((s.accidentSamples ?? 0) - (before.accidentSamples ?? 0), 0.25 + 1);
  approx((s.roadworksSamples ?? 0) - (before.roadworksSamples ?? 0), 1 + 0.25);
});

test("recency decay ages the per-axis samples with their hits, so the rates hold", () => {
  const s = seg(AGED); // first touch since load: one half-life overdue
  approx(s.incidentSamples, 20);
  approx(s.accidentSamples ?? NaN, 10);
  approx(s.roadworksSamples ?? NaN, 15);
  approx(eta.accidentHitsOf(s) / eta.accidentSamplesOf(s), 4 / 20);
  approx(eta.roadworksHitsOf(s) / eta.roadworksSamplesOf(s), 6 / 30);
});

// ── the scorer's inputs ─────────────────────────────────────────────────────

test("the scorer divides by the per-axis count, and never sees more hits than samples", () => {
  const s = {
    incidentSamples: 10, accidentSamples: 2.5, roadworksSamples: 8,
    accidentHits: 4, roadworksHits: 3,
    incidentSamplesB: [10, 0, 0, 0, 0, 0],
    accidentSamplesB: [2.5, 0, 0, 0, 0, 0],
    roadworksSamplesB: [8, 0, 0, 0, 0, 0],
    accidentHitsB: [4, 0, 0, 0, 0, 0],
    roadworksHitsB: [3, 0, 0, 0, 0, 0],
  } as unknown as SegStat;
  assert.equal(eta.accidentSamplesOf(s), 2.5);
  assert.equal(eta.roadworksSamplesOf(s), 8);
  assert.equal(eta.roadworksHitsOf(s), 3);
  // Four down-weighted samples that all hit: 4 hits over 2.5 samples is capped at a rate of 1.
  assert.equal(eta.accidentHitsOf(s), 2.5);
  assert.equal(eta.accidentSamplesAt(s, 0), 2.5);
  assert.equal(eta.accidentHitsAt(s, 0), 2.5);
  assert.equal(eta.roadworksSamplesAt(s, 0), 8);
  assert.equal(eta.roadworksHitsAt(s, 0), 3);
  assert.equal(eta.accidentSamplesAt(s, 3), 0);
  // A row that predates the per-axis counts falls back to the shared one.
  const old = { incidentSamples: 10, accidentHits: 4, roadworksHits: 3, incidentSamplesB: [10, 0, 0, 0, 0, 0] } as unknown as SegStat;
  assert.equal(eta.accidentSamplesOf(old), 10);
  assert.equal(eta.roadworksSamplesOf(old), 10);
  assert.equal(eta.accidentSamplesAt(old, 0), 10);
  assert.equal(eta.roadworksSamplesAt(old, 0), 10);
});

// ── detection shares ────────────────────────────────────────────────────────

test("with no two-feed evidence a feed is taken to see everything the pair sees", () => {
  assert.equal(stats.detectionShare("accident", "tomtom"), 1);
  assert.equal(stats.detectionShare("accident", "here"), 1);
  assert.equal(stats.detectionSummary().accident.twoFeedHits, 0);
});

test("shares learned by an earlier run are read back from the stats file", () => {
  // 30 two-feed roadworks hits: TomTom reported 30, HERE 15. Prior strength 10.
  approx(stats.detectionShare("roadworks", "tomtom"), (30 + 10) / (30 + 10));
  approx(stats.detectionShare("roadworks", "here"), (15 + 10) / (30 + 10)); // 0.625
  approx(stats.detectionSummary().roadworks.twoFeedHits, 30);
});

test("two-feed hits teach each feed's share; a sample without a hit teaches nothing", () => {
  for (let i = 0; i < 20; i++) stats.recordFeedAgreement("accident", { tomtom: true, here: false });
  for (let i = 0; i < 20; i++) stats.recordFeedAgreement("accident", { tomtom: true, here: true });
  for (let i = 0; i < 500; i++) stats.recordFeedAgreement("accident", { tomtom: false, here: false });
  const d = stats.detectionSummary().accident;
  approx(d.twoFeedHits, 40);
  approx(d.tomtomShare, 1); // TomTom reported all 40
  approx(d.hereShare, (20 + 10) / (40 + 10)); // HERE half of them → 0.6 with the prior
  approx(stats.detectionSummary().roadworks.twoFeedHits, 30); // the other axis is untouched
});

test("a share never falls below the floor", () => {
  for (let i = 0; i < 2000; i++) stats.recordFeedAgreement("accident", { tomtom: true, here: false });
  assert.equal(stats.detectionShare("accident", "here"), 0.25);
  approx(stats.detectionShare("accident", "tomtom"), 1);
});

test("the per-axis counts and the learned shares reach the stats file", () => {
  stats.flushRouteStats();
  const file = JSON.parse(readFileSync(join(DATA_DIR, "route-stats.json"), "utf8"));
  approx(file.detection.accident.union, 2040);
  approx(file.detection.accident.here, 20);
  approx(file.detection.roadworks.here, 15);
  assert.equal(typeof file.detection.lastDecay, "number");
  const fresh = file.segs.find((s: any) => s.key === FRESH.key);
  approx(fresh.incidentSamples, 4);
  approx(fresh.accidentSamples, 1 + 0.4 + 0.25 + 1);
  approx(fresh.roadworksSamples, 1 + 0.8 + 1 + 0.25);
  assert.equal(fresh.accidentSamplesB.length, 6);
});

// ── how much one fetch counts ───────────────────────────────────────────────

const inc = (kind: "accident" | "roadworks", ...sources: ("tomtom" | "here")[]) => ({
  id: `${kind}-${sources.join("+")}`,
  kind,
  severity: "minor" as const,
  lat: 39.25,
  lon: -94.75,
  description: "",
  sources,
});
const share = (axis: "accident" | "roadworks", feed: "tomtom" | "here") =>
  ({ accident: { tomtom: 0.9, here: 0.5 }, roadworks: { tomtom: 0.7, here: 0.3 } })[axis][feed];
const both = { tomtom: true, here: true };

test("incidentSample: a look both feeds answered is a full sample, and says who saw what", () => {
  const s = traffic.incidentSample(
    { answered: both, expected: both },
    [inc("accident", "tomtom"), inc("roadworks", "tomtom", "here")],
    3600,
    share
  );
  assert.deepEqual(s?.weight, { accident: 1, roadworks: 1 });
  assert.deepEqual(s?.byFeed, {
    accident: { tomtom: true, here: false }, // only TomTom had the accident
    roadworks: { tomtom: true, here: true }, // both had the roadworks
  });
  const quiet = traffic.incidentSample({ answered: both, expected: both }, [], 3600, share);
  assert.deepEqual(quiet?.byFeed, {
    accident: { tomtom: false, here: false },
    roadworks: { tomtom: false, here: false },
  });
});

test("incidentSample: with a wanted feed missing, the look counts for the other feed's share", () => {
  const tomtomOut = traffic.incidentSample(
    { answered: { tomtom: false, here: true }, expected: both },
    [inc("accident", "here")],
    3600,
    share
  );
  assert.deepEqual(tomtomOut?.weight, { accident: 0.5, roadworks: 0.3 }); // HERE's shares
  assert.equal(tomtomOut?.accidentHit, true); // the hit itself is whole
  assert.equal(tomtomOut?.byFeed, null); // one feed cannot teach how the two compare
  const hereOut = traffic.incidentSample(
    { answered: { tomtom: true, here: false }, expected: both },
    [],
    3600,
    share
  );
  assert.deepEqual(hereOut?.weight, { accident: 0.9, roadworks: 0.7 }); // TomTom's shares
  assert.equal(hereOut?.byFeed, null);
});

test("incidentSample: a feed that is not configured is not missing", () => {
  // HERE is the only incident feed set up: its answer IS the complete look.
  const s = traffic.incidentSample(
    { answered: { tomtom: false, here: true }, expected: { tomtom: false, here: true } },
    [inc("roadworks", "here")],
    3600,
    share
  );
  assert.deepEqual(s?.weight, { accident: 1, roadworks: 1 });
  assert.equal(s?.byFeed, null);
});

test("incidentSample: without shares every sample is a full one", () => {
  const s = traffic.incidentSample({ answered: { tomtom: false, here: true }, expected: both }, [], 3600);
  assert.deepEqual(s?.weight, { accident: 1, roadworks: 1 });
});

// ── the point of it all ─────────────────────────────────────────────────────

/** Small seeded generator (mulberry32) so the run below is the same every time. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("with one feed out, the weighted rate still recovers what both feeds would have reported", () => {
  const rand = seeded(20261117);
  // A world where roadworks are present 20% of the time, and of the pair's hits TomTom
  // reports 80% and HERE 60% (40% both, 40% TomTom only, 20% HERE only).
  const P = 0.2;
  const draw = () => {
    if (rand() >= P) return { tomtom: false, here: false };
    const u = rand();
    return u < 0.4 ? { tomtom: true, here: true } : u < 0.8 ? { tomtom: true, here: false } : { tomtom: false, here: true };
  };
  // The run is long enough that chance is a small part of every figure checked below: one
  // standard deviation of the weighted rate is about 0.0025, against a tolerance of 0.01.
  // 1. Both feeds up for a while: the shares are learned from what each one reported.
  for (let i = 0; i < 200_000; i++) stats.recordFeedAgreement("roadworks", draw());
  const learned = stats.detectionSummary().roadworks;
  assert.ok(Math.abs(learned.tomtomShare - 0.8) < 0.01, `tomtomShare ${learned.tomtomShare}`);
  assert.ok(Math.abs(learned.hereShare - 0.6) < 0.01, `hereShare ${learned.hereShare}`);

  // 2. TomTom goes out. A cell is sampled 60,000 times with HERE alone.
  for (let i = 0; i < 60_000; i++) {
    const seen = draw().here; // HERE only shows its own hits
    const s = traffic.incidentSample(
      { answered: { tomtom: false, here: true }, expected: both },
      seen ? [inc("roadworks", "here")] : [],
      3600,
      stats.detectionShare
    );
    assert.ok(s);
    stats.recordIncidentSample(OUTAGE.lat, OUTAGE.lon, s.accidentHit, s.roadworksHit, s.delaySec, s.weight);
  }
  const out = seg(OUTAGE);
  const weighted = eta.roadworksHitsOf(out) / eta.roadworksSamplesOf(out);
  const unweighted = out.roadworksHits / out.incidentSamples; // every sample a full one: the old way
  assert.ok(Math.abs(weighted - P) < 0.01, `weighted rate ${weighted.toFixed(4)} should be ≈ ${P}`);
  assert.ok(Math.abs(unweighted - P * 0.6) < 0.01, `unweighted rate ${unweighted.toFixed(4)} ≈ ${P * 0.6}`);
  assert.ok(unweighted < 0.7 * weighted, "counting partial looks as full ones understates the rate");

  // 3. TomTom comes back: full looks mix in and the estimate stays where it was.
  for (let i = 0; i < 40_000; i++) {
    const d = draw();
    stats.recordIncidentSample(OUTAGE.lat, OUTAGE.lon, false, d.tomtom || d.here, 0);
  }
  const mixed = seg(OUTAGE);
  const rate = eta.roadworksHitsOf(mixed) / eta.roadworksSamplesOf(mixed);
  assert.ok(Math.abs(rate - P) < 0.01, `mixed rate ${rate.toFixed(4)} should be ≈ ${P}`);
});
