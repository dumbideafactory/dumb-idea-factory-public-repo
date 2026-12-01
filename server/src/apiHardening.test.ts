/**
 * The proxy runs as one process on one instance, with the public live map on it, so no
 * request may end that process or be left without an answer. These tests boot the real
 * server (src/index.ts) the way api.integration.test.ts does, send it every malformed
 * request we could think of with a valid key, and after each one check that the very same
 * process is still serving. The memory bounds (the caches, the thinned line) and the
 * redaction of logged text are tested in this process, against a faked upstream.
 *
 * Ports 9710-9719, 9787-9788 and 9790-9807. Nothing leaves the machine: the servers have no
 * provider keys, or a fake of the providers in place of fetch, and a preload refuses every other
 * outbound fetch they might still try.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { syntheticRoutes } from "./testing/syntheticRoutes.js";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = join(SRC_DIR, "..");
const KEY = "hardening-test-key";
const ADMIN_KEY = "hardening-test-admin-key-0123456789"; // long enough to count
const ANSWER_MS = 3_000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Loaded into each server before it starts: no outbound call, two ways to make it fail on
// demand (SIGUSR2: rejections nobody handles; SIGHUP: an uncaught exception), and a line in
// the log with the timeouts the server ended up with.
const PRELOAD = `
import http from "node:http";
globalThis.fetch = async () => { throw new Error("test server: no outbound calls"); };
process.on("SIGUSR2", () => {
  Promise.reject(Object.create(null)); // cannot be turned into text
  Promise.reject(undefined);
  Promise.reject(new Error("rejected on purpose apiKey=abcdef123456"));
});
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  setImmediate(() => console.log("[timeouts] " + this.keepAliveTimeout + " " + this.headersTimeout));
  return listen.apply(this, args);
};
process.on("SIGHUP", () => { throw new Error("thrown on purpose"); });
`;

interface Server {
  port: number;
  child: ChildProcess;
  log: () => string;
  exited: Promise<number | null>;
  stop: () => void;
}

async function startServer(
  port: number,
  routes: unknown[] = [],
  extra: { env?: Record<string, string>; preload?: string } = {}
): Promise<Server> {
  const dataDir = mkdtempSync(join(tmpdir(), "cannonballtracker-hardening-"));
  writeFileSync(join(dataDir, "saved-routes.json"), JSON.stringify({ routes }));
  const preload = join(dataDir, "preload.mjs");
  writeFileSync(preload, PRELOAD + (extra.preload ?? ""));
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--import", pathToFileURL(preload).href, join(SRC_DIR, "index.ts")],
    {
      cwd: SERVER_ROOT,
      // Only these, so nothing from the developer's own shell can reach the server.
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        DOTENV_CONFIG_PATH: join(dataDir, "nonexistent.env"),
        NODE_ENV: "production",
        PORT: String(port),
        DATA_DIR: dataDir,
        REQUIRE_API_KEY: "true",
        API_ACCESS_KEY: KEY,
        TRACK_ADMIN_KEY: ADMIN_KEY,
        ...extra.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  let log = "";
  child.stdout?.on("data", (d) => (log += String(d)));
  child.stderr?.on("data", (d) => (log += String(d)));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  const stop = () => {
    child.kill("SIGKILL");
    rmSync(dataDir, { recursive: true, force: true });
  };
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) {
      stop();
      throw new Error(`server exited early (code ${child.exitCode}):\n${log}`);
    }
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      stop();
      throw new Error(`server did not become ready within 20s:\n${log}`);
    }
    await delay(150);
  }
  return { port, child, log: () => log, exited, stop };
}

// A new client address per request, so the per-address rate limits never answer for us.
let ipCounter = 0;
const nextIp = () => `10.9.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;

interface Answer {
  status: number;
  text: string;
  json: any;
}

async function send(
  s: Server,
  method: string,
  path: string,
  body?: string,
  headers: Record<string, string> = {}
): Promise<Answer> {
  const r = await fetch(`http://127.0.0.1:${s.port}${path}`, {
    method,
    body,
    headers: {
      "X-API-Key": KEY,
      "X-Forwarded-For": nextIp(),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    signal: AbortSignal.timeout(ANSWER_MS),
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: r.status, text, json };
}

/** Write raw bytes to the server and return what it sends back before closing (or 3 s). When
 *  it refuses while we are still writing, the reset can swallow the answer: "(reset)". */
function raw(s: Server, bytes: string): Promise<string> {
  return new Promise((resolve) => {
    const sock = net.connect(s.port, "127.0.0.1", () => sock.write(bytes));
    let got = "";
    sock.setTimeout(ANSWER_MS, () => sock.destroy());
    sock.on("data", (d) => (got += String(d)));
    sock.on("error", () => (got ||= "(reset)"));
    sock.on("close", () => resolve(got));
  });
}

// A request with a Host header of our choosing, as a proxy in front sends it: fetch does not let
// us set it.
const ask = (port: number, method: string, host: string, path: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path, agent: false, headers: { Host: host, ...headers } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += String(d)));
      res.on("end", () => resolve({ status: res.statusCode!, text, headers: res.headers }));
    });
    r.on("error", reject);
    r.setTimeout(ANSWER_MS, () => r.destroy(new Error("no answer")));
    r.end();
  });

async function stillServing(s: Server, after: string): Promise<void> {
  assert.equal(s.child.exitCode, null, `the process ended after ${after}:\n${s.log().slice(-2000)}`);
  const h = await send(s, "GET", "/api/health");
  assert.equal(h.status, 200, after);
  assert.equal(h.json?.ok, true, after);
  assert.equal(s.child.exitCode, null, after);
  assert.ok(!s.log().includes("[unhandledRejection]"), `a rejection nobody handled after ${after}:\n${s.log().slice(-2000)}`);
}

const point = (lat: number, lon: number) => ({ lat, lon });
const LINE = [point(40, -74), point(40.5, -74.5)];
/** [[[[...]]]] as text: turning the parsed value into a string overflows the stack. */
const nested = (depth: number) => "[".repeat(depth) + "]".repeat(depth);

describe("malformed requests never end the process", () => {
  let s: Server;
  before(async () => {
    s = await startServer(9710, syntheticRoutes());
  });
  after(() => s?.stop());

  // --- queries ---
  const QUERY_PATHS: { path: string; params: string[] }[] = [
    { path: "/api/aircraft", params: ["lat", "lon", "radius"] },
    { path: "/api/flight/UAL123", params: ["ident"] },
    { path: "/api/place/search", params: ["q", "lat", "lon"] },
    { path: "/api/directions", params: ["olat", "olon", "dlat", "dlon", "mode"] },
    { path: "/api/route-conditions", params: ["minLat", "minLon", "maxLat", "maxLon", "kinds"] },
    { path: "/api/aircraft-heat", params: ["minLat", "minLon", "maxLat", "maxLon", "lat", "lon", "riskOnly"] },
    { path: "/api/route-police-presence", params: ["id"] },
    { path: "/api/route-recommendation", params: ["departISO", "profile"] },
    { path: "/api/route-trend", params: ["id"] },
    { path: "/api/routes", params: ["id"] },
    { path: "/api/monitor/status", params: ["x"] },
    { path: "/api/version", params: ["x"] },
    { path: "/api/health", params: ["x"] },
    { path: "/track/feed.json", params: ["pv"] },
    { path: "/track/path.json", params: ["from", "pv"] },
    { path: "/track/plan.json", params: ["rev", "pv"] },
  ];
  // Valid values for the other parameters, so the bad one is the one that gets used.
  const VALID: Record<string, string> = {
    lat: "40", lon: "-74", radius: "25", olat: "40", olon: "-74", dlat: "41", dlon: "-73",
    minLat: "40", minLon: "-75", maxLat: "41", maxLon: "-74", q: "Boston", id: "central",
  };
  const HOSTILE: [string, (p: string) => string][] = [
    ["an object without a usable toString", (p) => `${p}[toString]=1&${p}[valueOf]=1`],
    ["an object", (p) => `${p}[a]=1`],
    ["a nested object", (p) => `${p}[a][b][c][d]=1`],
    ["a list", (p) => `${p}=1&${p}=2`],
    ["a bracketed list", (p) => `${p}[]=1&${p}[]=2`],
    ["__proto__", (p) => `${p}[__proto__][toString]=1&__proto__[toString]=1&__proto__=1`],
    ["constructor", (p) => `${p}[constructor][prototype][x]=1&${p}=constructor`],
    ["hasOwnProperty", (p) => `${p}[hasOwnProperty]=1&hasOwnProperty=1&toString=1`],
    ["bad percent signs", (p) => `${p}=%zz%E0%A4%A&%=%`],
    ["a huge number", (p) => `${p}=1e309`],
    ["a far date", (p) => `${p}=%2B275760-09-13T00:00:00.000Z`],
    ["a NUL", (p) => `${p}=%00`],
    ["8,000 characters", (p) => `${p}=${"x".repeat(8_000)}`],
    ["1,500 parameters", (p) => Array.from({ length: 1_500 }, () => `${p}=1`).join("&")],
  ];
  for (const { path, params } of QUERY_PATHS) {
    test(`queries: ${path}`, async () => {
      for (const p of params) {
        for (const [name, make] of HOSTILE) {
          const rest = params.filter((x) => x !== p && VALID[x] !== undefined).map((x) => `${x}=${VALID[x]}`);
          const r = await send(s, "GET", `${path}?${[...rest, make(p)].join("&")}`);
          assert.ok(r.status >= 200 && r.status < 600, `${p}: ${name}`);
          // With plain values only, nothing here is left for the last error handler to catch
          // (it answers "internal error"), except a date no calendar reaches.
          if (name !== "a far date") assert.notEqual(r.json?.error, "internal error", `${p}: ${name}`);
        }
        await stillServing(s, `${path} ${p}`);
      }
    });
  }

  test("queries: a value still reaches the handler as before", async () => {
    const r = await send(s, "GET", "/api/place/search?q=San%20Jos%C3%A9+CA");
    assert.equal(r.status, 500);
    assert.match(r.json.error, /Apple Maps not configured/); // passed validation
    assert.equal((await send(s, "GET", "/api/route-trend?id=central")).status, 200);
    assert.equal((await send(s, "GET", "/api/aircraft?lat[toString]=1&lon=-74")).status, 400);
  });

  // --- bodies ---
  const OBJ = { toString: 1, valueOf: 1 };
  const json = (v: unknown) => JSON.stringify(v);
  const BODIES: [string, string, string, string][] = [
    ["route-fuel: brands that are objects", "POST", "/api/route-fuel", json({ polyline: LINE, brands: [OBJ, null, 5, ["x"], "Shell"] })],
    ["route-fuel: brands is an object", "POST", "/api/route-fuel", json({ polyline: LINE, brands: OBJ })],
    ["route-fuel: deeply nested brands", "POST", "/api/route-fuel", `{"polyline":${json(LINE)},"brands":[${nested(50_000)}]}`],
    ["route-fuel: hostile points", "POST", "/api/route-fuel", json({ polyline: [OBJ, null, 7, "x", [], { lat: OBJ, lon: OBJ }] })],
    ["route-conditions: kinds that are objects", "POST", "/api/route-conditions", json({ polyline: LINE, kinds: [OBJ] })],
    ["route-conditions: deeply nested kinds", "POST", "/api/route-conditions", `{"polyline":${json(LINE)},"kinds":[${nested(50_000)}]}`],
    ["route-conditions: polyline is an object", "POST", "/api/route-conditions", json({ polyline: { length: 5 } })],
    ["routes: name is an object", "PUT", "/api/routes/r1", json({ name: OBJ, waypoints: LINE })],
    ["routes: name is a list", "PUT", "/api/routes/r1", json({ name: [[OBJ]], waypoints: LINE })],
    ["routes: name is a number", "PUT", "/api/routes/r1", json({ name: 5, waypoints: LINE })],
    ["routes: hostile waypoints", "PUT", "/api/routes/r1", json({ name: "x", waypoints: [OBJ, null, { lat: OBJ }, ...LINE] })],
    ["routes: __proto__ as the id", "PUT", "/api/routes/__proto__", json({ waypoints: LINE })],
    ["observation: routeId is an object", "POST", "/api/route-observation", json({ routeId: OBJ })],
    ["observation: observedSec is an object", "POST", "/api/route-observation", json({ routeId: "central", observedSec: OBJ })],
    ["observation: miles is an object", "POST", "/api/route-observation", json({ routeId: "central", observedSec: 1000, miles: OBJ })],
    ["observation: freeFlowSec is an object", "POST", "/api/route-observation", json({ routeId: "central", observedSec: 1000, freeFlowSec: OBJ })],
    ["observation: hostile splits", "POST", "/api/route-observation",
      json({ routeId: "central", observedSec: 1000, freeFlowSec: 1000, departISO: OBJ, splits: [null, 5, { key: OBJ }, { key: "a", observedSec: OBJ, freeFlowSec: 1 }] })],
  ];
  for (const [name, method, path, body] of BODIES) {
    test(`bodies: ${name}`, async () => {
      const r = await send(s, method, path, body);
      assert.ok(r.status >= 200 && r.status < 600);
      assert.notEqual(r.json?.error, "internal error"); // the handler itself dealt with it
      await stillServing(s, name);
    });
  }

  test("bodies: brands keeps its strings, an unusable observation is refused", async () => {
    const fuel = await send(s, "POST", "/api/route-fuel", json({ polyline: LINE, brands: [OBJ, 5, "Shell", "BP"] }));
    assert.deepEqual([fuel.status, fuel.json], [200, { stations: [], configured: false }]);
    assert.match(s.log(), /\[route-fuel\] stations=0 brands=2 /);
    assert.equal((await send(s, "POST", "/api/route-observation", json({ routeId: OBJ }))).status, 404);
    assert.equal((await send(s, "POST", "/api/route-observation", json({ routeId: "central", observedSec: OBJ }))).status, 400);
    const good = json({ routeId: "central", observedSec: 1100, freeFlowSec: 1000, miles: 20 });
    const ok = await send(s, "POST", "/api/route-observation", good);
    assert.deepEqual([ok.status, ok.json.tti], [200, 1.1]);
  });

  const SHAPES = ["null", "5", '"text"', "[]", "{}", "[[[[", "{", "", "\u0000", "undefined", '{"__proto__":{"polyline":[1,2]}}', '{"constructor":{"prototype":{"x":1}}}'];
  const POSTS: [string, string][] = [
    ["POST", "/api/route-conditions"], ["POST", "/api/route-fuel"], ["PUT", "/api/routes/r1"],
    ["POST", "/api/route-observation"], ["POST", "/api/track/ingest"], ["POST", "/api/track/admin"],
    ["DELETE", "/api/routes/nothing"],
  ];
  for (const [method, path] of POSTS) {
    test(`bodies: every other shape, ${method} ${path}`, async () => {
      const admin = { "X-Track-Admin": ADMIN_KEY };
      for (const body of SHAPES) {
        const r = await send(s, method, path, body, admin);
        assert.ok(r.status >= 200 && r.status < 600, body);
      }
      const big = await send(s, method, path, `{"x":"${"a".repeat(700_000)}"}`, admin);
      assert.ok(big.status === 200 || big.status >= 400, String(big.status)); // DELETE reads no body
      const odd: [string, Record<string, string>][] = [
        ["an unknown charset", { "Content-Type": "application/json; charset=nope" }],
        ["an unknown encoding", { "Content-Encoding": "nope" }],
        ["gzip that is not gzip", { "Content-Encoding": "gzip" }],
        ["a content type that is nonsense", { "Content-Type": ";;;" }],
      ];
      for (const [name, headers] of odd) {
        const r = await send(s, method, path, '{"a":1}', { ...admin, ...headers });
        assert.ok(r.status >= 200 && r.status < 600, name);
      }
      await stillServing(s, `${method} ${path}`);
    });
  }

  // --- paths and raw requests ---
  test("paths that cannot be decoded, and prototype names as ids", async () => {
    for (const path of [
      "/api/flight/%E0%A4%A", "/api/flight/%", "/api/flight/__proto__", "/api/flight/constructor?ident[toString]=1",
      "/api/aircraft/%FF/photo", "/api/aircraft/__proto__/photo", "/api/aircraft/abcdef/photo",
      "/api/route-trend?id=__proto__", "/api/route-trend?id=constructor", "/api/route-police-presence?id=toString",
      "/api/route-recommendation?profile=__proto__", "/api/route-recommendation?profile=toString",
      "/api/%zz", "/%", "//", "/track/%", "/track/%00", "/api/" + "a/".repeat(3_000),
    ]) {
      const r = await send(s, "GET", path);
      assert.ok(r.status >= 200 && r.status < 600, path.slice(0, 60));
    }
    for (const id of ["__proto__", "constructor", "%E0%A4%A"]) await send(s, "DELETE", `/api/routes/${id}`);
    await stillServing(s, "odd paths");
  });

  test("raw requests no normal client sends", async () => {
    const k = `X-API-Key: ${KEY}\r\n`;
    for (const bytes of [
      `GET /api/health HTTP/1.0\r\n\r\n`, // no Host at all
      `GET /api/aircraft?lat=40&lon=-74 HTTP/1.0\r\n${k}\r\n`,
      `GET /track/ HTTP/1.0\r\n\r\n`,
      `GET http://[bad/api/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
      `GET http://a:99999999/api/aircraft?lat=1 HTTP/1.1\r\nHost: x\r\n${k}Connection: close\r\n\r\n`,
      `GET ?lat=1 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
      `OPTIONS * HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
      `GET /api/health HTTP/1.1\r\nHost: [[[\r\nConnection: close\r\n\r\n`,
      `GET /api/health HTTP/1.1\r\nHost: x\r\nX-Forwarded-Host: ,,,\r\nX-Forwarded-For: not-an-address\r\nConnection: close\r\n\r\n`,
      `POST /api/route-fuel HTTP/1.1\r\nHost: x\r\n${k}Content-Type: application/json\r\nContent-Length: -1\r\n\r\n`,
      `POST /api/route-fuel HTTP/1.1\r\nHost: x\r\n${k}Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\nZZ\r\n`,
      `GET /api/health HTTP/1.1\r\nHost: x\r\nX-Big: ${"a".repeat(100_000)}\r\n\r\n`,
      `nonsense\r\n\r\n`,
    ]) {
      const got = await raw(s, bytes);
      assert.match(got, /^(HTTP\/1\.1 \d{3} |\(reset\))/, bytes.slice(0, 80));
    }
    // A client that announces a body and then hangs up.
    await new Promise<void>((resolve) => {
      const sock = net.connect(s.port, "127.0.0.1", () => {
        sock.write(`PUT /api/routes/r1 HTTP/1.1\r\nHost: x\r\n${k}Content-Type: application/json\r\nContent-Length: 5000\r\n\r\n{"name":`);
        setTimeout(() => sock.destroy(), 200);
      });
      sock.on("close", () => resolve());
    });
    await delay(200);
    await stillServing(s, "raw requests");
  });

  test("idle connections are kept 120 s, and headersTimeout is above that", () => {
    assert.match(s.log(), /\[timeouts\] 120000 125000/);
  });

  test("a connection that has been idle for 7 seconds is still good", async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const get = () =>
      new Promise<{ status?: number; port?: number; reused: boolean; keepAlive?: string | string[] }>((resolve, reject) => {
        const req = http.get(
          { host: "127.0.0.1", port: s.port, path: "/api/health", agent, headers: { "X-Forwarded-For": nextIp() } },
          (res) => {
            const port = res.socket.localPort;
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode, port, reused: req.reusedSocket, keepAlive: res.headers["keep-alive"] }));
          }
        );
        req.on("error", reject);
      });
    try {
      const first = await get();
      assert.equal(first.keepAlive, "timeout=120");
      await delay(7_000);
      const second = await get();
      assert.deepEqual([second.status, second.reused, second.port], [200, true, first.port]);
    } finally {
      agent.destroy();
    }
  });
});

// A saved route without a line (a file edited by hand, or written by something else).
describe("a saved route with no line", () => {
  const broken: [string, unknown][] = [
    ["no polyline", undefined],
    ["polyline is null", null],
    ["polyline is an object", {}],
    ["polyline is empty", []],
    ["points without coordinates", [{}, {}, null]],
  ];
  for (const [i, [name, polyline]] of broken.entries()) {
    test(`GET /api/monitor/diag answers: ${name}`, async () => {
      const s = await startServer(9711 + i, [{ id: "bad", name: "bad", waypoints: LINE, polyline, distanceMeters: 1, builtAt: 0, events: [] }]);
      try {
        const r = await send(s, "GET", "/api/monitor/diag", undefined, { "X-Track-Admin": ADMIN_KEY });
        assert.equal(r.status, 200);
        assert.match(r.json.traffic.note, /no line/);
        assert.equal(r.json.googleProbe.ok, false);
        assert.equal(typeof r.json.health, "object");
        // The rest may refuse such a route, but must answer.
        for (const path of ["/api/routes", "/api/route-recommendation", "/api/route-police-presence?id=bad", "/api/route-trend?id=bad", "/api/monitor/status"]) {
          const a = await send(s, "GET", path);
          assert.ok(a.status === 200 || a.status === 500, `${path}: ${a.status}`);
        }
        await stillServing(s, name);
      } finally {
        s.stop();
      }
    });
  }
});

describe("the process itself", () => {
  let s: Server;
  before(async () => {
    s = await startServer(9717);
  });
  after(() => s?.stop());

  test("a rejection nobody handled is logged, without its secrets, and the server goes on", async () => {
    s.child.kill("SIGUSR2");
    for (let i = 0; i < 30 && !s.log().includes("[unhandledRejection] #3"); i++) await delay(100);
    const log = s.log();
    assert.match(log, /\[unhandledRejection\] #1: \(a reason that cannot be shown\)/);
    assert.match(log, /\[unhandledRejection\] #2: undefined/);
    assert.match(log, /\[unhandledRejection\] #3: Error: rejected on purpose/);
    assert.ok(!log.includes("abcdef123456"), "the key in the message is redacted");
    // The operator sees it too, just as redacted.
    const st = await send(s, "POST", "/api/track/admin", JSON.stringify({ action: "status" }), { "X-Track-Admin": ADMIN_KEY });
    assert.equal(st.status, 200);
    const proc = st.json.proc;
    assert.equal(proc.rejections, 3);
    assert.match(proc.lastRejection, /^Error: rejected on purpose/);
    assert.ok(!st.text.includes("abcdef123456"), "the key in the status is redacted");
    const h = await send(s, "GET", "/api/health");
    assert.deepEqual([h.status, h.json.ok, s.child.exitCode], [200, true, null]);
  });

  test("an uncaught exception still ends it, with code 1", async () => {
    s.child.kill("SIGHUP");
    const code = await Promise.race([s.exited, delay(5_000).then(() => "still running")]);
    assert.equal(code, 1);
    assert.match(s.log(), /\[fatal\] uncaughtException: Error: thrown on purpose/);
  });
});

// The last resort: a handler that throws outside its try, here because its own catch block
// cannot read what it caught.
describe("a handler that rejects", () => {
  test("the caller gets an answer and nothing is left unhandled", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const s = await startServer(9716, [], {
      env: {
        APPLE_MAPS_KEY_ID: "TEST",
        APPLE_MAPS_TEAM_ID: "TEST",
        APPLE_MAPS_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      },
      preload: "globalThis.fetch = async () => { throw null; };",
    });
    try {
      const r = await send(s, "PUT", "/api/routes/r1", JSON.stringify({ waypoints: LINE }));
      assert.deepEqual([r.status, r.json], [500, { error: "internal error" }]);
      assert.match(s.log(), /\[unhandled\] Cannot read properties of null/); // the last error handler
      await stillServing(s, "a rejected handler");
    } finally {
      s.stop();
    }
  });
});

// Text anybody can send is searched for credentials before it is logged, and that must not
// hold up the live map. The server's own CPU time is what counts here: the clock also shows
// how busy the machine is, so the clock figures are the best of a few tries.
describe("a long charset or encoding in a request without a key", () => {
  test("is answered at once and leaves the event loop free", async () => {
    const s = await startServer(9788, [], {
      preload: 'process.on("SIGWINCH", () => { const c = process.cpuUsage(); console.log("[cpu] " + (c.user + c.system) / 1000 + "."); });',
    });
    const cpuMs = async () => {
      const seen = s.log().split("[cpu] ").length;
      s.child.kill("SIGWINCH");
      for (let i = 0; i < 100 && s.log().split("[cpu] ").length === seen; i++) await delay(20);
      await delay(20);
      return parseFloat(s.log().split("[cpu] ").pop()!);
    };
    const run = "a-".repeat(7_000); // Node takes 16 KB of headers
    const bad: [string, Record<string, string>][] = [
      ["/", { "Content-Type": `application/json; charset=${run}` }],
      ["/", { "Content-Type": `application/json; charset=utf-${run}` }],
      ["/api/health", { "Content-Type": `application/json; charset=${run}` }],
      ["/", { "Content-Encoding": run }],
    ];
    const timed = async (f: () => Promise<Answer>) => {
      const t0 = performance.now();
      const a = await f();
      return { status: a.status, ms: performance.now() - t0 };
    };
    try {
      for (const [path, headers] of bad) {
        const post = () => send(s, "POST", path, "{}", { "X-API-Key": "", ...headers });
        const what = `${path} ${Object.entries(headers)[0].join(": ").slice(0, 50)}`;
        await post(); // the first of a kind also compiles code
        let alone = Infinity;
        let feed = Infinity;
        for (let i = 0; i < 5 && (alone >= 200 || feed >= 200); i++) {
          const one = await timed(post);
          assert.equal(one.status, 415, what);
          alone = Math.min(alone, one.ms);
          const during = post();
          const f = await timed(() => send(s, "GET", "/track/feed.json"));
          assert.equal(f.status, 200, what);
          feed = Math.min(feed, f.ms);
          await during;
        }
        assert.ok(alone < 200, `${what}: answered after ${alone} ms`);
        assert.ok(feed < 200, `${what}: the feed waited ${feed} ms`);
      }
      const before = await cpuMs();
      const many = await Promise.all(
        Array.from({ length: 12 }, (_, i) => send(s, "POST", bad[i % 4][0], "{}", { "X-API-Key": "", ...bad[i % 4][1] }))
      );
      assert.ok(many.every((r) => r.status === 415));
      const spent = (await cpuMs()) - before; // before the fix: about 450 each
      assert.ok(spent < 1_000, `12 requests took ${spent} ms of CPU`);
      const line = s.log().split("\n").find((l) => l.includes("[unhandled] unsupported charset"));
      assert.ok(line && line.length < 4_100, "what is logged is bounded too");
      await stillServing(s, "long charsets");
    } finally {
      s.stop();
    }
  });
});

// GET /api/monitor/diag asks the providers live, past their caches and hourly caps, so its checks
// have a budget of their own (DIAG_CHECKS_PER_HOUR). The servers below get a fake of the three
// providers in place of fetch, which says each request it gets in the server's log.
describe("the provider checks and their hourly budget", () => {
  const fakeProviders = (answer: "ok" | "refuse") => `
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  console.log("[lookup] " + u.hostname);
  if (${JSON.stringify(answer)} === "refuse") return new Response("refused: " + String(url), { status: 403 });
  if (u.hostname === "api.tomtom.com") {
    const body = u.pathname.includes("flowSegmentData") ? { flowSegmentData: { currentSpeed: 40, freeFlowSpeed: 80, roadClosure: false } } : { incidents: [] };
    return new Response(JSON.stringify(body));
  }
  if (u.hostname === "weather.visualcrossing.com") return new Response(JSON.stringify({ days: [{ datetime: "2026-01-01" }, { datetime: "2026-01-02" }] }));
  if (u.hostname === "routes.googleapis.com") return new Response(JSON.stringify({ routes: [{ duration: "100s", staticDuration: "90s", distanceMeters: 1000 }] }));
  throw new Error("test server: no outbound calls");
};
`;
  const PROVIDER_KEYS = {
    TOMTOM_KEY: "tomtom-key-for-these-tests-0001",
    TOMTOM_TRAFFIC_KEY: "tomtom-traffic-key-for-these-tests-0002",
    VISUAL_CROSSING_KEY: "visual-crossing-key-for-these-tests-0003",
    GOOGLE_ROUTES_KEY: "google-routes-key-for-these-tests-0004",
  };
  const INGEST_KEY = "upload-key-for-these-tests-0123456789abcdef";
  const diag = (s: Server, headers: Record<string, string> = {}) =>
    send(s, "GET", "/api/monitor/diag", undefined, { "X-Track-Admin": ADMIN_KEY, ...headers });
  /** The requests the fake has had, by host; `host` alone, or all of them. */
  const lookups = (s: Server, host?: string) =>
    s.log().split("\n").filter((l) => l.startsWith("[lookup] ") && (host === undefined || l === `[lookup] ${host}`)).length;
  /** Wait until the log has `n` such lines (they come through a pipe), then a little more, so a late one would show. */
  async function settled(s: Server, n: number, host?: string): Promise<number> {
    for (let i = 0; i < 30 && lookups(s, host) < n; i++) await delay(100);
    await delay(200);
    return lookups(s, host);
  }

  let threePerHour: Server;
  let onePerHour: Server;
  let switchedOff: Server;
  let notANumber: Server;
  let noProvider: Server;
  let refusing: Server;
  before(async () => {
    const routes = syntheticRoutes();
    [threePerHour, onePerHour, switchedOff, notANumber, noProvider, refusing] = await Promise.all([
      startServer(9790, routes, { env: { VISUAL_CROSSING_KEY: PROVIDER_KEYS.VISUAL_CROSSING_KEY, DIAG_CHECKS_PER_HOUR: "3" }, preload: fakeProviders("ok") }),
      startServer(9791, routes, { env: { ...PROVIDER_KEYS, DIAG_CHECKS_PER_HOUR: "1" }, preload: fakeProviders("ok") }),
      startServer(9792, routes, { env: { ...PROVIDER_KEYS, DIAG_CHECKS_PER_HOUR: "0" }, preload: fakeProviders("ok") }),
      startServer(9793, routes, { env: { VISUAL_CROSSING_KEY: PROVIDER_KEYS.VISUAL_CROSSING_KEY, DIAG_CHECKS_PER_HOUR: "abc" }, preload: fakeProviders("ok") }),
      startServer(9794, routes, { preload: fakeProviders("ok") }),
      startServer(9795, routes, { env: { ...PROVIDER_KEYS, TRACK_INGEST_KEY: INGEST_KEY }, preload: fakeProviders("refuse") }),
    ]);
  });
  after(() => {
    for (const s of [threePerHour, onePerHour, switchedOff, notANumber, noProvider, refusing]) s?.stop();
  });

  test("past the hourly limit the last results are shown again, with their time, and nothing is asked", async () => {
    const answers: Answer[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await diag(threePerHour);
      assert.equal(r.status, 200);
      answers.push(r);
    }
    for (const [i, r] of answers.slice(0, 3).entries()) {
      assert.deepEqual([r.json.probes.ran, r.json.probes.lookups, r.json.probes.checksLeft, r.json.probes.note], [true, 1, 2 - i, null], `call ${i + 1}`);
      assert.equal(r.json.weather.historyProbe.ok, true, `call ${i + 1}`);
    }
    const third = answers[2].json;
    for (const [i, r] of answers.slice(3).entries()) {
      const p = r.json.probes;
      assert.deepEqual([p.ran, p.checksLeft, p.checksPerHour, p.at, p.lookups], [false, 0, 3, third.probes.at, 1], `call ${i + 4}`);
      assert.match(p.note, /hourly limit on live checks is used up/);
      assert.deepEqual(r.json.weather.historyProbe, third.weather.historyProbe);
      assert.equal(typeof r.json.weather.forecast, "object"); // read fresh every time
    }
    assert.equal(await settled(threePerHour, 3, "weather.visualcrossing.com"), 3);
    assert.equal(lookups(threePerHour), 3);
  });

  test("a check is all six look-ups together: four TomTom, one weather, one Google; the next call shows the same", async () => {
    const first = await diag(onePerHour);
    assert.deepEqual([first.status, first.json.probes.ran, first.json.probes.lookups], [200, true, 6]);
    assert.equal(await settled(onePerHour, 6), 6);
    assert.deepEqual(
      [lookups(onePerHour, "api.tomtom.com"), lookups(onePerHour, "weather.visualcrossing.com"), lookups(onePerHour, "routes.googleapis.com")],
      [4, 1, 1]
    );
    assert.equal(first.json.traffic.onRoutePoint.ok, true);
    assert.equal(first.json.googleProbe.ok, true);
    const second = await diag(onePerHour);
    assert.deepEqual([second.json.probes.ran, second.json.probes.at, second.json.probes.lookups], [false, first.json.probes.at, 6]);
    for (const pick of [
      (j: any) => j.traffic.onRoutePoint,
      (j: any) => j.traffic.cellCenterPoint,
      (j: any) => j.traffic.flowWithTomtomKey,
      (j: any) => j.tomtomIncidentKey,
      (j: any) => j.weather.historyProbe,
      (j: any) => j.googleProbe,
      (j: any) => j.incidentDelay.probe,
      (j: any) => j.health,
    ]) {
      assert.deepEqual(pick(second.json), pick(first.json));
    }
    assert.equal(await settled(onePerHour, 6), 6, "the second call asked nobody");
  });

  test("DIAG_CHECKS_PER_HOUR=0 never asks; a value that is not a whole number is taken as 6, and the start-up log says so", async () => {
    for (let i = 0; i < 3; i++) {
      const r = await diag(switchedOff);
      assert.deepEqual([r.json.probes.ran, r.json.probes.at, r.json.probes.lookups, r.json.probes.checksPerHour], [false, null, 0, 0]);
      assert.equal(r.json.probes.note, "Live checks are switched off (DIAG_CHECKS_PER_HOUR=0).");
      assert.deepEqual([r.json.traffic.onRoutePoint, r.json.weather.historyProbe, r.json.tomtomIncidentKey], [null, null, undefined]);
      assert.deepEqual(r.json.googleProbe, { configured: true, ok: false, status: null, note: r.json.probes.note });
    }
    assert.equal(await settled(switchedOff, 0), 0);

    for (let i = 0; i < 7; i++) {
      const p = (await diag(notANumber)).json.probes;
      assert.deepEqual([p.ran, p.checksPerHour], [i < 6, 6], `call ${i + 1}`);
    }
    assert.equal(await settled(notANumber, 6, "weather.visualcrossing.com"), 6);
    const warning = notANumber.log().split("\n").filter((l) => l.includes("DIAG_CHECKS_PER_HOUR"));
    assert.deepEqual(warning, ["  ⚠ DIAG_CHECKS_PER_HOUR is not a whole number from 0 to 60, so 6 is used."]); // never the value itself
  });

  test("a check with no provider configured asks nobody and costs nothing", async () => {
    for (let i = 0; i < 20; i++) {
      const p = (await diag(noProvider)).json.probes;
      assert.deepEqual([p.ran, p.lookups, p.checksLeft, p.checksPerHour, p.note], [true, 0, 6, 6, null], `call ${i + 1}`);
    }
    assert.equal(await settled(noProvider, 0), 0);
  });

  test("nothing about a secret: no key, no length of one, nothing an upstream echoed", async () => {
    const r = await diag(refusing);
    assert.equal(r.status, 200);
    assert.equal(await settled(refusing, 6), 6);
    assert.equal(r.json.traffic.onRoutePoint.status, 403);
    assert.match(r.json.traffic.onRoutePoint.note, /key=\[redacted\]/); // the echo was there, and was cut out
    for (const value of [...Object.values(PROVIDER_KEYS), KEY, ADMIN_KEY, INGEST_KEY]) {
      assert.ok(!r.text.includes(value), `the answer has a key in it: ${value}`);
    }
    assert.deepEqual(r.json.tomtomKeyConfig, { tomtomKeySet: true, trafficKeySet: true, flowUsesSeparateTrafficKey: true });
    const names: string[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v !== null && typeof v === "object") {
        for (const [k, inner] of Object.entries(v)) {
          names.push(k);
          walk(inner);
        }
      }
    };
    walk(r.json);
    assert.ok(names.length > 50);
    assert.deepEqual(names.filter((n) => /(Len|Length)$/.test(n)), []);
  });

  test("GET /api/version credits the providers set up here, and says nothing about their keys", async () => {
    const r = await send(onePerHour, "GET", "/api/version");
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.credits.map((c: { id: string }) => c.id), ["tomtom", "weather", "google"]);
    for (const value of Object.values(PROVIDER_KEYS)) assert.ok(!r.text.includes(value), value);
    assert.deepEqual((await send(noProvider, "GET", "/api/version")).json.credits, []);
  });

  test("the caller block: the address the server takes the caller to be, and how many proxies it trusts", async () => {
    const r = await diag(noProvider, { "X-Forwarded-For": "203.0.113.9" });
    assert.deepEqual(r.json.caller, { address: "203.0.113.9", forwardedFor: 1, trustedHops: 1 });
    const two = await diag(noProvider, { "X-Forwarded-For": "198.51.100.1, 203.0.113.10" });
    assert.deepEqual(two.json.caller, { address: "203.0.113.10", forwardedFor: 2, trustedHops: 1 });
  });

  test("HEAD gets the answer's headers and no body: no check is run, nothing is asked and the hour's budget is kept", async () => {
    // One check an hour, with every provider set up: a check would show as six look-ups.
    const s = await startServer(9806, syntheticRoutes(), { env: { ...PROVIDER_KEYS, DIAG_CHECKS_PER_HOUR: "1" }, preload: fakeProviders("ok") });
    try {
      const head = (headers: Record<string, string>) =>
        fetch(`http://127.0.0.1:${s.port}/api/monitor/diag`, { method: "HEAD", headers: { "X-Forwarded-For": nextIp(), ...headers }, signal: AbortSignal.timeout(ANSWER_MS) });
      for (let i = 0; i < 3; i++) {
        const r = await head({ "X-Track-Admin": ADMIN_KEY });
        assert.deepEqual(
          [r.status, await r.text(), r.headers.get("content-type"), r.headers.get("cache-control")],
          [200, "", "application/json; charset=utf-8", "no-store"],
          `HEAD ${i + 1}`
        );
      }
      // The gate is the same as for GET.
      for (const headers of [{}, { "X-Track-Admin": "a-wrong-operator-key-for-this-test-0000" }, { "X-API-Key": KEY }] as Record<string, string>[]) {
        assert.equal((await head(headers)).status, 401, JSON.stringify(headers));
      }
      assert.equal(await settled(s, 0), 0, "nothing was asked");
      // The one check of the hour is still there to be had.
      const first = await diag(s);
      assert.deepEqual([first.status, first.json.probes.ran, first.json.probes.lookups, first.json.probes.checksLeft], [200, true, 6, 0]);
      assert.equal(await settled(s, 6), 6);
      assert.equal((await head({ "X-Track-Admin": ADMIN_KEY })).status, 200);
      assert.equal(await settled(s, 6), 6, "nor after it");
    } finally {
      s.stop();
    }
  });
});

// A key set with a space or a line break at either end: Node takes those off a header's value,
// so such a key could never be matched. The server trims every key, and its start-up log says
// which ones it had to trim, by name only.
describe("keys set with spaces or line breaks around them", () => {
  const UPLOAD_KEY = "hardening-test-upload-key-0123456789"; // long enough to count
  let s: Server;
  before(async () => {
    s = await startServer(9807, [], { env: { API_ACCESS_KEY: ` ${KEY}\n`, TRACK_INGEST_KEY: `\t${UPLOAD_KEY} `, TRACK_ADMIN_KEY: `${ADMIN_KEY}\r\n` } });
  });
  after(() => s?.stop());

  test("each is taken without them, and the start-up log names the keys it had to trim and nothing of them", async () => {
    // The app's key opens the API, the upload key uploads, and the operator key opens the operator's routes.
    assert.equal((await send(s, "GET", "/api/version")).status, 200);
    const message = { v: 1, dev: "hardening-device-0001", app: "1.3.4", sentAt: Date.now(), share: true, run: null, driver: null, pts: [], head: null };
    const up = await send(s, "POST", "/api/track/ingest", JSON.stringify(message), { "X-API-Key": UPLOAD_KEY });
    assert.deepEqual([up.status, up.json.pub], [200, "unapproved"]);
    const admin = await send(s, "POST", "/api/track/admin", JSON.stringify({ action: "status" }), { "X-Track-Admin": ADMIN_KEY });
    assert.deepEqual([admin.status, admin.json.ok, admin.json.uploads], [200, true, { gate: "key", appKey: true, ingestKey: true }]);
    assert.equal((await send(s, "GET", "/api/monitor/diag", undefined, { "X-Track-Admin": ADMIN_KEY })).status, 200);

    for (let i = 0; i < 30 && !s.log().includes("  Live tracker:"); i++) await delay(100);
    const told = s.log().split("\n").filter((l) => l.includes("starts or ends with"));
    assert.deepEqual(told, [
      "  ⚠ API_ACCESS_KEY starts or ends with a space or a line break. No request can carry those, so they were removed.",
      "  ⚠ TRACK_INGEST_KEY starts or ends with a space or a line break. No request can carry those, so they were removed.",
      "  ⚠ TRACK_ADMIN_KEY starts or ends with a space or a line break. No request can carry those, so they were removed.",
    ]);
    for (const key of [KEY, UPLOAD_KEY, ADMIN_KEY]) assert.ok(!s.log().includes(key), `${key} in:\n${s.log()}`);
  });
});

// TRUST_PROXY: how many proxies stand in front of the server. The per-address rate limits tell
// callers apart by the address worked out from X-Forwarded-For, and the tracker finds its
// hostname through X-Forwarded-Host, so both follow the setting. These are also what catches the
// setting's text being handed to Express, which reads "1" as a list of addresses.
describe("TRUST_PROXY", () => {
  const TRACK = "track.test";
  let none: Server;
  let one: Server;
  let two: Server;
  let banana: Server;
  let yes: Server;
  let unset: Server;
  before(async () => {
    [none, one, two, banana, yes, unset] = await Promise.all([
      startServer(9796, [], { env: { TRUST_PROXY: "0", TRACK_HOST: TRACK } }),
      startServer(9797, [], { env: { TRUST_PROXY: "1" } }),
      startServer(9798, [], { env: { TRUST_PROXY: "2" } }),
      startServer(9799, [], { env: { TRUST_PROXY: "banana" } }),
      startServer(9800, [], { env: { TRUST_PROXY: "true" } }),
      startServer(9801),
    ]);
  });
  after(() => {
    for (const s of [none, one, two, banana, yes, unset]) s?.stop();
  });

  /** `n` requests for /api/version with the key, the i-th with X-Forwarded-For `xff(i)`; their statuses. */
  async function burst(s: Server, n: number, xff: (i: number) => string): Promise<number[]> {
    const statuses: number[] = [];
    for (let i = 0; i < n; i++) statuses.push((await send(s, "GET", "/api/version", undefined, { "X-Forwarded-For": xff(i) })).status);
    return statuses;
  }
  const limitedAt = (statuses: number[]) => statuses.indexOf(429);
  const caller = async (s: Server, xff: string) =>
    (await send(s, "GET", "/api/monitor/diag", undefined, { "X-Track-Admin": ADMIN_KEY, "X-Forwarded-For": xff })).json.caller;
  async function logged(s: Server, text: string): Promise<boolean> {
    for (let i = 0; i < 30 && !s.log().includes(text); i++) await delay(100);
    return s.log().includes(text);
  }

  test("0: nothing in front, so the forwarded headers are not believed: all callers share one allowance, and the tracker's hostname counts only as the Host itself", async () => {
    // Before anything else that carries the key: these are the first requests the limit counts.
    const statuses = await burst(none, 61, () => nextIp());
    assert.deepEqual([limitedAt(statuses), statuses.length], [60, 61], statuses.join(","));
    assert.equal((await ask(none.port, "GET", "127.0.0.1", "/feed.json", { "X-Forwarded-Host": TRACK })).status, 404);
    assert.equal((await ask(none.port, "GET", TRACK, "/feed.json")).status, 200);
    assert.match(none.log(), /\n {2}Proxies trusted: {2}0 \(TRUST_PROXY\): this server is reached directly\n/);
    // The rate limiter says so in the log, once, and goes on serving.
    assert.ok(await logged(none, "ERR_ERL_UNEXPECTED_X_FORWARDED_FOR"), none.log().slice(-2000));
    assert.equal(none.child.exitCode, null);
    assert.equal((await ask(none.port, "GET", "127.0.0.1", "/api/health")).text, '{"ok":true}');
  });

  test("1, written out: one proxy, so each forwarded address has an allowance of its own", async () => {
    const statuses = await burst(one, 61, () => nextIp());
    assert.equal(limitedAt(statuses), -1, statuses.join(","));
    assert.match(one.log(), /\n {2}Proxies trusted: {2}1 \(TRUST_PROXY\)\n/);
    assert.deepEqual(await caller(one, "198.51.100.1, 203.0.113.30"), { address: "203.0.113.30", forwardedFor: 2, trustedHops: 1 });
  });

  test("2: the second address from the right is the caller", async () => {
    assert.equal(limitedAt(await burst(two, 61, () => `${nextIp()}, 10.0.0.1`)), -1);
    assert.equal(limitedAt(await burst(two, 61, () => `198.51.100.7, ${nextIp()}`)), 60);
    // Where one proxy is trusted (the default), the same requests come from 61 callers.
    assert.equal(limitedAt(await burst(unset, 61, () => `198.51.100.7, ${nextIp()}`)), -1);
    assert.deepEqual(await caller(two, "203.0.113.20, 10.0.0.1"), { address: "203.0.113.20", forwardedFor: 2, trustedHops: 2 });
    assert.equal((await caller(unset, "203.0.113.20, 10.0.0.1")).trustedHops, 1);
  });

  test("anything else (banana, true) is not taken: the server starts, says so, and trusts one proxy", async () => {
    for (const s of [banana, yes]) {
      assert.match(s.log(), /\n {2}⚠ TRUST_PROXY is not a whole number from 0 to 10 or the word "false", so 1 is used\.\n/);
      assert.match(s.log(), /\n {2}Proxies trusted: {2}1 \(TRUST_PROXY\)\n/);
      assert.equal(limitedAt(await burst(s, 61, () => nextIp())), -1);
      assert.equal((await caller(s, "203.0.113.40")).trustedHops, 1);
    }
    assert.ok(!banana.log().includes("banana"), "the value itself is not repeated");
  });
});

// What a server says at start-up about who may use it: one line each for the mode, the app's
// key, the operator key and the proxies, then a warning for each setting that cannot be taken
// as it is. Never a key, nor the length of one. (Every server here gets REQUIRE_API_KEY=true
// from the harness, so each also says that it is no longer read.)
describe("the start-up log", () => {
  const LONG_KEY = "app-key-long-enough-for-an-upload-key-0123"; // 42 characters
  const SHORT_UPLOAD_KEY = "short-upload-key";
  const DEPLOYMENT = "Mode:             deployment (NODE_ENV is not development or test): nothing answers without a key";
  const REQUIRED = "API key:          required (the app sends it as X-API-Key)";
  const OPERATOR_SET = "Operator key:     set";
  const ONE_PROXY = "Proxies trusted:  1 (TRUST_PROXY)";
  const NO_LONGER_READ = "⚠ REQUIRE_API_KEY is no longer used and can be removed: a key that is set is always required.";
  let keyed: Server;
  let development: Server;
  let noAppKey: Server;
  let appKeyIsOperatorKey: Server;
  before(async () => {
    [keyed, development, noAppKey, appKeyIsOperatorKey] = await Promise.all([
      startServer(9802, [], { env: { API_ACCESS_KEY: LONG_KEY, TRACK_INGEST_KEY: LONG_KEY } }),
      startServer(9803, [], { env: { NODE_ENV: "development", API_ACCESS_KEY: "", TRACK_ADMIN_KEY: "" } }),
      startServer(9804, [], { env: { API_ACCESS_KEY: "", TRACK_INGEST_KEY: ADMIN_KEY } }),
      startServer(9805, [], { env: { API_ACCESS_KEY: ADMIN_KEY, TRACK_INGEST_KEY: SHORT_UPLOAD_KEY } }),
    ]);
  });
  after(() => {
    for (const s of [keyed, development, noAppKey, appKeyIsOperatorKey]) s?.stop();
  });

  /** The lines from "Mode:" to the tracker's, without their two leading spaces. */
  async function said(s: Server): Promise<string[]> {
    for (let i = 0; i < 30 && !s.log().includes("  Live tracker:"); i++) await delay(100);
    const lines = s.log().split("\n");
    const from = lines.findIndex((l) => l.startsWith("  Mode:"));
    const to = lines.findIndex((l) => l.startsWith("  Live tracker:"));
    assert.ok(from >= 0 && to > from, s.log());
    return lines.slice(from, to + 1).map((l) => l.slice(2));
  }

  test("each line for the configuration that should produce it", async () => {
    const cases: [Server, string[], RegExp][] = [
      [
        keyed,
        [
          DEPLOYMENT,
          REQUIRED,
          OPERATOR_SET,
          ONE_PROXY,
          NO_LONGER_READ,
          "⚠ TRACK_INGEST_KEY is the same as API_ACCESS_KEY, so it opens the paid look-ups too. Use a different value.",
        ],
        / · ingest: app key or upload key required · admin: on · /,
      ],
      [
        development,
        [
          "Mode:             development: with no key set, anyone who can reach this computer may use the API and upload",
          "API key:          ⚠ none: the API answers without a key (development mode)",
          "Operator key:     not set: the admin commands and /api/monitor/diag answer 404. Set TRACK_ADMIN_KEY (32 characters or more).",
          ONE_PROXY,
          NO_LONGER_READ,
        ],
        / · ingest: open to anyone \(development mode: no key set\) · admin: off /,
      ],
      [
        noAppKey,
        [
          DEPLOYMENT,
          'API key:          ⚠ NOT SET: every /api request gets 503 "not configured". Set API_ACCESS_KEY (on your own computer, "npm run dev" runs without one).',
          OPERATOR_SET,
          ONE_PROXY,
          NO_LONGER_READ,
          "⚠ TRACK_INGEST_KEY is the same as TRACK_ADMIN_KEY and is ignored: a phone must never hold the operator key.",
        ],
        / · ingest: ⚠ REFUSING uploads \(set API_ACCESS_KEY or TRACK_INGEST_KEY\) · /,
      ],
      [
        appKeyIsOperatorKey,
        [
          DEPLOYMENT,
          REQUIRED,
          OPERATOR_SET,
          ONE_PROXY,
          NO_LONGER_READ,
          "⚠ TRACK_INGEST_KEY is shorter than 32 characters and is ignored.",
          "⚠ API_ACCESS_KEY is the same as TRACK_ADMIN_KEY. The app's key can be read out of the app, so use a different operator key.",
        ],
        / · ingest: app key required · /,
      ],
    ];
    for (const [s, lines, tracker] of cases) {
      const got = await said(s);
      assert.deepEqual(got.slice(0, -1), lines, s.log());
      assert.match(got.at(-1)!, tracker);
    }
  });

  test("no key appears anywhere in the log", async () => {
    for (const s of [keyed, development, noAppKey, appKeyIsOperatorKey]) {
      await said(s);
      for (const key of [LONG_KEY, SHORT_UPLOAD_KEY, KEY, ADMIN_KEY]) assert.ok(!s.log().includes(key), `${key} in:\n${s.log()}`);
    }
  });
});

describe("redactSecrets", () => {
  const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbU_U1p1r";
  const HEX64 = "0123456789abcdef".repeat(4);

  test("redacts what it always did, and leaves the rest alone", async () => {
    const { redactSecrets } = await import("./cache.js");
    const R: [string, string][] = [
      ["", ""],
      ["HTTP 403: over quota, try v1.2.3-beta", "HTTP 403: over quota, try v1.2.3-beta"],
      ["https://x/y?key=abc123&bbox=1,2", "https://x/y?key=[redacted]&bbox=1,2"],
      ['{"token": "s3cr3t-value","a":1}', '{"token=[redacted]","a":1}'],
      ["X-RapidAPI-Key: abcdef123", "X-RapidAPI-Key=[redacted]"],
      ["Authorization: Bearer abc.def-123", "Authorization [redacted]"],
      ["bearer abcdef123", "bearer [redacted]"],
      [`got ${JWT}, bad`, "got [redacted-jwt], bad"],
      [`(${JWT})`, "([redacted-jwt])"],
      [`--${JWT}--`, "[redacted-jwt]--"], // with the hyphens before it, which it used to leave
      [`a.${JWT}`, "a.[redacted-jwt]"],
      [`v=${HEX64};`, "v=[redacted];"],
    ];
    for (const [text, want] of R) assert.equal(redactSecrets(text), want);
  });

  test("a secret that the length limit falls in does not come out in half", async () => {
    const { redactSecrets } = await import("./cache.js");
    for (const secret of [JWT, HEX64, `key=${HEX64}`, `Authorization: Bearer ${JWT}`, "password=hunter2hunter2"]) {
      for (let pad = 4_000 - secret.length - 3; pad <= 4_003; pad++) {
        const out = redactSecrets(" ".repeat(pad) + secret + " and some more text");
        assert.ok(out.length <= 4_050);
        for (const m of out.matchAll(/[A-Za-z0-9_-]{6,}/g)) {
          assert.ok(["redacted", "redacted-jwt", "Authorization", "password"].includes(m[0]), `${pad}: ${m[0]}`);
        }
      }
    }
    assert.equal(redactSecrets("a".repeat(100_000)), " [cut]"); // one endless token: nothing of it
  });

  // In proportion to the length, or the bound alone would be what keeps it fast.
  test("no shape of text makes it slow", async () => {
    const { redactSecrets } = await import("./cache.js");
    const shapes = [
      "a-", "aB3-_x", "abcdefgh.", "a-a-a-a-.", "-", "key ", "key key = ", "\"' ", "bearer ", "api-key",
      "x-api-key-", "a_", 'authorization"=:', "key=", "a", " ", ".",
    ];
    for (const shape of shapes) {
      for (const lead of ["", "key", "key=", "authorization", "bearer bearer"]) {
        const text = lead + shape.repeat(Math.ceil(1_000_000 / shape.length));
        const part = text.slice(0, 3_990); // under the limit: all of it is searched
        const c0 = process.cpuUsage();
        for (let i = 0; i < 5; i++) redactSecrets(part);
        redactSecrets(text);
        const c = process.cpuUsage(c0);
        const ms = (c.user + c.system) / 1000; // the old expression: 180 for the first shape
        assert.ok(ms < 60, `${JSON.stringify(lead + shape)}: ${ms} ms`);
      }
    }
  });
});

// Render probes the health check path with one of the service's custom domains as Host.
describe("the health check on every hostname", () => {
  const TRACK = "track.test";
  let s: Server;
  before(async () => {
    s = await startServer(9787, [], { env: { TRACK_HOST: TRACK } });
  });
  after(() => s?.stop());

  for (const host of ["cannonballtracker.test", TRACK]) {
    test(`${host}: GET and HEAD answer 200`, async () => {
      for (const sent of [host, `${host}:443`, host.toUpperCase()]) {
        const get = await ask(s.port, "GET", sent, "/api/health");
        assert.deepEqual([get.status, get.text], [200, '{"ok":true}'], sent);
        const head = await ask(s.port, "HEAD", sent, "/api/health");
        assert.deepEqual([head.status, head.text], [200, ""], sent);
        // The API's headers, whatever the hostname.
        for (const r of [get, head]) {
          assert.equal(r.headers["content-type"], "application/json; charset=utf-8");
          assert.equal(r.headers["content-length"], "11");
          assert.equal(r.headers["x-frame-options"], "SAMEORIGIN");
          assert.equal(r.headers["x-content-type-options"], "nosniff");
          assert.ok(r.headers["content-security-policy"]);
          assert.ok(r.headers["etag"]);
          assert.equal(r.headers["x-powered-by"], undefined);
          assert.equal(r.headers["www-authenticate"], undefined);
          assert.equal(r.headers["access-control-allow-origin"], undefined);
        }
      }
      // Behind Render the same name can also come as a forwarded host.
      const fwd = await ask(s.port, "GET", "x.test", "/api/health", { "X-Forwarded-Host": host });
      assert.deepEqual([fwd.status, fwd.text], [200, '{"ok":true}']);
      // The key asks for the long answer, on every hostname, and that one is rate limited.
      const keyed = await ask(s.port, "GET", host, "/api/health", { "X-API-Key": KEY, "X-Forwarded-For": nextIp() });
      assert.equal(keyed.status, 200);
      assert.equal(JSON.parse(keyed.text).ok, true);
      assert.equal(typeof JSON.parse(keyed.text).providers, "object");
      assert.equal(keyed.headers["ratelimit-limit"], "60");
      assert.equal(keyed.headers["ratelimit-remaining"], "59"); // counted once
    });
  }

  test("a probe is never rate limited, and the rest of the API still is", async () => {
    const from = { "X-Forwarded-For": nextIp() };
    for (let i = 0; i < 70; i++) assert.equal((await ask(s.port, "GET", TRACK, "/api/health", from)).status, 200);
    const other: number[] = [];
    for (let i = 0; i < 61; i++) other.push((await ask(s.port, "GET", "cannonballtracker.test", "/api/version", from)).status);
    assert.deepEqual([other.indexOf(429), other[0]], [60, 401]);
    const key = { ...from, "X-API-Key": KEY };
    assert.equal((await ask(s.port, "GET", "cannonballtracker.test", "/api/health", key)).status, 429);
    assert.equal((await ask(s.port, "GET", TRACK, "/api/health", from)).status, 200);
  });

  test("nothing else on those hostnames changed", async () => {
    const cases: [string, string, string, number][] = [
      [TRACK, "POST", "/api/health", 405],
      [TRACK, "GET", "/api/healthz", 404],
      [TRACK, "GET", "/api/health/x", 404],
      [TRACK, "GET", "/api/version", 404],
      [TRACK, "GET", "/api/track/status", 404],
      [TRACK, "GET", "/api/track/ingest", 405],
      [TRACK, "GET", "/health", 200],
      [TRACK, "GET", "/", 200],
      ["cannonballtracker.test", "POST", "/api/health", 404],
      ["cannonballtracker.test", "GET", "/api/version", 401],
      ["cannonballtracker.test", "GET", "/track/health", 200],
    ];
    for (const [host, method, path, want] of cases) {
      const r = await ask(s.port, method, host, path, { "X-Forwarded-For": nextIp() });
      assert.equal(r.status, want, `${method} ${host}${path}`);
    }
  });
});

describe("memory bounds", () => {
  const realFetch = globalThis.fetch;
  after(() => {
    globalThis.fetch = realFetch;
  });

  test("the ADS-B cache keeps the last 60 areas", async () => {
    process.env.RAPIDAPI_KEY = "test";
    process.env.ADSBX_HOURLY_CAP = "1000";
    process.env.ADSBX_TTL_MS = "600000";
    const { fetchAircraft } = await import("./providers/adsbx.js");
    globalThis.fetch = (async () => new Response(JSON.stringify({ ac: [] }))) as typeof fetch;
    for (let i = 0; i < 61; i++) await fetchAircraft(i, 0, 25);
    for (let i = 1; i < 61; i++) assert.equal((await fetchAircraft(i, 0, 25)).cached, true, `area ${i}`);
    assert.equal((await fetchAircraft(0, 0, 25)).cached, false);
  });

  test("the two road-incident caches keep the last 40 areas each", async () => {
    process.env.TOMTOM_KEY = "test";
    process.env.TOMTOM_HOURLY_CAP = "1000";
    const { fetchRouteIncidents, fetchRoadIncidents } = await import("./providers/traffic.js");
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ incidents: [] }));
    }) as typeof fetch;
    const box = (i: number) => ({ minLat: i, minLon: 0, maxLat: i + 1, maxLon: 1 });
    for (const [name, ask] of [["the app's", fetchRouteIncidents], ["the monitor's", fetchRoadIncidents]] as const) {
      const asked = async (i: number) => {
        const n = calls;
        await ask(box(i));
        return calls > n;
      };
      for (let i = 0; i < 41; i++) assert.equal(await asked(i), true, `${name}, area ${i}`);
      for (let i = 1; i < 41; i++) assert.equal(await asked(i), false, `${name}, area ${i} again`);
      assert.equal(await asked(0), true, `${name}, the oldest area`);
    }
  });

  test("the directions cache keeps the last 12 routes, at full density", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    process.env.APPLE_MAPS_KEY_ID = "TEST";
    process.env.APPLE_MAPS_TEAM_ID = "TEST";
    process.env.APPLE_MAPS_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const { fetchDirections } = await import("./providers/applemaps.js");
    const path = Array.from({ length: 10_000 }, (_, i) => ({ latitude: 30 + i * 0.001, longitude: -100 }));
    globalThis.fetch = (async (url: unknown) =>
      new Response(
        JSON.stringify(
          String(url).endsWith("/v1/token")
            ? { accessToken: "t", expiresInSeconds: 1800 }
            : { routes: [{ distanceMeters: 5, durationSeconds: 6, stepIndexes: [0] }], steps: [{ stepPathIndex: 0 }], stepPaths: [path] }
        )
      )) as typeof fetch;
    const go = (i: number) => fetchDirections(point(i, 0), point(50, 50));
    for (let i = 0; i < 13; i++) await go(i);
    for (let i = 1; i < 13; i++) {
      const hit = await go(i);
      assert.equal(hit.cached, true, `route ${i}`);
      assert.equal(hit.route.polyline.length, 10_000); // saved routes are built from this one
    }
    assert.equal((await go(0)).cached, false);
  });

  test("thinLine: at most that many points, evenly, both ends, short lines untouched", async () => {
    const { thinLine } = await import("./providers/applemaps.js");
    const line = (n: number) => Array.from({ length: n }, (_, i) => point(i, -i));
    for (const n of [0, 1, 2, 3_999, 4_000]) {
      const l = line(n);
      assert.equal(thinLine(l, 4_000), l, String(n));
    }
    for (const n of [4_001, 4_002, 7_999, 8_000, 12_345, 60_000]) {
      const l = line(n);
      const copy = l.slice();
      const t = thinLine(l, 4_000);
      assert.equal(t.length, 4_000, String(n));
      assert.equal(t[0], l[0]);
      assert.equal(t[t.length - 1], l[n - 1]);
      const step = (n - 1) / 3_999;
      for (let i = 1; i < t.length; i++) {
        const gap = t[i].lat - t[i - 1].lat; // how many points of the full line it spans
        assert.ok(gap >= Math.floor(step) && gap <= Math.ceil(step), `${n}: ${gap} at ${i}`);
      }
      assert.deepEqual(l, copy); // the cached line is left as it was
    }
  });
});

// The whole way through the real server: a long Apple line comes out thinned, its numbers as
// Apple gave them.
describe("GET /api/directions on a long route", () => {
  for (const [n, port, points] of [[9_000, 9718, 4_000], [3_000, 9719, 3_000]] as const) {
    test(`${n} points in, ${points} out`, async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "cannonballtracker-hardening-"));
      const preload = join(dataDir, "apple.mjs");
      const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
      writeFileSync(
        preload,
        `globalThis.fetch = async (url) => {
          const u = new URL(String(url));
          if (u.hostname !== "maps-api.apple.com") throw new Error("test server: no outbound calls");
          if (u.pathname === "/v1/token") return new Response(JSON.stringify({ accessToken: "t", expiresInSeconds: 1800 }));
          const path = Array.from({ length: ${n} }, (_, i) => ({ latitude: 30 + i * 0.001, longitude: -100 }));
          return new Response(JSON.stringify({ routes: [{ distanceMeters: 1234567, durationSeconds: 65432, stepIndexes: [0], hasTolls: true }], steps: [{ stepPathIndex: 0 }], stepPaths: [path] }));
        };`
      );
      const child = spawn(process.execPath, ["--import", "tsx", "--import", pathToFileURL(preload).href, join(SRC_DIR, "index.ts")], {
        cwd: SERVER_ROOT,
        env: {
          PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
          DOTENV_CONFIG_PATH: join(dataDir, "nonexistent.env"), PORT: String(port), DATA_DIR: dataDir,
          NODE_ENV: "test", // no key: only development mode answers
          APPLE_MAPS_KEY_ID: "TEST", APPLE_MAPS_TEAM_ID: "TEST",
          APPLE_MAPS_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        },
        stdio: "ignore",
      });
      try {
        const deadline = Date.now() + 20_000;
        for (;;) {
          try {
            if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break;
          } catch {
            // not listening yet
          }
          assert.ok(Date.now() < deadline && child.exitCode === null, "server did not start");
          await delay(150);
        }
        for (const cached of [false, true]) {
          const r: any = await (await fetch(`http://127.0.0.1:${port}/api/directions?olat=30&olon=-100&dlat=40&dlon=-100&mode=Automobile`)).json();
          assert.equal(r.cached, cached);
          assert.equal(r.polyline.length, points);
          assert.deepEqual(r.polyline[0], { lat: 30, lon: -100 });
          assert.equal(r.polyline[points - 1].lat, 30 + (n - 1) * 0.001);
          assert.deepEqual(
            [r.distanceMeters, r.durationSeconds, r.hasTolls, r.origin, r.destination],
            [1234567, 65432, true, { lat: 30, lon: -100 }, { lat: 40, lon: -100 }]
          );
        }
      } finally {
        child.kill("SIGKILL");
        rmSync(dataDir, { recursive: true, force: true });
      }
    });
  }
});
