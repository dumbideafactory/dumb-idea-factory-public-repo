/**
 * What the installed app cannot take from its server. The app is frozen and has no error
 * boundary, so the server has to keep two things away from it:
 *  - an aircraft with a field of the wrong kind closes it (it calls toFixed on the distance and
 *    renders the type), and closes it again at every launch while that aircraft is in the feed;
 *  - the police circles of all visible routes are drawn as one list, each named by its
 *    coordinates to three decimals, and the map never removes circles that share a name.
 *
 * The aircraft list is tested in this process, against a faked upstream. The circles are tested
 * against the real server (src/index.ts), on a loopback port the system picks and over a grid
 * that heat.ts itself made. Nothing leaves the machine.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { haversineNm } from "./cache.js";
import { classify } from "./classify.js";
import type { Aircraft } from "./providers/adsbx.js";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const realFetch = globalThis.fetch;

// The modules read these when they are loaded, so they come before the imports below.
const heatDir = mkdtempSync(join(tmpdir(), "cannonballtracker-appfeed-heat-"));
process.env.DATA_DIR = heatDir;
process.env.RAPIDAPI_KEY = "test";
process.env.ADSBX_HOURLY_CAP = "1000000";
process.env.ADSBX_TTL_MS = "600000";
// The server below is started without these two, so its answers are compared without them.
delete process.env.ROUTE_PATROL_WEIGHT;
delete process.env.ROUTE_CORRIDOR_NM;
const adsbx = await import("./providers/adsbx.js");
const { recordPoliceIncidents, recordPatrol, recordAircraft, queryPolicePresence } = await import("./heat.js");
const { bboxFromPolyline, filterToCorridor } = await import("./providers/traffic.js");
after(() => rmSync(heatDir, { recursive: true, force: true }));

/** The same numbers on every run. */
function mulberry32(seed: number): () => number {
  let x = seed | 0;
  return () => {
    x = (x + 0x6d2b79f5) | 0;
    let t = Math.imul(x ^ (x >>> 15), 1 | x);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------
// The aircraft list
// ---------------------------------------------------------------------------------------------

// The code before these guards, word for word, kept to show the difference.
function num(v: unknown): number | null {
  const n = typeof v === "string" ? parseFloat(v) : (v as number);
  return Number.isFinite(n) ? n : null;
}
const ROTOR_TYPES = new Set([
  "EC20", "EC25", "EC30", "EC35", "EC45", "EC55", "EC75",
  "H125", "H135", "H145", "H160", "H175", "H500", "H47", "H60",
  "A109", "A119", "A139", "A169", "A189",
  "AS50", "AS55", "AS65", "AS32", "B06", "B06T",
  "B407", "B412", "B429", "B430", "B505", "B427",
  "R22", "R44", "R66", "S76", "S92", "S70", "UH60", "EXPL", "MI8",
]);
function airframeOf(category: unknown, type: string | null): "fixed" | "rotor" | "unknown" {
  const cat = typeof category === "string" ? category.toUpperCase() : "";
  if (cat === "A7") return "rotor";
  if (type && ROTOR_TYPES.has(type.toUpperCase())) return "rotor";
  if (/^A[1-6]$/.test(cat)) return "fixed";
  return type ? "fixed" : "unknown";
}
function normalize(raw: any, centerLat: number, centerLon: number): Aircraft {
  const altRaw = raw.alt_baro;
  const onGround = altRaw === "ground";
  const lat = num(raw.lat) ?? NaN;
  const lon = num(raw.lon) ?? NaN;
  const id = String(raw.hex ?? "").trim().toLowerCase();
  const dbFlags = num(raw.dbFlags);
  const { classes, operator } = classify(id, dbFlags);
  return {
    id,
    callsign: raw.flight ? String(raw.flight).trim() : null,
    registration: raw.r ?? null,
    type: raw.t ?? null,
    lat,
    lon,
    altFt: onGround ? 0 : num(altRaw),
    groundSpeedKt: num(raw.gs),
    trackDeg: num(raw.track),
    squawk: raw.squawk ?? null,
    onGround,
    distanceNm: haversineNm(centerLat, centerLon, lat, lon),
    seenSec: num(raw.seen),
    classes,
    operator,
    airframe: airframeOf(raw.category, raw.t ?? null),
  };
}
function deployed(body: string, lat: number, lon: number): Aircraft[] {
  const data: any = JSON.parse(body);
  const list: any[] = data.ac ?? data.aircraft ?? [];
  return list
    .map((r) => normalize(r, lat, lon))
    .filter((a) => a.id && Number.isFinite(a.lat) && Number.isFinite(a.lon))
    .sort((a, b) => a.distanceNm - b.distanceNm);
}

// Aircraft are asked for round the start of the frozen plan, whose lines are the sample roads below.
const FROZEN_START: { lat: number; lon: number } = JSON.parse(readFileSync(join(SRC_DIR, "testing/track-plan.fixture.json"), "utf8")).start;
const CENTER = { lat: FROZEN_START.lat, lon: FROZEN_START.lon };
let calls = 0;
/** What the server makes of an upstream answer. Each call is an area of its own (the radius is
 *  part of the cache key), so none is answered from the cache. */
async function current(body: string, lat = CENTER.lat, lon = CENTER.lon): Promise<Aircraft[]> {
  globalThis.fetch = (async () => new Response(body)) as typeof fetch;
  try {
    const { aircraft, cached } = await adsbx.fetchAircraft(lat, lon, ++calls);
    assert.equal(cached, false);
    return aircraft;
  } finally {
    globalThis.fetch = realFetch;
  }
}

/** Everything the installed app does with an aircraft that would close it on the wrong value. */
function assertSafe(a: any, what: string): void {
  assert.equal(typeof a.id, "string", what); // toUpperCase, the key of its marker and its row
  assert.notEqual(a.id, "", what);
  for (const k of ["callsign", "registration", "type", "squawk", "operator"])
    assert.ok(a[k] === null || typeof a[k] === "string", `${what}: ${k} = ${JSON.stringify(a[k])}`);
  for (const k of ["lat", "lon", "distanceNm"])
    assert.ok(Number.isFinite(a[k]), `${what}: ${k} = ${a[k]}`); // the map; toFixed
  assert.ok(Math.abs(a.lat) <= 90 && Math.abs(a.lon) <= 180, `${what}: at ${a.lat}, ${a.lon}`);
  for (const k of ["altFt", "groundSpeedKt", "trackDeg", "seenSec"])
    assert.ok(a[k] === null || Number.isFinite(a[k]), `${what}: ${k} = ${a[k]}`);
  assert.equal(typeof a.onGround, "boolean", what);
  assert.ok(Array.isArray(a.classes) && a.classes.every((c: unknown) => typeof c === "string"), what);
  assert.ok(["fixed", "rotor", "unknown"].includes(a.airframe), what);
}
/** Safe as the server holds it, and as the phone reads it: JSON turns NaN and Infinity into null. */
function assertListSafe(list: Aircraft[], what: string): void {
  for (const a of list) assertSafe(a, what);
  const got = JSON.parse(JSON.stringify(list));
  for (const a of got) assertSafe(a, `${what}, as JSON`);
  assert.equal(new Set(got.map((a: any) => a.id)).size, got.length, `${what}: an id came twice`);
}
const isSafe = (list: Aircraft[]): boolean => {
  try {
    assertListSafe(list, "");
    return true;
  } catch {
    return false;
  }
};

/** `n` aircraft as ADSBExchange sends them, with the gaps its answers really have. */
function realistic(n: number, seed: number): any[] {
  const R = mulberry32(seed);
  const pick = <T>(a: T[]): T => a[Math.floor(R() * a.length)];
  const some = (p: number) => R() < p;
  const listed = ["pol", "gov", "mil"].flatMap((kind) =>
    readFileSync(join(SRC_DIR, `../data/plane-alert-${kind}.csv`), "utf8")
      .split("\n")
      .slice(1, 60)
      .map((l) => l.split(",")[0])
      .filter((h) => /^[0-9A-F]{6}$/.test(h))
  );
  const used = new Set<string>();
  const out: any[] = [];
  while (out.length < n) {
    let hex = some(0.15) ? pick(listed) : (0xa00000 + Math.floor(R() * 0xdffff)).toString(16);
    if (some(0.04)) hex = `~${hex.toLowerCase()}`; // not an ICAO address (TIS-B)
    if (used.has(hex.toLowerCase())) continue;
    used.add(hex.toLowerCase());
    const a: any = { hex, type: pick(["adsb_icao", "mlat", "tisb_icao", "adsr_icao", "mode_s"]) };
    if (some(0.92)) a.flight = pick(["UAL1234 ", "DAL7    ", "N512PD  ", "JBU88   ", "        ", "", "FDNY1", " SWA22 "]);
    if (some(0.9)) a.r = pick(["N401DA", "C-GABC", "N512PD", "", "68-8284", "G-EZAB"]);
    if (some(0.9)) a.t = pick(["A321", "B738", "C172", "B407", "ec35", "AS50", "R44", "H60", "", "E75L"]);
    if (some(0.2)) a.dbFlags = pick([0, 1, 2, 3, 8, 9, 10]);
    const ground = some(0.1);
    if (ground) a.alt_baro = "ground";
    else if (some(0.95)) a.alt_baro = pick([34000, 725, -25, 0, 2475, 41000, "3500"]);
    a.alt_geom = 35225;
    if (some(0.94)) a.gs = Math.round(R() * 5000) / 10;
    if (some(0.92)) a.track = pick([0, 359.99, Math.round(R() * 36000) / 100]);
    a.baro_rate = -64;
    if (some(0.7)) a.squawk = pick(["1200", "0021", "7700", "3245"]);
    a.emergency = "none";
    if (some(0.9)) a.category = pick(["A0", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "a7", "B1", "B4", "C0", "C1", "C2"]);
    a.lat = Math.round((CENTER.lat + (R() - 0.5) * 2.4) * 1e6) / 1e6;
    a.lon = Math.round((CENTER.lon + (R() - 0.5) * 2.4) * 1e6) / 1e6;
    if (some(0.05)) a.lat = String(a.lat);
    if (ground && out.length && some(0.5)) {
      // Parked where another one is: the same distance, so the order of the feed decides.
      const other = pick(out);
      [a.lat, a.lon] = [other.lat, other.lon];
    }
    Object.assign(a, { nic: 8, rc: 186, seen_pos: 0.4, version: 2, sil_type: "perhour", mlat: [], tisb: [] });
    if (some(0.97)) a.seen = Math.round(R() * 600) / 10;
    Object.assign(a, { messages: Math.floor(R() * 1e5), rssi: -21.3, dst: 12.345, dir: 123.4 });
    out.push(a);
  }
  return out;
}

describe("the aircraft list", () => {
  test("200 aircraft come out byte for byte as before", async () => {
    const all: Aircraft[] = [];
    let ties = 0;
    for (let seed = 1; seed <= 25; seed++) {
      const list = realistic(200, seed);
      const [lat, lon] = [CENTER.lat + seed / 100, CENTER.lon - seed / 100];
      for (const key of ["ac", "aircraft"]) {
        const body = JSON.stringify({ [key]: list, msg: "No error", now: 1795676400000, total: 200, ctime: 0, ptime: 0 });
        const was = deployed(body, lat, lon);
        const is = await current(body, lat, lon);
        assert.equal(was.length, 200);
        // As the phone gets it, so the order of the fields counts too...
        assert.equal(JSON.stringify({ cached: false, aircraft: is }), JSON.stringify({ cached: false, aircraft: was }));
        assert.deepEqual(is, was); // ...and as the server's own readers get it.
        assertListSafe(is, `list ${seed}`);
        all.push(...is);
        ties += is.filter((a, i) => i > 0 && a.distanceNm === is[i - 1].distanceNm).length;
      }
    }
    // The lists must hold what they claim to: every kind of airframe and class, the gaps, and
    // aircraft the same distance away.
    assert.equal(all.length, 10_000);
    for (const c of ["police", "government", "military", "interesting"] as const) assert.ok(all.some((a) => a.classes.includes(c)), c);
    for (const f of ["fixed", "rotor", "unknown"]) assert.ok(all.some((a) => a.airframe === f), f);
    for (const k of ["callsign", "registration", "type", "squawk", "altFt", "groundSpeedKt", "trackDeg", "seenSec", "operator"] as const)
      assert.ok(all.some((a) => a[k] === null) && all.some((a) => a[k] !== null), k);
    for (const k of ["callsign", "registration", "type"] as const) assert.ok(all.some((a) => a[k] === ""), `${k}: blank`);
    assert.ok(all.some((a) => a.onGround) && all.some((a) => a.id.startsWith("~")) && ties > 100, `${ties} ties`);
    for (const body of ['{"ac":[]}', '{"ac":null}', '{"aircraft":[]}', "{}", "[]", '{"ac":null,"aircraft":[]}'])
      assert.deepEqual(await current(body), deployed(body, CENTER.lat, CENTER.lon));
  });

  // Raw JSON, because 1e999 (Infinity once parsed) cannot be written by JSON.stringify.
  const JUNK = [
    "null", "true", "false", "0", "-0", "-1", "7", "95", "1e308", "1e999", "-1e999", '""', '" "', '"text"',
    '"1e999"', '"Infinity"', '"NaN"', '"ground"', "[]", "[1]", '["a"]', "[null]", "[[]]", "{}", '{"lat":null}',
    '{"toString":1,"valueOf":1}', '{"toString":null}', '{"length":3}', '{"__proto__":{"x":1}}',
  ];
  const FIELDS = ["hex", "flight", "r", "t", "dbFlags", "alt_baro", "gs", "track", "squawk", "category", "lat", "lon", "seen"];
  const GOOD: any = { hex: "a11111", flight: "UAL1    ", r: "N1", t: "B738", dbFlags: 1, alt_baro: 3000, gs: 200, track: 90, squawk: "1200", category: "A3", lat: 40.8, lon: -74, seen: 1 };
  const NEAR = JSON.stringify({ ...GOOD, hex: "a22222", lat: 40.75 });
  const FAR = JSON.stringify({ ...GOOD, hex: "a33333", lat: 41.5 });
  const withField = (field: string, raw: string) =>
    `{${Object.keys(GOOD).map((k) => `"${k}":${k === field ? raw : JSON.stringify(GOOD[k])}`).join(",")}}`;

  test("a field of any wrong kind never reaches the app, nor costs the other aircraft", async () => {
    const good = await current(`{"ac":[${NEAR},${FAR}]}`);
    assert.deepEqual(good.map((a) => a.id), ["a22222", "a33333"]);
    const harmful = new Set<string>(); // where the deployed code threw or let it through
    for (const field of FIELDS) {
      for (const raw of JUNK) {
        const body = `{"ac":[${FAR},${withField(field, raw)},${NEAR}]}`;
        const what = `${field} = ${raw}`;
        const list = await current(body);
        assertListSafe(list, what);
        assert.deepEqual(list.filter((a) => a.id === "a22222" || a.id === "a33333"), good, what);
        assert.ok(list.length <= 3, what);
        let was: Aircraft[] | null = null;
        try {
          was = deployed(body, CENTER.lat, CENTER.lon);
        } catch {
          // it threw, so nobody got any aircraft
        }
        if (!was || !isSafe(was)) harmful.add(field);
      }
    }
    // Otherwise the check above proves nothing. (The other fields were numbers or nothing already.)
    assert.deepEqual([...harmful].sort(), ["flight", "hex", "lat", "lon", "r", "squawk", "t"]);
  });

  test("text stays text, a number becomes its digits, anything else is nothing", async () => {
    const one = async (field: string, raw: string) => (await current(`{"ac":[${withField(field, raw)}]}`))[0];
    for (const [field, out] of [["flight", "callsign"], ["r", "registration"], ["t", "type"], ["squawk", "squawk"]] as const) {
      const at = async (raw: string) => (await one(field, raw))[out];
      assert.equal(await at('"0021"'), "0021", field);
      assert.equal(await at("1200"), "1200", field);
      assert.equal(await at("-1.5"), "-1.5", field);
      for (const raw of ["null", "true", "false", "[]", '["N1"]', "{}", '{"toString":1}']) assert.equal(await at(raw), null, `${field} = ${raw}`);
    }
    // An aircraft without an address was never shown, and only text or digits can be an address.
    for (const raw of ["null", "true", "[]", '["a1b2c3"]', "{}", '{"toString":1}', '""', '"  "'])
      assert.equal(await one("hex", raw), undefined, `hex = ${raw}`);
    assert.equal((await one("hex", '" A1B2C3 "')).id, "a1b2c3");
    assert.equal((await one("hex", "123456")).id, "123456");
    // A type or a category that is not text must not stop the airframe from being worked out.
    assert.equal((await one("t", "44")).airframe, "fixed");
    assert.equal((await one("t", "{}")).airframe, "fixed"); // from its category
    assert.equal((await one("category", "[7]")).airframe, "fixed"); // from its type
    // Numbers: text that starts with one counts, everything else is not a number.
    for (const [field, out] of [["gs", "groundSpeedKt"], ["track", "trackDeg"], ["seen", "seenSec"], ["alt_baro", "altFt"]] as const) {
      const at = async (raw: string) => (await one(field, raw))[out];
      assert.equal(await at("12.5"), 12.5, field);
      assert.equal(await at('"12.5 kt"'), 12.5, field);
      for (const raw of ["null", "true", "[]", "[7]", "{}", '""', '"x"', "1e999", "-1e999", '"1e999"', '"Infinity"', '"NaN"'])
        assert.equal(await at(raw), null, `${field} = ${raw}`);
    }
  });

  test("entries that are not objects are skipped", async () => {
    const good = JSON.stringify(await current(`{"ac":[${NEAR},${FAR}]}`));
    for (const raw of ["null", "true", "0", "7", '"text"', "[]", "[null]", "[[]]", "{}"]) {
      const body = `{"ac":[${raw},${FAR},${raw},${NEAR},${raw}]}`;
      assert.equal(JSON.stringify(await current(body)), good, raw);
      if (raw === "null") assert.throws(() => deployed(body, CENTER.lat, CENTER.lon), TypeError);
    }
    assert.deepEqual(await current('{"ac":[null,1,"x"]}'), []);
  });

  test("a place that is not on earth is dropped, the edges of the earth are not", async () => {
    const ids = async (lat: string, lon: string) => {
      const list = await current(`{"ac":[{"hex":"a11111","lat":${lat},"lon":${lon}}]}`);
      assertListSafe(list, `${lat}, ${lon}`);
      return list.length;
    };
    for (const [lat, lon] of [["90", "0"], ["-90", "0"], ["0", "180"], ["0", "-180"], ["90", "180"], ["0", "0"], ['"40.5"', '"-74"']])
      assert.equal(await ids(lat, lon), 1, `${lat}, ${lon}`);
    for (const [lat, lon] of [["90.0001", "0"], ["-90.0001", "0"], ["0", "180.0001"], ["0", "-180.0001"], ["95", "0"], ["0", "200"], ["1e308", "0"], ["0", "-1e308"], ["1e999", "0"], ['"91"', "0"], ["null", "0"], ["0", "null"]])
      assert.equal(await ids(lat, lon), 0, `${lat}, ${lon}`);
    // This is the one that closed the app: a distance of NaN, which is null in JSON.
    const was = deployed('{"ac":[{"hex":"a11111","lat":40,"lon":1e308}]}', CENTER.lat, CENTER.lon);
    assert.match(JSON.stringify(was), /"distanceNm":null/);
    // Asked from nowhere (a saved route with a broken line), every distance is like that.
    assert.deepEqual(await current(`{"ac":[${NEAR},${FAR}]}`, NaN, 0), []);
    // And one such aircraft must not disturb the order of the others.
    const list = realistic(50, 99);
    const plain = JSON.stringify(await current(JSON.stringify({ ac: list })));
    const mixed = list.flatMap((a, i) => [{ ...a, hex: `b${i}`, lat: 1e308 }, a, { ...a, hex: `c${i}`, lon: -500 }]);
    assert.equal(JSON.stringify(await current(JSON.stringify({ ac: mixed }))), plain);
  });

  test("an id that comes twice is the nearest one, once", async () => {
    const at = (hex: string, lat: number, flight: string) => ({ ...GOOD, hex, lat, lon: CENTER.lon, flight });
    const list = await current(JSON.stringify({
      ac: [
        at("a11111", 41.2, "FAR"), at("a22222", 41.0, "OTHER"), at(" A11111 ", 40.8, "NEAR"), at("a11111", 40.9, "MID"),
        at("a33333", 40.95, "FIRST"), at("A33333", 40.95, "SECOND"), // as far: the feed's order decides
        at("~a11111", 41.1, "TISB"), // another id
      ],
    }));
    assert.deepEqual(list.map((a) => [a.id, a.callsign]), [["a11111", "NEAR"], ["a33333", "FIRST"], ["a22222", "OTHER"], ["~a11111", "TISB"]]);
    assertListSafe(list, "repeated ids");
    // A whole list sent twice is the list.
    const once = realistic(200, 7);
    assert.equal(JSON.stringify(await current(JSON.stringify({ ac: [...once, ...once] }))), JSON.stringify(await current(JSON.stringify({ ac: once }))));
  });

  test("2,000 random lists of junk", async () => {
    const R = mulberry32(4711);
    const pick = <T>(a: T[]): T => a[Math.floor(R() * a.length)];
    const value = (good: string[]) => (R() < 0.4 ? pick(JUNK) : pick(good));
    const entry = () =>
      R() < 0.1
        ? pick(JUNK)
        : `{"hex":${value(['"a1b2c3"', '"A1B2C3"', '"ad3f01"', '"~2aff01"'])},"lat":${value(["40", "40.1", '"40.2"'])},"lon":${value(["-75", "-75.2"])},` +
          `"t":${value(['"B738"', '"R44"'])},"flight":${value(['"UAL1 "'])},"r":${value(['"N1"'])},"gs":${value(["400"])},"track":${value(["90"])},` +
          `"squawk":${value(['"1200"'])},"alt_baro":${value(['"ground"', "3000"])},"dbFlags":${value(["0", "1", "2", "3"])},"seen":${value(["1"])},"category":${value(['"A7"', '"A1"'])}}`;
    let shown = 0;
    let harmful = 0;
    for (let i = 0; i < 2_000; i++) {
      const body = `{"ac":[${Array.from({ length: 1 + Math.floor(R() * 6) }, entry).join(",")}]}`;
      const list = await current(body);
      assertListSafe(list, body);
      shown += list.length;
      try {
        if (!isSafe(deployed(body, CENTER.lat, CENTER.lon))) harmful++;
      } catch {
        harmful++;
      }
    }
    assert.ok(shown > 1_000, `only ${shown} aircraft came out`);
    assert.ok(harmful > 1_000, `only ${harmful} of the lists would have been a problem`);
  });

  test("the module's exports and its cache are as before", async () => {
    assert.deepEqual(Object.keys(adsbx).sort(), ["adsbxRemaining", "fetchAircraft", "selfCheck"]);
    let asked = 0;
    globalThis.fetch = (async () => {
      asked++;
      return new Response(`{"ac":[${NEAR},null,${FAR}]}`);
    }) as typeof fetch;
    try {
      const [a, b] = await Promise.all([adsbx.fetchAircraft(10, 10, 25), adsbx.fetchAircraft(10, 10, 25)]);
      const c = await adsbx.fetchAircraft(10.001, 10.001, 25.2); // the same area
      assert.deepEqual([asked, a.cached, b.cached, c.cached, a.stale, c.stale], [1, false, false, true, false, false]);
      assert.equal(c.aircraft, a.aircraft);
      globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
      await assert.rejects(adsbx.fetchAircraft(11, 10, 25), { message: "ADSBExchange request failed", status: 502 });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The police circles
// ---------------------------------------------------------------------------------------------

type Pt = { lat: number; lon: number };
type PoliceCell = { lat: number; lon: number; intensity: number };
interface Presence {
  cells: PoliceCell[];
  max: number;
  events: unknown[];
}

/** How the installed app names a circle (app/src/components/FlightMap.tsx). */
const keyOf = (c: Pt) => `__police-${c.lat.toFixed(3)}-${c.lon.toFixed(3)}`;

// The three real lines (the frozen plan the engine's tests use), thinned as the server thins the
// ones it saves, then four more on the same roads: one the other way, two halves, and one half a
// grid cell beside the road.
function realRoutes(): Pt[][] {
  const plan = JSON.parse(readFileSync(join(SRC_DIR, "testing/track-plan.fixture.json"), "utf8"));
  const [central, northern, southern] = ["central", "northern", "southern"].map((id) => {
    const line: Pt[] = plan.routes.find((r: any) => r.id === id).line.map(([lon, lat]: number[]) => ({ lat, lon }));
    const out = [line[0]];
    for (const p of line) if (haversineNm(out.at(-1)!.lat, out.at(-1)!.lon, p.lat, p.lon) >= 1.74) out.push(p);
    return out;
  });
  return [
    central,
    northern,
    southern,
    [...central].reverse(),
    central.slice(0, Math.floor(central.length / 2)),
    southern.slice(Math.floor(southern.length / 2)),
    northern.map((p) => ({ lat: p.lat + 0.025, lon: p.lon })),
  ];
}

/** Five months of sightings along the lines, put into the grid by heat.ts itself: nearly a third
 *  of them where the routes leave New York and reach Los Angeles, the road that all three share. */
function recordSightings(lines: Pt[][]): void {
  const R = mulberry32(7);
  const near = (p: Pt): Pt => ({ lat: p.lat + (R() - 0.5) * 0.12, lon: p.lon + (R() - 0.5) * 0.12 });
  const any = (line: Pt[]) => near(line[Math.floor((R() < 0.3 ? (R() < 0.5 ? R() * 0.05 : 1 - R() * 0.05) : R()) * line.length)]);
  recordPoliceIncidents(Array.from({ length: 20_000 }, (_, i) => ({ id: `w${i}`, ...any(lines[i % 3]) })));
  for (let i = 0; i < 400; i++) {
    const p = any(lines[i % 3]);
    recordPatrol(p.lat, p.lon);
  }
  recordAircraft(Array.from({ length: 400 }, (_, i) => ({ ...any(lines[i % 3]), onGround: false, classes: ["police"] })));
}

/** The answer as the deployed server gave it (the same code as the handler had). */
function unmoved(polyline: Pt[], events: unknown[]): Presence {
  const { cells, max } = queryPolicePresence(bboxFromPolyline(polyline));
  const filtered = filterToCorridor(
    cells.map((c) => ({ lat: c.lat, lon: c.lon, intensity: c.intensity })) as any,
    polyline
  ) as unknown as PoliceCell[];
  return { cells: filtered, max, events };
}

// Loaded into the server before it starts: no outbound call, and a loopback port that the system
// picks, so two runs of this file at the same time cannot meet.
const PRELOAD = `
import http from "node:http";
globalThis.fetch = async () => { throw new Error("test server: no outbound calls"); };
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (port, then) {
  return listen.call(this, 0, "127.0.0.1", () => { console.log("[test port] " + this.address().port); then?.(); });
};
`;
const KEY = "appfeed-test-key";

describe("the police circles of all visible routes, drawn as one list", () => {
  const PLACES = 25; // 0.05° (the grid) / 0.002° (the step)
  const COUNT = 30; // more than that, and far more than the three the server lets anyone save
  let dir: string;
  let child: ChildProcess;
  let port = 0;
  let log = "";
  const saved: { id: string; polyline: Pt[]; events: unknown[] }[] = [];
  const was: Presence[] = [];
  const is: { text: string; json: Presence }[] = [];

  before(async () => {
    const lines = realRoutes();
    recordSightings(lines);
    for (let i = 0; i < COUNT; i++) {
      const polyline = lines[i % lines.length];
      const events = Array.from({ length: i % 4 }, (_, n) => ({ hex: `a0000${n}`, kind: n % 2 ? "orbit" : "patrol", ...polyline[n], t: 1795676400000 + n }));
      saved.push({ id: `route-${i}`, polyline, events });
      was.push(unmoved(polyline, events));
    }

    dir = mkdtempSync(join(tmpdir(), "cannonballtracker-appfeed-"));
    // The whole grid as heat.ts stores it. The query gives it busiest first, and equals in the
    // order they came in, which is all that the order of an answer depends on.
    const grid = queryPolicePresence({ minLat: -90, maxLat: 90, minLon: -180, maxLon: 180 }, Infinity).cells;
    const now = Date.now();
    writeFileSync(
      join(dir, "aircraft-heat.json"),
      JSON.stringify({
        cells: grid.map((c) => ({
          lat: c.lat, lon: c.lon, total: c.intensity, military: 0, police: c.intensity, government: 0, interesting: 0,
          policeIncident: 0, patrol: 0, wazeRate: 0, wazeRateAt: now, lastSeen: now,
        })),
      })
    );
    writeFileSync(
      join(dir, "saved-routes.json"),
      JSON.stringify({
        routes: saved.map((r) => ({ ...r, name: r.id, waypoints: [r.polyline[0], r.polyline.at(-1)], distanceMeters: 1, builtAt: now })),
      })
    );
    writeFileSync(join(dir, "preload.mjs"), PRELOAD);

    child = spawn(
      process.execPath,
      ["--import", "tsx", "--import", pathToFileURL(join(dir, "preload.mjs")).href, join(SRC_DIR, "index.ts")],
      {
        cwd: join(SRC_DIR, ".."),
        // Only these, so nothing from the developer's own shell can reach the server.
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          DOTENV_CONFIG_PATH: join(dir, "nonexistent.env"),
          NODE_ENV: "production",
          DATA_DIR: dir,
          REQUIRE_API_KEY: "true",
          API_ACCESS_KEY: KEY,
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    process.on("exit", () => child.kill("SIGKILL"));
    child.stdout?.on("data", (d) => (log += String(d)));
    child.stderr?.on("data", (d) => (log += String(d)));
    for (let i = 0; i < 300 && !port; i++) {
      assert.equal(child.exitCode, null, `the server exited early:\n${log}`);
      port = Number(/\[test port\] (\d+)/.exec(log)?.[1] ?? 0);
      if (!port) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(port, `the server did not start within 30 s:\n${log}`);

    for (const [i, r] of saved.entries()) {
      const res = await realFetch(`http://127.0.0.1:${port}/api/route-police-presence?id=${r.id}`, {
        headers: { "X-API-Key": KEY, "X-Forwarded-For": `10.9.8.${i + 1}` }, // a rate limit each
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      assert.equal(res.status, 200, text);
      is.push({ text, json: JSON.parse(text) });
    }
  });
  after(() => {
    child?.kill("SIGKILL");
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("the data has the problem: the answers as they were share names", () => {
    const pairs: [number, number][] = [[0, 1], [0, 2], [1, 2], [0, 3]];
    for (const [a, b] of pairs) {
      const names = [...was[a].cells, ...was[b].cells].map(keyOf);
      assert.ok(was[a].cells.length > 100 && names.length - new Set(names).size >= 10, `${a} and ${b}`);
    }
    // But never within one route.
    for (const w of was) assert.equal(new Set(w.cells.map(keyOf)).size, w.cells.length);
  });

  test("no name comes twice in all the answers of the first 25 routes", () => {
    const names = is.slice(0, PLACES).flatMap((a) => a.json.cells.map(keyOf));
    assert.ok(names.length > 3_000, `${names.length} circles`);
    assert.equal(new Set(names).size, names.length);
  });

  test("within a route nothing changed but that one shift north, of 0.002° a place", () => {
    for (const [i, a] of is.entries()) {
      const place = i % PLACES;
      const before = was[i];
      assert.deepEqual(Object.keys(a.json), ["cells", "max", "events"]);
      assert.equal(a.json.max, before.max);
      assert.deepEqual(a.json.events, before.events);
      assert.equal(a.json.cells.length, before.cells.length);
      for (const [n, c] of a.json.cells.entries()) {
        const b = before.cells[n];
        assert.deepEqual(Object.keys(c), ["lat", "lon", "intensity"]);
        assert.deepEqual([c.lon, c.intensity], [b.lon, b.intensity], `route ${i}, cell ${n}`);
        assert.ok(Math.abs(c.lat - b.lat - place * 0.002) < 1e-9, `route ${i}, cell ${n}: ${b.lat} became ${c.lat}`);
      }
    }
    // The first route, and the one after the 25th, are byte for byte what they were.
    for (const i of [0, PLACES]) assert.equal(is[i].text, JSON.stringify(was[i]));
    // However many there are, no circle moves as far as the next cell of the grid.
    const farthest = Math.max(...is.flatMap((a, i) => a.json.cells.map((c, n) => Math.abs(c.lat - was[i].cells[n].lat))));
    assert.ok(farthest > 0 && farthest < 0.05 - 1e-9, String(farthest));
  });

  test("the shifts the server used fit between the rows of the grid, pole to pole", () => {
    // The shifts as they came out, not as this file thinks they are.
    const shifts = is.slice(0, PLACES).map((a, i) => a.json.cells[0].lat - was[i].cells[0].lat);
    // One sighting in every row, so the rows are the ones heat.ts has.
    const LON = -150.01; // away from the routes
    recordPoliceIncidents(Array.from({ length: 3_600 }, (_, n) => ({ id: `row${n}`, lat: -89.99 + n * 0.05, lon: LON })));
    const rows = queryPolicePresence({ minLat: -90, maxLat: 90, minLon: LON - 0.1, maxLon: LON + 0.1 }, Infinity).cells;
    assert.equal(rows.length, 3_600);
    const names = new Set(rows.flatMap((c) => shifts.map((s) => keyOf({ lat: c.lat + s, lon: c.lon }))));
    assert.equal(names.size, 3_600 * PLACES);
    // At least 0.002 apart, so it is not rounding that keeps them apart.
    const lats = rows.flatMap((c) => shifts.map((s) => c.lat + s)).sort((a, b) => a - b);
    for (let n = 1; n < lats.length; n++) assert.ok(lats[n] - lats[n - 1] > 0.00199, `${lats[n - 1]} and ${lats[n]}`);
  });
});
