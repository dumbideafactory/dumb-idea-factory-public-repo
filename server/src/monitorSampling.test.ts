/**
 * How the monitor walks the corridor cells.
 *
 * Each feed (ADS-B, Waze, road incidents, traffic flow) must reach every cell, evenly, on
 * its own schedule. They used to share ONE rotation that only a successful ADS-B fetch
 * advanced, which failed two ways this file pins down:
 *   - road incidents and traffic flow are sampled every 5th tick, so with a cell count that
 *     is a multiple of 5 they only ever reached every 5th cell;
 *   - while ADS-B was failing, or held back for the live app, the rotation did not move and
 *     every other feed sampled the same single cell over and over.
 *
 * The first half is pure (takeCell / feedsDue / everyNth). The second half drives the real
 * tick() against a stubbed fetch with a 10-cell route on disk — 10 being a multiple of 5.
 */
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DATA_DIR = mkdtempSync(join(tmpdir(), "cannonballtracker-sampling-"));
for (const k of [
  "RAPIDAPI_KEY", "RAPIDAPI_HOST", "AEROAPI_KEY", "APPLE_MAPS_KEY_ID", "APPLE_MAPS_TEAM_ID",
  "APPLE_MAPS_PRIVATE_KEY", "TOMTOM_TRAFFIC_KEY", "WAZE_ENABLED", "WAZE_API_KEY", "GOOGLE_ROUTES_KEY",
  "VISUAL_CROSSING_KEY", "ROUTE_MONITOR_ENABLED", "ROUTE_SAMPLE_CELL_DEG", "ROUTE_DECAY_HALFLIFE_DAYS",
  "ROUTE_WAZE_SAMPLE_EVERY", "ROUTE_GROUND_SAMPLE_EVERY", "ROUTE_TRAFFIC_SAMPLE_EVERY",
  "ROUTE_MONITOR_RESERVE_FRACTION",
])
  delete process.env[k];
process.env.DATA_DIR = DATA_DIR;
process.env.TOMTOM_KEY = "tomtom-test-key"; // incidents, and (no TOMTOM_TRAFFIC_KEY) flow
process.env.HERE_API_KEY = "here-test-key";
// Caps far above anything these tests use, so no quota reserve gates a feed by accident.
for (const k of ["ADSBX_HOURLY_CAP", "TOMTOM_HOURLY_CAP", "HERE_HOURLY_CAP", "TOMTOM_FLOW_CAP"])
  process.env[k] = "100000";

// A straight route across exactly ten 0.5° cells (lon -80 … -75 on one row).
const polyline = Array.from({ length: 100 }, (_, i) => ({ lat: 40.25, lon: -79.975 + i * 0.05 }));
writeFileSync(
  join(DATA_DIR, "saved-routes.json"),
  JSON.stringify({
    routes: [
      {
        id: "line10", name: "line10", waypoints: [polyline[0], polyline[99]], polyline,
        distanceMeters: 420_000, durationSeconds: 15_000, builtAt: Date.now(), events: [],
      },
    ],
  })
);

// Every upstream answers "nothing happening" unless a test changes TomTom's incident feed;
// anything unexpected fails the test.
const upstream = { adsb: 0, tomtomIncidents: 0, here: 0, flow: 0 };
const tomtomIncidentFeed = { mode: "quiet" as "quiet" | "accident" | "down" };
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
mock.method(globalThis, "fetch", async (input: unknown) => {
  const url = new URL(String(input));
  if (url.hostname === "adsbexchange-com1.p.rapidapi.com") {
    upstream.adsb += 1;
    return json({ ac: [] });
  }
  if (url.hostname === "api.tomtom.com" && url.pathname.includes("/incidentDetails")) {
    upstream.tomtomIncidents += 1;
    if (tomtomIncidentFeed.mode === "down")
      return new Response(JSON.stringify({ detailedError: { code: "InsufficientFunds" } }), { status: 403 });
    if (tomtomIncidentFeed.mode === "accident") {
      // One accident in the middle of the requested box — on the route line.
      const [minLon, minLat, maxLon, maxLat] = (url.searchParams.get("bbox") ?? "").split(",").map(Number);
      return json({
        incidents: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [(minLon + maxLon) / 2, (minLat + maxLat) / 2] },
            properties: { id: `acc-${minLon}`, iconCategory: 1, magnitudeOfDelay: 2, delay: 120, events: [{ description: "Accident" }] },
          },
        ],
      });
    }
    return json({ incidents: [] });
  }
  if (url.hostname === "api.tomtom.com" && url.pathname.includes("/flowSegmentData/")) {
    upstream.flow += 1;
    return json({ flowSegmentData: { currentSpeed: 100, freeFlowSpeed: 100 } });
  }
  if (url.hostname === "data.traffic.hereapi.com") {
    upstream.here += 1;
    return json({ results: [] });
  }
  throw new Error(`unexpected outbound request to ${url.hostname}${url.pathname}`);
});
mock.method(console, "error", () => {}); // the ADS-B failures below are deliberate
after(() => {
  mock.restoreAll();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

const monitor = await import("./monitor.js");
const stats = await import("./routeStats.js");
const { takeCell, feedsDue, everyNth } = monitor;
type Feed = Parameters<typeof takeCell>[1];

// ── pure: the rotation ──────────────────────────────────────────────────────

const cellsOf = (n: number) =>
  Array.from({ length: n }, (_, id) => ({ id, turn: { air: 0, waze: 0, incident: 0, flow: 0 } }));

test("takeCell: a feed walks every cell in order, then starts over", () => {
  const cells = cellsOf(7);
  let turn = 0;
  const order = Array.from({ length: 14 }, () => takeCell(cells, "incident", ++turn)!.id);
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 0, 1, 2, 3, 4, 5, 6]);
  assert.equal(takeCell([], "incident", ++turn), undefined);
});

test("takeCell: each feed keeps its own place", () => {
  const cells = cellsOf(4);
  let turn = 0;
  const take = (feed: Feed) => takeCell(cells, feed, ++turn)!.id;
  assert.deepEqual([take("air"), take("air"), take("air")], [0, 1, 2]);
  assert.equal(take("incident"), 0); // not 3: ADS-B's progress is not the incident feed's
  assert.equal(take("flow"), 0);
  assert.equal(take("air"), 3);
  assert.equal(take("incident"), 1);
});

test("takeCell: a cell new to the union is sampled first", () => {
  const cells = cellsOf(3);
  let turn = 0;
  takeCell(cells, "flow", ++turn);
  takeCell(cells, "flow", ++turn);
  cells.push({ id: 99, turn: { air: 0, waze: 0, incident: 0, flow: 0 } });
  assert.deepEqual(
    [1, 2, 3, 4].map(() => takeCell(cells, "flow", ++turn)!.id),
    [2, 99, 0, 1]
  );
});

// ── pure: the cadence ───────────────────────────────────────────────────────

test("feedsDue: with the default cycles the heavy fetches never share a tick", () => {
  const cadence = { waze: 5, incident: 5, flow: 5 };
  const ticks = Array.from({ length: 1000 }, (_, i) => i + 1);
  assert.deepEqual(ticks.filter((t) => feedsDue(t, cadence).waze).slice(0, 3), [5, 10, 15]);
  assert.deepEqual(ticks.filter((t) => feedsDue(t, cadence).incident).slice(0, 3), [2, 7, 12]);
  assert.deepEqual(ticks.filter((t) => feedsDue(t, cadence).flow).slice(0, 3), [4, 9, 14]);
  for (const t of ticks) {
    const d = feedsDue(t, cadence);
    assert.ok(Number(d.waze) + Number(d.incident) + Number(d.flow) <= 1, `tick ${t}`);
  }
  // The shipped defaults: Waze every tick, incidents and flow every 5th.
  const d = ticks.map((t) => feedsDue(t));
  assert.deepEqual(
    [d.filter((x) => x.waze).length, d.filter((x) => x.incident).length, d.filter((x) => x.flow).length],
    [1000, 200, 200]
  );
});

test("feedsDue: a cycle shorter than its phase still comes due", () => {
  const ticks = Array.from({ length: 30 }, (_, i) => i + 1);
  const count = (cadence: { waze: number; incident: number; flow: number }) => ({
    incident: ticks.filter((t) => feedsDue(t, cadence).incident).length,
    flow: ticks.filter((t) => feedsDue(t, cadence).flow).length,
  });
  // Flow's phase is 4. On a 3-tick cycle "tick % 3 === 4" is never true; it used to mean
  // that asking for flow MORE often turned it off.
  assert.deepEqual(count({ waze: 1, incident: 3, flow: 3 }), { incident: 10, flow: 10 });
  assert.deepEqual(count({ waze: 1, incident: 2, flow: 4 }), { incident: 15, flow: 7 });
  assert.deepEqual(count({ waze: 1, incident: 1, flow: 1 }), { incident: 30, flow: 30 });
});

test("everyNth: only a whole number of ticks ≥ 1 is accepted", () => {
  assert.equal(everyNth(undefined, 5), 5);
  assert.equal(everyNth("3", 5), 3);
  assert.equal(everyNth("2.9", 5), 2);
  assert.equal(everyNth("1", 5), 1);
  // Each of these used to switch the feed off: tick % 0 and tick % NaN equal nothing.
  for (const bad of ["0", "-4", "abc", "", "NaN", "0.4"]) assert.equal(everyNth(bad, 5), 5, bad);
});

// ── pure: rotation × cadence ────────────────────────────────────────────────

/** Run `ticks` ticks over `n` cells and count each cell's incident and flow samples. */
function simulate(n: number, ticks: number, adsbRuns: (tick: number) => boolean) {
  const cells = cellsOf(n);
  const incident = new Array<number>(n).fill(0);
  const flow = new Array<number>(n).fill(0);
  let turn = 0;
  for (let t = 1; t <= ticks; t++) {
    const due = feedsDue(t, { waze: 1, incident: 5, flow: 5 });
    if (adsbRuns(t)) takeCell(cells, "air", ++turn);
    if (due.incident) incident[takeCell(cells, "incident", ++turn)!.id] += 1;
    if (due.flow) flow[takeCell(cells, "flow", ++turn)!.id] += 1;
  }
  return { incident, flow };
}
const all = (xs: number[], v: number) => xs.every((x) => x === v);

test("every cell is sampled for incidents and flow even when the cell count is a multiple of 5", () => {
  for (const n of [320, 323, 325, 5, 1]) {
    const one = simulate(n, 5 * n, () => true);
    assert.ok(all(one.incident, 1) && all(one.flow, 1), `${n} cells, one pass`);
    const three = simulate(n, 15 * n, () => true);
    assert.ok(all(three.incident, 3) && all(three.flow, 3), `${n} cells, three passes`);
  }
});

test("incidents and flow keep rotating while ADS-B does not run at all", () => {
  const off = simulate(320, 5 * 320, () => false);
  assert.ok(all(off.incident, 1) && all(off.flow, 1));
  // ...or runs only now and then (held back for the live app most of the time).
  const patchy = simulate(323, 10 * 323, (t) => t % 7 === 0);
  assert.ok(all(patchy.incident, 2) && all(patchy.flow, 2));
});

// ── the real tick ───────────────────────────────────────────────────────────

const CELLS = stats.routeSegmentKeys(polyline);
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6; // counts carry a whisper of decay
const perCell = (field: "incidentSamples" | "trafficSamples" | "airSamples") =>
  CELLS.map((k) => stats.getSegStat(k)?.[field] ?? 0);
async function runTicks(n: number) {
  for (let i = 0; i < n; i++) await monitor.tick();
}

test("the route on disk is ten cells — a multiple of the 5-tick cycle", () => {
  assert.equal(CELLS.length, 10);
  assert.equal(monitor.monitorStatus().groundSampleEvery, 5);
  assert.equal(monitor.monitorStatus().trafficSampleEvery, 5);
});

test("tick: with ADS-B failing every time, incidents and flow still reach every cell evenly", async () => {
  // No RAPIDAPI_KEY: every ADS-B attempt throws. 100 ticks = 20 incident + 20 flow samples.
  await runTicks(100);
  assert.equal(upstream.adsb, 0);
  const incidents = perCell("incidentSamples");
  const flow = perCell("trafficSamples");
  assert.ok(incidents.every((x) => near(x, 2)), `incident samples per cell: ${incidents}`);
  assert.ok(flow.every((x) => near(x, 2)), `flow samples per cell: ${flow}`);
  assert.equal(monitor.monitorStatus().unionCells, 10);
  assert.equal(monitor.monitorStatus().tickCount, 100);
});

test("tick: with ADS-B running, a 10-cell union is still fully covered by the 5-tick feeds", async () => {
  process.env.RAPIDAPI_KEY = "rapidapi-test-key";
  try {
    await runTicks(100);
  } finally {
    delete process.env.RAPIDAPI_KEY;
  }
  assert.ok(upstream.adsb >= 10, `ADS-B upstream calls: ${upstream.adsb}`);
  const incidents = perCell("incidentSamples");
  const flow = perCell("trafficSamples");
  // 2 from the test above + 2 more each: no cell skipped, none favoured.
  assert.ok(incidents.every((x) => near(x, 4)), `incident samples per cell: ${incidents}`);
  assert.ok(flow.every((x) => near(x, 4)), `flow samples per cell: ${flow}`);
  // ADS-B walked every cell too (a repeat inside its 16 s cache is not a new sample).
  const air = perCell("airSamples");
  assert.ok(air.every((x) => near(x, 1)), `ADS-B samples per cell: ${air}`);
});

test("tick: rebuilding the union (a route was saved or deleted) does not restart the walk", async () => {
  // Half a pass: the first five cells get one more incident sample...
  await runTicks(25);
  monitor.invalidateUnion(); // ...then the union is rebuilt from the saved routes...
  await runTicks(25);
  // ...and the second half goes to the OTHER five cells, not to the first five again.
  const incidents = perCell("incidentSamples");
  assert.ok(incidents.every((x) => near(x, 5)), `incident samples per cell: ${incidents}`);
  const flow = perCell("trafficSamples");
  assert.ok(flow.every((x) => near(x, 5)), `flow samples per cell: ${flow}`);
});

test("tick: a look with TomTom missing counts toward the accident rate for HERE's share only", async (t) => {
  const cell = (k: string) => ({ ...stats.getSegStat(k)! });
  const before = CELLS.map(cell);
  // Step past the 90 s result cache the ticks above filled, then:
  // 1. both feeds answer, and in every cell TomTom reports an accident HERE does not have.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10 * 60_000 });
  tomtomIncidentFeed.mode = "accident";
  await runTicks(50); // 10 incident ticks: one full look per cell
  // Ten two-feed accident hits, none of them HERE's: its share is (0 + 10) ÷ (10 + 10).
  assert.ok(Math.abs(stats.detectionShare("accident", "here") - 0.5) < 1e-3);
  assert.ok(Math.abs(stats.detectionShare("accident", "tomtom") - 1) < 1e-3);
  assert.equal(stats.detectionShare("roadworks", "here"), 1); // no roadworks seen: nothing learned

  // 2. TomTom's incident API starts answering 403; HERE carries on (and sees nothing).
  t.mock.timers.setTime(Date.now() + 10 * 60_000);
  tomtomIncidentFeed.mode = "down";
  await runTicks(50); // one partial look per cell
  tomtomIncidentFeed.mode = "quiet";

  const after = CELLS.map(cell);
  const delta = (field: "incidentSamples" | "accidentSamples" | "roadworksSamples" | "accidentHits" | "incidentDelaySamples") =>
    after.map((a, i) => (a[field] ?? 0) - (before[i][field] ?? 0));
  const each = (xs: number[], v: number) => xs.every((x) => Math.abs(x - v) < 1e-3); // 20 min of decay ≈ 1e-4
  assert.ok(each(delta("incidentSamples"), 2), `raw samples: ${delta("incidentSamples")}`);
  // One full look (1) + one HERE-only look (0.5) toward the accident rate...
  assert.ok(each(delta("accidentSamples"), 1.5), `accident samples: ${delta("accidentSamples")}`);
  // ...but toward the roadworks rate the partial look is still a full one: no share learned.
  assert.ok(each(delta("roadworksSamples"), 2), `roadworks samples: ${delta("roadworksSamples")}`);
  assert.ok(each(delta("accidentHits"), 1), `accident hits: ${delta("accidentHits")}`);
  // And only the look TomTom answered carried a delay reading.
  assert.ok(each(delta("incidentDelaySamples"), 1), `delay samples: ${delta("incidentDelaySamples")}`);
});
