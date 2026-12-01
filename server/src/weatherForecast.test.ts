/**
 * The live-forecast cache + warmer, driven with a fake clock and a fake Visual Crossing so
 * every property is deterministic and nothing leaves the process.
 *
 * Sizes mirror three saved coast-to-coast routes: Central 113 cells, Northern 114, Southern 116
 * — 343 route-cells, 323 distinct (they share the first cells out of New York and the last
 * into Los Angeles).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createForecastStore,
  forecastConfigFromEnv,
  summarizeForecast,
  rollUpForecast,
  FORECAST_OFF,
  type ForecastConfig,
  type ForecastLookup,
  type ForecastSeg,
} from "./weatherForecast.js";
import type { VcForecastDay, VcForecastResult } from "./providers/visualcrossing.js";
import { weatherAdverseProb } from "./weatherScore.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// Tue 2026-11-17 22:00 UTC = 17:00 in New York, 14:00 in Los Angeles.
const T0 = Date.parse("2026-11-17T22:00:00Z");

// The shipped defaults, whatever the developer's shell happens to export.
for (const k of Object.keys(process.env))
  if (k.startsWith("WEATHER_FORECAST_")) delete process.env[k];
const DEFAULTS = forecastConfigFromEnv();

const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** What the fake upstream returns for one day. The 26th is a snow day everywhere, so a
 *  test can tell one day's value from another's. */
function fakeDay(date: string, source = "fcst"): VcForecastDay {
  const snowy = date.endsWith("-26");
  return {
    date,
    precipMm: snowy ? 4 : 0,
    snowCm: snowy ? 6 : 0,
    windKmh: 10,
    visKm: 16,
    tempMinC: snowy ? -3 : 5,
    source,
  };
}
const probOf = (d: VcForecastDay) =>
  weatherAdverseProb({
    precipMm: d.precipMm,
    snowCm: d.snowCm,
    freezing: d.tempMinC != null ? d.tempMinC <= 0 : null,
    windKmh: d.windKmh,
    visKm: d.visKm,
  });

interface Call {
  lat: number;
  lon: number;
  start: string;
  end: string;
}

/** The normal upstream answer: every requested day, the first labelled "comb" (today) and
 *  the rest "fcst", as the real API does; one record for the lot. `tzOffsetHours` is what
 *  the location's clock is from UTC — by default whatever its longitude suggests. */
function fullWindow(c: Call, tzOffsetHours: number | null = Math.round(c.lon / 15)): VcForecastResult {
  const days: VcForecastDay[] = [];
  for (let t = Date.parse(`${c.start}T00:00:00Z`); t <= Date.parse(`${c.end}T00:00:00Z`); t += DAY)
    days.push(fakeDay(ymd(t), days.length === 0 ? "comb" : "fcst"));
  return { ok: true, days, queryCost: 1, tzOffsetHours };
}

function world(over: Partial<ForecastConfig> = {}) {
  let now = T0;
  let configured = true;
  const calls: Call[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let respond: (c: Call) => VcForecastResult = (c) => fullWindow(c);
  const store = createForecastStore(
    { ...DEFAULTS, ...over },
    {
      configured: () => configured,
      now: () => now,
      fetchForecast: async (lat, lon, start, end) => {
        const c = { lat, lon, start, end };
        calls.push(c);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setImmediate(r)); // a real await, so overlap is observable
        inFlight -= 1;
        return respond(c);
      },
    }
  );
  return {
    store,
    calls,
    advance: (ms: number) => void (now += ms),
    setNow: (ms: number) => void (now = ms),
    respondWith: (f: (c: Call) => VcForecastResult) => void (respond = f),
    unconfigure: () => void (configured = false),
    maxInFlight: () => maxInFlight,
    /** Start a fresh high-water mark (to measure one batch on its own). */
    resetMaxInFlight: () => void (maxInFlight = 0),
  };
}

/** A route of `n` cells driven east→west over `hours`, departing at `departMs`. `lat` tags
 *  the route so an upstream call can be traced back to it. */
function route(
  id: string,
  n: number,
  departMs: number,
  opts: { lat?: number; hours?: number; share?: { head: number; tail: number } } = {}
): ForecastSeg[] {
  const { lat = 40, hours = 42, share } = opts;
  return Array.from({ length: n }, (_, i) => {
    const frac = n > 1 ? i / (n - 1) : 0;
    const shared = share && (i < share.head || i >= n - share.tail);
    return {
      key: shared ? `shared:${i < share!.head ? i : i - n}` : `${id}:${i}`,
      lat,
      lon: -74 + (-118.2 + 74) * frac,
      atMs: departMs + hours * HOUR * frac,
    };
  });
}

/** Today's three routes: 113/114/116 cells, sharing 5 at each end → 323 distinct. */
function savedRoutes(departMs: number): ForecastSeg[][] {
  const share = { head: 5, tail: 5 };
  return [
    route("central", 113, departMs, { lat: 39, hours: 42.4, share }),
    route("northern", 114, departMs, { lat: 41, hours: 41.7, share }),
    route("southern", 116, departMs, { lat: 35, hours: 44.7, share }),
  ];
}

const coverage = (w: ReturnType<typeof world>, segs: ForecastSeg[]) =>
  summarizeForecast(segs.map((s) => w.store.lookup(s.key, s.atMs)));
const states = (w: ReturnType<typeof world>, segs: ForecastSeg[]) =>
  segs.map((s) => w.store.lookup(s.key, s.atMs).state);

// ── sizing ──────────────────────────────────────────────────────────────────

test("defaults are sized for today's saved routes", () => {
  const groups = savedRoutes(T0 + 2 * DAY);
  const distinct = new Set(groups.flat().map((s) => s.key)).size;
  assert.equal(distinct, 323); // the size the defaults are made for
  assert.ok(DEFAULTS.perCall >= distinct, "one call can start a fetch for every cell");
  assert.ok(DEFAULTS.hourlyCap >= distinct, "a cold start fits inside one hour's cap");
  assert.ok(DEFAULTS.maxCells >= 3 * distinct, "the cache holds the routes several times over");
  assert.ok(DEFAULTS.refreshMs < DEFAULTS.maxAgeMs, "a cell is refreshed before it stops being served");
  assert.equal(DEFAULTS.horizonDays, 15);
  // Visual Crossing limits concurrency per account: with 4 of these and one probe in flight it
  // answered "429 Maximum concurrency exceeded"; 2 ran clean. Raising this means a rejected
  // request on every restart.
  assert.equal(DEFAULTS.concurrency, 2);
});

test("one departure is fully warm after a single call", async () => {
  const w = world();
  const groups = savedRoutes(T0 + 2 * DAY);
  // Cold: every segment-day is still to come.
  for (const g of groups) {
    const c = coverage(w, g);
    assert.equal(c.status, "loading");
    assert.equal(c.pending, g.length);
    assert.equal(c.withForecast, 0);
  }
  const r = await w.store.ensure(groups);
  assert.deepEqual(r, { wanted: 323, started: 323, fetched: 323, failed: 0, deferred: 0 });
  assert.equal(w.calls.length, 323); // one request per distinct cell, shared cells once
  for (const g of groups) {
    const c = coverage(w, g);
    assert.equal(c.status, "ready");
    assert.equal(c.withForecast, g.length);
    assert.equal(c.withoutForecast, 0);
  }
  assert.equal(w.store.status().sinceBoot.records, 323); // 1 record per cell
});

test("a smaller per-call budget still gets there within a few calls", async () => {
  const w = world({ perCall: 120 });
  const groups = savedRoutes(T0 + 2 * DAY);
  const started: number[] = [];
  for (let i = 0; i < 3; i++) started.push((await w.store.ensure(groups)).started);
  assert.deepEqual(started, [120, 120, 83]);
  for (const g of groups) assert.equal(coverage(w, g).status, "ready");
  assert.equal((await w.store.ensure(groups)).started, 0); // nothing left to do
});

// ── fairness ────────────────────────────────────────────────────────────────

test("the per-call budget is dealt out across routes, not spent in route order", async () => {
  const w = world({ perCall: 30 });
  const depart = T0 + 2 * DAY;
  const groups = [
    route("first", 100, depart, { lat: 39 }),
    route("second", 100, depart, { lat: 41 }),
    route("last", 100, depart, { lat: 35 }),
  ];
  await w.store.ensure(groups);
  // Route order would have given the first route all 30 and the last route none.
  assert.deepEqual(
    groups.map((g) => coverage(w, g).withForecast),
    [10, 10, 10]
  );
  // ...and the requests themselves alternate between the routes from the first one on.
  assert.deepEqual(
    w.calls.slice(0, 6).map((c) => c.lat),
    [39, 41, 35, 39, 41, 35]
  );
  // Each route is filled from its start, in travel order.
  assert.deepEqual(states(w, groups[2]).slice(0, 12), [
    ...Array(10).fill("ok"),
    "pending",
    "pending",
  ]);
});

test("a cell two routes share is fetched once and counts for both", async () => {
  const w = world({ perCall: 8 });
  const depart = T0 + 2 * DAY;
  const share = { head: 3, tail: 0 };
  const a = route("a", 10, depart, { lat: 39, share });
  const b = route("b", 10, depart, { lat: 41, share });
  await w.store.ensure([a, b]);
  assert.equal(w.calls.length, 8);
  assert.equal(new Set(w.calls.map((c) => `${c.lat},${c.lon.toFixed(4)}`)).size, 8);
  // 3 shared cells (a's turns) + the budget split over the rest: nobody is starved, and b's
  // turn is not wasted on a cell a already took.
  const [ca, cb] = [coverage(w, a), coverage(w, b)];
  assert.equal(ca.withForecast + cb.withForecast, 8 + 3); // shared cells counted for each
  assert.ok(Math.abs(ca.withForecast - cb.withForecast) <= 1, `${ca.withForecast} vs ${cb.withForecast}`);
});

test("cells with nothing to serve come before cells that are only due a refresh", async () => {
  const w = world({ perCall: 10 });
  const depart = T0 + 2 * DAY;
  const old = route("old", 10, depart, { lat: 39 });
  await w.store.ensure([old]);
  w.advance(DEFAULTS.refreshMs + MIN); // `old` is now stale but still served
  const fresh = route("new", 10, depart, { lat: 41 });
  const before = w.calls.length;
  await w.store.ensure([old, fresh]); // listed second, needed more
  assert.deepEqual(
    w.calls.slice(before).map((c) => c.lat),
    Array(10).fill(41)
  );
  assert.equal(coverage(w, fresh).status, "ready");
  assert.equal(coverage(w, old).status, "ready"); // still served while it waits its turn
});

// ── one fetch per cell serves every departure ───────────────────────────────

test("a 48-departure sweep costs no more than one departure, and evicts nothing", async () => {
  const w = world();
  await w.store.ensure(savedRoutes(T0 + 2 * DAY));
  assert.equal(w.calls.length, 323);
  // The audit's sweep shape: 48 hourly departures. All fall inside the 15-day window.
  let segmentDays = 0;
  const distinctDays = new Set<string>();
  for (let h = 0; h < 48; h++) {
    const groups = savedRoutes(T0 + 8 * DAY + h * HOUR);
    const r = await w.store.ensure(groups);
    assert.equal(r.started, 0, `departure ${h} needed no fetch`);
    for (const g of groups) {
      assert.equal(coverage(w, g).status, "ready", `departure ${h}`);
      for (const s of g) {
        segmentDays += 1;
        distinctDays.add(`${s.key}:${ymd(s.atMs)}`);
      }
    }
  }
  assert.equal(segmentDays, 48 * 343);
  assert.ok(distinctDays.size > 900, `${distinctDays.size} distinct segment-days served`);
  assert.equal(w.calls.length, 323); // ...from the same 323 requests
  const st = w.store.status();
  assert.equal(st.sinceBoot.evicted, 0);
  assert.equal(st.cells, 323);
});

test("each day of a cell's window carries its own forecast", async () => {
  const w = world();
  // One cell, passed on the 25th by one departure and on the 26th (snow) by another.
  const cell = (atMs: number): ForecastSeg => ({ key: "c", lat: 39, lon: -95, atMs });
  await w.store.ensure([[cell(Date.parse("2026-11-25T18:00:00Z"))]]);
  const dry = w.store.lookup("c", Date.parse("2026-11-25T18:00:00Z"));
  const snow = w.store.lookup("c", Date.parse("2026-11-26T18:00:00Z"));
  assert.equal(w.calls.length, 1);
  assert.ok(dry.state === "ok" && snow.state === "ok");
  assert.equal(dry.prob, probOf(fakeDay("2026-11-25")));
  assert.equal(snow.prob, probOf(fakeDay("2026-11-26")));
  assert.ok(snow.prob > 0.8 && dry.prob < 0.05);
});

test("the request is the cell's LOCAL today + 14 days — the window billed as one record", async () => {
  const w = world();
  // 03:00 UTC on the 18th is still the evening of the 17th across the US.
  w.setNow(Date.parse("2026-11-18T03:00:00Z"));
  const at = Date.parse("2026-11-19T12:00:00Z");
  await w.store.ensure([
    [
      { key: "nyc", lat: 40.76, lon: -74.0, atMs: at },
      { key: "la", lat: 34.05, lon: -118.24, atMs: at },
    ],
  ]);
  assert.deepEqual(w.calls, [
    { lat: 40.76, lon: -74.0, start: "2026-11-17", end: "2026-12-01" },
    { lat: 34.05, lon: -118.24, start: "2026-11-17", end: "2026-12-01" },
  ]);
});

test("a refresh asks for the same point, whichever route triggers it", async () => {
  const w = world();
  const at = T0 + 2 * DAY;
  await w.store.ensure([[{ key: "shared", lat: 39.1, lon: -94.6, atMs: at }]]);
  w.advance(DEFAULTS.refreshMs + MIN);
  // Another route crosses the same cell a few miles away.
  await w.store.ensure([[{ key: "shared", lat: 39.3, lon: -94.9, atMs: at }]]);
  assert.deepEqual(
    w.calls.map((c) => [c.lat, c.lon]),
    [
      [39.1, -94.6],
      [39.1, -94.6],
    ]
  );
});

// ── which day's row a pass-time reads ───────────────────────────────────────
// The fake's 26th is a snow day and every other day is dry, so the day a lookup landed on
// shows in its value.
const SNOW = probOf(fakeDay("2026-11-26"));
const DRY = probOf(fakeDay("2026-11-25"));
const probAt = (w: ReturnType<typeof world>, key: string, iso: string) => {
  const l = w.store.lookup(key, Date.parse(iso));
  assert.equal(l.state, "ok", `${key} @ ${iso}`);
  return (l as { prob: number }).prob;
};

test("an evening pass reads that evening's local day, not the next UTC day", async () => {
  const w = world();
  // Kansas City is 6 hours behind UTC: 03:00 UTC on the 26th is 9 pm on the 25th there.
  await w.store.ensure([[{ key: "kc", lat: 39.1, lon: -94.6, atMs: Date.parse("2026-11-26T03:00:00Z") }]]);
  assert.equal(probAt(w, "kc", "2026-11-26T03:00:00Z"), DRY); // 25th, 21:00 local
  assert.equal(probAt(w, "kc", "2026-11-26T05:59:00Z"), DRY); // 25th, 23:59 local
  assert.equal(probAt(w, "kc", "2026-11-26T06:00:00Z"), SNOW); // 26th, 00:00 local
  assert.equal(probAt(w, "kc", "2026-11-27T05:59:00Z"), SNOW); // 26th, 23:59 local
  assert.equal(probAt(w, "kc", "2026-11-27T06:00:00Z"), DRY); // 27th, 00:00 local
});

test("the local day comes from the offset the provider reports, not from the longitude", async () => {
  // Columbus sits at 83°W, which the longitude rule puts 6 hours behind UTC; it is on
  // Eastern time, 5 behind. 05:30 UTC on the 26th is 00:30 on the 26th there — snow day.
  const at = "2026-11-26T05:30:00Z";
  const columbus: ForecastSeg = { key: "cmh", lat: 39.96, lon: -83.0, atMs: Date.parse(at) };
  const exact = world();
  exact.respondWith((c) => fullWindow(c, -5));
  await exact.store.ensure([[columbus]]);
  assert.equal(probAt(exact, "cmh", at), SNOW);
  // A response without an offset falls back to the longitude rule: 23:30 on the 25th.
  const fallback = world();
  fallback.respondWith((c) => fullWindow(c, null));
  await fallback.store.ensure([[columbus]]);
  assert.equal(probAt(fallback, "cmh", at), DRY);
});

test("a refresh starts its window on the provider's local today", async () => {
  const w = world();
  w.respondWith((c) => fullWindow(c, -5)); // Columbus again: really 5 behind, 6 by longitude
  const seg: ForecastSeg = { key: "cmh", lat: 39.96, lon: -83.0, atMs: Date.parse("2026-11-20T12:00:00Z") };
  w.setNow(Date.parse("2026-11-18T02:00:00Z")); // 9 pm on the 17th either way
  await w.store.ensure([[seg]]);
  w.setNow(Date.parse("2026-11-18T05:01:00Z")); // 00:01 on the 18th there; 23:01 on the 17th by longitude
  await w.store.ensure([[seg]]);
  assert.deepEqual(
    w.calls.map((c) => [c.start, c.end]),
    [
      ["2026-11-17", "2026-12-01"],
      ["2026-11-18", "2026-12-02"], // the real local day → still one record
    ]
  );
});

test("a pass on the cell's local yesterday has no forecast row; earlier today does", async () => {
  const w = world();
  w.setNow(Date.parse("2026-11-18T10:00:00Z")); // 4 am on the 18th in Kansas City
  const kc = (iso: string): ForecastSeg => ({ key: "kc", lat: 39.1, lon: -94.6, atMs: Date.parse(iso) });
  await w.store.ensure([[kc("2026-11-18T12:00:00Z")]]);
  assert.equal(w.calls[0].start, "2026-11-18");
  assert.equal(w.store.lookup("kc", Date.parse("2026-11-18T07:00:00Z")).state, "ok"); // 1 am today
  // 10 pm on the 17th: three hours ago, but yesterday there — the window starts today.
  assert.equal(w.store.lookup("kc", Date.parse("2026-11-18T04:00:00Z")).state, "beyond");
});

// ── the edges of the window ─────────────────────────────────────────────────

test("a day the models do not reach reads 'beyond', not 'still loading'", async () => {
  const w = world();
  // Visual Crossing answers a date past its model window with a "stats" day.
  w.respondWith((c) => ({
    ok: true,
    queryCost: 2,
    tzOffsetHours: -6,
    days: [fakeDay(c.start, "comb"), fakeDay("2026-12-02", "stats")],
  }));
  const edge: ForecastSeg = { key: "c", lat: 39, lon: -95, atMs: Date.parse("2026-12-02T17:00:00Z") };
  assert.equal(w.store.withinHorizon(edge.atMs), true); // inside the nominal 15 days...
  assert.equal(w.store.lookup(edge.key, edge.atMs).state, "pending"); // ...so first it is asked for
  await w.store.ensure([[edge]]);
  assert.equal(w.store.lookup(edge.key, edge.atMs).state, "beyond"); // a stand-in is not a forecast
  assert.equal(coverage(w, [edge]).status, "beyond-horizon");
  assert.equal((await w.store.ensure([[edge]])).started, 0); // and it is not asked for again
  assert.equal(w.store.status().sinceBoot.records, 2); // what the upstream said it cost
});

test("past the horizon nothing is fetched or pending", async () => {
  const w = world();
  const far = route("far", 20, T0 + 30 * DAY);
  const r = await w.store.ensure([far]);
  assert.equal(r.wanted, 0);
  assert.equal(w.calls.length, 0);
  const c = coverage(w, far);
  assert.equal(c.status, "beyond-horizon");
  assert.equal(c.beyondHorizon, 20);
  assert.equal(c.pending, 0);
});

// ── staying warm ────────────────────────────────────────────────────────────

test("a cell is refreshed at the refresh age and served throughout", async () => {
  const w = world();
  const g = route("r", 40, T0 + 2 * DAY);
  await w.store.ensure([g]);
  w.advance(DEFAULTS.refreshMs - MIN);
  assert.equal((await w.store.ensure([g])).started, 0); // still fresh: no upstream call
  w.advance(2 * MIN); // now past the refresh age
  const c = coverage(w, g);
  assert.equal(c.status, "ready"); // no drop back to climatology at the refresh age
  assert.equal(c.oldestAgeSec, (DEFAULTS.refreshMs + MIN) / 1000);
  const r = await w.store.ensure([g]);
  assert.equal(r.fetched, 40);
  assert.equal(w.calls.length, 80);
  assert.equal(coverage(w, g).oldestAgeSec, 0);
});

test("a forecast nobody refreshed stops being served at the max age", async () => {
  const w = world();
  const g = route("r", 40, T0 + 2 * DAY);
  await w.store.ensure([g]);
  w.advance(DEFAULTS.maxAgeMs);
  assert.equal(coverage(w, g).status, "ready"); // exactly at the limit: still served
  w.advance(MIN);
  const c = coverage(w, g);
  assert.equal(c.status, "loading");
  assert.equal(c.pending, 40);
  assert.equal(w.store.status().cells, 0);
});

test("when a refresh fails the previous forecast keeps being served", async () => {
  const w = world();
  const g = route("r", 12, T0 + 2 * DAY);
  await w.store.ensure([g]);
  w.advance(DEFAULTS.refreshMs + MIN);
  w.respondWith(() => ({ ok: false, status: 503, note: "HTTP 503: upstream" }));
  await w.store.ensure([g]);
  const c = coverage(w, g);
  assert.equal(c.status, "ready");
  assert.equal(c.withForecast, 12);
});

// ── bounds on upstream traffic ──────────────────────────────────────────────

test("the hourly cap bounds upstream calls, and the rolling hour releases it", async () => {
  const w = world({ hourlyCap: 50 });
  const g = route("r", 120, T0 + 2 * DAY);
  const first = await w.store.ensure([g]);
  assert.deepEqual(first, { wanted: 120, started: 120, fetched: 50, failed: 0, deferred: 70 });
  assert.equal(w.calls.length, 50);
  assert.equal(w.store.status().hourlyRemaining, 0);
  // Held back is not failed: they stay "pending" and the route reads "loading".
  const c = coverage(w, g);
  assert.deepEqual([c.withForecast, c.pending, c.failed, c.status], [50, 70, 0, "loading"]);
  // Asking again inside the hour reaches the upstream not at all.
  await w.store.ensure([g]);
  await w.store.ensure([g]);
  assert.equal(w.calls.length, 50);
  w.advance(HOUR + MIN);
  assert.equal((await w.store.ensure([g])).fetched, 50);
  assert.equal(w.calls.length, 100);
});

test("never more than `concurrency` requests in flight; overlapping calls share the work", async () => {
  const w = world({ concurrency: 4 });
  const g = route("r", 100, T0 + 2 * DAY);
  // Three requests for the same departure arrive before the first has fetched anything.
  const results = await Promise.all([w.store.ensure([g]), w.store.ensure([g]), w.store.ensure([g])]);
  assert.deepEqual(
    results.map((r) => r.started),
    [100, 0, 0]
  );
  assert.equal(w.calls.length, 100); // each cell once, not three times
  assert.equal(w.maxInFlight(), 4);
  assert.equal(coverage(w, g).status, "ready");
});

test("overlapping calls for different departures still respect the concurrency limit", async () => {
  const w = world({ concurrency: 3 });
  const a = route("a", 30, T0 + 2 * DAY, { lat: 39 });
  const b = route("b", 30, T0 + 5 * DAY, { lat: 41 });
  await Promise.all([w.store.ensure([a]), w.store.ensure([b])]);
  assert.equal(w.calls.length, 60);
  assert.equal(w.maxInFlight(), 3);
});

test("a 429 halves the concurrency, down to one at a time, and it stays down", async () => {
  const w = world({ concurrency: 4 });
  const depart = T0 + 2 * DAY;
  const tooMany: VcForecastResult = {
    ok: false,
    status: 429,
    note: "HTTP 429: Maximum concurrent jobs has been exceeded",
  };
  // The provider rejects the first request of a 40-cell batch.
  const a = route("a", 40, depart, { lat: 39 });
  let inFlightUntilRejected = 0;
  w.respondWith((c) => {
    if (c.lon !== a[0].lon) return fullWindow(c);
    inFlightUntilRejected = w.maxInFlight();
    w.resetMaxInFlight(); // measure the rest of this same batch on its own
    return tooMany;
  });
  await w.store.ensure([a]);
  assert.equal(inFlightUntilRejected, 4); // the batch began at the configured level...
  // ...and the 39 requests still queued behind the rejection went out two at a time: the
  // lower limit takes hold at once, not on the next batch.
  assert.equal(w.maxInFlight(), 2);
  const st = w.store.status();
  assert.deepEqual([st.concurrency, st.concurrencyMax], [2, 4]);

  w.resetMaxInFlight();
  const b = route("b", 40, depart, { lat: 41 });
  w.respondWith((c) => (c.lon === b[0].lon ? tooMany : fullWindow(c)));
  await w.store.ensure([b]);
  assert.equal(w.maxInFlight(), 2);
  assert.equal(w.store.status().concurrency, 1);

  // At one at a time there is nothing left to halve; a further 429 is just a failure.
  w.resetMaxInFlight();
  const c3 = route("c", 40, depart, { lat: 35 });
  w.respondWith((c) => (c.lon === c3[0].lon ? tooMany : fullWindow(c)));
  const r = await w.store.ensure([c3]);
  assert.equal(w.maxInFlight(), 1);
  assert.equal(w.store.status().concurrency, 1);
  assert.deepEqual([r.fetched, r.failed], [39, 1]); // and everything else still gets through
  assert.equal(coverage(w, c3).withForecast, 39);
});

// ── failure handling ────────────────────────────────────────────────────────

test("a failed cell reads 'failed' and waits out its back-off before being retried", async () => {
  const w = world();
  const g = route("r", 10, T0 + 2 * DAY);
  const badLon = g[3].lon;
  w.respondWith((c) =>
    c.lon === badLon
      ? { ok: false, status: 429, note: "HTTP 429: Maximum concurrent jobs has been exceeded" }
      : fullWindow(c)
  );
  const r = await w.store.ensure([g]);
  assert.deepEqual([r.fetched, r.failed], [9, 1]);
  assert.equal(w.store.lookup(g[3].key, g[3].atMs).state, "failed");
  const c = coverage(w, g);
  assert.deepEqual([c.withForecast, c.failed, c.pending, c.status], [9, 1, 0, "unavailable"]);
  assert.match(w.store.status().sinceBoot.lastError ?? "", /429/);

  // Inside the back-off it is left alone, however often it is asked for.
  const before = w.calls.length;
  await w.store.ensure([g]);
  w.advance(DEFAULTS.retryMs - MIN);
  await w.store.ensure([g]);
  assert.equal(w.calls.length, before);

  // After it, one retry — and this time the upstream answers.
  w.advance(2 * MIN);
  assert.equal(w.store.lookup(g[3].key, g[3].atMs).state, "pending");
  w.respondWith((c) => fullWindow(c));
  await w.store.ensure([g]);
  assert.equal(w.calls.length, before + 1);
  assert.equal(w.store.lookup(g[3].key, g[3].atMs).state, "ok");
});

test("an empty 200 is a failure, not a forecast", async () => {
  const w = world();
  w.respondWith(() => ({ ok: true, queryCost: 1, tzOffsetHours: -6, days: [] }));
  const g = route("r", 3, T0 + 2 * DAY);
  const r = await w.store.ensure([g]);
  assert.equal(r.failed, 3);
  assert.equal(coverage(w, g).status, "unavailable");
});

test("after repeated failures fetching pauses instead of hammering the provider", async () => {
  const w = world({ concurrency: 1 });
  w.respondWith(() => ({ ok: false, status: 500, note: "HTTP 500" }));
  const g = route("r", 50, T0 + 2 * DAY);
  const r = await w.store.ensure([g]);
  // Six failures trip the breaker; the other 44 are never sent.
  assert.equal(w.calls.length, DEFAULTS.breakerFailures);
  assert.deepEqual([r.failed, r.deferred], [6, 44]);
  let st = w.store.status();
  assert.equal(st.paused, true);
  assert.equal(st.resumesInSec, DEFAULTS.breakerPauseMs / 1000);
  // While paused the whole route reads "unavailable" — not "loading", nothing is coming.
  const c = coverage(w, g);
  assert.deepEqual([c.failed, c.pending, c.status], [50, 0, "unavailable"]);
  for (let i = 0; i < 5; i++) await w.store.ensure([g]);
  assert.equal(w.calls.length, 6);

  // After the pause it probes again; once the provider answers, everything recovers.
  w.advance(DEFAULTS.breakerPauseMs + MIN);
  st = w.store.status();
  assert.equal(st.paused, false);
  w.respondWith((c) => fullWindow(c));
  const again = await w.store.ensure([g]);
  assert.equal(again.fetched, 50);
  const after = coverage(w, g);
  assert.deepEqual([after.withForecast, after.status], [50, "ready"]);
});

test("with the default concurrency a dead provider costs at most a handful of calls", async () => {
  const w = world();
  w.respondWith(() => ({ ok: false, status: null, note: "fetch threw: upstream request timed out" }));
  await w.store.ensure(savedRoutes(T0 + 2 * DAY));
  // The breaker opens on the 6th failure; requests already in flight at that moment finish.
  assert.ok(
    w.calls.length <= DEFAULTS.breakerFailures + DEFAULTS.concurrency - 1,
    `${w.calls.length} calls`
  );
});

test("a fetcher that throws is contained", async () => {
  const w = world();
  w.respondWith(() => {
    throw new Error("boom");
  });
  const g = route("r", 2, T0 + 2 * DAY);
  const r = await w.store.ensure([g]); // must not reject
  assert.equal(r.failed, 2);
  assert.match(w.store.status().sinceBoot.lastError ?? "", /boom/);
  assert.equal(w.store.status().inFlight, 0);
});

test("with no provider configured nothing is fetched", async () => {
  const w = world();
  w.unconfigure();
  const r = await w.store.ensure(savedRoutes(T0 + 2 * DAY));
  assert.deepEqual(r, { wanted: 0, started: 0, fetched: 0, failed: 0, deferred: 0 });
  assert.equal(w.calls.length, 0);
});

// ── capacity ────────────────────────────────────────────────────────────────

test("a full cache drops the least recently fetched cell, and says so", async () => {
  const w = world({ maxCells: 100 });
  const depart = T0 + 2 * DAY;
  const first = route("first", 100, depart);
  await w.store.ensure([first]);
  assert.equal(w.store.status().sinceBoot.evicted, 0);
  w.advance(MIN);
  await w.store.ensure([route("more", 10, depart)]);
  const st = w.store.status();
  assert.equal(st.cells, 100);
  assert.equal(st.sinceBoot.evicted, 10);
  assert.deepEqual(states(w, first).slice(0, 11), [...Array(10).fill("pending"), "ok"]);
});

test("a full cache gives up expired cells before live ones", async () => {
  const w = world({ maxCells: 100 });
  const depart = T0 + 2 * DAY;
  await w.store.ensure([route("old", 60, depart)]);
  w.advance(DEFAULTS.maxAgeMs + MIN); // too old to serve
  const live1 = route("live1", 60, depart);
  const live2 = route("live2", 40, depart);
  await w.store.ensure([live1, live2]);
  assert.equal(w.store.status().sinceBoot.evicted, 0); // nothing servable was dropped
  assert.equal(coverage(w, live1).status, "ready");
  assert.equal(coverage(w, live2).status, "ready");
});

// ── the coverage block ──────────────────────────────────────────────────────

const ok = (ageMs: number): ForecastLookup => ({ state: "ok", prob: 0.2, ageMs });
const P: ForecastLookup = { state: "pending" };
const F: ForecastLookup = { state: "failed" };
const B: ForecastLookup = { state: "beyond" };

test("summarizeForecast: counts add up and the status names the least-settled part", () => {
  const c = summarizeForecast([ok(1000), ok(9000), P, P, P, F, B, B]);
  assert.deepEqual(c, {
    status: "loading",
    segmentDays: 8,
    withForecast: 2,
    withoutForecast: 6,
    pending: 3,
    failed: 1,
    beyondHorizon: 2,
    oldestAgeSec: 9,
  });
  assert.equal(c.withForecast + c.withoutForecast, c.segmentDays);
  assert.equal(summarizeForecast([ok(0), F, B]).status, "unavailable");
  assert.equal(summarizeForecast([ok(0), B]).status, "ready"); // all that CAN have one, has one
  assert.equal(summarizeForecast([B, B]).status, "beyond-horizon");
  assert.equal(summarizeForecast([]).status, "beyond-horizon");
  assert.equal(summarizeForecast([B]).oldestAgeSec, null);
});

test("rollUpForecast: the least-settled route decides; off means no weather at all", () => {
  const ready = summarizeForecast([ok(0)]);
  const loading = summarizeForecast([ok(0), P, P]);
  const down = summarizeForecast([F]);
  const beyond = summarizeForecast([B]);
  assert.deepEqual(rollUpForecast([ready, loading, down], true), {
    status: "loading",
    pending: 2,
    failed: 1,
  });
  assert.equal(rollUpForecast([ready, down], true).status, "unavailable");
  assert.equal(rollUpForecast([ready, beyond], true).status, "ready");
  assert.equal(rollUpForecast([beyond, beyond], true).status, "beyond-horizon");
  assert.deepEqual(rollUpForecast([FORECAST_OFF, FORECAST_OFF], false), {
    status: "off",
    pending: 0,
    failed: 0,
  });
  assert.equal(FORECAST_OFF.status, "off");
  assert.equal(FORECAST_OFF.segmentDays, 0);
});
