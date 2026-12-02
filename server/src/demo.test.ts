/**
 * The demo (scripts/demo.mjs) and its clock (scripts/lib/demo-clock.mjs, lib/demo-preload.mjs):
 * the pieces on their own, then the whole demo against the real server on this computer, and
 * stopped with Ctrl-C. The demo runs under tsx, as "npm run demo" runs it.
 */
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Server } from "node:net";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readOwnTracks } from "./liveBridge.js";
import { simulateDrive } from "./liveEngineSim.js";
import { haversineMiles } from "./liveGeo.js";
import { planFromEnv } from "./livePlan.js";
import { REVEAL_ALL, revealFromEnv } from "./livePublic.js";
import { validateIngest } from "./liveSanitize.js";
import type { TrackPlan } from "./liveTypes.js";

const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));
const DEMO = fileURLToPath(new URL("../scripts/demo.mjs", import.meta.url));
const PRELOAD = new URL("../scripts/lib/demo-preload.mjs", import.meta.url).href;
const MIN = 60_000;
const HOUR = 60 * MIN;
/** Ports of the demo's own server here (the other tests' fixed ports are elsewhere). */
const PORTS = { app: 9811, bridge: 9812, ctrlC: 9813, taken: 9814 };

const demo: any = await import(new URL("../scripts/demo.mjs", import.meta.url).href);
const clockLib: any = await import(new URL("../scripts/lib/demo-clock.mjs", import.meta.url).href);
const replay: any = await import(new URL("../scripts/replay-track.mjs", import.meta.url).href);

const blockers: Server[] = [];
after(() => {
  for (const s of blockers) s.close();
});

/** The plan the demo's server makes from the demo's settings, departing at `depart`. */
function planOf(depart: number): TrackPlan {
  const env = demo.serverEnv({ port: 1, dataDir: "/data", envFile: "/empty.env", depart, keys: demo.makeKeys(), clock: { at: depart, rate: 1, span: 0 } }, {});
  const made = planFromEnv(env, { serverDir: SERVER_DIR });
  assert.ok(made.ok, JSON.stringify(made));
  return made.plan;
}

/** Run the demo as "npm run demo" does (under tsx): { code, out, err }. */
function runDemo(args: string[], o: { timeoutMs?: number; onOut?: (text: string, child: ReturnType<typeof spawn>) => void } = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--import", "tsx", DEMO, ...args], {
      cwd: SERVER_DIR,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), o.timeoutMs ?? 120_000);
    child.stdout.on("data", (d) => {
      out += String(d);
      o.onOut?.(out, child);
    });
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("exit", (code) => {
      clearTimeout(timer);
      done({ code, out, err });
    });
  });
}

/** The demo's folder, from the line that names the operator key's file. */
function folderIn(out: string): string {
  const m = /the key for this run is in (\S+)\)/.exec(out);
  assert.ok(m, out);
  return dirname(m[1]);
}

/** Nothing listens on the port any more. */
async function free(port: number): Promise<boolean> {
  return demo.portFree(port);
}

describe("the demo's clock (lib/demo-clock.mjs)", () => {
  test("the computer's time until the departure, `rate` times faster for `span`, then a second a second again", () => {
    const at = 1_000_000;
    const c = clockLib.demoClock({ at, rate: 100, span: HOUR });
    assert.equal(c.now(at - 1000), at - 1000);
    assert.equal(c.now(at), at);
    assert.equal(c.now(at + 1000), at + 100_000, "one second later, a hundred seconds on");
    assert.equal(c.now(at + 36_000), at + HOUR, "the fast stretch ends an hour on");
    assert.equal(c.now(at + 37_000), at + HOUR + 1000);
    for (const t of [at - 5000, at + 500, at + 20_000, at + 36_000, at + 50_000]) {
      assert.ok(Math.abs(c.realAt(c.now(t)) - t) <= 1, `back and forth at ${t}`);
    }
    let last = -Infinity;
    for (let t = at - 2000; t < at + 40_000; t += 7) {
      assert.ok(c.now(t) >= last, "never backwards");
      last = c.now(t);
    }
  });

  test("the setting is read back as written; anything else is no clock at all", () => {
    const spec = { at: 1_700_000_000_000, rate: 108, span: 36 * HOUR };
    assert.deepEqual(clockLib.readClockSetting(clockLib.clockSetting(spec)), spec);
    for (const bad of [undefined, "", "  ", "not json", "{}", '{"at":1,"rate":0.5,"span":1}', '{"at":1,"rate":2,"span":-1}', '{"at":"1","rate":2,"span":1}']) {
      assert.equal(clockLib.readClockSetting(bad), null, String(bad));
    }
  });
});

describe("the server's process on the demo's clock (lib/demo-preload.mjs)", () => {
  /** A script run with the preload: Date as it reads there, against the computer's clock, and where a server listens. */
  const probe = `
    import { statSync } from "node:fs";
    import http from "node:http";
    const real = performance.timeOrigin + performance.now();
    const out = {
      ahead: Date.now() - real,
      newDate: new Date().getTime() - real,
      text: typeof Date(),
      fixed: new Date(0).getTime(),
      utc: Date.UTC(2026, 0, 1),
      parse: Date.parse("2026-01-01T00:00:00Z"),
      fileTime: statSync(".").mtime instanceof Date,
      subclass: (() => { class Later extends Date {} const d = new Later(5); return d instanceof Later && d instanceof Date && d.getTime() === 5; })(),
    };
    const server = http.createServer().listen(0, () => {
      out.address = server.address().address;
      server.close();
      console.log(JSON.stringify(out));
    });`;
  const run = (env: Record<string, string>): Promise<any> =>
    new Promise((done, fail) => {
      execFile(process.execPath, ["--import", PRELOAD, "--input-type=module", "-e", probe], { env: { PATH: process.env.PATH ?? "", ...env } }, (e, out) =>
        e ? fail(e) : done(JSON.parse(out))
      );
    });

  test("Date reads the demo's clock, whatever made the date; a server given only a port listens on 127.0.0.1", async () => {
    // Fast since a second ago, a thousand times: the clock is a thousand seconds on, and more.
    const r = await run({ DEMO_CLOCK: clockLib.clockSetting({ at: Date.now() - 1000, rate: 1000, span: 1e12 }) });
    assert.ok(r.ahead > 990_000 && r.ahead < 60_000_000, String(r.ahead));
    assert.ok(Math.abs(r.newDate - r.ahead) < 60_000, "new Date() reads the same clock");
    assert.deepEqual(
      [r.text, r.fixed, r.utc, r.parse, r.fileTime, r.subclass, r.address],
      ["string", 0, Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 1), true, true, "127.0.0.1"]
    );
  });

  test("without the setting the clock is the computer's, and the server still listens on 127.0.0.1 only", async () => {
    const r = await run({});
    assert.ok(Math.abs(r.ahead) < 1000, String(r.ahead));
    assert.equal(r.address, "127.0.0.1");
  });
});

describe("the demo's pieces (scripts/demo.mjs)", () => {
  const DEPART = Date.UTC(2026, 11, 1, 3, 15);

  test("options: the defaults, and each one checked", () => {
    assert.deepEqual(demo.parseArgs([]), { port: 8787, speedup: null, leaveInS: null, bridge: false, ci: false, help: false, plan: null });
    assert.equal(demo.parseArgs(["--plan", "data/team-plan.json"]).plan, "data/team-plan.json");
    assert.deepEqual(demo.parseArgs(["--port", "9000", "--speedup", "300", "--leave-in", "5", "--bridge", "--ci"]), {
      port: 9000,
      speedup: 300,
      leaveInS: 5,
      bridge: true,
      ci: true,
      help: false,
      plan: null,
    });
    const bad: [string[], RegExp][] = [
      [["--port", "0"], /--port must be a whole number from 1 to 65535/],
      [["--port", "70000"], /--port must be/],
      [["--port", "8.5"], /--port must be/],
      [["--speedup", "0.5"], /--speedup must be a number from 1 to 100000/],
      [["--speedup", "fast"], /--speedup must be/],
      [["--leave-in", "-1"], /--leave-in must be a number of seconds from 0 to 3600/],
      [["--port"], /--port needs a value/],
      [["--fast"], /unknown option --fast/],
    ];
    for (const [args, message] of bad) assert.throws(() => demo.parseArgs(args), message, args.join(" "));
  });

  test("the server gets nothing of this shell but what a process needs: development mode, keys of its own, the run's settings, the clock", () => {
    const keys = demo.makeKeys();
    assert.match(keys.operator, /^[0-9a-f]{64}$/);
    assert.match(keys.upload, /^[0-9a-f]{64}$/);
    assert.notEqual(keys.operator, keys.upload);
    const shell = {
      PATH: "/bin",
      HOME: "/home/someone",
      TZ: "America/Chicago",
      API_ACCESS_KEY: "a-real-app-key-from-this-shell",
      RAPIDAPI_KEY: "a-real-provider-key",
      TRACK_DEPART: "2030-01-01T00:00:00Z",
      TRACK_PLAN_FILE: "/somewhere/plan.json",
      TRACK_HOST: "tracker.example.com",
      NODE_OPTIONS: "--inspect",
      DOTENV_CONFIG_PATH: "/home/someone/real.env",
    };
    const clock = { at: DEPART, rate: 108, span: 37 * HOUR };
    const env = demo.serverEnv({ port: 8787, dataDir: "/tmp/demo/data", envFile: "/tmp/demo/empty.env", depart: DEPART, keys, clock }, shell);
    assert.deepEqual(env, {
      PATH: "/bin",
      HOME: "/home/someone",
      TZ: "America/Chicago",
      NODE_ENV: "development",
      PORT: "8787",
      DATA_DIR: "/tmp/demo/data",
      DOTENV_CONFIG_PATH: "/tmp/demo/empty.env",
      TRACK_ADMIN_KEY: keys.operator,
      TRACK_INGEST_KEY: keys.upload,
      TRACK_DEPART: "2026-12-01T03:15:00Z",
      TRACK_SHOW_DEPARTURE: "true",
      TRACK_SHOW_STOPS: "always",
      TRACK_STOP_DETAIL: "exact",
      TRACK_SHOW_SPEED: "true",
      DEMO_CLOCK: clockLib.clockSetting(clock),
    });
    // As the server reads them: the plan that ships, leaving then (not the sample plan), and everything shown.
    const made = planFromEnv(env, { serverDir: SERVER_DIR });
    assert.ok(made.ok);
    assert.deepEqual([made.plan.depart, made.sample, made.from], [DEPART, false, "shipped"]);
    assert.deepEqual(revealFromEnv(env), { ok: true, reveal: REVEAL_ALL });
  });

  test("the drive: the plan route to the hotel, the next driver at every planned stop, each upload one the server takes whole", () => {
    const plan = planOf(DEPART);
    const route = plan.routes[0];
    const drive = demo.makeDrive(simulateDrive, plan, { depart: DEPART, bridge: false, ci: false });
    assert.deepEqual(drive.changes.map((c: any) => c.name), ["Blake", "Casey", "Avery", "Blake", "Casey"]);
    assert.equal(drive.stops.length, route.stops.length);
    drive.changes.forEach((c: any, i: number) => assert.equal(c.t, Math.round(drive.stops[i].t0 + 2 * MIN), "two minutes into each stop"));
    assert.ok(Math.abs(drive.arriveT - DEPART - plan.totalS * 1000) < MIN, "the plan's own time, door to door");
    const end = drive.fixes.at(-1);
    assert.ok(haversineMiles(end[1], end[2], plan.finish.lat, plan.finish.lon) < 0.1, "the last fix is at the hotel");

    const items = demo.schedule(drive, { bridge: false });
    assert.ok(items.every((it: any, i: number) => it.kind === "upload" && (i === 0 || items[i - 1].t <= it.t)), "uploads, in order");
    for (const it of items) {
      // Sent when its moment comes: taken whole by the server's own check, nothing dropped.
      const checked = validateIngest(it.body, it.t);
      assert.ok(checked.ok, JSON.stringify(it.body).slice(0, 200));
      assert.deepEqual(checked.value.dropped, { pts: 0, future: 0, ev: 0, over: 0, fields: [] });
      assert.equal(it.body.app, "demo");
    }
    const events = items.flatMap((it: any) => it.body.ev ?? []);
    assert.deepEqual(
      events.map((e: any) => (e.type === "driver" ? e.name : e.type)),
      ["start", "Blake", "Casey", "Avery", "Blake", "Casey", "stop"]
    );
    assert.equal(events[0].t, DEPART, "Start pressed as the car leaves");
    assert.equal(items[0].body.driver.name, "Avery", "the first driver from the start");
    assert.equal(new Set(items.flatMap((it: any) => it.body.pts.map((p: any) => p[0]))).size, drive.fixes.length, "every fix, once");
  });

  test("the speed: about 20 minutes for the whole drive by default", () => {
    const plan = planOf(DEPART);
    const speedup = demo.defaultSpeedup(plan);
    assert.ok(Math.abs((plan.totalS * 1000) / speedup - 20 * MIN) < 30_000, String(speedup));
  });

  test("--bridge: the operator names each new driver at the stops (the first before the car leaves); each position is one OwnTracks message, read at the door as the fix it was", () => {
    const plan = planOf(DEPART);
    const drive = demo.makeDrive(simulateDrive, plan, { depart: DEPART, bridge: true, ci: false });
    assert.equal(drive.pressT, null, "no Start button");
    const items = demo.schedule(drive, { bridge: true });
    const said = items.filter((it: any) => it.kind === "operator");
    assert.deepEqual(
      said.map((it: any) => [it.t, it.body]),
      drive.changes.map((c: any) => [c.t, { action: "set", driver: c.name }])
    );
    assert.ok(!said.some((it: any) => it.body.driver === "Avery" && it.t <= DEPART), "the first driver is named with the start, before the car leaves, not on the way");
    const positions = items.filter((it: any) => it.kind === "position");
    assert.equal(positions.length, drive.fixes.length);
    for (const [i, it] of positions.entries()) {
      const read = readOwnTracks(Buffer.from(JSON.stringify(it.message)));
      assert.equal(read.pts.length, 1, JSON.stringify(it.message));
      const [t, lat, lon] = read.pts[0];
      const fix = drive.fixes[i];
      assert.ok(Math.abs(t - fix[0]) <= 500 && lat === fix[1] && lon === fix[2], `position ${i}`);
    }
    // In CI, fewer positions: a slow computer keeps up with a fast clock.
    const ci = demo.makeDrive(simulateDrive, plan, { depart: DEPART, bridge: true, ci: true });
    assert.ok(ci.fixes.length < drive.fixes.length / 2);
  });

  test("a line on the car, from the public feed, as the page tells it", () => {
    const at = Date.UTC(2026, 11, 1, 8, 27); // Tue 3:27 AM in New York
    const plan = { depart: at + 90 * MIN, totalS: 130_190, route: "central", rev: "r" };
    assert.equal(demo.progressLine({ state: "pre", now: at, plan }), "Tue 3:27 AM ET  before the start: the car leaves in 1 h 30 min");
    const live = {
      state: "live",
      now: at,
      plan,
      mi: { done: 812.4, left: 2004.6 },
      route: { id: "central", totalMi: 2817, offRoute: false, dim: [] },
      near: "83 mi past Columbus, OH",
      driver: { name: "Blake", since: at - HOUR },
      time: { aheadS: -125 },
    };
    assert.equal(demo.progressLine(live), "Tue 3:27 AM ET  live: mile 812 of 2,817, 83 mi past Columbus, OH; Blake driving, 2 min behind plan");
    assert.equal(demo.progressLine({ ...live, time: { aheadS: 30 } }), "Tue 3:27 AM ET  live: mile 812 of 2,817, 83 mi past Columbus, OH; Blake driving, on plan");
    const finished = { ...live, state: "finished", mi: { done: 2817, left: 0 }, near: "near the hotel", start: at - 36 * HOUR - 10 * MIN, finish: at, time: { aheadS: 3600 } };
    assert.equal(demo.progressLine(finished), "Tue 3:27 AM ET  finished: mile 2,817 of 2,817, near the hotel; in 36 h 10 min, 1 h 0 min ahead of plan");
  });

  test("the check at the end (--ci): the run finished, the whole route, its start and finish, the drivers in order", () => {
    const plan = planOf(DEPART);
    const drive = demo.makeDrive(simulateDrive, plan, { depart: DEPART, bridge: false, ci: true });
    const legs = ["Avery", "Blake", "Casey", "Avery", "Blake", "Casey"].map((name) => ({ name, fromMi: 0, toMi: 0, since: 0 }));
    const good = { state: "finished", start: DEPART, finish: drive.arriveT, mi: { done: 2817, left: 0 }, legs };
    assert.deepEqual(demo.feedProblems(good, drive), []);
    assert.deepEqual(demo.feedProblems(null, drive), ["the public feed could not be read"]);
    assert.deepEqual(demo.feedProblems({ ...good, state: "lost", mi: { done: 2512.4, left: 304.6 } }, drive), ['the public feed says "lost" at mile 2,512, not "finished"']);
    const wrong = demo.feedProblems({ ...good, mi: { done: 2700, left: 117 }, start: DEPART + 10 * MIN, finish: null, legs: legs.slice(1) }, drive);
    assert.equal(wrong.length, 4, wrong.join("\n"));
    assert.match(wrong[0], /^the run covers 2,700 miles; the route is 2,817$/);
    assert.match(wrong[1], /^the run started .+; the car left .+$/);
    assert.match(wrong[2], /^the run finished never; the car arrived .+$/);
    assert.equal(wrong[3], "the stretches at the wheel are Blake, Casey, Avery, Blake, Casey; the drive had Avery, Blake, Casey, Avery, Blake, Casey");
  });
});

describe("the OwnTracks sender it uses (replay-track.mjs deliverOwnTracks)", () => {
  /** A door that answers each request with the next of `answers`, and keeps what it was sent. */
  async function door(answers: { status: number; headers?: Record<string, string>; body: string }[]) {
    const seen: { headers: Record<string, unknown>; body: string }[] = [];
    const server = createHttpServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.push({ headers: req.headers, body });
        const a = answers[Math.min(seen.length - 1, answers.length - 1)];
        res.writeHead(a.status, { "content-type": "application/json", ...a.headers });
        res.end(a.body);
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() };
  }
  const phone = { user: "demo-car", device: "phone" };
  const message = { _type: "location", tst: 1_800_000_000, lat: 40.7, lon: -74, tid: "DC" };

  test("signs in as the app does, keeps a message the door asks it to keep, and sends it again", async () => {
    const d = await door([
      { status: 503, headers: { "retry-after": "1" }, body: '{"ok":false,"error":"busy"}' },
      { status: 200, headers: { "x-track-result": "stored" }, body: "[]" },
    ]);
    try {
      const t0 = Date.now();
      const r = await replay.deliverOwnTracks(d.base, "an-upload-key-for-this-test-only", phone, message);
      assert.deepEqual([r.status, r.result, r.waits, r.reply], [200, "stored", 1, []]);
      assert.ok(Date.now() - t0 >= 900, "it waited as it was asked");
      assert.equal(d.seen.length, 2);
      for (const s of d.seen) {
        assert.equal(s.headers.authorization, `Basic ${Buffer.from("demo-car:an-upload-key-for-this-test-only").toString("base64")}`);
        assert.deepEqual([s.headers["x-limit-u"], s.headers["x-limit-d"]], ["demo-car", "phone"]);
        assert.deepEqual(JSON.parse(s.body), message);
      }
    } finally {
      d.close();
    }
  });

  test("a door with no upload key cannot take a message at all: given up at once; a wrong key is answered as it is", async () => {
    const none = await door([{ status: 503, headers: { "retry-after": "60" }, body: '{"ok":false,"error":"bridge not configured"}' }]);
    const wrong = await door([{ status: 401, body: '{"ok":false,"error":"unauthorized"}' }]);
    try {
      const t0 = Date.now();
      const r = await replay.deliverOwnTracks(none.base, "k", phone, message);
      assert.deepEqual([r.status, r.waits, r.reply.error], [503, 0, "bridge not configured"]);
      assert.ok(Date.now() - t0 < 5000, "not waited out");
      const w = await replay.deliverOwnTracks(wrong.base, "k", phone, message);
      assert.deepEqual([w.status, w.waits, w.reply.error], [401, 0, "unauthorized"]);
    } finally {
      none.close();
      wrong.close();
    }
  });
});

describe("the whole demo, with the real server on this computer", () => {
  /** What the demo says when its check passes: the plan route's miles, and a stretch for each driver change and one more. */
  const route = planOf(Date.UTC(2026, 11, 1, 3, 15)).routes[0];
  const OK = `OK: the public feed says finished, ${route.miles.toLocaleString("en-US")} miles, ${route.stops.length + 1} stretches at the wheel.\n`;

  test("--ci: the drive through the app's route ends with the run finished on the public page; then its server and folder are gone, and no key was printed", async () => {
    const r = await runDemo(["--ci", "--port", String(PORTS.app), "--speedup", "20000", "--leave-in", "2"]);
    assert.equal(r.code, 0, `${r.out}\n${r.err}`);
    assert.match(r.out, /\n {2}Public page: {4}http:\/\/127\.0\.0\.1:9811\/track\/\n/);
    assert.match(r.out, /\nThe made-up phone \(demo-car-phone-01\) is approved\.\n/);
    assert.ok(r.out.endsWith(`\n${OK}`), r.out);
    assert.equal(existsSync(folderIn(r.out)), false, "the demo's folder is deleted");
    assert.ok(await free(PORTS.app), "its server has stopped");
    assert.doesNotMatch(`${r.out}${r.err}`, /[0-9a-f]{32}/, "no key");
  });

  test("--ci --bridge: the drive through the OwnTracks door, the start and the drivers set by the operator", async () => {
    const r = await runDemo(["--ci", "--bridge", "--port", String(PORTS.bridge), "--speedup", "3000", "--leave-in", "2"]);
    assert.equal(r.code, 0, `${r.out}\n${r.err}`);
    assert.match(r.out, /\nThe made-up OwnTracks phone is approved\./);
    assert.ok(r.out.endsWith(`\n${OK}`), r.out);
    assert.equal(existsSync(folderIn(r.out)), false);
  });

  test("Ctrl-C: the demo stops its server, deletes its folder and ends with exit code 0", async () => {
    let sent = false;
    const r = await runDemo(["--port", String(PORTS.ctrlC), "--speedup", "500", "--leave-in", "1"], {
      onOut: (out, child) => {
        if (!sent && out.includes("Ctrl-C ends the demo")) {
          sent = true;
          child.kill("SIGINT");
        }
      },
    });
    assert.ok(sent, r.out);
    assert.equal(r.code, 0, `${r.out}\n${r.err}`);
    assert.match(r.out, /\nStopped\. The demo's server is down and its data deleted\.\n$/);
    assert.equal(existsSync(folderIn(r.out)), false);
    assert.ok(await free(PORTS.ctrlC));
  });

  test("a port in use, or plain Node without tsx: said, and nothing started", async () => {
    const blocker = createServer();
    blockers.push(blocker);
    await new Promise<void>((done) => blocker.listen(PORTS.taken, "127.0.0.1", () => done()));
    const taken = await runDemo(["--ci", "--port", String(PORTS.taken)]);
    assert.deepEqual([taken.code, taken.out, taken.err], [1, "", "Port 9814 is in use on this computer (a server already running?). Give another with --port.\n"]);
    const plain = await new Promise<{ code: number; err: string }>((done) =>
      execFile(process.execPath, [DEMO, "--ci"], { cwd: SERVER_DIR, env: { PATH: process.env.PATH ?? "" } }, (e, _out, err) =>
        done({ code: e ? Number((e as { code?: unknown }).code ?? 1) : 0, err })
      )
    );
    assert.deepEqual([plain.code, plain.err], [2, 'The demo runs under tsx, which loads the simulator\'s TypeScript: "npm run demo" in server/.\n']);
  });

  test("--help says what it does, and needs no tsx", async () => {
    const help = await new Promise<string>((done, fail) => execFile(process.execPath, [DEMO, "--help"], { cwd: SERVER_DIR }, (e, out) => (e ? fail(e) : done(out))));
    for (const words of ["npm run demo", "--port <n>", "--speedup <n>", "--leave-in <s>", "--bridge", "--ci", "Ctrl-C ends the demo"]) {
      assert.ok(help.includes(words), words);
    }
    assert.ok(readFileSync(DEMO, "utf8").startsWith("#!/usr/bin/env node\n"));
  });
});
