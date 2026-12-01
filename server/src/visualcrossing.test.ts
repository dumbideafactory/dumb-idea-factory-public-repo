/**
 * The Visual Crossing provider's two request paths, against a stubbed global fetch (no
 * network): the history path (cached, hourly-guarded — unchanged behavior, pinned here
 * because fetchVcForecast now shares its URL + parsing helpers) and the forecast path
 * (deliberately neither).
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  fetchVcDays,
  fetchVcForecast,
  vcRemaining,
} from "./providers/visualcrossing.js";

const KEY = "0123456789abcdef0123456789abcdef"; // 32 chars, like a real key
process.env.VISUAL_CROSSING_KEY = KEY;

/** Stub fetch for one test; returns the URLs it was called with. Also silences the
 *  provider's console.error, which the failure cases below trigger on purpose. */
function stubFetch(t: TestContext, reply: (url: URL) => Response | Promise<Response>): URL[] {
  t.mock.method(console, "error", () => {});
  const urls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown) => {
    const url = new URL(String(input));
    urls.push(url);
    return reply(url);
  });
  return urls;
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const FORECAST_BODY = {
  queryCost: 1,
  timezone: "America/Chicago",
  tzoffset: -6,
  days: [
    { datetime: "2026-11-17", tempmin: 4.1, precip: 0, snow: 0, windspeed: 22.3, visibility: 15, source: "comb" },
    { datetime: "2026-11-18", tempmin: -2, precip: 3.5, snow: 2.1, windspeed: 40, visibility: 6.2, source: "fcst" },
    { datetime: "2026-12-02", tempmin: 1, precip: 1, snow: 0, windspeed: 18, visibility: 14, source: "stats" },
  ],
};

test("fetchVcForecast: one ranged request per call, days parsed with their source and cost", async (t) => {
  const urls = stubFetch(t, () => json(FORECAST_BODY));
  const r = await fetchVcForecast(39.0997, -94.5786, "2026-11-17", "2026-12-01");
  assert.equal(urls.length, 1);
  const u = urls[0];
  assert.equal(u.hostname, "weather.visualcrossing.com");
  assert.ok(u.pathname.endsWith("/timeline/39.0997,-94.5786/2026-11-17/2026-12-01"), u.pathname);
  assert.equal(u.searchParams.get("include"), "days"); // daily rows only — never hourly
  assert.equal(u.searchParams.get("unitGroup"), "metric");
  assert.equal(u.searchParams.get("key"), KEY);
  assert.deepEqual(u.searchParams.get("elements")?.split(","), [
    "datetime", "precip", "snow", "windspeed", "visibility", "tempmin", "source",
  ]);
  assert.ok(r.ok);
  assert.equal(r.queryCost, 1);
  assert.equal(r.tzOffsetHours, -6);
  assert.deepEqual(r.days, [
    { date: "2026-11-17", precipMm: 0, snowCm: 0, windKmh: 22.3, visKm: 15, tempMinC: 4.1, source: "comb" },
    { date: "2026-11-18", precipMm: 3.5, snowCm: 2.1, windKmh: 40, visKm: 6.2, tempMinC: -2, source: "fcst" },
    { date: "2026-12-02", precipMm: 1, snowCm: 0, windKmh: 18, visKm: 14, tempMinC: 1, source: "stats" },
  ]);
});

test("fetchVcForecast: a missing or impossible UTC offset is reported as none", async (t) => {
  let tzoffset: unknown = undefined;
  stubFetch(t, () => json({ ...FORECAST_BODY, tzoffset }));
  const offsetOf = async () => {
    const r = await fetchVcForecast(39.1, -94.6, "2026-11-17", "2026-12-01");
    assert.ok(r.ok);
    return r.tzOffsetHours;
  };
  assert.equal(await offsetOf(), null);
  tzoffset = 99;
  assert.equal(await offsetOf(), null);
  tzoffset = "x";
  assert.equal(await offsetOf(), null);
  tzoffset = 5.5; // half-hour zones are real
  assert.equal(await offsetOf(), 5.5);
  tzoffset = 0;
  assert.equal(await offsetOf(), 0);
});

test("fetchVcForecast: never served from a cache, and not counted against the history guard", async (t) => {
  const urls = stubFetch(t, () => json(FORECAST_BODY));
  const before = vcRemaining();
  await fetchVcForecast(39.1, -94.6, "2026-11-17", "2026-12-01");
  await fetchVcForecast(39.1, -94.6, "2026-11-17", "2026-12-01");
  assert.equal(urls.length, 2); // an identical request goes upstream again: the caller owns freshness
  assert.equal(vcRemaining(), before);
});

test("fetchVcForecast: an upstream error is reported with its status, without the key", async (t) => {
  stubFetch(t, (url) =>
    new Response(`Maximum concurrent jobs has been exceeded for key=${url.searchParams.get("key")}`, { status: 429 })
  );
  const r = await fetchVcForecast(39.1, -94.6, "2026-11-17", "2026-12-01");
  assert.ok(!r.ok);
  assert.equal(r.status, 429);
  assert.match(r.note, /^HTTP 429: Maximum concurrent jobs/);
  assert.ok(!r.note.includes(KEY), "the key must not appear in the note");
});

test("fetchVcForecast: a thrown fetch and a missing key both come back as plain failures", async (t) => {
  const urls = stubFetch(t, () => {
    throw new Error("socket hang up");
  });
  const threw = await fetchVcForecast(39.1, -94.6, "2026-11-17", "2026-12-01");
  assert.deepEqual(threw, { ok: false, status: null, note: "fetch threw: socket hang up" });

  delete process.env.VISUAL_CROSSING_KEY;
  try {
    const none = await fetchVcForecast(39.1, -94.6, "2026-11-17", "2026-12-01");
    assert.deepEqual(none, { ok: false, status: null, note: "no VISUAL_CROSSING_KEY" });
    assert.equal(urls.length, 1); // unconfigured → no request at all
  } finally {
    process.env.VISUAL_CROSSING_KEY = KEY;
  }
});

test("fetchVcDays (history): same request shape as before, cached, and guarded", async (t) => {
  const urls = stubFetch(t, () =>
    json({ queryCost: 2, days: [
      { datetime: "2025-11-01", tempmin: 3, precip: 0.4, snow: 0, windspeed: 12, visibility: 16 },
      { datetime: "2025-11-02", tempmin: "1.5", precip: null, snow: 0, windspeed: 9 },
    ] })
  );
  const before = vcRemaining();
  const first = await fetchVcDays(41.2, -96.1, "2025-11-01", "2025-11-02");
  assert.deepEqual(first, [
    { date: "2025-11-01", precipMm: 0.4, snowCm: 0, windKmh: 12, visKm: 16, tempMinC: 3 },
    { date: "2025-11-02", precipMm: null, snowCm: 0, windKmh: 9, visKm: null, tempMinC: 1.5 },
  ]);
  const u = urls[0];
  assert.ok(u.pathname.endsWith("/timeline/41.2000,-96.1000/2025-11-01/2025-11-02"), u.pathname);
  assert.equal(u.searchParams.get("elements"), "datetime,precip,snow,windspeed,visibility,tempmin");
  assert.equal(u.searchParams.get("include"), "days");
  assert.equal(vcRemaining(), before - 1); // one guarded call...
  const again = await fetchVcDays(41.2, -96.1, "2025-11-01", "2025-11-02");
  assert.deepEqual(again, first);
  assert.equal(urls.length, 1); // ...and the repeat is served from the 24h cache
  assert.equal(vcRemaining(), before - 1);
});

test("fetchVcDays (history): an upstream error is [] and is not cached", async (t) => {
  let fail = true;
  const urls = stubFetch(t, () =>
    fail ? new Response("nope", { status: 500 }) : json({ days: [{ datetime: "2025-10-01", precip: 1 }] })
  );
  assert.deepEqual(await fetchVcDays(35.5, -101.9, "2025-10-01", "2025-10-01"), []);
  fail = false;
  const ok = await fetchVcDays(35.5, -101.9, "2025-10-01", "2025-10-01");
  assert.equal(ok.length, 1);
  assert.equal(urls.length, 2);
});
