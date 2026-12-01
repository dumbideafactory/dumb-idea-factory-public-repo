/**
 * Black-box HTTP integration tests for the CannonballTracker proxy API.
 *
 * These boot the REAL server (src/index.ts) as a child process with NO API keys
 * and a throwaway DATA_DIR, then drive it over real HTTP exactly as the app does.
 * They assert the request/response *contract* the app depends on — status codes
 * and JSON shape — never internal modules, so they survive refactors. Every case
 * here is deterministic without any paid-API key (and, by design, makes zero
 * outbound calls — every path short-circuits before a provider fetch), which is
 * what makes the suite safe to run in CI. The one block that needs a weather
 * upstream boots its server with a fake Visual Crossing preloaded in place of
 * fetch, so it too stays on the machine.
 *
 * Why a subprocess (not an in-process import): index.ts isn't import-shaped — it
 * calls app.listen() + startMonitor() and registers process.exit signal handlers
 * at module load. Spawning it is the truest black box and needs zero production
 * changes. selfCheck() returns {ok:false} with no key (never rejects), so the
 * keyless child boots and stays alive.
 *
 * Rate-limit isolation: the server rate-limits per client IP (it sets
 * `trust proxy = 1`), so every request below carries a unique X-Forwarded-For to
 * land in its own bucket — otherwise the suite's own request volume would trip
 * the global 60/min cap and cause spurious 429s. The one rate-limit test
 * deliberately pins a single IP to prove the cap fires.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import vm from "node:vm";
import { SERVER_VERSION } from "./changelog.js";
import { WAZE_NOTICE } from "./providers/traffic.js";
import { MAX_ROUTES } from "./routes.js";
import { SHOW_ALL } from "./testing/showAll.js";
import { syntheticRoutes, routeCells, allCells } from "./testing/syntheticRoutes.js";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = join(SRC_DIR, "..");
const ENTRY = join(SRC_DIR, "index.ts");
// Preload for a server that needs a weather upstream: swaps the child's global fetch for a
// fake Visual Crossing (and refuses every other host), so even that path makes no outbound
// call. See testing/fakeVisualCrossing.mjs.
const FAKE_VISUAL_CROSSING = pathToFileURL(
  join(SRC_DIR, "testing", "fakeVisualCrossing.mjs")
).href;

// Provider/config env vars stripped from the child so a developer's exported keys
// (or a present server/.env) can never make these tests touch a real upstream. A server that
// needs one of them (an operator key, say) is given its own.
const SECRET_ENV = [
  "RAPIDAPI_KEY",
  "RAPIDAPI_HOST",
  "AEROAPI_KEY",
  "APPLE_MAPS_KEY_ID",
  "APPLE_MAPS_TEAM_ID",
  "APPLE_MAPS_PRIVATE_KEY",
  "TOMTOM_KEY",
  "TOMTOM_TRAFFIC_KEY",
  "HERE_API_KEY",
  "HERE_ACCESS_KEY_ID",
  "HERE_ACCESS_KEY_SECRET",
  "WAZE_ENABLED",
  "WAZE_API_KEY",
  "WAZE_WRAPPER_URL",
  "VISUAL_CROSSING_KEY",
  "GOOGLE_ROUTES_KEY",
  "REQUIRE_API_KEY",
  "API_ACCESS_KEY",
  "TRACK_INGEST_KEY",
  "TRACK_ADMIN_KEY",
  "DIAG_CHECKS_PER_HOUR",
  "TRUST_PROXY",
  "ROUTE_MONITOR_ENABLED",
];

interface Server {
  url: string;
  stop: () => void;
  /** Resolves once the child process is gone (a restart test waits for it). */
  exited: Promise<void>;
  /** Everything the child has printed so far, stdout and stderr together. */
  log: () => string;
}

interface Res {
  status: number;
  json: any;
  headers: Headers;
}

// Distinct port per booted instance so the keyless and gated servers coexist.
let portCounter = 18800;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Spawn src/index.ts on its own port + temp DATA_DIR; resolve once it answers. `seed`
 *  may write store files into that DATA_DIR first (the stores load them at boot), which is
 *  how a test gets saved routes without Apple Maps to build them. */
async function startServer(
  /** An undefined value leaves that variable out of the child's environment. */
  extraEnv: Record<string, string | undefined> = {},
  seed?: (dataDir: string) => void,
  preload?: string,
  /** Use this DATA_DIR instead of a fresh one, and leave it in place on stop, so a test
   *  can start a second server on the files the first one wrote. The caller removes it. */
  reuseDataDir?: string
): Promise<Server> {
  const port = portCounter++;
  const dataDir = reuseDataDir ?? mkdtempSync(join(tmpdir(), "cannonballtracker-test-"));
  seed?.(dataDir);

  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of SECRET_ENV) delete env[k];
  // Belt-and-suspenders: even with cwd at the server root, load no real .env.
  env.DOTENV_CONFIG_PATH = join(dataDir, "nonexistent.env");
  env.PORT = String(port);
  env.DATA_DIR = dataDir;
  // A server on a developer's computer: with no key set, only development mode answers
  // (access.ts). A test that wants another mode passes its own NODE_ENV.
  env.NODE_ENV = "test";
  Object.assign(env, extraEnv);

  const args = ["--import", "tsx", ...(preload ? ["--import", preload] : []), ENTRY];
  const child = spawn(process.execPath, args, {
    cwd: SERVER_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let log = "";
  child.stdout?.on("data", (d) => (log += String(d)));
  child.stderr?.on("data", (d) => (log += String(d)));
  let didExit = false;
  let exitCode: number | null = null;
  child.on("exit", (code) => {
    didExit = true;
    exitCode = code;
  });
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));

  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (didExit) {
      throw new Error(
        `server exited early (code ${exitCode}) before it was ready:\n${log}`
      );
    }
    try {
      // /api/health is unauthenticated even when the API-key gate is enabled.
      const r = await fetch(`${url}/api/health`);
      if (r.ok) break;
    } catch {
      // socket not listening yet — keep polling
    }
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`server did not become ready within 20s:\n${log}`);
    }
    await delay(150);
  }

  return {
    url,
    exited,
    log: () => log,
    stop: () => {
      child.kill("SIGKILL");
      if (reuseDataDir) return; // the caller owns that directory
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    },
  };
}

// Each request gets a unique, syntactically-valid client IP so it lands in its
// own rate-limit bucket — the suite never throttles itself.
let xffCounter = 0;
function nextIp(): string {
  xffCounter++;
  const b = Math.floor(xffCounter / 254) % 254;
  const c = xffCounter % 254;
  return `10.${b}.${c}.11`;
}

async function api(
  server: Server,
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    ip?: string;
  } = {}
): Promise<Res> {
  const headers: Record<string, string> = {
    "X-Forwarded-For": opts.ip ?? nextIp(),
    ...(opts.headers ?? {}),
  };
  let body: string | undefined;
  if (opts.body !== undefined) {
    if (typeof opts.body === "string") {
      body = opts.body;
      if (!("Content-Type" in headers)) headers["Content-Type"] = "application/json";
    } else {
      body = JSON.stringify(opts.body);
      headers["Content-Type"] = "application/json";
    }
  }
  const r = await fetch(`${server.url}${path}`, {
    method: opts.method ?? "GET",
    headers,
    body,
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: r.status, json, headers: r.headers };
}

/**
 * A POST (or another method) whose head announces a body of `length` bytes that is never sent:
 * whatever comes back was answered before the server read any of the body. The status line and
 * headers, as text.
 */
function headOnly(server: Server, path: string, length: number, headers: Record<string, string> = {}, method = "POST"): Promise<string> {
  const port = Number(new URL(server.url).port);
  const head = [
    `${method} ${path} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    "Content-Type: application/json",
    `Content-Length: ${length}`,
    `X-Forwarded-For: ${nextIp()}`,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
  ];
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1", () => sock.write(`${head.join("\r\n")}\r\n\r\n`));
    let got = "";
    const done = (error?: Error) => {
      clearTimeout(timer);
      sock.destroy();
      if (error) reject(error);
      else resolve(got.split("\r\n\r\n")[0]);
    };
    const timer = setTimeout(() => done(new Error(`no answer before the body: ${JSON.stringify(got)}`)), 3_000);
    sock.on("data", (d) => {
      got += String(d);
      if (got.includes("\r\n\r\n")) done();
    });
    sock.on("error", (e) => done(e));
  });
}

/** A whole request written as it is; what comes back, as text, until the server closes the connection (or 3 s). */
function rawAnswer(server: Server, request: string): Promise<string> {
  const port = Number(new URL(server.url).port);
  return new Promise((resolve) => {
    const sock = connect(port, "127.0.0.1", () => sock.write(request));
    let got = "";
    sock.setTimeout(3_000, () => sock.destroy());
    sock.on("data", (d) => (got += String(d)));
    sock.on("error", () => sock.destroy());
    sock.on("close", () => resolve(got));
  });
}

// The operator key of the servers below: it opens the provider checks, GET /api/monitor/diag.
const OPERATOR_KEY = "integration-test-operator-key-0123456789"; // 40 characters: long enough to count
const diag = (server: Server) => api(server, "/api/monitor/diag", { headers: { "X-Track-Admin": OPERATOR_KEY } });

// ---------------------------------------------------------------------------

let srv: Server;
before(async () => {
  srv = await startServer({ TRACK_ADMIN_KEY: OPERATOR_KEY });
});
after(() => srv?.stop());

// Journey: the app loads → it reads liveness, version notes, and the keyless
// local endpoints (heat grid, saved routes, monitor diagnostics).
describe("happy path — keyless / local endpoints", () => {
  test("GET /api/health → { ok: true }", async () => {
    const r = await api(srv, "/api/health");
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
  });

  test("GET /api/version → serverVersion + changelog the app diffs", async () => {
    const r = await api(srv, "/api/version");
    assert.equal(r.status, 200);
    assert.equal(r.json.serverVersion, SERVER_VERSION);
    assert.ok(Array.isArray(r.json.changelog));
    assert.ok(Array.isArray(r.json.credits));
  });

  test("GET /api/monitor/diag → exposes ETA calibration / external / health blocks", async () => {
    // Verifies the A3 (calibration) + B (external baseline) + D (provider health) wiring end
    // to end: keyless + no routes, the model stays on uncalibrated defaults and the blocks
    // render without throwing.
    const r = await diag(srv);
    assert.equal(r.status, 200);
    assert.equal(r.json.etaCalibration.usingDefaults, true); // no observed runs yet
    assert.equal(r.json.etaCalibration.observedRows, 0);
    assert.ok(Array.isArray(r.json.etaExternal));
    assert.equal(typeof r.json.health, "object");
    assert.equal(r.json.health.trafficFlowDown, false); // unconfigured keyless → not "down"
    assert.equal(r.json.health.weatherQuotaExceeded, false);
  });

  test("GET /api/monitor/diag → names the incident-delay provider and its health", async () => {
    const r = await diag(srv);
    assert.equal(r.status, 200);
    const d = r.json.incidentDelay;
    assert.equal(d.provider, "tomtom");
    assert.equal(d.configured, false);
    assert.equal(d.probe, null); // no saved route to probe at
    assert.deepEqual(
      [d.feed.ok, d.feed.failed, d.feed.skipped, d.feed.lastStatus],
      [0, 0, 0, null]
    );
    assert.deepEqual(d.samples, { incident: 0, withDelay: 0 });
    assert.equal(r.json.health.incidentDelayProviderDown, false); // not configured ≠ down
  });

  test("GET /api/monitor/diag → shows each feed's detection share, starting from 'sees everything'", async () => {
    const r = await diag(srv);
    const start = { twoFeedHits: 0, tomtomShare: 1, hereShare: 1 };
    assert.deepEqual(r.json.incidentRates, { detection: { accident: start, roadworks: start } });
  });

  test("GET /api/monitor/diag → reports the forecast cache and its budget", async () => {
    const r = await diag(srv);
    const f = r.json.weather.forecast;
    assert.equal(f.cells, 0);
    assert.equal(f.paused, false);
    assert.equal(f.hourlyRemaining, f.hourlyCap);
    assert.ok(f.perCall > 0 && f.capacity > 0);
    assert.equal(f.concurrency, f.concurrencyMax); // no 429 has lowered it
    assert.ok(f.refreshAfterSec < f.maxAgeSec);
    assert.deepEqual(
      [f.sinceBoot.fetched, f.sinceBoot.failed, f.sinceBoot.records, f.sinceBoot.evicted],
      [0, 0, 0, 0]
    );
  });

  test("GET /api/aircraft-heat → { cells:[], max } for an empty grid", async () => {
    const r = await api(
      srv,
      "/api/aircraft-heat?minLat=40&minLon=-75&maxLat=41&maxLon=-74"
    );
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json.cells));
    assert.equal(typeof r.json.max, "number");
  });

  test("GET /api/routes → { routes:[], max: MAX_ROUTES }", async () => {
    const r = await api(srv, "/api/routes");
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json.routes));
    assert.equal(r.json.routes.length, 0);
    assert.equal(r.json.max, MAX_ROUTES);
  });

  test("GET /api/monitor/status → status object", async () => {
    const r = await api(srv, "/api/monitor/status");
    assert.equal(r.status, 200);
    assert.equal(typeof r.json.monitor, "object");
    assert.equal(typeof r.json.routes, "number");
  });

  test("GET /api/monitor/diag → per-axis diagnostics (no routes → no probes)", async () => {
    const r = await diag(srv);
    assert.equal(r.status, 200);
    assert.equal(typeof r.json.traffic, "object");
    assert.equal(typeof r.json.traffic.configured, "boolean");
    assert.equal(typeof r.json.weather, "object");
  });
});

// Journey: whoever runs the server checks the provider keys. GET /api/monitor/diag spends paid
// look-ups, so the operator key opens it and nothing else does; it answers as the tracker's
// admin route does, in the API's shape.
describe("provider checks: /api/monitor/diag", () => {
  const APP_KEY = "diag-test-app-key";
  const TRACK_HOST = "track.example.test"; // a name reserved for testing
  const deployed = { NODE_ENV: "production", API_ACCESS_KEY: APP_KEY, TRACK_ADMIN_KEY: OPERATOR_KEY };
  const ask = (server: Server, headers: Record<string, string> = {}) => api(server, "/api/monitor/diag", { headers });
  let checked: Server;
  let locked: Server;
  let noOperatorKey: Server;
  let shortOperatorKey: Server;
  let trackerOff: Server;
  let noAppKey: Server;
  before(async () => {
    [checked, locked, noOperatorKey, shortOperatorKey, trackerOff, noAppKey] = await Promise.all([
      startServer({ ...deployed, TRACK_HOST }),
      // A server of its own: no other test meets its lock.
      startServer(deployed),
      startServer({ ...deployed, TRACK_ADMIN_KEY: undefined }),
      startServer({ NODE_ENV: "test", TRACK_ADMIN_KEY: OPERATOR_KEY.slice(0, 31) }),
      startServer({ ...deployed, TRACK_ENABLED: "false" }),
      startServer({ NODE_ENV: "production", TRACK_ADMIN_KEY: OPERATOR_KEY }),
    ]);
  });
  after(() => {
    for (const s of [checked, locked, noOperatorKey, shortOperatorKey, trackerOff, noAppKey]) s?.stop();
  });

  test("the operator key opens it, alone; no key and the app's key do not", async () => {
    for (const headers of [{}, { "X-API-Key": APP_KEY }, { "X-Track-Admin": APP_KEY }] as Record<string, string>[]) {
      const r = await ask(checked, headers);
      assert.deepEqual([r.status, r.json], [401, { error: "unauthorized" }], JSON.stringify(headers));
      assert.equal(r.headers.get("cache-control"), "no-store");
    }
    const r = await ask(checked, { "X-Track-Admin": OPERATOR_KEY });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(typeof r.json.traffic, "object");
    assert.equal(typeof r.json.probes, "object");
  });

  test("ten wrong operator keys in a minute lock wrong keys out; the right key always gets in", async () => {
    for (let i = 0; i < 10; i++) {
      assert.equal((await ask(locked, { "X-Track-Admin": `wrong-operator-key-${i}-0123456789abcdef` })).status, 401, `attempt ${i + 1}`);
      assert.equal((await ask(locked, { "X-Track-Admin": OPERATOR_KEY })).status, 200);
    }
    const r = await ask(locked, { "X-Track-Admin": "wrong-operator-key-10-0123456789abcdef" });
    assert.deepEqual([r.status, r.json], [429, { error: "too many attempts" }]);
    assert.ok(Number(r.headers.get("retry-after")) > 0);
    assert.equal((await ask(locked, { "X-Track-Admin": OPERATOR_KEY })).status, 200);
  });

  test("with no operator key of 32 characters or more it is not there: 404, in development mode too", async () => {
    for (const s of [noOperatorKey, shortOperatorKey]) {
      for (const headers of [{}, { "X-Track-Admin": OPERATOR_KEY }, { "X-Track-Admin": OPERATOR_KEY.slice(0, 31) }, { "X-API-Key": APP_KEY }] as Record<string, string>[]) {
        const r = await ask(s, headers);
        assert.deepEqual([r.status, r.json], [404, { error: "not found" }], JSON.stringify(headers));
      }
    }
  });

  test("it answers with the tracker switched off, and on a server with no app key (whose API is 503)", async () => {
    assert.equal((await ask(trackerOff, { "X-Track-Admin": OPERATOR_KEY })).status, 200);
    assert.equal((await ask(noAppKey, { "X-Track-Admin": OPERATOR_KEY })).status, 200);
    const version = await api(noAppKey, "/api/version", { headers: { "X-Track-Admin": OPERATOR_KEY } });
    assert.deepEqual([version.status, version.json], [503, { error: "not configured" }]);
  });

  test("on the tracker's hostname it is not there, like the rest of the API", async () => {
    const r = await ask(checked, { "X-Track-Admin": OPERATOR_KEY, "X-Forwarded-Host": TRACK_HOST });
    assert.equal(r.status, 404);
    assert.equal(r.json?.traffic, undefined, "nothing of the answer");
  });

  test("a caller it turns away is answered before a body is read; the operator's is read as it always was", async () => {
    // A quarter of a megabyte announced and never sent: answered all the same, so it was not waited for.
    const refused: [Server, Record<string, string>, number][] = [
      [checked, {}, 401],
      [checked, { "X-Track-Admin": `${OPERATOR_KEY}x` }, 401],
      [checked, { "X-API-Key": APP_KEY }, 401],
      [noOperatorKey, { "X-Track-Admin": OPERATOR_KEY }, 404],
    ];
    for (const [server, headers, status] of refused) {
      assert.match(await headOnly(server, "/api/monitor/diag", 250_000, headers, "GET"), new RegExp(`^HTTP/1\\.1 ${status} `), JSON.stringify(headers));
    }
    // With the operator key its body is read before anything else, as it always was: not JSON, 400.
    const request = (key: string) =>
      [`GET /api/monitor/diag HTTP/1.1`, "Host: 127.0.0.1", `X-Track-Admin: ${key}`, `X-Forwarded-For: ${nextIp()}`, "Content-Type: application/json", "Content-Length: 9", "Connection: close", "", "{not json"].join("\r\n");
    assert.match(await rawAnswer(checked, request(OPERATOR_KEY)), /^HTTP\/1\.1 400 [^]*\r\n\r\n\{"error":"invalid JSON body"\}$/);
    assert.match(await rawAnswer(checked, request(`${OPERATOR_KEY}y`)), /^HTTP\/1\.1 401 [^]*\r\n\r\n\{"error":"unauthorized"\}$/);
  });
});

// Journey: the user (or a fuzzer) sends malformed inputs — the proxy must reject
// with a 400 and a JSON `error`, before spending any upstream quota.
describe("negative / input validation (400s)", () => {
  const cases: { name: string; path: string; method?: string; body?: unknown }[] = [
    { name: "aircraft: missing lat/lon", path: "/api/aircraft" },
    { name: "aircraft: out-of-range lat", path: "/api/aircraft?lat=200&lon=-74" },
    { name: "aircraft: out-of-range lon", path: "/api/aircraft?lat=40&lon=999" },
    { name: "flight: bad ident (space)", path: "/api/flight/bad%20ident" },
    { name: "place/search: q too short", path: "/api/place/search?q=a" },
    {
      name: "place/search: q too long",
      path: `/api/place/search?q=${"x".repeat(257)}`,
    },
    { name: "directions: missing coords", path: "/api/directions" },
    {
      name: "directions: out-of-range dest",
      path: "/api/directions?olat=40&olon=-74&dlat=200&dlon=-73",
    },
    {
      name: "route-conditions (GET): missing bbox",
      path: "/api/route-conditions",
    },
    {
      name: "route-conditions (GET): bbox too large (>3°)",
      path: "/api/route-conditions?minLat=40&minLon=-78&maxLat=45&maxLon=-74",
    },
    {
      name: "route-conditions (GET): reversed bbox out of range",
      path: "/api/route-conditions?minLat=41&minLon=-74&maxLat=40&maxLon=-75",
    },
    { name: "aircraft-heat: bbox too large (>6°)", path: "/api/aircraft-heat?minLat=40&minLon=-80&maxLat=48&maxLon=-74" },
    {
      name: "routes (PUT): invalid id",
      path: "/api/routes/bad%20id",
      method: "PUT",
      body: { waypoints: [{ lat: 40, lon: -74 }, { lat: 41, lon: -73 }] },
    },
    {
      name: "routes (PUT): fewer than 2 waypoints",
      path: "/api/routes/r1",
      method: "PUT",
      body: { waypoints: [{ lat: 40, lon: -74 }] },
    },
  ];

  for (const c of cases) {
    test(`400 — ${c.name}`, async () => {
      const r = await api(srv, c.path, { method: c.method, body: c.body });
      assert.equal(r.status, 400);
      assert.equal(typeof r.json.error, "string");
    });
  }

  test("400 — route-conditions (POST): single-point polyline", async () => {
    const r = await api(srv, "/api/route-conditions", {
      method: "POST",
      body: { polyline: [{ lat: 40, lon: -74 }] },
    });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /polyline/i);
  });

  test("400 — route-conditions (POST): too many polyline points (>2000)", async () => {
    const polyline = Array.from({ length: 2001 }, (_, i) => ({
      lat: 40 + i * 1e-6,
      lon: -74 + i * 1e-6,
    }));
    const r = await api(srv, "/api/route-conditions", {
      method: "POST",
      body: { polyline },
    });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /too many points/i);
  });

  test("400 — routes (PUT): more than 25 waypoints", async () => {
    const waypoints = Array.from({ length: 26 }, (_, i) => ({
      lat: 40 + i * 0.01,
      lon: -74,
    }));
    const r = await api(srv, "/api/routes/r2", { method: "PUT", body: { waypoints } });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /waypoints/i);
  });
});

// Journey: framework-level failures the app must receive as clean JSON, not an
// HTML error page or a dropped connection.
describe("error envelopes", () => {
  test("unknown /api path → 404 { error: 'not found' }", async () => {
    const r = await api(srv, "/api/does-not-exist");
    assert.equal(r.status, 404);
    assert.equal(r.json.error, "not found");
  });

  test("malformed JSON body → 400 { error: 'invalid JSON body' }", async () => {
    const r = await api(srv, "/api/route-conditions", {
      method: "POST",
      body: '{"polyline": [', // truncated → parse failure
      headers: { "Content-Type": "application/json" },
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "invalid JSON body");
  });

  test("oversized body (>256kb) → 413 { error: 'request body too large' }", async () => {
    const big = `{"x":"${"a".repeat(300_000)}"}`;
    const r = await api(srv, "/api/route-conditions", {
      method: "POST",
      body: big,
      headers: { "Content-Type": "application/json" },
    });
    assert.equal(r.status, 413);
    assert.equal(r.json.error, "request body too large");
  });
});

// Journey: an optional provider isn't configured. The app must still get a
// well-formed, documented response — this is the real user-facing contract that
// keeps the rest of the app working when a key is missing.
describe("graceful degradation — providers unconfigured", () => {
  const polyline = [
    { lat: 40.0, lon: -74.0 },
    { lat: 40.5, lon: -74.5 },
  ];

  test("route-fuel without TomTom → 200 { stations:[], configured:false }", async () => {
    const r = await api(srv, "/api/route-fuel", { method: "POST", body: { polyline } });
    assert.equal(r.status, 200);
    assert.equal(r.json.configured, false);
    assert.ok(Array.isArray(r.json.stations));
    assert.equal(r.json.stations.length, 0);
  });

  test("place/search without Apple Maps → clean 5xx JSON error (no crash/leak)", async () => {
    const r = await api(srv, "/api/place/search?q=Boston");
    assert.ok(r.status >= 500 && r.status < 600, `got ${r.status}`);
    assert.equal(typeof r.json.error, "string");
  });

  test("directions without Apple Maps → clean 5xx JSON error", async () => {
    const r = await api(
      srv,
      "/api/directions?olat=40&olon=-74&dlat=41&dlon=-73"
    );
    assert.ok(r.status >= 500 && r.status < 600, `got ${r.status}`);
    assert.equal(typeof r.json.error, "string");
  });

  test("route-recommendation with no routes → 200 with weights, empty list", async () => {
    const r = await api(srv, "/api/route-recommendation");
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json.routes));
    assert.equal(r.json.recommended, null);
    assert.equal(typeof r.json.weights, "object");
    // No weather provider → the forecast roll-up says so, rather than "loading".
    assert.deepEqual(r.json.forecast, { status: "off", pending: 0, failed: 0, horizonDays: 15 });
  });
});

// Journey: Waze reports are optional and come with a warning. Only when Waze is switched on
// AND has a key does GET /api/version credit Waze (the app shows Waze-derived items only then),
// does the start-up log print the warning and does the saved-route police overlay count Waze
// reports. These servers make no outbound call: nothing below asks for incidents or the Waze
// heat, and the Waze endpoint is a local port nobody listens on.
describe("Waze reports: credited, warned about and counted only when switched on and configured", () => {
  const NOWHERE = "http://127.0.0.1:9/waze";
  /** The start-up lines, once the last of them (the ADS-B check, printed after the Waze line)
   *  has arrived. */
  async function startupLog(s: Server): Promise<string> {
    const deadline = Date.now() + 5_000;
    while (!s.log().includes("ADSBExchange:") && Date.now() < deadline) await delay(50);
    assert.ok(s.log().includes("ADSBExchange:"), s.log());
    return s.log();
  }
  async function wazeCredited(s: Server): Promise<boolean> {
    const r = await api(s, "/api/version");
    assert.equal(r.status, 200);
    return (r.json.credits as { id: string }[]).some((c) => c.id === "waze");
  }

  test("on and configured: Waze is credited, and the start-up log carries the warning", async () => {
    const on = await startServer({ WAZE_ENABLED: "true", WAZE_API_KEY: "test-waze-key", WAZE_WRAPPER_URL: NOWHERE });
    try {
      assert.equal(await wazeCredited(on), true);
      assert.ok((await startupLog(on)).includes(`  Waze reports:     on. ${WAZE_NOTICE}`));
    } finally {
      on.stop();
    }
  });

  test("on without a key, a key while off, or neither: no credit and no warning", async () => {
    for (const env of [{ WAZE_ENABLED: "true" }, { WAZE_API_KEY: "test-waze-key" }, {}]) {
      const s = await startServer({ ...env, WAZE_WRAPPER_URL: NOWHERE });
      try {
        assert.equal(await wazeCredited(s), false, JSON.stringify(env));
        const log = await startupLog(s);
        assert.ok(!log.includes("Waze reports:") && !log.includes(WAZE_NOTICE), log);
      } finally {
        s.stop();
      }
    }
  });

  // The saved-route police overlay adds the Waze reports kept in aircraft-heat.json to the
  // police aircraft. While Waze is off it leaves them out, even those kept from when it was on.
  test("the route police overlay counts Waze reports only while Waze is on and configured", async () => {
    const now = Date.now();
    const polyline = Array.from({ length: 11 }, (_, i) => ({ lat: 41.25, lon: -92 + i * 0.01 }));
    const seed = (dir: string) => {
      writeFileSync(
        join(dir, "saved-routes.json"),
        JSON.stringify({
          routes: [
            {
              id: "r1", name: "r1", waypoints: [polyline[0], polyline[10]], polyline,
              distanceMeters: 8_400, durationSeconds: 400, builtAt: now, events: [],
            },
          ],
        })
      );
      // One cell on the route: 2 police aircraft sightings and 5 Waze police reports.
      writeFileSync(
        join(dir, "aircraft-heat.json"),
        JSON.stringify({
          cells: [
            {
              lat: 41.275, lon: -91.975, total: 7, military: 0, police: 2, government: 0, interesting: 0,
              policeIncident: 5, patrol: 0, wazeRate: 0, wazeRateAt: now, lastSeen: now,
            },
          ],
        })
      );
    };
    async function overlay(env: Record<string, string>): Promise<number[]> {
      const s = await startServer({ ...env, WAZE_WRAPPER_URL: NOWHERE }, seed);
      try {
        const r = await api(s, "/api/route-police-presence?id=r1");
        assert.equal(r.status, 200, JSON.stringify(r.json));
        return (r.json.cells as { intensity: number }[]).map((c) => c.intensity);
      } finally {
        s.stop();
      }
    }
    assert.deepEqual(await overlay({}), [2]);
    assert.deepEqual(await overlay({ WAZE_ENABLED: "true" }), [2]); // on, but no key
    assert.deepEqual(await overlay({ WAZE_ENABLED: "true", WAZE_API_KEY: "test-waze-key" }), [7]);
  });
});

// Journey: the app asks for a recommendation for a planned departure. With saved routes on
// disk but no weather provider, each route must still carry a forecast-coverage block that
// says "off" — the contract that lets a client tell "no weather" from "forecast loading".
// (The loading → ready path needs an upstream and is covered in monitorWeather.test.ts.)
describe("route recommendation — forecast coverage + incident delay (seeded routes)", () => {
  let seeded: Server;
  const line = (lat: number, lon0: number, lon1: number) =>
    Array.from({ length: 41 }, (_, i) => ({ lat, lon: lon0 + ((lon1 - lon0) * i) / 40 }));
  const route = (id: string, lat: number) => ({
    id,
    name: id,
    waypoints: [{ lat, lon: -90 }, { lat, lon: -94 }],
    polyline: line(lat, -90, -94),
    distanceMeters: 340_000,
    durationSeconds: 12_000,
    builtAt: Date.now(),
    events: [],
  });
  before(async () => {
    seeded = await startServer({ TRACK_ADMIN_KEY: OPERATOR_KEY }, (dir) => {
      writeFileSync(
        join(dir, "saved-routes.json"),
        JSON.stringify({ routes: [route("north", 41.25), route("south", 35.25)] })
      );
      // A stats row as an older server wrote it: no incidentDelaySamples. 4000 s of
      // delay over 40 samples on one cell of the "north" route → a mean of 100 s.
      writeFileSync(
        join(dir, "route-stats.json"),
        JSON.stringify({
          segs: [
            {
              key: "82:-184", lat: 41.25, lon: -91.75,
              airSamples: 0, airHits: 0, groundSamples: 0, groundHits: 0,
              incidentSamples: 40, accidentHits: 2, roadworksHits: 0, incidentDelaySum: 4000,
              trafficSamples: 0, trafficHits: 0,
              firstSampled: Date.now() - 864e5, lastSampled: Date.now(), lastDecay: Date.now(),
            },
          ],
        })
      );
    });
  });
  after(() => seeded?.stop());

  test("each route carries axes.weather.forecast; without a provider it reads 'off'", async () => {
    const depart = new Date(Date.now() + 864e5).toISOString();
    const r = await api(seeded, `/api/route-recommendation?departISO=${encodeURIComponent(depart)}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.routes.length, 2);
    for (const rt of r.json.routes) {
      assert.equal(rt.axes.weather.health, "off");
      assert.deepEqual(rt.axes.weather.forecast, {
        status: "off",
        segmentDays: 0,
        withForecast: 0,
        withoutForecast: 0,
        pending: 0,
        failed: 0,
        beyondHorizon: 0,
        oldestAgeSec: null,
      });
    }
    assert.deepEqual(r.json.forecast, { status: "off", pending: 0, failed: 0, horizonDays: 15 });
  });

  test("a pre-fix stats file boots with its mean incident delay intact", async () => {
    const r = await api(seeded, "/api/route-recommendation");
    const delay = Object.fromEntries(r.json.routes.map((rt: any) => [rt.id, rt.eta.incidentDelaySec]));
    assert.deepEqual(delay, { north: 100, south: 0 });
    const st = await api(seeded, "/api/monitor/status");
    assert.ok(Math.abs(st.json.routeStats.incidentSamples - 40) < 1e-3);
    assert.ok(Math.abs(st.json.routeStats.incidentDelaySamples - 40) < 1e-3);
  });

  test("diag with a saved route but no keys: the delay provider is 'not configured', not 'down'", async () => {
    const r = await diag(seeded);
    assert.equal(r.status, 200);
    assert.equal(r.json.incidentDelay.configured, false);
    assert.deepEqual(r.json.incidentDelay.probe, r.json.tomtomIncidentKey); // the same live probe
    assert.equal(r.json.incidentDelay.probe.ok, false);
    assert.ok(Math.abs(r.json.incidentDelay.samples.withDelay - 40) < 1e-3);
    assert.equal(r.json.health.incidentDelayProviderDown, false);
  });
});

// Journey: the user picks a departure and the app asks for a recommendation. The first
// answer may be built before the forecast has arrived; the response must SAY so, and a
// moment later the same question must be answered on the forecast for every route — the
// behavior the forecast cache was rebuilt for. Monitor off, so the request alone has to
// trigger the warm; default limits, so this is what production does on a cold cache.
describe("live forecast over HTTP (fake Visual Crossing upstream)", () => {
  let live: Server;
  const routes = syntheticRoutes();
  const cells = allCells(routes).size;
  const DAY = 864e5;
  const rec = (depart: number) =>
    api(live, `/api/route-recommendation?departISO=${encodeURIComponent(new Date(depart).toISOString())}`);
  const forecastCache = async () => (await diag(live)).json.weather.forecast;
  /** Wait for the fire-and-forget warm a request kicked off to finish. */
  async function warmSettled(): Promise<any> {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const f = await forecastCache();
      if (f.inFlight === 0 && f.sinceBoot.fetched > 0) return f;
      assert.ok(Date.now() < deadline, `forecast warm did not settle: ${JSON.stringify(f)}`);
      await delay(50);
    }
  }
  before(async () => {
    live = await startServer(
      { VISUAL_CROSSING_KEY: "test-key", TRACK_ADMIN_KEY: OPERATOR_KEY },
      (dir) => writeFileSync(join(dir, "saved-routes.json"), JSON.stringify({ routes })),
      FAKE_VISUAL_CROSSING
    );
  });
  after(() => live?.stop());

  const depart = Date.now() + 2 * DAY;

  test("the first answer says the forecast is still loading, route by route", async () => {
    const r = await rec(depart);
    assert.equal(r.status, 200);
    assert.equal(r.json.forecast.status, "loading");
    assert.equal(r.json.forecast.horizonDays, 15);
    assert.equal(r.json.routes.length, 3);
    let pending = 0;
    for (const rt of r.json.routes) {
      const f = rt.axes.weather.forecast;
      const expected = routeCells(routes.find((x) => x.id === rt.id)!).size;
      assert.equal(f.status, "loading", rt.id);
      assert.equal(f.segmentDays, expected, rt.id); // one segment-day per cell of the route
      assert.deepEqual([f.pending, f.withForecast, f.failed, f.beyondHorizon], [expected, 0, 0, 0], rt.id);
      assert.equal(rt.axes.weather.horizon, false, rt.id);
      pending += f.pending;
    }
    assert.equal(r.json.forecast.pending, pending);
  });

  test("the very next answer is built on the forecast for every route", async () => {
    await warmSettled();
    const r = await rec(depart); // request #2 for this departure
    assert.equal(r.json.forecast.status, "ready");
    assert.deepEqual([r.json.forecast.pending, r.json.forecast.failed], [0, 0]);
    for (const rt of r.json.routes) {
      const f = rt.axes.weather.forecast;
      assert.equal(f.status, "ready", rt.id);
      assert.equal(f.withForecast, f.segmentDays, rt.id);
      assert.equal(f.withoutForecast, 0, rt.id);
      assert.equal(rt.axes.weather.horizon, true, rt.id);
    }
  });

  test("it took one upstream request per route cell — one record each", async () => {
    const f = await warmSettled();
    assert.equal(f.cells, cells);
    assert.equal(f.fresh, cells);
    assert.equal(f.sinceBoot.fetched, cells);
    assert.equal(f.sinceBoot.records, cells);
    assert.deepEqual([f.sinceBoot.failed, f.sinceBoot.deferred, f.sinceBoot.evicted], [0, 0, 0]);
    assert.equal(f.hourlyRemaining, f.hourlyCap - cells);
  });

  test("other departures in the window are ready on their FIRST request, at no upstream cost", async () => {
    const before = (await forecastCache()).sinceBoot.fetched;
    for (const days of [1, 4.5, 9]) {
      const r = await rec(Date.now() + days * DAY);
      assert.equal(r.json.forecast.status, "ready", `+${days}d`);
      for (const rt of r.json.routes)
        assert.equal(rt.axes.weather.forecast.withForecast, rt.axes.weather.forecast.segmentDays, `${rt.id} +${days}d`);
    }
    await delay(100); // give any (unexpected) warm a chance to show up in the counter
    assert.equal((await forecastCache()).sinceBoot.fetched, before);
  });

  test("a departure past the forecast window reads 'beyond-horizon', not 'loading'", async () => {
    const r = await rec(Date.now() + 40 * DAY);
    assert.deepEqual(
      [r.json.forecast.status, r.json.forecast.pending],
      ["beyond-horizon", 0]
    );
    for (const rt of r.json.routes) {
      const f = rt.axes.weather.forecast;
      assert.deepEqual([f.status, f.beyondHorizon, f.pending], ["beyond-horizon", f.segmentDays, 0], rt.id);
    }
  });
});

// Journey: the app asks about routes/trends that don't exist (or deletes one
// that's already gone). The contract is "no error, clean 404 / idempotent ok".
describe("not-found & idempotency", () => {
  test("DELETE unknown route → 200 { deleted: false }", async () => {
    const r = await api(srv, "/api/routes/never-existed", { method: "DELETE" });
    assert.equal(r.status, 200);
    assert.equal(r.json.deleted, false);
  });

  test("route-trend for unknown id → 404 { error: 'route not found' }", async () => {
    const r = await api(srv, "/api/route-trend?id=never-existed");
    assert.equal(r.status, 404);
    assert.equal(r.json.error, "route not found");
  });

  test("route-police-presence for unknown id → 404", async () => {
    const r = await api(srv, "/api/route-police-presence?id=never-existed");
    assert.equal(r.status, 404);
    assert.equal(r.json.error, "route not found");
  });

  test("POST /api/route-observation unknown route → 404 'route not found'", async () => {
    // Confirms the endpoint is registered (its 'route not found' is distinct from the
    // catch-all /api 'not found') and validates route existence before recording anything.
    // The happy path needs a saved route, which requires Apple Maps to build a polyline —
    // not available keyless — so the calibration math itself is unit-tested separately.
    const r = await api(srv, "/api/route-observation", {
      method: "POST",
      body: { routeId: "never-existed", observedSec: 100000, freeFlowSec: 90000 },
    });
    assert.equal(r.status, 404);
    assert.equal(r.json.error, "route not found");
  });
});

// Journey: an abusive client floods the proxy. The per-IP limiter must start
// returning 429 with standard RateLimit headers once the window is exhausted.
describe("rate limiting (boundary)", () => {
  test("a single IP exceeding 60 req/min starts getting 429s", async () => {
    const ip = "198.51.100.9"; // pinned: all of these share one bucket
    const statuses: number[] = [];
    let limited: Res | null = null;
    for (let i = 0; i < 75; i++) {
      const r = await api(srv, "/api/version", { ip });
      statuses.push(r.status);
      if (r.status === 429 && !limited) limited = r;
    }
    assert.ok(statuses.includes(200), "expected some requests to succeed");
    assert.ok(statuses.includes(429), "expected the cap to start returning 429");
    // Standard headers advertise the limit so a well-behaved client can back off.
    const hasHeader =
      limited!.headers.get("ratelimit-limit") !== null ||
      limited!.headers.get("ratelimit") !== null ||
      limited!.headers.get("retry-after") !== null;
    assert.ok(hasHeader, "429 should carry a RateLimit/Retry-After header");
  });
});

// Journey: production runs with the X-API-Key gate ON. A second instance proves
// the gate rejects keyless calls, accepts the right key, and keeps /health open.
describe("auth gate (REQUIRE_API_KEY=true)", () => {
  let gated: Server;
  before(async () => {
    gated = await startServer({ REQUIRE_API_KEY: "true", API_ACCESS_KEY: "test-secret" });
  });
  after(() => gated?.stop());

  test("no key → 401 { error: 'unauthorized' }", async () => {
    const r = await api(gated, "/api/version");
    assert.equal(r.status, 401);
    assert.equal(r.json.error, "unauthorized");
  });

  test("correct X-API-Key → 200", async () => {
    const r = await api(gated, "/api/version", {
      headers: { "X-API-Key": "test-secret" },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.serverVersion, SERVER_VERSION);
  });

  test("/api/health stays open without a key", async () => {
    const r = await api(gated, "/api/health");
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
  });
});

// Journey: the live trip tracker. A phone uploads fixes to /api/track/ingest, the operator
// approves it through /api/track/admin, and the public reads a page and a feed under
// /track/ (or at the root of the tracker's own hostname). The tracker mounts ahead of the
// rest of the API with its own headers, body limit and auth, so these also prove that it
// leaves the existing API alone. The real numbers engine sits behind the feed, but these
// uploads fall outside the public window and are placed mid-Atlantic, so the public feed
// only ever says "before the start" and an approved, visible car is "armed" — that is all
// these tests rely on (a preview link sees the drive on record). Fixes are stamped relative
// to the moment the test runs, so no assertion depends on the date or on where the route is.
describe("live tracker (/track + /api/track)", () => {
  const APP_KEY = "track-test-app-key";
  const ADMIN_KEY = "track-test-admin-key-0123456789abcdef"; // 37 characters: long enough to count
  const TRACK_HOST = "track.example.test"; // a name reserved for testing
  const DEVICE = "itest-device-primary-0001";
  const SPARE = "itest-device-spare-00002";

  // A departure of the team's own, so that the server is not on the sample plan (which shows
  // none). Ten days ago: its public window has closed, as the uploads below need. The page
  // settings as the page was before the settings existed (testing/showAll.ts).
  const TRACK_DEPART = `${new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 19)}Z`;
  const baseEnv = { TRACK_ENABLED: "true", TRACK_HOST, TRACK_DEPART, ...SHOW_ALL };
  // Mirrors production: NODE_ENV=production, the app key and the operator key both set.
  const mainEnv = { ...baseEnv, NODE_ENV: "production", API_ACCESS_KEY: APP_KEY, TRACK_ADMIN_KEY: ADMIN_KEY };

  let dataDir: string;
  let main: Server;
  let prodNoKeys: Server;
  let dev: Server;
  let off: Server;
  /** As production, with none of the page's four settings: the quiet page. */
  let quiet: Server;

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "cannonballtracker-track-"));
    [main, prodNoKeys, dev, off, quiet] = await Promise.all([
      startServer(mainEnv, undefined, undefined, dataDir),
      // Production with neither key configured (the harness strips API_ACCESS_KEY).
      startServer({ ...baseEnv, NODE_ENV: "production", TRACK_ADMIN_KEY: "" }),
      // Local development: no app key, but an operator key.
      startServer({ ...baseEnv, NODE_ENV: "development", TRACK_ADMIN_KEY: ADMIN_KEY }),
      startServer({ ...mainEnv, TRACK_ENABLED: "false" }),
      startServer({ TRACK_ENABLED: "true", TRACK_HOST, TRACK_DEPART, NODE_ENV: "production", API_ACCESS_KEY: APP_KEY, TRACK_ADMIN_KEY: ADMIN_KEY }),
    ]);
  });
  after(() => {
    for (const s of [main, prodNoKeys, dev, off, quiet]) s?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const ingest = (server: Server, body: unknown, key: string | null = APP_KEY) =>
    api(server, "/api/track/ingest", { method: "POST", body, headers: key ? { "X-API-Key": key } : {} });
  const admin = (server: Server, body: Record<string, unknown>, key: string | null = ADMIN_KEY) =>
    api(server, "/api/track/admin", { method: "POST", body, headers: key ? { "X-Track-Admin": key } : {} });
  const onTrackHost = (server: Server, path: string) =>
    api(server, path, { headers: { "X-Forwarded-Host": TRACK_HOST } });
  const fix = (t: number, i = 0) => [t, 30.5 + i * 0.001, -45.25, 31.4, 6, 271, 0];
  const message = (dev: string, over: Record<string, unknown> = {}) => ({
    v: 1,
    dev,
    app: "1.3.4",
    sentAt: Date.now(),
    share: true,
    run: null,
    driver: null,
    pts: [],
    head: null,
    ...over,
  });
  const statusOf = async (server: Server) => (await admin(server, { action: "status" })).json;
  const deviceIn = (status: any, id: string) => status.devices.find((d: any) => d.id === id);

  // The batch the approved phone sends: two queued fixes and a newer head.
  const t0 = Date.now() - 60_000;
  const batch = () =>
    message(DEVICE, {
      run: { id: t0 - 1000, active: true },
      driver: { name: "Joe Example", since: t0 - 1000 },
      st: { fg: true, q: 0, bg: "always", awake: true, lastFixT: t0 + 20_000 },
      ev: [{ t: t0 - 1000, type: "start" }],
      pts: [fix(t0, 0), fix(t0 + 5000, 1)],
      head: fix(t0 + 20_000, 2),
    });

  describe("a server that sets none of the page's settings", () => {
    test("no departure, still pre past it, no stops before a run, no current speed; the status says what the page shows", async () => {
      const f = (await api(quiet, "/track/feed.json")).json;
      assert.deepEqual([f.state, f.plan.depart, f.speed.show, f.speed.now], ["pre", null, false, null]);
      const plan = (await api(quiet, "/track/plan.json")).json;
      assert.deepEqual([plan.depart, plan.sample, plan.routes.map((r: any) => r.stops.length)], [null, false, plan.routes.map(() => 0)]);
      assert.equal(f.plan.tag, plan.tag);
      const s = (await admin(quiet, { action: "status" })).json;
      assert.deepEqual(s.reveal, { departure: false, stops: "after-start", stopDetail: "name", speed: false });
      assert.deepEqual([s.overrides.showSpeed, s.overrides.speedSet], [false, undefined]);
      assert.equal(typeof s.plan.depart, "number", "the operator has the departure");
    });
  });

  describe("the public site", () => {
    test("GET /track/ is the page: 200 HTML that another site may frame", async () => {
      const r = await api(main, "/track/");
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type") ?? "", /^text\/html/);
      // It is a document, and it is the tracker (its script and styles), not a placeholder card.
      assert.match(r.json, /^\s*<!doctype html>/i);
      assert.match(r.json, /<script[^>]+src="track\.js"/);
      assert.match(r.json, /<link[^>]+href="track\.css"/);
      assert.equal(r.headers.get("x-frame-options"), null);
      const csp = r.headers.get("content-security-policy") ?? "";
      assert.ok(!csp.includes("frame-ancestors"), csp);
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /script-src 'self'(;|$)/);
      assert.match(csp, /connect-src 'self' https:\/\/tiles\.openfreemap\.org/);
      assert.match(csp, /object-src 'none'/);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.equal(r.headers.get("referrer-policy"), "no-referrer");
      assert.equal(r.headers.get("cross-origin-resource-policy"), "cross-origin");
      assert.equal(r.headers.get("x-robots-tag"), "noindex");
      assert.ok(r.headers.get("strict-transport-security"));
      assert.equal(r.headers.get("cache-control"), "no-cache"); // HTML is revalidated every time
      assert.equal(r.headers.get("x-powered-by"), null);
      // The page is for framing, not for reading by other sites' scripts.
      assert.equal(r.headers.get("access-control-allow-origin"), null);
    });

    test("the page's script and styles are revalidated on every use; the map library is kept for a day", async () => {
      // A viewer who opened the page just before a deploy must not run the old script
      // against the new feed, so nothing of the page itself may be reused unasked.
      for (const path of ["/track/track.js", "/track/track.css"]) {
        const r = await api(main, path);
        assert.equal(r.status, 200, path);
        assert.equal(r.headers.get("cache-control"), "no-cache", path);
        assert.ok((r.headers.get("etag") ?? "").length > 2, `${path} carries an ETag to revalidate against`);
        assert.equal(r.headers.get("x-frame-options"), null, path);
        // "Has it changed?" as a browser asks it. (The Cache-Control keeps Node's fetch from
        // turning the question into a forced reload, which gets the whole file again.)
        const again = await api(main, path, { headers: { "If-None-Match": r.headers.get("etag") ?? "", "Cache-Control": "max-age=0" } });
        assert.equal(again.status, 304, path);
      }
      const vendor = await api(main, "/track/vendor/maplibre-gl.js");
      assert.deepEqual([vendor.status, vendor.headers.get("cache-control")], [200, "public, max-age=86400"]);
    });

    test("the operator page cannot be framed by any site, on either hostname", async () => {
      const page = await api(main, "/track/");
      const policy = (r: Res): string[] => (r.headers.get("content-security-policy") ?? "").split(";").map((d) => d.trim());
      for (const [path, headers] of [
        ["/track/admin.html", {}],
        ["/track/admin.js", {}],
        ["/track/%61dmin.html", {}], // the same file, spelled differently
        ["/admin.html", { "X-Forwarded-Host": TRACK_HOST }],
        ["/admin.js", { "X-Forwarded-Host": TRACK_HOST }],
      ] as [string, Record<string, string>][]) {
        const r = await api(main, path, { headers });
        assert.equal(r.status, 200, path);
        assert.equal(r.headers.get("x-frame-options"), "DENY", path);
        // The page's own policy, with framing forbidden on top.
        assert.deepEqual(policy(r), [...policy(page), "frame-ancestors 'none'"], path);
        assert.equal(r.headers.get("cache-control"), "no-cache", path);
        assert.equal(r.headers.get("access-control-allow-origin"), null, path);
      }
    });

    test("the API next to it keeps its own headers (no framing)", async () => {
      const r = await api(main, "/api/health");
      assert.equal(r.status, 200);
      assert.equal(r.json.ok, true);
      assert.equal(r.headers.get("x-frame-options"), "SAMEORIGIN");
      assert.match(r.headers.get("content-security-policy") ?? "", /frame-ancestors 'self'/);
    });

    test("/track redirects to /track/ and keeps the query", async () => {
      const r = await fetch(`${main.url}/track?pv=abc`, { redirect: "manual" });
      assert.equal(r.status, 302);
      assert.equal(r.headers.get("location"), "/track/?pv=abc");
    });

    test("only GET and HEAD; an unknown file is a plain 404; nothing outside the folder is reachable", async () => {
      const post = await api(main, "/track/", { method: "POST", body: {} });
      assert.equal(post.status, 405);
      assert.equal(post.headers.get("allow"), "GET, HEAD");
      const missing = await api(main, "/track/no-such-file.js");
      assert.equal(missing.status, 404);
      assert.equal(missing.json, "Not found");
      assert.equal(missing.headers.get("x-frame-options"), null); // still the tracker answering
      for (const path of ["/track/%2e%2e/%2e%2e/package.json", "/track/.env", "/track/..%2f..%2fpackage.json"]) {
        assert.equal((await api(main, path)).status, 404, path);
      }
      const head = await fetch(`${main.url}/track/feed.json`, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
    });

    test("GET /track/feed.json: before the start, with nothing positional in it", async () => {
      const r = await api(main, "/track/feed.json");
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type") ?? "", /^application\/json/);
      assert.equal(r.headers.get("cache-control"), "public, max-age=5");
      const f = r.json;
      assert.ok(f.state === "pre" || f.state === "overdue", f.state);
      assert.equal(f.v, 1);
      assert.ok(typeof f.page === "string" && f.page.length > 0);
      assert.ok(Math.abs(f.now - Date.now()) < 60_000);
      assert.ok(f.pollSec >= 5);
      assert.ok(Number.isFinite(f.plan.depart) && f.plan.totalS > 0);
      assert.deepEqual([f.start, f.finish, f.pos, f.route, f.mi, f.time, f.driver, f.next, f.near], Array(9).fill(null));
      assert.deepEqual(f.path.tail, []);
      assert.equal(f.speed.show, true);
    });

    test("feed, path and plan may be read from any origin (a sandboxed frame makes the page's own requests cross-origin)", async () => {
      for (const path of ["/track/feed.json", "/track/path.json", "/track/plan.json", "/track/feed.json?pv=not-a-token"]) {
        const r = await api(main, path);
        assert.equal(r.headers.get("access-control-allow-origin"), "*", `${path} (${r.status})`);
      }
      for (const path of ["/feed.json", "/path.json", "/plan.json"]) {
        assert.equal((await onTrackHost(main, path)).headers.get("access-control-allow-origin"), "*", path);
      }
      // Not the health check, and not the two POST endpoints, whatever they answer.
      assert.equal((await api(main, "/track/health")).headers.get("access-control-allow-origin"), null);
      for (const r of [await ingest(main, message("itest-device-cors-check0")), await ingest(main, {}, null), await admin(main, { action: "status" }), await admin(main, { action: "status" }, null)]) {
        assert.equal(r.headers.get("access-control-allow-origin"), null, String(r.status));
      }
    });

    test("GET /track/path.json and /track/health", async () => {
      const p = await api(main, "/track/path.json?from=12");
      assert.equal(p.status, 200);
      assert.deepEqual(p.json.pts, []);
      assert.equal(typeof p.json.epoch, "number");
      for (const from of ["abc", "-5", "1e99"]) assert.equal((await api(main, `/track/path.json?from=${from}`)).status, 200, from);
      const h = await api(main, "/track/health");
      assert.equal(h.status, 200);
      assert.deepEqual(h.json, { ok: true });
      assert.equal(h.headers.get("cache-control"), "no-store");
    });

    test("GET /track/plan.json: the plan, cached by its tag", async () => {
      const r = await api(main, "/track/plan.json");
      assert.equal(r.status, 200);
      assert.equal(r.json.hidden, false);
      assert.ok(r.json.routes.length >= 1);
      for (const route of r.json.routes) {
        assert.ok(route.line.length >= 2 && Array.isArray(route.stops), route.id);
        assert.deepEqual(Object.keys(route).sort(), ["color", "id", "line", "miles", "name", "stops"]);
      }
      assert.ok(Number.isFinite(r.json.start.lat) && Number.isFinite(r.json.finish.lon));
      // The places behind the page's route bar: a name and a road mile each, in order,
      // and no coordinate.
      assert.ok(r.json.places.length >= 2);
      let lastMile = -1;
      for (const place of r.json.places) {
        assert.deepEqual(Object.keys(place).sort(), ["mi", "name"]);
        assert.ok(typeof place.name === "string" && place.name !== "" && place.mi >= lastMile, JSON.stringify(place));
        lastMile = place.mi;
      }
      // The credit for the lines, from the plan file's source block: what the page shows, no more.
      assert.deepEqual(Object.keys(r.json.source).sort(), ["attribution", "licence", "licenceUrl"]);
      assert.match(r.json.source.attribution, /OpenStreetMap contributors/);
      assert.equal(r.headers.get("cache-control"), "private, no-cache");
      // An address that names the body's tag is that body for good; any other tag is asked again.
      assert.match(r.json.tag, /^[0-9a-f]{16}$/);
      const keyed = await api(main, `/track/plan.json?tag=${encodeURIComponent(r.json.tag)}`);
      assert.equal(keyed.headers.get("cache-control"), "private, max-age=86400, immutable");
      const wrong = await api(main, "/track/plan.json?tag=0000000000000000");
      assert.deepEqual([wrong.status, wrong.headers.get("cache-control"), wrong.json.tag], [200, "private, no-cache", r.json.tag]);
      const etag = r.headers.get("etag") ?? "";
      assert.ok(etag.length > 2);
      const again = await api(main, "/track/plan.json", { headers: { "If-None-Match": etag } });
      assert.equal(again.status, 304);
    });

    test("on the tracker's own hostname the site lives at the root, and the API is not there", async () => {
      const page = await onTrackHost(main, "/");
      assert.equal(page.status, 200);
      // The same page as under /track/, with the same headers.
      assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
      assert.equal(page.json, (await api(main, "/track/")).json);
      assert.equal(page.headers.get("x-frame-options"), null);
      assert.equal(page.headers.get("x-robots-tag"), "noindex");
      assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);

      const feed = await onTrackHost(main, "/feed.json");
      assert.equal(feed.status, 200);
      assert.ok(feed.json.state === "pre" || feed.json.state === "overdue");
      assert.equal((await onTrackHost(main, "/health")).status, 200);

      // Nothing on that hostname ever reaches the app's API. (The bare health check answers on
      // every hostname: apiHardening.test.ts.)
      for (const path of ["/api/version", "/api/does-not-exist", "/api/track/status"]) {
        const r = await onTrackHost(main, path);
        assert.equal(r.status, 404, path);
        assert.notEqual(r.json?.ok, true, path);
      }
      // The upload endpoint is there (the phone may use either hostname), and it is POST only.
      const get = await onTrackHost(main, "/api/track/ingest");
      assert.deepEqual([get.status, get.headers.get("allow"), get.json], [405, "POST", { ok: false, error: "method not allowed" }]);
      // A /track/... link pasted onto the short hostname lands on the same page at the root,
      // and can never be turned into a redirect to another site.
      const moved = await fetch(`${main.url}/track/feed.json?pv=x`, { redirect: "manual", headers: { "X-Forwarded-Host": TRACK_HOST } });
      assert.deepEqual([moved.status, moved.headers.get("location")], [302, "/feed.json?pv=x"]);
      const sneaky = await fetch(`${main.url}/track//evil.example/`, { redirect: "manual", headers: { "X-Forwarded-Host": TRACK_HOST } });
      assert.deepEqual([sneaky.status, sneaky.headers.get("location")], [302, "/evil.example/"]);
      // The phone may upload through either hostname.
      const up = await api(main, "/api/track/ingest", {
        method: "POST",
        body: message("itest-device-on-track-host"),
        headers: { "X-API-Key": APP_KEY, "X-Forwarded-Host": TRACK_HOST },
      });
      assert.deepEqual([up.status, up.json.pub], [200, "unapproved"]);
    });

    test("200 rapid feed requests from one address are all answered (no per-address limit), and uploads still get through", async () => {
      const ip = "203.0.113.77";
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) {
        const burst = await Promise.all(Array.from({ length: 50 }, () => api(main, "/track/feed.json", { ip })));
        statuses.push(...burst.map((r) => r.status));
      }
      assert.equal(statuses.length, 200);
      assert.ok(statuses.every((s) => s === 200), `got ${[...new Set(statuses)].join(",")}`);
      const up = await api(main, "/api/track/ingest", {
        method: "POST",
        body: message("itest-device-during-burst"),
        headers: { "X-API-Key": APP_KEY },
        ip,
      });
      assert.equal(up.status, 200);
    });
  });

  describe("ingest and approval", () => {
    test("401 without the app key or with a wrong one", async () => {
      for (const key of [null, "not-the-key"]) {
        const r = await ingest(main, batch(), key);
        assert.equal(r.status, 401, String(key));
        assert.deepEqual(r.json, { ok: false, error: "unauthorized" });
      }
    });

    test("an unapproved device: 200, pub 'unapproved', nothing acknowledged and nothing stored", async () => {
      const r = await ingest(main, batch());
      assert.equal(r.status, 200);
      assert.equal(r.json.ok, true);
      assert.deepEqual([r.json.pub, r.json.ack, r.json.ackEv], ["unapproved", null, null]);
      assert.deepEqual(r.json.cfg, { sampleS: 5, flushS: 10, hbS: 30 });
      assert.ok(Math.abs(r.json.now - Date.now()) < 60_000);
      assert.match(r.headers.get("cache-control") ?? "", /no-store/);

      const status = await statusOf(main);
      const d = deviceIn(status, DEVICE);
      assert.deepEqual([d.approved, d.primary, d.points, d.lastFixT], [false, false, 0, null]);
      assert.match(d.code, /^[0-9A-F]{6}$/);
      assert.equal(d.driver, "Joe"); // the name is cut to the first word on the way in
      assert.equal(status.store.points, 0);
    });

    test("admin: wrong key 401, unknown action 400, a display code is not accepted as an id", async () => {
      assert.equal((await admin(main, { action: "status" }, "wrong-key-wrong-key-wrong-key-wrong-key")).status, 401);
      assert.equal((await admin(main, { action: "status" }, null)).status, 401);
      const unknown = await admin(main, { action: "self-destruct" });
      assert.deepEqual([unknown.status, unknown.json], [400, { ok: false, error: "unknown action" }]);
      const code = deviceIn(await statusOf(main), DEVICE).code;
      assert.equal((await admin(main, { action: "approve", id: code })).status, 400);
      assert.equal((await admin(main, { action: "approve", id: "never-seen-device-0001" })).status, 404);
    });

    test("approve through admin: the first approved device becomes the primary", async () => {
      const r = await admin(main, { action: "approve", id: DEVICE });
      assert.equal(r.status, 200);
      assert.deepEqual([r.json.ok, r.json.saved, r.json.device.approved, r.json.device.primary], [true, true, true, true]);
    });

    test("an approved device: pub 'armed', ack = the newest QUEUED fix (never head), and the fixes are stored", async () => {
      const r = await ingest(main, batch());
      assert.equal(r.status, 200);
      assert.equal(r.json.pub, "armed");
      assert.equal(r.json.ack, t0 + 5000); // head (t0 + 20 s) is newer, but it is not a sent backlog
      assert.equal(r.json.ackEv, t0 - 1000);
      const status = await statusOf(main);
      const d = deviceIn(status, DEVICE);
      assert.deepEqual([d.points, d.lastFixT, d.maxGapS], [3, t0 + 20_000, 15]);
      assert.deepEqual(d.run, { id: t0 - 1000, active: true });
      assert.equal(status.store.points, 3);
      assert.ok(status.store.bytes > 0 && status.store.lastAppend !== null);
      assert.equal(status.store.lastError, null);
    });

    test("the same batch again is acknowledged again but stores nothing new", async () => {
      const before = (await statusOf(main)).store;
      const r = await ingest(main, batch());
      assert.deepEqual([r.status, r.json.pub, r.json.ack, r.json.ackEv], [200, "armed", t0 + 5000, t0 - 1000]);
      const after = (await statusOf(main)).store;
      assert.deepEqual([after.points, after.bytes], [before.points, before.bytes]);
    });

    test("a bad point costs only itself; a heartbeat acknowledges nothing", async () => {
      const mixed = message(DEVICE, { run: { id: t0 - 1000, active: true }, driver: { name: "Joe", since: t0 - 1000 }, pts: [fix(t0 + 30_000, 3), [t0 + 31_000, 123.4, -45, 1, 1, 1, 0]] });
      const r = await ingest(main, mixed);
      assert.deepEqual([r.status, r.json.ack], [200, t0 + 31_000]); // the unusable one is settled too
      assert.equal(deviceIn(await statusOf(main), DEVICE).points, 4);
      const hb = await ingest(main, message(DEVICE, { run: { id: t0 - 1000, active: true }, driver: { name: "Joe", since: t0 - 1000 } }));
      assert.deepEqual([hb.status, hb.json.ack, hb.json.ackEv, hb.json.pub], [200, null, null, "armed"]);
    });

    test("malformed JSON → 400, an oversize body → 413, a bad envelope → 400: always JSON, never a stack", async () => {
      const cut = await ingest(main, '{"v":1,"dev":"');
      assert.deepEqual([cut.status, cut.json], [400, { ok: false, error: "invalid JSON body" }]);
      const big = await ingest(main, `{"v":1,"pad":"${"a".repeat(150_000)}"}`);
      assert.deepEqual([big.status, big.json], [413, { ok: false, error: "request body too large" }]);
      for (const bad of [{}, message("short"), message(DEVICE, { v: 2 }), message(DEVICE, { share: "yes" }), [1, 2]]) {
        const r = await ingest(main, bad);
        assert.equal(r.status, 400, JSON.stringify(bad));
        assert.equal(r.json.ok, false);
        assert.equal(typeof r.json.error, "string");
      }
      const adminCut = await admin(main, '{"action":' as unknown as Record<string, unknown>);
      assert.deepEqual([adminCut.status, adminCut.json], [400, { ok: false, error: "invalid JSON body" }]);
    });

    test("only POST is an upload or an operator command: every other method gets the tracker's own 405", async () => {
      for (const path of ["/api/track/ingest", "/api/track/admin"]) {
        // OPTIONS is the one Express would otherwise answer by itself (200, "Allow: POST",
        // none of the hardening headers); the others would fall through to the API's 404.
        for (const method of ["OPTIONS", "GET", "PUT", "DELETE"]) {
          const what = `${method} ${path}`;
          const r = await api(main, path, { method, headers: { "X-API-Key": APP_KEY, "X-Track-Admin": ADMIN_KEY } });
          assert.deepEqual([r.status, r.json], [405, { ok: false, error: "method not allowed" }], what);
          assert.equal(r.headers.get("allow"), "POST", what);
          // The same hardening as the POST replies of these endpoints.
          assert.equal(r.headers.get("x-powered-by"), null, what);
          assert.equal(r.headers.get("x-content-type-options"), "nosniff", what);
          assert.equal(r.headers.get("x-frame-options"), "SAMEORIGIN", what);
          assert.ok(r.headers.get("strict-transport-security"), what);
          assert.match(r.headers.get("cache-control") ?? "", /no-store/, what);
          assert.equal(r.headers.get("access-control-allow-origin"), null, what);
        }
      }
      const post = await ingest(main, message(DEVICE, { run: { id: t0 - 1000, active: true }, driver: { name: "Joe", since: t0 - 1000 } }));
      assert.deepEqual([post.status, post.headers.get("x-frame-options"), post.headers.get("x-powered-by")], [200, "SAMEORIGIN", null]);
    });

    test("the in-car switch: share:false hides the car (feed, path and plan), share:true brings it back", async () => {
      const state = { run: { id: t0 - 1000, active: true }, driver: { name: "Joe", since: t0 - 1000 } };
      const hidden = await ingest(main, message(DEVICE, { ...state, share: false }));
      assert.deepEqual([hidden.status, hidden.json.pub], [200, "hidden"]);
      assert.equal(deviceIn(await statusOf(main), DEVICE).share, false);

      // An approved phone's switch is the car's (here the primary's; the spare's is tested
      // further down): the public sees what the operator's hide shows.
      const feed = (await api(main, "/track/feed.json")).json;
      assert.equal(feed.state, "paused");
      assert.deepEqual([feed.pos, feed.route, feed.mi, feed.start], Array(4).fill(null));
      assert.deepEqual((await api(main, "/track/path.json")).json, { epoch: 0, from: 0, pts: [] });
      const plan = await api(main, "/track/plan.json");
      if (plan.status === 200) {
        assert.deepEqual([plan.json.hidden, plan.json.routes, plan.json.places, plan.json.start, plan.json.finish], [true, [], [], null, null]);
        assert.equal(plan.headers.get("cache-control"), "no-store");
        assert.ok(!/"lat"|"lon"|"line"/.test(JSON.stringify(plan.json)));
      }

      // A request the phone gave up on a minute before the hide gets through after it: it
      // says "sharing", and it cannot switch sharing back on.
      const stale = await ingest(main, message(DEVICE, { ...state, sentAt: t0 }));
      assert.deepEqual([stale.status, stale.json.pub], [200, "hidden"]);
      assert.equal(deviceIn(await statusOf(main), DEVICE).share, false);
      assert.equal((await api(main, "/track/feed.json")).json.state, "paused");

      const shown = await ingest(main, message(DEVICE, state));
      assert.equal(shown.json.pub, "armed");
      const back = (await api(main, "/track/feed.json")).json;
      assert.ok(back.state === "pre" || back.state === "overdue", back.state);
      const planBack = await api(main, "/track/plan.json");
      if (planBack.status === 200) assert.equal(planBack.json.hidden, false);
    });
  });

  describe("operator controls", () => {
    test("hide: the feed says paused and neither feed, path nor plan carries a coordinate; show restores", async () => {
      const hide = await admin(main, { action: "hide" });
      assert.deepEqual([hide.status, hide.json.hidden], [200, true]);

      const feed = (await api(main, "/track/feed.json")).json;
      assert.equal(feed.state, "paused");
      assert.deepEqual([feed.pos, feed.route, feed.mi, feed.next, feed.near, feed.start], Array(6).fill(null));
      assert.deepEqual(feed.path, { epoch: 0, n: 0, tail: [] });
      assert.deepEqual((await api(main, "/track/path.json")).json, { epoch: 0, from: 0, pts: [] });
      const plan = await api(main, "/track/plan.json");
      if (plan.status === 200) {
        assert.deepEqual([plan.json.hidden, plan.json.routes, plan.json.places, plan.json.start, plan.json.finish], [true, [], [], null, null]);
        assert.equal(plan.headers.get("cache-control"), "no-store");
        assert.equal(plan.headers.get("access-control-allow-origin"), "*");
        assert.ok(!/"lat"|"lon"|"line"/.test(JSON.stringify(plan.json)));
      }
      assert.equal((await ingest(main, message(DEVICE, { run: { id: t0 - 1000, active: true }, driver: { name: "Joe", since: t0 - 1000 } }))).json.pub, "hidden");

      const show = await admin(main, { action: "show" });
      assert.equal(show.json.hidden, false);
      const back = (await api(main, "/track/feed.json")).json;
      assert.ok(back.state === "pre" || back.state === "overdue", "hide/show takes effect at once, not after the cache");
    });

    test("preview: a signed link sees past 'hide', is never cached, and dies when rotated", async () => {
      await admin(main, { action: "hide" });
      const minted = await admin(main, { action: "previewToken", hours: 1 });
      assert.equal(minted.status, 200);
      assert.match(minted.json.token, /^\d+\.\d+\.[0-9a-f]{64}$/);
      assert.ok(minted.json.expires > Date.now() + 3_500_000 && minted.json.expires < Date.now() + 3_700_000);
      const pv = encodeURIComponent(minted.json.token);

      const preview = await api(main, `/track/feed.json?pv=${pv}`);
      assert.equal(preview.status, 200);
      assert.equal(preview.headers.get("cache-control"), "no-store");
      // Whatever the preview shows (the stub: "before the start"; the numbers engine: the
      // rehearsal run), it is not the public's "paused".
      assert.ok(!["paused", "off"].includes(preview.json.state), "preview ignores the public gate");
      assert.equal((await api(main, `/track/path.json?pv=${pv}`)).headers.get("cache-control"), "no-store");
      // The public body is untouched by a preview request made a moment earlier.
      assert.equal((await api(main, "/track/feed.json")).json.state, "paused");

      // A token that was tampered with, or made up, is simply the public view.
      const forged = minted.json.token.replace(/^\d+/, (ms: string) => String(Number(ms) + 86_400_000));
      for (const bad of [forged, "123.0." + "0".repeat(64), "nonsense", ""]) {
        const r = await api(main, `/track/feed.json?pv=${encodeURIComponent(bad)}`);
        assert.equal(r.json.state, "paused", bad);
        assert.equal(r.headers.get("cache-control"), "public, max-age=5", bad);
      }
      for (const hours of [0, -1, 73, "12"]) assert.equal((await admin(main, { action: "previewToken", hours })).status, 400, String(hours));

      const rotated = await admin(main, { action: "rotatePreview" });
      assert.equal(rotated.status, 200);
      assert.equal((await api(main, `/track/feed.json?pv=${pv}`)).json.state, "paused");
      await admin(main, { action: "show" });
    });

    test("set: values are validated, text is sanitised, a typo is refused, and the feed follows", async () => {
      const ok = await admin(main, { action: "set", driver: "Tom Smith <b>", note: "  Fuel‮ stop,\n back soon  ", showSpeed: false, delayS: 30, cfg: { flushS: 20 } });
      assert.equal(ok.status, 200);
      assert.deepEqual(
        [ok.json.overrides.driver, ok.json.overrides.note, ok.json.overrides.showSpeed, ok.json.overrides.delayS, ok.json.cfg.flushS],
        ["Tom", "Fuel stop, back soon", false, 30, 20]
      );
      const feed = (await api(main, "/track/feed.json")).json;
      assert.deepEqual([feed.note, feed.speed.show], ["Fuel stop, back soon", false]);
      assert.equal((await ingest(main, message(DEVICE, { run: { id: t0 - 1000, active: true }, driver: { name: "Joe", since: t0 - 1000 } }))).json.cfg.flushS, 20);

      const refused: Record<string, unknown>[] = [
        { showspeed: true }, // typo
        { delayS: -1 },
        { delayS: "30" },
        { etaMode: "warp" },
        { start: 1_795_676_400 }, // seconds, not milliseconds
        { cfg: { flushS: 1 } },
        { cfg: { nope: 5 } },
        { finish: Date.now(), unfinish: true },
        { liveFrom: Date.now() + 10_000, liveUntil: Date.now() },
        {},
      ];
      for (const fields of refused) {
        const r = await admin(main, { action: "set", ...fields });
        assert.equal(r.status, 400, JSON.stringify(fields));
        assert.equal(typeof r.json.error, "string");
      }
      // Back to the defaults for the tests that follow.
      const reset = await admin(main, { action: "set", driver: null, note: null, showSpeed: true, delayS: 0, cfg: { flushS: 10 } });
      assert.deepEqual([reset.json.overrides.driver, reset.json.overrides.note, reset.json.cfg.flushS], [null, null, 10]);
    });

    test("unfinish: clears a forced finish and records when it was issued, so a finish detected before then stays undone", async () => {
      assert.equal((await statusOf(main)).overrides.noAutoFinishBefore, null);
      // With no run on the public page a finish would finish the real one as it starts: asked first.
      const asked = await admin(main, { action: "set", finish: Date.now() - 60_000 });
      assert.deepEqual([asked.status, asked.json.ok, asked.json.guard], [409, false, true]);
      assert.equal((await statusOf(main)).overrides.finish, null, "refused, so nothing is set");
      const forced = await admin(main, { action: "set", finish: Date.now() - 60_000, force: true });
      assert.equal(typeof forced.json.overrides.finish, "number");

      const before = Date.now();
      const r = await admin(main, { action: "set", unfinish: true });
      assert.deepEqual([r.status, r.json.ok, r.json.saved, r.json.overrides.finish], [200, true, true, null]);
      // The engine ignores every fix at or before this moment when it looks for a finish
      // (LiveOverrides.noAutoFinishBefore); without it only a hand-forced finish could be undone.
      const stamp = r.json.overrides.noAutoFinishBefore;
      assert.ok(stamp >= before - 5000 && stamp <= Date.now() + 5000, String(stamp));
      assert.equal((await statusOf(main)).overrides.noAutoFinishBefore, stamp);
    });

    test("disable: uploads get pub 'off' and are not acknowledged, the feed says off; enable restores", async () => {
      const disabled = await admin(main, { action: "disable" });
      assert.equal(disabled.json.enabled, false);
      const up = await ingest(main, message(DEVICE, { pts: [fix(t0 + 40_000, 4)] }));
      assert.deepEqual([up.status, up.json.pub, up.json.ack], [200, "off", null]);
      assert.equal((await api(main, "/track/feed.json")).json.state, "off");
      assert.deepEqual((await api(main, "/track/health")).json, { ok: true, enabled: false });
      assert.equal(deviceIn(await statusOf(main), DEVICE).points, 4, "nothing was stored while off");
      const enabled = await admin(main, { action: "enable" });
      assert.equal(enabled.json.enabled, true);
      assert.equal((await ingest(main, message(DEVICE, { run: { id: t0 - 1000, active: true }, driver: { name: "Joe", since: t0 - 1000 } }))).json.pub, "armed");
    });

    test("status carries the whole AdminStatus shape", async () => {
      const s = await statusOf(main);
      assert.equal(s.ok, true);
      assert.equal(s.serverVersion, SERVER_VERSION);
      assert.deepEqual([s.enabled, s.hidden, s.start, s.finish], [true, false, null, null]);
      // How the public start was decided and what finished the public run: nothing, for the
      // public view has no run.
      assert.deepEqual([s.startKind, s.startEstimated, s.finishBy], [null, false, null]);
      // `start` and `finish` are the PUBLIC view, empty here whatever the date: these fixes
      // are mid-Atlantic, so nothing starts at the garage. `run` is the same drive as a
      // preview link shows it, which is what a rehearsal is judged by: it began at the Start
      // press on record (the `ev` of the batch) and has not finished.
      assert.deepEqual(s.run, { start: t0 - 1000, finish: null, startKind: "latched" });
      assert.ok(s.liveFrom < s.plan.depart && s.plan.depart < s.liveUntil);
      assert.equal(s.liveUntil - s.liveFrom, 75 * 3600_000); // depart - 3 h .. depart + 72 h
      assert.ok(typeof s.store.dir === "string" && s.store.dir.endsWith("track"));
      assert.equal(typeof s.plan.rev, "string");
      const d = deviceIn(s, DEVICE);
      assert.deepEqual(Object.keys(d).sort(), ["app", "approved", "code", "driver", "firstSeen", "id", "lastFixT", "lastSeen", "maxGapS", "points", "primary", "run", "share", "st"]);
    });

    test("the readout of a drive on record, a public run and a silent car, on the command line and on the operator page; and what a reset is refused for", async () => {
      // A server and a data directory of its own: the forced start, the reset attempts and the
      // restart below would be in the way of the tests around this one.
      const dir = mkdtempSync(join(tmpdir(), "cannonballtracker-track-readout-"));
      let own = await startServer(mainEnv, undefined, undefined, dir);
      const PHONE = "itest-device-readout-0001";
      const HOUR = 3600_000;
      const set = async (fields: Record<string, unknown>): Promise<void> => {
        assert.equal((await admin(own, { action: "set", ...fields })).status, 200, JSON.stringify(fields));
      };
      /** What `track-admin.mjs status` prints for this server. */
      const readout = async (): Promise<string> => {
        const cli = join(SERVER_ROOT, "scripts", "track-admin.mjs");
        const env = { ...process.env, TRACK_ADMIN_KEY: ADMIN_KEY };
        return (await promisify(execFile)(process.execPath, [cli, "status", "--base", own.url], { env })).stdout;
      };
      /**
       * The rows the operator page shows for a status reply (label -> text): its own script,
       * public/track/admin.js, run against a stand-in for the few parts of a page it touches.
       * The script asks for the status as it loads, because a key is remembered.
       */
      const pageRows = async (status: unknown): Promise<Record<string, string>> => {
        type Part = { textContent: string };
        class El implements Part {
          nodeType = 1;
          childNodes: Part[] = [];
          value = "";
          private text = "";
          private attrs: Record<string, string> = {};
          get textContent(): string {
            return this.text + this.childNodes.map((c) => c.textContent).join("");
          }
          set textContent(v: string) {
            this.childNodes = [];
            this.text = String(v);
          }
          get firstChild(): Part | null {
            return this.childNodes[0] ?? null;
          }
          appendChild(c: Part): Part {
            this.childNodes.push(c);
            return c;
          }
          removeChild(c: Part): Part {
            this.childNodes.splice(this.childNodes.indexOf(c), 1);
            return c;
          }
          setAttribute(k: string, v: string): void {
            this.attrs[k] = String(v);
          }
          getAttribute(k: string): string | null {
            return this.attrs[k] ?? null;
          }
          hasAttribute(k: string): boolean {
            return k in this.attrs;
          }
          removeAttribute(k: string): void {
            delete this.attrs[k];
          }
          addEventListener(): void {}
        }
        const els = new Map<string, El>();
        const document = {
          getElementById(id: string): El {
            let e = els.get(id);
            if (!e) els.set(id, (e = new El()));
            return e;
          },
          createElement: (): El => new El(),
          createTextNode: (text: string): Part => ({ textContent: String(text) }),
          querySelectorAll: (): El[] => [],
          addEventListener(): void {},
          activeElement: null,
        };
        const window = {
          localStorage: { getItem: () => "a-remembered-key", setItem(): void {}, removeItem(): void {} },
          fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(status) }),
        };
        const script = readFileSync(join(SERVER_ROOT, "public", "track", "admin.js"), "utf8");
        vm.runInNewContext(script, { document, window, setInterval: () => 0, clearInterval(): void {} });
        await new Promise((resolve) => setImmediate(resolve)); // the reply is taken in over a few promise turns
        const rows: Record<string, string> = {};
        for (const list of ["summary", "store"]) {
          const cells = els.get(list)?.childNodes ?? [];
          for (let i = 0; i + 1 < cells.length; i += 2) rows[cells[i].textContent] = cells[i + 1].textContent;
        }
        return rows;
      };

      try {
        // Nothing stored: no drive on record, and no line for one.
        assert.equal((await statusOf(own)).run, null);
        assert.doesNotMatch(await readout(), /on record/);

        // A rehearsal. The public window is not open (set here, so that the date this runs on
        // does not matter) and the phone drives with no Start press on record: `start` stays
        // empty, and `run` is the drive as a preview link shows it, begun at its first fix.
        const first = Date.now() - 10 * 60_000;
        await set({ liveFrom: Date.now() + HOUR, liveUntil: Date.now() + 2 * HOUR });
        await ingest(own, message(PHONE));
        assert.equal((await admin(own, { action: "approve", id: PHONE })).status, 200);
        const driving = { run: { id: first - 1000, active: true }, driver: { name: "Joe", since: first - 1000 } };
        assert.equal((await ingest(own, message(PHONE, { ...driving, pts: [fix(first, 0), fix(first + 5000, 1)] }))).json.pub, "armed");
        let st = await statusOf(own);
        assert.deepEqual([st.start, st.run], [null, { start: first, finish: null, startKind: "estimated" }]);
        assert.match(
          await readout(),
          /\n  on record     a drive started [^\n]+ \(no Start press on record: taken from its first fix\), no finish at the hotel\n {16}outside the public window: only a preview link shows it \(preview-url\)\n/
        );
        assert.match((await pageRows(st))["Drive on record"], /^started .+, no finish at the hotel · outside the public window: only a preview link shows it$/);

        // A finish reaches the readout. And switched off, nothing shows the drive: the feed
        // answers "off" to a preview link as well, so the readout must not point to one.
        await set({ finish: first + 60_000, force: true });
        assert.equal((await admin(own, { action: "disable" })).json.enabled, false);
        st = await statusOf(own);
        assert.deepEqual(st.run, { start: first, finish: first + 60_000, startKind: "estimated" });
        assert.match(
          await readout(),
          /\n  on record     a drive started [^\n]+, finished [^\n]+\n {16}the tracker is disabled: nothing shows it, not even a preview link, until "enable"\n/
        );
        assert.match((await pageRows(st))["Drive on record"], /^started .+, finished .+ · the tracker is disabled: nothing shows it, not even a preview link, until Enable$/);
        assert.equal((await admin(own, { action: "enable" })).json.enabled, true);
        await set({ finish: null });

        // A start forced while the window is still closed waits for it: the public feed has no
        // start, the drive stays "on record", and both readouts say when the start will show and
        // that a Start press counts for nothing meanwhile.
        await set({ start: first + 1000 });
        st = await statusOf(own);
        assert.equal((await api(own, "/track/feed.json")).json.start, null);
        const early = await readout();
        const earlyRows = await pageRows(st);
        assert.match(
          early,
          /\n  start         —  \(forced\)\n {16}set for [^\n]+; the public page shows it when the public window opens, [^\n]+; Start presses are ignored meanwhile \("set start=null" takes it back\)\n/
        );
        assert.match(early, /\n  on record     [^\n]+\n {16}outside the public window: only a preview link shows it/);
        assert.doesNotMatch(early, /NOW, before the window opens/);
        assert.match(
          earlyRows.Start,
          /^not started · set by the operator for .+ · the public page shows it when the public window opens, .+; Start presses are ignored meanwhile \("Back to automatic" takes it back\)$/
        );
        assert.match(earlyRows["Drive on record"], / · outside the public window: only a preview link shows it$/);
        await set({ start: null });

        // The window opens. These fixes are mid-Atlantic, so the public view still has no run,
        // and the readout says what keeps the drive off the page.
        await set({ liveFrom: Date.now() - HOUR, liveUntil: Date.now() + HOUR });
        st = await statusOf(own);
        assert.equal(st.start, null);
        assert.match(
          await readout(),
          /\n {16}not on the public page \(no start at the garage yet\): only a preview link shows it \(preview-url\)\n/
        );
        assert.match((await pageRows(st))["Drive on record"], / · not on the public page \(no start at the garage yet\): only a preview link shows it$/);

        // Reset, inside the window. With the primary phone's Share switch off the engine keeps
        // no public view, so "no start" does not mean "no run": refused unless forced.
        const hidAt = Date.now();
        assert.equal((await ingest(own, message(PHONE, { ...driving, sentAt: hidAt, share: false }))).json.pub, "hidden");
        const unseen = await admin(own, { action: "reset" });
        assert.deepEqual(
          [unseen.status, unseen.json],
          [409, { ok: false, error: 'the primary phone has "Share live" off, so the server cannot tell whether a run is under way; repeat with force to reset anyway' }]
        );
        assert.equal((await ingest(own, message(PHONE, { ...driving, sentAt: hidAt + 1000 }))).json.pub, "armed");

        // A run on the public page (here by a forced start) whose start is not the one a
        // preview link shows. The start and finish lines speak for it: no "on record" line
        // claims that only a preview link shows the drive.
        await set({ start: first + 1000 });
        st = await statusOf(own);
        assert.deepEqual([st.start, st.startKind, st.run.start], [first + 1000, "admin", first]);
        const live = await readout();
        assert.match(live, /\n  start         [^\n]+  \(forced\)\n  finish        /);
        assert.doesNotMatch(live, /on record/);
        assert.equal((await pageRows(st))["Drive on record"], undefined);

        // Reset again: a finished run is as much a run to lose as one in progress (the page
        // would go from "finished" back to the countdown).
        await set({ finish: Date.now(), force: true });
        assert.equal(typeof (await statusOf(own)).finish, "number");
        const finished = await admin(own, { action: "reset" });
        assert.deepEqual([finished.status, finished.json], [409, { ok: false, error: "a finished run is on record; repeat with force to reset anyway" }]);
        assert.equal((await statusOf(own)).store.points, 2, "nothing was archived");
        await set({ finish: null, force: true });

        // The car falls silent. Restarted on the same log with every message received 400 s
        // earlier, the run in progress was last heard more than five minutes ago: the uptime
        // check alarms, and the status must not go on saying "ok" beside it.
        own.stop();
        await own.exited;
        const log = join(dir, "track", "fixes.ndjson");
        writeFileSync(log, readFileSync(log, "utf8").replace(/"rx":(\d+)/g, (_, rx) => `"rx":${Number(rx) - 400_000}`));
        own = await startServer(mainEnv, undefined, undefined, dir);
        const health = await api(own, "/track/health");
        assert.deepEqual([health.status, health.json], [503, { ok: false, problems: ["silent"] }]);
        st = await statusOf(own);
        assert.deepEqual([st.health.ok, st.health.liveSilentS >= 400], [false, true], JSON.stringify(st.health));
        assert.match(await readout(), /\n  health        NOT OK: the car has been silent for [^\n]+ \(\/track\/health answers 503\)\n/);
        assert.match((await pageRows(st)).Health, /^PROBLEM.*car silent for /);

        // Forced, the reset goes ahead: the log is set aside and the page is empty again.
        const forced = await admin(own, { action: "reset", force: true });
        assert.deepEqual([forced.status, forced.json.points, typeof forced.json.archived], [200, 2, "string"]);
        assert.deepEqual([(await statusOf(own)).start, (await api(own, "/track/health")).status], [null, 200]);
      } finally {
        own.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("forget / forgetPending: devices that are not approved can be cleared; the approved one cannot", async () => {
      const strays = ["itest-stray-device-00001", "itest-stray-device-00002"];
      for (const dev of strays) assert.equal((await ingest(main, message(dev))).json.pub, "unapproved");
      const before = await statusOf(main);
      const pending = before.devices.filter((d: any) => !d.approved).length;
      assert.ok(pending >= strays.length);

      const refused = await admin(main, { action: "forget", id: DEVICE });
      assert.deepEqual([refused.status, refused.json], [409, { ok: false, error: "device is approved" }]);
      assert.equal((await admin(main, { action: "forget", id: deviceIn(before, strays[0]).code })).status, 400);
      assert.equal((await admin(main, { action: "forget", id: "never-seen-device-0001" })).status, 404);

      const one = await admin(main, { action: "forget", id: strays[0] });
      assert.deepEqual([one.status, one.json], [200, { ok: true, saved: true, forgotten: strays[0] }]);
      assert.equal(deviceIn(await statusOf(main), strays[0]), undefined);
      const rest = await admin(main, { action: "forgetPending" });
      assert.deepEqual([rest.status, rest.json], [200, { ok: true, saved: true, removed: pending - 1 }]);

      const after = await statusOf(main);
      assert.deepEqual(after.devices.map((d: any) => [d.id, d.approved, d.primary, d.points]), [[DEVICE, true, true, 4]]);
    });

    test("kill -9 and restart on the same data directory: the approved device, its fixes and the settings survive", async () => {
      await admin(main, { action: "approve", id: SPARE }).then((r) => assert.equal(r.status, 404)); // never seen: still unknown
      await ingest(main, message(SPARE));
      await admin(main, { action: "approve", id: SPARE });
      await admin(main, { action: "set", note: "Back in a minute" });
      const before = await statusOf(main);

      main.stop();
      await main.exited;
      main = await startServer(mainEnv, undefined, undefined, dataDir);

      const after = await statusOf(main);
      const d = deviceIn(after, DEVICE);
      assert.deepEqual([d.approved, d.primary, d.points, d.lastFixT], [true, true, 4, t0 + 30_000]);
      assert.deepEqual([deviceIn(after, SPARE).approved, deviceIn(after, SPARE).primary], [true, false]);
      assert.equal(after.store.points, before.store.points);
      assert.equal(after.store.bytes, before.store.bytes);
      assert.equal(after.overrides.note, "Back in a minute");
      // The unfinish issued earlier is still in force: every deploy is a restart, and if it
      // were dropped the replayed log would finish the run all over again.
      assert.equal(typeof before.overrides.noAutoFinishBefore, "number");
      assert.equal(after.overrides.noAutoFinishBefore, before.overrides.noAutoFinishBefore);
      assert.equal(typeof after.store.replayMs, "number");
      assert.equal(after.health.badLines, 0);
      // What was stored before the restart is still a duplicate after it.
      const r = await ingest(main, batch());
      assert.deepEqual([r.status, r.json.pub, r.json.ack], [200, "armed", t0 + 5000]);
      assert.equal((await statusOf(main)).store.points, before.store.points);
      assert.equal((await api(main, "/track/feed.json")).json.note, "Back in a minute");
    });

    test("the in-car switch on the spare phone hides the car as well, and the primary is told so", async () => {
      // Both phones are approved by now. The app shows the same switch on each and makes
      // the same promise, so the crew hides from whichever is at hand: here the spare.
      const sent = Date.now();
      const hidden = await ingest(main, message(SPARE, { sentAt: sent, share: false }));
      assert.deepEqual([hidden.status, hidden.json.pub], [200, "hidden"]);
      const status = await statusOf(main);
      // `hidden` is the operator's own switch; what the car did is said beside it.
      assert.deepEqual([status.hidden, status.carHiddenBy], [false, [SPARE]]);

      const feed = (await api(main, "/track/feed.json")).json;
      assert.equal(feed.state, "paused");
      assert.deepEqual([feed.pos, feed.route, feed.mi, feed.start], Array(4).fill(null));
      assert.deepEqual((await api(main, "/track/path.json")).json, { epoch: 0, from: 0, pts: [] });
      const plan = await api(main, "/track/plan.json");
      if (plan.status === 200) {
        assert.deepEqual([plan.json.hidden, plan.json.routes, plan.json.places, plan.json.start, plan.json.finish], [true, [], [], null, null]);
        assert.equal(plan.headers.get("cache-control"), "no-store");
      }

      // The primary goes on uploading. It is acknowledged as ever, it brings nothing back,
      // and its panel is not left reading "armed" over a page that shows nothing.
      const state = { run: { id: t0 - 1000, active: true }, driver: { name: "Joe", since: t0 - 1000 } };
      const primary = await ingest(main, message(DEVICE, { ...state, pts: [fix(t0 + 50_000, 5)] }));
      assert.deepEqual([primary.status, primary.json.pub, primary.json.ack], [200, "hidden", t0 + 50_000]);
      assert.equal((await api(main, "/track/feed.json")).json.state, "paused");

      // Switched on again at the spare (a message sent after its hide): the car is back.
      const shown = await ingest(main, message(SPARE, { sentAt: sent + 1000 }));
      assert.equal(shown.json.pub, "armed");
      assert.deepEqual((await statusOf(main)).carHiddenBy, []);
      const back = (await api(main, "/track/feed.json")).json;
      assert.ok(back.state === "pre" || back.state === "overdue", back.state);
      assert.equal((await ingest(main, message(DEVICE, state))).json.pub, "armed");
    });

    test("a hide said twice survives kill -9: a 'switch on' sent between the two cannot bring the car back after the restart", async () => {
      const state = { run: { id: t0 - 1000, active: true }, driver: { name: "Joe", since: t0 - 1000 } };
      const sent = Date.now();
      const first = await ingest(main, message(DEVICE, { ...state, sentAt: sent, share: false }));
      assert.deepEqual([first.status, first.json.pub], [200, "hidden"]);
      // The crew switches on a second later (that message stalls on its way) and off again
      // a second after that. The device is hidden already, so this hide changes nothing
      // the server can see; the phone takes its 200 as "delivered" and never repeats it.
      const second = await ingest(main, message(DEVICE, { ...state, sentAt: sent + 2000, share: false }));
      assert.deepEqual([second.status, second.json.pub], [200, "hidden"]);

      main.stop();
      await main.exited;
      main = await startServer(mainEnv, undefined, undefined, dataDir);

      // Only now does the stalled "switch on" get through. It was sent before the crew's
      // last word, so it is older news to the restarted server too.
      const stalled = await ingest(main, message(DEVICE, { ...state, sentAt: sent + 1000 }));
      assert.deepEqual([stalled.status, stalled.json.pub], [200, "hidden"]);
      const status = await statusOf(main);
      assert.equal(deviceIn(status, DEVICE).share, false);
      assert.deepEqual(status.carHiddenBy, [DEVICE]);
      assert.equal((await api(main, "/track/feed.json")).json.state, "paused");

      // A message sent after that hide is the crew switching on again.
      const shown = await ingest(main, message(DEVICE, { ...state, sentAt: sent + 3000 }));
      assert.equal(shown.json.pub, "armed");
      assert.deepEqual((await statusOf(main)).carHiddenBy, []);
    });
  });

  describe("configuration", () => {
    test("production without API_ACCESS_KEY: uploads are refused (503), with or without a key header", async () => {
      for (const key of [null, APP_KEY]) {
        const r = await ingest(prodNoKeys, message(DEVICE), key);
        assert.equal(r.status, 503, String(key));
        assert.deepEqual(r.json, { ok: false, error: "ingest not configured" });
      }
      // The public page is unaffected.
      assert.equal((await api(prodNoKeys, "/track/")).status, 200);
    });

    test("admin is 404 while TRACK_ADMIN_KEY is not set", async () => {
      for (const key of [null, "", ADMIN_KEY]) {
        const r = await admin(prodNoKeys, { action: "status" }, key);
        assert.equal(r.status, 404, String(key));
        assert.equal(r.json.ok, false);
      }
      // ...and no preview link can exist either.
      const r = await api(prodNoKeys, "/track/feed.json?pv=1.0." + "0".repeat(64));
      assert.equal(r.headers.get("cache-control"), "public, max-age=5");
    });

    test("outside production, with no app key configured, uploads are open (local development)", async () => {
      const r = await ingest(dev, message(DEVICE), null);
      assert.deepEqual([r.status, r.json.pub], [200, "unapproved"]);
    });

    describe("one rule for the API and the uploads: a key that is set is required; with none, only development mode answers", () => {
      // Servers that nobody gave a key, as a deployment would be: NODE_ENV not set at all,
      // set to nothing, and set to a name other than development or test.
      const deployed: [string, string | undefined][] = [
        ["NODE_ENV not set", undefined],
        ["NODE_ENV empty", ""],
        ["NODE_ENV=staging", "staging"],
      ];
      let closed: Server[] = [];
      let lax: Server;
      before(async () => {
        [lax, ...closed] = await Promise.all([
          startServer({ ...mainEnv, REQUIRE_API_KEY: "false" }),
          ...deployed.map(([, NODE_ENV]) => startServer({ ...baseEnv, NODE_ENV })),
        ]);
      });
      after(() => {
        for (const s of [lax, ...closed]) s?.stop();
      });

      test("no key on a deployment: the API answers 503, uploads 503 before the body is read; the health check and the page as before", async () => {
        const keyed = (key: string | null): Record<string, string> => (key === null ? {} : { "X-API-Key": key });
        for (const [i, [name]] of deployed.entries()) {
          const s = closed[i];
          for (const path of ["/api/version", "/api/does-not-exist", "/api/monitor/status"]) {
            for (const key of [null, "", APP_KEY]) {
              const r = await api(s, path, { headers: keyed(key) });
              assert.deepEqual([r.status, r.json], [503, { error: "not configured" }], `${name}: ${path} with ${key}`);
            }
          }
          for (const key of [null, APP_KEY]) {
            const health = await api(s, "/api/health", { headers: keyed(key) });
            assert.deepEqual([health.status, health.json], [200, { ok: true }], `${name}: health with ${key}`);
            const up = await ingest(s, message(DEVICE), key);
            assert.deepEqual([up.status, up.json], [503, { ok: false, error: "ingest not configured" }], `${name}: upload with ${key}`);
            // Never a 400: that would make a phone throw the batch away.
            const notJson = await api(s, "/api/track/ingest", { method: "POST", body: "{this is not JSON", headers: keyed(key) });
            assert.deepEqual([notJson.status, notJson.json], [503, { ok: false, error: "ingest not configured" }], `${name}: not JSON, with ${key}`);
          }
          // A megabyte announced and never sent: the answer comes all the same, so the body was not waited for.
          assert.match(await headOnly(s, "/api/track/ingest", 1_048_576, { "X-API-Key": APP_KEY }), /^HTTP\/1\.1 503 /, name);
          assert.equal((await api(s, "/track/")).status, 200, name);
          assert.equal((await api(s, "/track/feed.json")).status, 200, name);
        }
      });

      test("a key that is set is always required, whatever REQUIRE_API_KEY says (it is no longer read)", async () => {
        for (const [name, s] of [["REQUIRE_API_KEY not set", main], ["REQUIRE_API_KEY=false", lax]] as const) {
          const without = await api(s, "/api/version");
          assert.deepEqual([without.status, without.json], [401, { error: "unauthorized" }], name);
          assert.equal((await api(s, "/api/version", { headers: { "X-API-Key": `${APP_KEY}x` } })).status, 401, name);
          const right = await api(s, "/api/version", { headers: { "X-API-Key": APP_KEY } });
          assert.deepEqual([right.status, right.json.serverVersion], [200, SERVER_VERSION], name);
        }
      });

      test("development mode with no key: the API is open", async () => {
        const r = await api(dev, "/api/version");
        assert.deepEqual([r.status, r.json.serverVersion], [200, SERVER_VERSION]);
      });

      test("a caller the key gate turns away is answered before a body is read: 401, or 503 with no key set, never 400 or 413", async () => {
        // A quarter of a megabyte announced and never sent: answered all the same, so it was not waited for.
        for (const headers of [{}, { "X-API-Key": `${APP_KEY}x` }] as Record<string, string>[]) {
          assert.match(await headOnly(main, "/api/route-fuel", 250_000, headers), /^HTTP\/1\.1 401 /, JSON.stringify(headers));
        }
        assert.match(await headOnly(closed[0], "/api/route-fuel", 250_000, { "X-API-Key": APP_KEY }), /^HTTP\/1\.1 503 /);
        // A body that is not JSON, or one over the limit: the gate's answer all the same.
        for (const body of ["{not json", `{"x":"${"a".repeat(300_000)}"}`]) {
          const refused = await api(main, "/api/route-fuel", { method: "POST", body });
          assert.deepEqual([refused.status, refused.json], [401, { error: "unauthorized" }], body.slice(0, 12));
          const none = await api(closed[0], "/api/route-fuel", { method: "POST", body, headers: { "X-API-Key": APP_KEY } });
          assert.deepEqual([none.status, none.json], [503, { error: "not configured" }], body.slice(0, 12));
        }
        // With the key, the body is read as it always was.
        const keyed = (body: string) => api(main, "/api/route-fuel", { method: "POST", body, headers: { "X-API-Key": APP_KEY } });
        const bad = await keyed("{not json");
        assert.deepEqual([bad.status, bad.json], [400, { error: "invalid JSON body" }]);
        const big = await keyed(`{"x":"${"a".repeat(300_000)}"}`);
        assert.deepEqual([big.status, big.json], [413, { error: "request body too large" }]);
      });

      test("with the key, a body that is not JSON is answered before the rate limit counts it, as it always was", async () => {
        const ip = nextIp();
        for (let i = 0; i < 61; i++) {
          const r = await api(main, "/api/route-fuel", { method: "POST", body: "{not json", headers: { "X-API-Key": APP_KEY }, ip });
          assert.equal(r.status, 400, `request ${i + 1}`);
        }
        assert.equal((await api(main, "/api/version", { headers: { "X-API-Key": APP_KEY }, ip })).status, 200);
      });

      test("the long health answer goes to a caller the gate lets through, and to nobody else", async () => {
        const keyed = await api(main, "/api/health", { headers: { "X-API-Key": APP_KEY } });
        assert.deepEqual([keyed.status, typeof keyed.json.providers], [200, "object"]);
        for (const headers of [{}, { "X-API-Key": `${APP_KEY}x` }] as Record<string, string>[]) {
          const bare = await api(main, "/api/health", { headers });
          assert.deepEqual([bare.status, bare.json], [200, { ok: true }]);
        }
        // Development mode with no key set: open, so the long answer to anyone.
        const open = await api(srv, "/api/health");
        assert.deepEqual([open.status, typeof open.json.providers], [200, "object"]);
      });
    });

    describe("the upload key (TRACK_INGEST_KEY) opens uploads and nothing else", () => {
      const INGEST_KEY = "track-test-upload-key-0123456789abcdef"; // 38 characters: long enough to count
      const prod = { ...baseEnv, NODE_ENV: "production", TRACK_ADMIN_KEY: ADMIN_KEY };
      let split: Server;
      let ingestOnly: Server;
      let tooShort: Server;
      let sameAsOperator: Server;
      before(async () => {
        [split, ingestOnly, tooShort, sameAsOperator] = await Promise.all([
          startServer({ ...prod, API_ACCESS_KEY: APP_KEY, TRACK_INGEST_KEY: INGEST_KEY }),
          startServer({ ...prod, TRACK_INGEST_KEY: INGEST_KEY }),
          startServer({ ...prod, TRACK_INGEST_KEY: INGEST_KEY.slice(0, 31) }),
          startServer({ ...prod, API_ACCESS_KEY: APP_KEY, TRACK_INGEST_KEY: ADMIN_KEY }),
        ]);
      });
      after(() => {
        for (const s of [split, ingestOnly, tooShort, sameAsOperator]) s?.stop();
      });

      test("beside the app's key: either key uploads; the upload key opens nothing else", async () => {
        for (const key of [APP_KEY, INGEST_KEY]) {
          const up = await ingest(split, message(DEVICE), key);
          assert.deepEqual([up.status, up.json.pub], [200, "unapproved"], key);
        }
        for (const key of [`${INGEST_KEY}x`, null, ADMIN_KEY]) {
          const up = await ingest(split, message(DEVICE), key);
          assert.deepEqual([up.status, up.json], [401, { ok: false, error: "unauthorized" }], String(key));
        }
        const version = (key: string) => api(split, "/api/version", { headers: { "X-API-Key": key } });
        assert.deepEqual([(await version(INGEST_KEY)).status, (await version(APP_KEY)).status], [401, 200]);
        const health = await api(split, "/api/health", { headers: { "X-API-Key": INGEST_KEY } });
        assert.deepEqual([health.status, health.json], [200, { ok: true }]);
        const adm = await admin(split, { action: "status" }, INGEST_KEY);
        assert.deepEqual([adm.status, adm.json], [401, { ok: false, error: "unauthorized" }]);
        for (const headers of [{ "X-Track-Admin": INGEST_KEY }, { "X-API-Key": INGEST_KEY }] as Record<string, string>[]) {
          assert.equal((await api(split, "/api/monitor/diag", { headers })).status, 401, JSON.stringify(headers));
        }
        const status = await statusOf(split);
        assert.deepEqual(status.uploads, { gate: "key", appKey: true, ingestKey: true });
        assert.equal(status.sinceBoot.unauthorized, 3);
      });

      test("alone: the upload key uploads, no key is 401 (a key is set), and the API has no key, so 503", async () => {
        const up = await ingest(ingestOnly, message(DEVICE), INGEST_KEY);
        assert.deepEqual([up.status, up.json.pub], [200, "unapproved"]);
        const none = await ingest(ingestOnly, message(DEVICE), null);
        assert.deepEqual([none.status, none.json], [401, { ok: false, error: "unauthorized" }]);
        for (const headers of [{}, { "X-API-Key": INGEST_KEY }, { "X-API-Key": APP_KEY }] as Record<string, string>[]) {
          const r = await api(ingestOnly, "/api/version", { headers });
          assert.deepEqual([r.status, r.json], [503, { error: "not configured" }], JSON.stringify(headers));
        }
        assert.deepEqual((await statusOf(ingestOnly)).uploads, { gate: "key", appKey: false, ingestKey: true });
      });

      test("shorter than 32 characters it is ignored; the same as the operator key it is ignored too", async () => {
        const short = await ingest(tooShort, message(DEVICE), INGEST_KEY.slice(0, 31));
        assert.deepEqual([short.status, short.json], [503, { ok: false, error: "ingest not configured" }]);
        assert.deepEqual((await statusOf(tooShort)).uploads, { gate: "closed", appKey: false, ingestKey: false });

        const operatorKey = await ingest(sameAsOperator, message(DEVICE), ADMIN_KEY);
        assert.deepEqual([operatorKey.status, operatorKey.json], [401, { ok: false, error: "unauthorized" }]);
        const appKey = await ingest(sameAsOperator, message(DEVICE), APP_KEY);
        assert.deepEqual([appKey.status, appKey.json.pub], [200, "unapproved"]);
        assert.deepEqual((await statusOf(sameAsOperator)).uploads, { gate: "key", appKey: true, ingestKey: false });
      });
    });

    test("admin lockout: ten wrong keys in a minute, then wrong keys get 429 for a minute; the right key always works", async () => {
      // Requests that offer no key at all are refused but are not guesses: they never lock anyone out.
      for (let i = 0; i < 12; i++) assert.equal((await admin(dev, { action: "status" }, null)).status, 401);
      assert.equal((await admin(dev, { action: "status" })).status, 200);
      for (let i = 0; i < 10; i++) {
        const r = await admin(dev, { action: "status" }, `wrong-key-number-${i}-0123456789abcdef`);
        assert.equal(r.status, 401, `attempt ${i + 1}`);
      }
      const locked = await admin(dev, { action: "status" }, "wrong-key-number-11-0123456789abcdef");
      assert.equal(locked.status, 429);
      assert.ok(Number(locked.headers.get("retry-after")) > 0);
      // The right key is never locked out. The endpoint is named in the operator page's
      // script, so anyone could run up ten wrong keys a minute; a lock that also stopped the
      // operator would let them take hide, start/finish and approve away for the whole run.
      const operator = await admin(dev, { action: "status" });
      assert.deepEqual([operator.status, operator.json.ok], [200, true]);
      assert.equal((await admin(dev, { action: "status" }, "wrong-key-number-12-0123456789abcdef")).status, 429, "still locked for wrong keys");
      // Uploads and the page are not part of that lock.
      assert.equal((await ingest(dev, message(DEVICE), null)).status, 200);
      assert.equal((await api(dev, "/track/feed.json")).status, 200);
    });

    test("TRACK_ENABLED=false: uploads get 503 (never 404), nothing else is mounted and the API behaves as before", async () => {
      const page = await api(off, "/track/");
      assert.equal(page.status, 404);
      assert.equal(page.headers.get("x-frame-options"), "SAMEORIGIN"); // the API's own headers: it is the app answering
      assert.equal((await api(off, "/track/feed.json")).status, 404);
      // The one thing that still answers: 503, "keep the batch and try again later". So the
      // kill switch pauses the tracker without costing the fixes recorded meanwhile. (The
      // phone keeps a batch on 404 as well since its rule was amended, but under the rule
      // as first written a 404 emptied its queue, and the tracker does not lean on the fix.)
      for (const key of [APP_KEY, null]) {
        const up = await ingest(off, message(DEVICE, { pts: [fix(t0, 0)] }), key);
        assert.deepEqual([up.status, up.json], [503, { ok: false, error: "tracker off" }], String(key));
        assert.equal(up.headers.get("cache-control"), "no-store");
      }
      // Only POST is an upload: anything else on that path is still the API's own 404.
      const get = await api(off, "/api/track/ingest", { headers: { "X-API-Key": APP_KEY } });
      assert.deepEqual([get.status, get.json], [404, { error: "not found" }]);
      // The admin path is the API's like any other: its key gate first, then its 404.
      const adm = await api(off, "/api/track/admin", {
        method: "POST",
        body: { action: "status" },
        headers: { "X-Track-Admin": ADMIN_KEY, "X-API-Key": APP_KEY },
      });
      assert.deepEqual([adm.status, adm.json], [404, { error: "not found" }]);
      const admNoAppKey = await admin(off, { action: "status" });
      assert.deepEqual([admNoAppKey.status, admNoAppKey.json], [401, { error: "unauthorized" }]);
      // The tracker's hostname means nothing either: the API answers as it always did.
      const viaHost = await onTrackHost(off, "/api/health");
      assert.deepEqual([viaHost.status, viaHost.json.ok], [200, true]);
      const health = await api(off, "/api/health");
      assert.deepEqual([health.status, health.json.ok], [200, true]);
      assert.equal(health.headers.get("x-frame-options"), "SAMEORIGIN");
      assert.equal((await api(off, "/api/version", { headers: { "X-API-Key": APP_KEY } })).json.serverVersion, SERVER_VERSION);
    });

    test("TRACK_ENABLED=false: the doors for OwnTracks and Traccar Client take POST only, and nothing below Traccar Client's door reaches the API or its log", async () => {
      // Traccar Client carries the upload key as the last part of its address.
      const KEY_IN_PATH = "an-upload-key-in-the-address-0123456789";
      for (const path of ["/api/track/owntracks", "/api/track/traccar", `/api/track/traccar/${KEY_IN_PATH}`]) {
        for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
          const r = await api(off, path, { method, headers: { "X-API-Key": APP_KEY } });
          assert.deepEqual([r.status, r.headers.get("allow"), r.headers.get("cache-control")], [405, "POST", "no-store"], `${method} ${path}`);
          if (method !== "HEAD") assert.deepEqual(r.json, { ok: false, error: "method not allowed" }, `${method} ${path}`);
        }
      }
      for (const method of ["GET", "POST", "DELETE"]) {
        for (const headers of [{}, { "X-API-Key": APP_KEY }] as Record<string, string>[]) {
          const r = await api(off, `/api/track/traccar/${KEY_IN_PATH}/more`, { method, headers });
          assert.deepEqual([r.status, r.json, r.headers.get("cache-control")], [404, { ok: false, error: "not found" }, "no-store"], `${method} ${JSON.stringify(headers)}`);
        }
      }
      // What the phones send still gets its 503.
      const up = await api(off, `/api/track/traccar/${KEY_IN_PATH}`, { method: "POST", body: "id=1&lat=1&lon=2", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
      assert.deepEqual([up.status, up.json], [503, { ok: false, error: "tracker off" }]);
      await delay(200);
      assert.ok(!off.log().includes(KEY_IN_PATH), "the address is never logged");
    });
  });
});
