/**
 * The incident-delay mean must only move when a feed that REPORTS delay answered.
 *
 * TomTom's incident API supplies the delay figures; HERE supplies none. Before this was
 * fixed, a sample taken while TomTom was down (HTTP 403, as when the key's credits run out)
 * still counted in the mean's denominator with zero delay, so the mean decayed toward 0
 * for as long as the outage lasted.
 *
 * Covers the three places the fix lives: the per-segment store (routeStats), the decision
 * about what one fetch may record (traffic.incidentSample), and the provider reporting
 * which feeds actually answered (traffic.fetchRoadIncidents, against a stubbed fetch).
 */
import { test, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The stores read DATA_DIR when first imported. Point it at a throwaway directory holding
// a stats file exactly as an OLDER server wrote it (no incidentDelaySamples), and only then
// import them — so this also never touches a developer's real server/.data.
const DATA_DIR = mkdtempSync(join(tmpdir(), "cannonballtracker-incident-"));
process.env.DATA_DIR = DATA_DIR;
process.env.TOMTOM_KEY = "tomtom-test-key";
process.env.HERE_API_KEY = "here-test-key";
process.env.TOMTOM_HOURLY_CAP = "3"; // small, so a test can run it dry
delete process.env.HERE_HOURLY_CAP;
delete process.env.ROUTE_DECAY_HALFLIFE_DAYS; // default 75-day half-life
delete process.env.ROUTE_SAMPLE_CELL_DEG; // default 0.5° cells
after(() => rmSync(DATA_DIR, { recursive: true, force: true }));

const DAY_MS = 864e5;
const NOW = Date.now();
// Three 0.5° cells along I-70 / I-80 / I-40. key = floor(lat/0.5):floor(lon/0.5).
const A = { key: "78:-190", lat: 39.25, lon: -94.75 }; // Kansas City
const B = { key: "82:-193", lat: 41.25, lon: -96.25 }; // Omaha
const C = { key: "70:-204", lat: 35.25, lon: -101.75 }; // Amarillo
const D = { key: "60:-181", lat: 30.25, lon: -90.25 }; // never sampled before
const legacyRow = (cell: typeof A, over: Record<string, number>) => ({
  key: cell.key,
  lat: cell.lat,
  lon: cell.lon,
  airSamples: 0,
  airHits: 0,
  groundSamples: 0,
  groundHits: 0,
  incidentSamples: 0,
  accidentHits: 0,
  roadworksHits: 0,
  trafficSamples: 0,
  trafficHits: 0,
  firstSampled: NOW - 120 * DAY_MS,
  lastSampled: NOW,
  lastDecay: NOW,
  ...over,
});
writeFileSync(
  join(DATA_DIR, "route-stats.json"),
  JSON.stringify({
    segs: [
      // 40 samples, 4000 s of delay between them → mean 100 s.
      legacyRow(A, { incidentSamples: 40, incidentDelaySum: 4000, accidentHits: 4 }),
      // A row from before delay was recorded at all.
      legacyRow(B, { incidentSamples: 10 }),
      // Last aged one half-life ago: every count is due to halve on first touch.
      legacyRow(C, { incidentSamples: 20, incidentDelaySum: 3000, lastDecay: NOW - 75 * DAY_MS }),
    ],
  })
);

const stats = await import("./routeStats.js");
const { expectedIncidentDelaySec } = await import("./routeRisk.js");
const traffic = await import("./providers/traffic.js");
type SegStat = NonNullable<ReturnType<typeof stats.getSegStat>>;

// Counts are aged by wall-clock decay on every read; over a test run that is a factor of
// ~1 - 1e-9, so compare to a relative tolerance instead of exactly.
const approx = (a: number, b: number, rel = 1e-6) =>
  assert.ok(Math.abs(a - b) <= rel * Math.max(1, Math.abs(b)), `${a} ≈ ${b}`);
const seg = (cell: typeof A): SegStat => {
  const s = stats.getSegStat(cell.key);
  assert.ok(s, `segment ${cell.key} exists`);
  return s;
};
const meanDelay = (s: SegStat) => (s.incidentDelaySum ?? 0) / (s.incidentDelaySamples ?? 0);
/** The route-level figure the recommendation reports (eta.incidentDelaySec), as monitor.ts
 *  computes it. */
const routeDelay = (keys: string[]) =>
  expectedIncidentDelaySec(
    keys,
    stats.getSegStat,
    (s) => s.incidentDelaySum ?? 0,
    (s) => s.incidentDelaySamples ?? 0
  );
const record = (cell: typeof A, delaySec?: number | null, accident = false, roadworks = false) =>
  stats.recordIncidentSample(cell.lat, cell.lon, accident, roadworks, delaySec);

// ── the store ───────────────────────────────────────────────────────────────

test("a stats file from before the fix loads with its mean delay unchanged", () => {
  const a = seg(A);
  approx(a.incidentSamples, 40);
  approx(a.incidentDelaySamples ?? NaN, 40); // seeded from incidentSamples
  approx(meanDelay(a), 100);
  const b = seg(B);
  approx(b.incidentDelaySamples ?? NaN, 10);
  assert.equal(b.incidentDelaySum, 0);
  approx(routeDelay([A.key, B.key]), 100); // 100 + 0, exactly what the old code reported
});

test("an outage of the delay feed leaves the mean delay where it was", () => {
  // 50 samples while TomTom is down: HERE answers, nothing can measure delay.
  for (let i = 0; i < 50; i++) record(A, null);
  const a = seg(A);
  approx(a.incidentSamples, 90); // the samples are real, and counted
  approx(a.incidentDelaySamples ?? NaN, 40); // ...but none of them measured delay
  approx(meanDelay(a), 100);
  approx(routeDelay([A.key]), 100);
  // What dividing by every sample — the old arithmetic — would report now: 44 s and falling.
  approx((a.incidentDelaySum ?? 0) / a.incidentSamples, 4000 / 90);
});

test("leaving the delay out altogether means the same as null", () => {
  stats.recordIncidentSample(A.lat, A.lon, false, false);
  const a = seg(A);
  approx(a.incidentSamples, 91);
  approx(meanDelay(a), 100);
});

test("the accident and roadworks rates still learn from a sample with no delay reading", () => {
  const before = { ...seg(A) };
  record(A, null, true, true);
  const a = seg(A);
  approx(a.incidentSamples, before.incidentSamples + 1);
  approx(a.accidentHits, before.accidentHits + 1);
  approx(a.roadworksHits, before.roadworksHits + 1);
  approx(a.incidentDelaySamples ?? NaN, 40);
  approx(meanDelay(a), 100);
});

test("a real zero from the delay feed does pull the mean down", () => {
  // TomTom is back and reports no delay ten times: that is a measurement.
  for (let i = 0; i < 10; i++) record(A, 0);
  const a = seg(A);
  approx(a.incidentDelaySamples ?? NaN, 50);
  approx(meanDelay(a), 4000 / 50); // 80 s
});

test("a measured delay moves the mean toward it", () => {
  for (let i = 0; i < 10; i++) record(A, 500);
  approx(meanDelay(seg(A)), (4000 + 5000) / 60); // 150 s
});

test("values that are not a measurement are ignored", () => {
  const before = { ...seg(A) };
  for (const junk of [NaN, -5, Infinity, -Infinity]) record(A, junk);
  const a = seg(A);
  approx(a.incidentSamples, before.incidentSamples + 4);
  approx(a.incidentDelaySamples ?? NaN, before.incidentDelaySamples ?? NaN);
  approx(a.incidentDelaySum ?? NaN, before.incidentDelaySum ?? NaN);
});

test("a segment only ever sampled without the delay feed contributes 0, never NaN", () => {
  for (let i = 0; i < 5; i++) record(D, null, i === 0);
  const d = seg(D);
  approx(d.incidentSamples, 5);
  assert.equal(d.incidentDelaySamples, 0);
  approx(d.accidentHits, 1);
  assert.equal(routeDelay([D.key]), 0);
  assert.ok(Number.isFinite(routeDelay([A.key, B.key, C.key, D.key])));
});

test("recency decay ages the delay sum and its count together, so the mean holds", () => {
  const c = seg(C); // first touch since load: one half-life overdue
  approx(c.incidentSamples, 10);
  approx(c.incidentDelaySum ?? NaN, 1500);
  approx(c.incidentDelaySamples ?? NaN, 10);
  approx(meanDelay(c), 150);
});

test("the summary shows the delay samples falling behind the incident samples", () => {
  const s = stats.routeStatsSummary();
  assert.ok(s.incidentSamples > 0 && s.incidentDelaySamples > 0);
  // A alone took 56 samples without a delay reading in the tests above.
  assert.ok(s.incidentSamples - s.incidentDelaySamples > 55, JSON.stringify(s));
});

// ── what one fetch may record ───────────────────────────────────────────────

const inc = (kind: "accident" | "roadworks" | "jam", delaySec?: number) => ({
  id: `x-${kind}-${delaySec}`,
  kind,
  severity: "minor" as const,
  lat: 39.25,
  lon: -94.75,
  description: "",
  sources: ["tomtom" as const],
  delaySec,
});

/** Both feeds configured; the arguments say which of them answered this fetch. */
const feeds = (tomtom: boolean, here: boolean) => ({
  answered: { tomtom, here },
  expected: { tomtom: true, here: true },
});
/** The hits and the delay of a sample. (How much it counts toward the rates when a feed is
 *  missing — its `weight` — is covered in incidentRates.test.ts.) */
const core = (s: ReturnType<typeof traffic.incidentSample>) =>
  s && { accidentHit: s.accidentHit, roadworksHit: s.roadworksHit, delaySec: s.delaySec };

test("incidentSample: nothing answered → nothing to record", () => {
  assert.equal(traffic.incidentSample(feeds(false, false), [], 3600), null);
  // Even if a stale list were passed along, an unanswered fetch observed nothing.
  assert.equal(traffic.incidentSample(feeds(false, false), [inc("accident", 60)], 3600), null);
});

test("incidentSample: HERE alone gives hits but no delay reading", () => {
  const s = traffic.incidentSample(feeds(false, true), [inc("accident"), inc("roadworks")], 3600);
  assert.deepEqual(core(s), { accidentHit: true, roadworksHit: true, delaySec: null });
  assert.deepEqual(core(traffic.incidentSample(feeds(false, true), [], 3600)), {
    accidentHit: false,
    roadworksHit: false,
    delaySec: null, // "HERE saw nothing" is still not a delay of zero
  });
});

test("incidentSample: when TomTom answered the delay is measured — including a real zero", () => {
  const both = feeds(true, true);
  assert.deepEqual(core(traffic.incidentSample(both, [], 3600)), {
    accidentHit: false,
    roadworksHit: false,
    delaySec: 0,
  });
  // Summed over the on-corridor incidents; an incident with no figure adds nothing.
  assert.equal(traffic.incidentSample(both, [inc("accident", 240), inc("jam", 90), inc("roadworks")], 3600)?.delaySec, 330);
  // Capped so one freak closure cannot dominate a segment's mean.
  assert.equal(traffic.incidentSample(feeds(true, false), [inc("jam", 9000)], 3600)?.delaySec, 3600);
});

// ── the provider says who answered ──────────────────────────────────────────

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const TOMTOM_403 = () =>
  json(
    { detailedError: { code: "InsufficientFunds", message: "You do not have enough credits to perform this action" } },
    403
  );
const tomtomAccident = (lat: number, lon: number, delay: number) =>
  json({
    incidents: [
      {
        type: "Feature",
        geometry: { type: "Point", coordinates: [lon, lat] },
        properties: { id: "tt1", iconCategory: 1, magnitudeOfDelay: 2, delay, events: [{ description: "Accident" }] },
      },
    ],
  });
const hereAccident = (lat: number, lon: number) =>
  json({
    results: [
      {
        incidentDetails: { id: "he1", type: "accident", criticality: "major", description: { value: "Accident on I-70" } },
        location: { shape: { links: [{ points: [{ lat, lng: lon }] }] } },
      },
    ],
  });

/** Stub fetch for one test: route by host, count the calls each feed received. */
function stubFeeds(
  t: TestContext,
  feeds: { tomtom: () => Response; here: () => Response }
): { tomtom: number; here: number } {
  const calls = { tomtom: 0, here: 0 };
  t.mock.method(globalThis, "fetch", async (input: unknown) => {
    const host = new URL(String(input)).hostname;
    if (host === "api.tomtom.com") {
      calls.tomtom += 1;
      return feeds.tomtom();
    }
    if (host === "data.traffic.hereapi.com") {
      calls.here += 1;
      return feeds.here();
    }
    throw new Error(`unexpected outbound request to ${host}`);
  });
  t.mock.method(console, "error", () => {}); // the provider logs each upstream failure
  return calls;
}
const box = (lat: number, lon: number) => ({
  minLat: lat - 0.3,
  maxLat: lat + 0.3,
  minLon: lon - 0.3,
  maxLon: lon + 0.3,
});

test("TomTom out of credits, HERE up: the fetch reports who answered and delay stays unmeasured", async (t) => {
  const calls = stubFeeds(t, { tomtom: TOMTOM_403, here: () => hereAccident(A.lat, A.lon) });
  const r = await traffic.fetchRoadIncidents(box(A.lat, A.lon));
  assert.deepEqual(calls, { tomtom: 1, here: 1 });
  assert.deepEqual(r.answered, { tomtom: false, here: true });
  assert.equal(r.incidents.length, 1); // HERE's accident still arrives...
  assert.equal(r.incidents[0].delaySec, undefined); // ...with no delay figure
  assert.deepEqual(r.expected, { tomtom: true, here: true }); // TomTom was wanted, and is missing
  assert.deepEqual(core(traffic.incidentSample(r, r.incidents, 3600)), {
    accidentHit: true,
    roadworksHit: false,
    delaySec: null,
  });
  const h = traffic.incidentFeedHealth();
  assert.deepEqual([h.tomtom.ok, h.tomtom.failed, h.tomtom.lastStatus], [0, 1, 403]);
  assert.match(h.tomtom.lastError ?? "", /^HTTP 403: .*InsufficientFunds/);
  assert.deepEqual([h.here.ok, h.here.failed, h.here.lastStatus], [1, 0, 200]);
});

test("both feeds up: TomTom's delay survives the merge with HERE's copy of the same incident", async (t) => {
  stubFeeds(t, {
    tomtom: () => tomtomAccident(B.lat, B.lon, 240),
    here: () => hereAccident(B.lat, B.lon),
  });
  const r = await traffic.fetchRoadIncidents(box(B.lat, B.lon));
  assert.deepEqual(r.answered, { tomtom: true, here: true });
  assert.equal(r.incidents.length, 1); // de-duplicated
  assert.deepEqual(r.incidents[0].sources, ["tomtom", "here"]);
  assert.equal(r.incidents[0].delaySec, 240);
  assert.equal(traffic.incidentSample(r, r.incidents, 3600)?.delaySec, 240);
  const h = traffic.incidentFeedHealth();
  assert.equal(h.tomtom.ok, 1);
  assert.equal(h.tomtom.lastStatus, 200);
  assert.ok((h.tomtom.lastOkAt ?? 0) >= (h.tomtom.lastFailAt ?? 0));
});

test("both feeds failing: nothing answered, nothing recorded, and the failure is not cached", async (t) => {
  const calls = stubFeeds(t, { tomtom: TOMTOM_403, here: () => new Response("upstream down", { status: 503 }) });
  const r = await traffic.fetchRoadIncidents(box(C.lat, C.lon)); // must not throw
  assert.deepEqual(r, {
    incidents: [],
    answered: { tomtom: false, here: false },
    expected: { tomtom: true, here: true },
  });
  assert.equal(traffic.incidentSample(r, r.incidents, 3600), null);
  await traffic.fetchRoadIncidents(box(C.lat, C.lon));
  assert.equal(calls.here, 2); // asked again rather than served the empty result for 90s
});

test("TomTom rate-capped: it was never asked, so it did not answer", async (t) => {
  // The three calls above used the whole TOMTOM_HOURLY_CAP=3.
  const calls = stubFeeds(t, {
    tomtom: () => tomtomAccident(D.lat, D.lon, 600),
    here: () => hereAccident(D.lat, D.lon),
  });
  const skippedBefore = traffic.incidentFeedHealth().tomtom.skipped;
  const r = await traffic.fetchRoadIncidents(box(D.lat, D.lon));
  assert.equal(calls.tomtom, 0);
  assert.deepEqual(r.answered, { tomtom: false, here: true });
  assert.equal(traffic.incidentSample(r, r.incidents, 3600)?.delaySec, null);
  assert.equal(traffic.incidentFeedHealth().tomtom.skipped, skippedBefore + 1);
});

test("a repeat fetch of the same cell inside 90s is served with the feeds that produced it", async (t) => {
  const calls = stubFeeds(t, { tomtom: TOMTOM_403, here: () => hereAccident(A.lat, A.lon) });
  const r = await traffic.fetchRoadIncidents(box(A.lat, A.lon)); // cached by the first test above
  assert.deepEqual(calls, { tomtom: 0, here: 0 });
  assert.deepEqual(r.answered, { tomtom: false, here: true }); // not "answered" by the cache
});
