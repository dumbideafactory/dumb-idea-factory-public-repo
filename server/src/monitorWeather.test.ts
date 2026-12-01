/**
 * The forecast fix end to end, in process: three saved NYC→LA routes on disk, the real
 * monitor warm (warmWeatherForRoutes) and the real scorer (scoreAllSavedRoutes), with only
 * the network stubbed — a fake Visual Crossing behind global fetch that counts what it is
 * asked. Any other outbound request fails the test.
 *
 * WEATHER_FORECAST_PER_CALL is set to 30 here so that one warm call CANNOT cover the
 * routes: that is the situation in which the old code spent the whole budget on the
 * first-listed route. (The shipped default covers every cell in one call — see
 * weatherForecast.test.ts.)
 */
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  syntheticRoutes,
  routeCells,
  allCells,
  cellOf,
  ROUTE_IDS,
  ST_LOUIS,
} from "./testing/syntheticRoutes.js";

const DATA_DIR = mkdtempSync(join(tmpdir(), "cannonballtracker-weather-"));
// Only Visual Crossing is "configured"; every other provider stays off.
for (const k of [
  "RAPIDAPI_KEY", "AEROAPI_KEY", "APPLE_MAPS_KEY_ID", "APPLE_MAPS_TEAM_ID", "APPLE_MAPS_PRIVATE_KEY",
  "TOMTOM_KEY", "TOMTOM_TRAFFIC_KEY", "HERE_API_KEY", "WAZE_ENABLED", "WAZE_API_KEY", "GOOGLE_ROUTES_KEY",
  "ROUTE_MONITOR_ENABLED", "WEATHER_ENABLED", "ROUTE_SAMPLE_CELL_DEG", "ROUTE_DECAY_HALFLIFE_DAYS",
])
  delete process.env[k];
for (const k of Object.keys(process.env)) if (k.startsWith("WEATHER_FORECAST_")) delete process.env[k];
process.env.DATA_DIR = DATA_DIR;
process.env.VISUAL_CROSSING_KEY = "vc-test-key";
process.env.WEATHER_FORECAST_PER_CALL = "30";
process.env.WEATHER_BUILD_PER_CALL = "1"; // climatology is not under test; keep it to a trickle

// ── three synthetic cross-country routes, shaped like the saved ones ─────────
const routes = syntheticRoutes(); // stored (and warmed) in ROUTE_IDS order
const cellsOf = (id: string) => routeCells(routes.find((r) => r.id === id)!);
const ALL_CELLS = allCells(routes);
writeFileSync(join(DATA_DIR, "saved-routes.json"), JSON.stringify({ routes }));

// One cell only the Central route crosses (St. Louis), with a stats row as a server that
// has lived through a TomTom outage would hold it: 90 incident samples, 40 of which
// measured delay, 4000 s between them → a mean of 100 s (÷90 would say 44 s); and, because
// the looks without TomTom counted for half each toward the accident rate, 45 accident
// samples behind its 3 accident hits.
const STL = ST_LOUIS;
assert.ok(cellsOf("central").has(cellOf(STL)) && !cellsOf("northern").has(cellOf(STL)) && !cellsOf("southern").has(cellOf(STL)));
writeFileSync(
  join(DATA_DIR, "route-stats.json"),
  JSON.stringify({
    segs: [
      {
        key: cellOf(STL), lat: STL.lat, lon: STL.lon,
        airSamples: 0, airHits: 0, groundSamples: 0, groundHits: 0,
        incidentSamples: 90, accidentSamples: 45, accidentHits: 3, roadworksHits: 0,
        incidentDelaySum: 4000, incidentDelaySamples: 40,
        trafficSamples: 0, trafficHits: 0,
        firstSampled: Date.now() - 864e5, lastSampled: Date.now(), lastDecay: Date.now(),
      },
    ],
  })
);

// ── a fake Visual Crossing behind global fetch ───────────────────────────────
const DAY_MS = 86_400_000;
// `points` counts forecast requests per "lat,lon" exactly as sent: a cell is always asked
// for at the same point, so a point seen twice is a cell fetched twice.
const upstream = { forecast: 0, history: 0, points: new Map<string, number>() };
mock.method(globalThis, "fetch", async (input: unknown) => {
  const url = new URL(String(input));
  if (url.hostname !== "weather.visualcrossing.com")
    throw new Error(`unexpected outbound request to ${url.hostname}`);
  const [where, start, end] = url.pathname.split("/timeline/")[1].split("/");
  const isForecast = (url.searchParams.get("elements") ?? "").includes("source");
  if (isForecast) {
    upstream.forecast += 1;
    upstream.points.set(where, (upstream.points.get(where) ?? 0) + 1);
  } else upstream.history += 1;
  const days = [];
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += DAY_MS)
    days.push({
      datetime: new Date(t).toISOString().slice(0, 10),
      tempmin: 6, precip: 0, snow: 0, windspeed: 12, visibility: 16,
      ...(isForecast ? { source: "fcst" } : {}),
    });
  const tzoffset = Math.round(Number(where.split(",")[1]) / 15);
  return new Response(JSON.stringify({ queryCost: isForecast ? 1 : days.length, tzoffset, days }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
});
after(() => {
  mock.restoreAll();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

const monitor = await import("./monitor.js");

const HOUR_MS = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const DEPART = iso(Date.now() + 2 * DAY_MS);
/** Per-route forecast coverage, in STORED route order (the scorer returns them ranked). */
function coverage(departISO: string) {
  const scored = monitor.scoreAllSavedRoutes({ departISO });
  return ROUTE_IDS.map((id) => {
    const r = scored.find((x) => x.id === id);
    assert.ok(r, `route ${id} scored`);
    return { id, segCount: r.axes.weather.segCount, horizon: r.axes.weather.horizon, ...r.axes.weather.forecast };
  });
}

test("the fixture is shaped like the saved routes", () => {
  const sizes = ROUTE_IDS.map((id) => cellsOf(id).size);
  for (const n of sizes) assert.ok(n >= 95 && n <= 135, `route cells: ${sizes}`);
  // Routes share cells at both ends, as the real ones do.
  assert.ok(ALL_CELLS.size < sizes.reduce((a, b) => a + b, 0));
  assert.ok(ALL_CELLS.size > 2 * 30, "one 30-cell warm call cannot cover them");
});

test("cold: every route reads 'loading', with every segment-day pending", () => {
  const cov = coverage(DEPART);
  for (const c of cov) {
    assert.equal(c.status, "loading", c.id);
    assert.equal(c.segmentDays, c.segCount, c.id);
    assert.equal(c.pending, c.segmentDays, c.id);
    assert.deepEqual([c.withForecast, c.failed, c.beyondHorizon], [0, 0, 0], c.id);
    assert.equal(c.withoutForecast, c.segmentDays, c.id);
    assert.equal(c.horizon, false, c.id);
  }
  assert.equal(upstream.forecast, 0); // scoring never fetches
});

test("one warm call's budget is shared out across the routes, not spent on the first", async () => {
  await monitor.warmWeatherForRoutes(DEPART);
  assert.equal(upstream.forecast, 30); // the whole per-call budget, no more
  const cov = coverage(DEPART);
  const got = cov.map((c) => c.withForecast);
  // Each route is dealt 10 of the 30 (plus any shared cell a neighbour's turn fetched). In
  // route order the first route would hold all 30 and the last-listed route none.
  for (const c of cov) assert.ok(c.withForecast >= 10, `${c.id}: ${got}`);
  assert.ok(Math.max(...got) <= 20, `${got}`);
  for (const c of cov) {
    assert.equal(c.status, "loading", c.id);
    assert.equal(c.withForecast + c.pending, c.segmentDays, c.id);
    assert.equal(c.horizon, true, c.id); // the score already uses what has arrived
  }
});

test("it converges in as few calls as the budget allows: one request per cell, none repeated", async () => {
  const callsNeeded = Math.ceil(ALL_CELLS.size / 30);
  let calls = 1; // the warm call in the test above
  while (coverage(DEPART).some((c) => c.status !== "ready")) {
    assert.ok(calls < callsNeeded, `still loading after ${calls} calls (expected ${callsNeeded})`);
    await monitor.warmWeatherForRoutes(DEPART);
    calls += 1;
  }
  assert.equal(calls, callsNeeded);
  assert.equal(upstream.forecast, ALL_CELLS.size);
  assert.equal(upstream.points.size, ALL_CELLS.size);
  assert.ok([...upstream.points.values()].every((n) => n === 1), "a cell was fetched twice");
  for (const c of coverage(DEPART)) {
    assert.equal(c.withForecast, c.segmentDays, c.id);
    assert.equal(c.withoutForecast, 0, c.id);
    assert.ok(c.oldestAgeSec != null && c.oldestAgeSec < 60, c.id);
  }
});

test("a 48-departure sweep is then served without one more forecast request", async () => {
  const before = upstream.forecast;
  for (let h = 0; h < 48; h++) {
    const depart = iso(Date.now() + 6 * DAY_MS + h * HOUR_MS);
    await monitor.warmWeatherForRoutes(depart);
    for (const c of coverage(depart)) {
      assert.equal(c.status, "ready", `${c.id} @ +${h}h`);
      assert.equal(c.withForecast, c.segmentDays, `${c.id} @ +${h}h`);
    }
  }
  assert.equal(upstream.forecast, before);
});

test("a departure past the forecast window is 'beyond-horizon': nothing pending, nothing fetched", async () => {
  const before = upstream.forecast;
  const far = iso(Date.now() + 30 * DAY_MS);
  await monitor.warmWeatherForRoutes(far);
  for (const c of coverage(far)) {
    assert.equal(c.status, "beyond-horizon", c.id);
    assert.equal(c.beyondHorizon, c.segmentDays, c.id);
    assert.deepEqual([c.withForecast, c.pending, c.failed], [0, 0, 0], c.id);
    assert.equal(c.horizon, false, c.id);
  }
  assert.equal(upstream.forecast, before);
});

test("a trip that runs off the end of the window is 'ready' once the reachable part is in", () => {
  // Leaving 13.5 days out, the last day-and-a-bit of driving is past the 15-day window.
  const cov = coverage(iso(Date.now() + 13.5 * DAY_MS));
  for (const c of cov) {
    assert.equal(c.status, "ready", c.id);
    assert.ok(c.withForecast > 0 && c.beyondHorizon > 0, `${c.id}: ${JSON.stringify(c)}`);
    assert.equal(c.withForecast + c.beyondHorizon, c.segmentDays, c.id);
    assert.equal(c.pending, 0, c.id);
  }
});

test("eta.incidentDelaySec averages over the samples that measured delay", () => {
  const scored = monitor.scoreAllSavedRoutes({ departISO: DEPART });
  const delay = Object.fromEntries(scored.map((r) => [r.id, r.eta.incidentDelaySec]));
  // 4000 s over the 40 delay samples = 100 s; over all 90 incident samples it would be 44 s.
  assert.deepEqual(delay, { central: 100, northern: 0, southern: 0 });
});

test("the accident and construction axes divide by their own sample counts", () => {
  const central = monitor.scoreAllSavedRoutes({ departISO: DEPART }).find((r) => r.id === "central");
  assert.ok(central);
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6 * Math.max(1, b), `${a} ≈ ${b}`);
  // The seeded cell is the only one with incident data, so the route totals are its numbers.
  near(central.axes.accident.samples, 45); // not the 90 raw samples
  near(central.axes.accident.hits, 3);
  near(central.axes.accident.rate, 3 / 45);
  // No roadworks count in the row: it falls back to the raw one.
  near(central.axes.construction.samples, 90);
});
