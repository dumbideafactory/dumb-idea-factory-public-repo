/**
 * The public page's own code that needs no page (public/track/track-lib.js), run in a sandbox as
 * a browser runs it, with Intl and without; and the page dev server (scripts/track-page-dev.mjs)
 * as a child process on this computer.
 */
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { loadTrackPlan } from "./livePlan.js";
import { planBodies, REVEAL_DEFAULTS } from "./livePublic.js";

const LIB = fileURLToPath(new URL("../public/track/track-lib.js", import.meta.url));
const DEV = fileURLToPath(new URL("../scripts/track-page-dev.mjs", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./testing/track-plan.fixture.json", import.meta.url));
const PAGE_CHECK = fileURLToPath(new URL("../scripts/page-check.mjs", import.meta.url));
const MIN = 60_000;
const HOUR = 60 * MIN;

const dirs: string[] = [];
const children: ChildProcess[] = [];
after(() => {
  for (const c of children) c.kill();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "track-page-"));
  dirs.push(d);
  return d;
}

/** track-lib.js as a page loads it; `intl: false` is a browser whose Intl is missing. */
function loadLib(o: { intl?: boolean } = {}): any {
  const context: Record<string, unknown> = o.intl === false ? { Intl: undefined } : {};
  vm.createContext(context);
  vm.runInContext(readFileSync(LIB, "utf8"), context);
  return context.TrackLib;
}

/** "Thu Nov 26, 1:30 AM": as the page writes a date and a clock. */
function written(lib: any, ms: number, zone: string, fmt: unknown): string {
  const p = lib.clockParts(ms, zone, fmt);
  return `${p.wd} ${p.mon} ${p.day}, ${p.h}:${p.min} ${p.ap}`;
}

/** The same instant in both zones, by Intl and by the page's own rule, as a sandbox without Intl has it. */
function bothWays(ms: number): { et: string[]; pt: string[] } {
  const lib = loadLib();
  const bare = loadLib({ intl: false });
  const f = lib.clockFormats();
  const none = bare.clockFormats();
  assert.deepEqual([none.et, none.pt, none.local], [null, null, null], "no formatter without Intl");
  return {
    et: [written(lib, ms, "et", f.et), written(bare, ms, "et", none.et)],
    pt: [written(lib, ms, "pt", f.pt), written(bare, ms, "pt", none.pt)],
  };
}

describe("the page's clock (track-lib.js)", () => {
  test("a team's own zones: the start's and the finish's clocks and short names follow the plan", () => {
    const t = Date.UTC(2030, 4, 1, 18, 0);
    const lib = loadLib();
    assert.deepEqual([lib.zoneLabel("et", t), lib.zoneLabel("pt", t)], ["ET", "PT"], "the plan that ships");
    lib.setZones("America/Denver", "America/Chicago");
    const f = lib.clockFormats();
    assert.equal(written(lib, t, "et", f.et), "Wed May 1, 12:00 PM");
    assert.equal(written(lib, t, "pt", f.pt), "Wed May 1, 1:00 PM");
    assert.deepEqual([lib.zoneLabel("et", t), lib.zoneLabel("pt", t)], ["MDT", "CDT"]);
    // A zone this browser does not know, or none, leaves the default.
    lib.setZones("Nowhere/Atlantis", undefined);
    assert.deepEqual([lib.zoneLabel("et", t), lib.zoneLabel("pt", t)], ["ET", "PT"]);
    // Without Intl a zone of the plan's own cannot be told: the default stays, and nothing throws.
    const bare = loadLib({ intl: false });
    bare.setZones("America/Denver", "America/Chicago");
    assert.deepEqual([bare.zoneLabel("et", t), bare.zoneLabel("pt", t)], ["ET", "PT"]);
  });

  test("a November time reads 1:30 AM ET and 10:30 PM PT, with Intl and without", () => {
    const t = Date.UTC(2026, 10, 26, 6, 30);
    assert.deepEqual(bothWays(t), {
      et: ["Thu Nov 26, 1:30 AM", "Thu Nov 26, 1:30 AM"],
      pt: ["Wed Nov 25, 10:30 PM", "Wed Nov 25, 10:30 PM"],
    });
  });

  test("a July time reads on daylight time, with Intl and without", () => {
    // 05:30 UTC: 1:30 AM in New York (four hours behind), 10:30 PM the evening before in Los Angeles (seven).
    const t = Date.UTC(2027, 6, 3, 5, 30);
    assert.deepEqual(bothWays(t), {
      et: ["Sat Jul 3, 1:30 AM", "Sat Jul 3, 1:30 AM"],
      pt: ["Fri Jul 2, 10:30 PM", "Fri Jul 2, 10:30 PM"],
    });
  });

  test("the two nights the clocks change: at 2 AM, in each zone, with Intl and without", () => {
    // Sunday 14 March 2027: 2:00 AM standard time becomes 3:00 AM daylight time.
    const springEt = Date.UTC(2027, 2, 14, 7);
    assert.deepEqual(bothWays(springEt - MIN).et, ["Sun Mar 14, 1:59 AM", "Sun Mar 14, 1:59 AM"]);
    assert.deepEqual(bothWays(springEt).et, ["Sun Mar 14, 3:00 AM", "Sun Mar 14, 3:00 AM"]);
    const springPt = Date.UTC(2027, 2, 14, 10);
    assert.deepEqual(bothWays(springPt - MIN).pt, ["Sun Mar 14, 1:59 AM", "Sun Mar 14, 1:59 AM"]);
    assert.deepEqual(bothWays(springPt).pt, ["Sun Mar 14, 3:00 AM", "Sun Mar 14, 3:00 AM"]);
    // Sunday 7 November 2027: 2:00 AM daylight time becomes 1:00 AM standard time.
    const autumnEt = Date.UTC(2027, 10, 7, 6);
    assert.deepEqual(bothWays(autumnEt - MIN).et, ["Sun Nov 7, 1:59 AM", "Sun Nov 7, 1:59 AM"]);
    assert.deepEqual(bothWays(autumnEt).et, ["Sun Nov 7, 1:00 AM", "Sun Nov 7, 1:00 AM"]);
    const autumnPt = Date.UTC(2027, 10, 7, 9);
    assert.deepEqual(bothWays(autumnPt - MIN).pt, ["Sun Nov 7, 1:59 AM", "Sun Nov 7, 1:59 AM"]);
    assert.deepEqual(bothWays(autumnPt).pt, ["Sun Nov 7, 1:00 AM", "Sun Nov 7, 1:00 AM"]);
  });

  test("the rule agrees with the platform's time zones at every hour from 2026 to 2028", () => {
    const lib = loadLib();
    const offsetOf = (zone: string): ((t: number) => number) => {
      const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" });
      return (t) => {
        const m = /^GMT([+-])(\d\d):(\d\d)$/.exec(f.formatToParts(t).find((p) => p.type === "timeZoneName")?.value ?? "");
        assert.ok(m, zone);
        return (m[1] === "-" ? -1 : 1) * (Number(m[2]) + Number(m[3]) / 60);
      };
    };
    for (const [zone, standardH] of [["America/New_York", -5], ["America/Los_Angeles", -8]] as const) {
      const platform = offsetOf(zone);
      for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2029, 0, 1); t += HOUR) {
        if (lib.usOffsetH(t, standardH) !== platform(t)) assert.fail(`${zone} at ${new Date(t).toISOString()}`);
      }
    }
  });
});

describe("a stop given by name and mile (track-lib.js pointAtMile)", () => {
  /** Great-circle miles between two [lon, lat] points. */
  const miles = (a: number[], b: number[]): number => {
    const r = Math.PI / 180;
    const s = Math.sin(((b[1] - a[1]) * r) / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(((b[0] - a[0]) * r) / 2) ** 2;
    return 2 * 3958.7613 * Math.asin(Math.min(1, Math.sqrt(s)));
  };

  /** The page's pointAtMile, its answer copied out of the sandbox. */
  const pointAtMile = (line: unknown, routeMiles: number, mile: number): number[] | null => {
    const p = loadLib().pointAtMile(line, routeMiles, mile);
    return p === null ? null : [p[0], p[1]];
  };

  // The page has the line and the route's length, not the plan's mile at each point, so it
  // measures the line and scales it. On the lines drawn from OpenStreetMap that puts a point at
  // most 3.7 (central), 6.5 (northern) and 4.8 (southern) miles along the road from the plan's
  // own: on the road either way, and about where a stop "by name and mile" is meant to be.
  test("is placed on its route's line by its mile: within 7 miles of the plan's own point, exactly at both ends", () => {
    const plan = loadTrackPlan({ fresh: true });
    assert.ok(plan);
    for (const r of plan.routes) {
      assert.deepEqual(pointAtMile(r.line, r.miles, 0), r.line[0], r.id);
      assert.deepEqual(pointAtMile(r.line, r.miles, r.miles), r.line[r.line.length - 1], r.id);
      const lib = loadLib();
      let worst = 0;
      for (let i = 0; i < r.line.length; i++) worst = Math.max(worst, miles(lib.pointAtMile(r.line, r.miles, r.mi[i]), r.line[i]));
      assert.ok(worst <= 7, `${r.id}: ${worst.toFixed(2)} miles at worst`);
      for (const stop of r.stops) {
        const at = pointAtMile(r.line, r.miles, Math.round(stop.mi));
        assert.ok(at !== null && miles(at, [stop.lon, stop.lat]) <= 7, `${r.id} stop at mile ${stop.mi}`);
      }
    }
  });

  test("a line or a mile that cannot be used places nothing; a mile off the route is held to its ends", () => {
    const line = [[-74, 40.7], [-75, 40.7], [-76, 40.7]];
    assert.equal(pointAtMile([[-74, 40.7]], 10, 5), null);
    assert.equal(pointAtMile([[-74, 40.7], ["x", 1]], 10, 5), null);
    assert.equal(pointAtMile(line, 100, Number.NaN), null);
    assert.deepEqual(pointAtMile(line, 100, -5), line[0]);
    assert.deepEqual(pointAtMile(line, 100, 500), line[2]);
    // Halfway by the route's miles is halfway along the line.
    const half = pointAtMile(line, 100, 50);
    assert.ok(half !== null && Math.abs(half[0] + 75) < 0.01 && Math.abs(half[1] - 40.7) < 0.01, JSON.stringify(half));
  });
});

// ───────────────────────────── the page dev server ─────────────────────────────

/**
 * The dev server on a free port of this computer, with these arguments and these settings in its
 * environment; stopped when the file is done.
 */
async function devServer(args: string[], settings: Record<string, string> = {}): Promise<string> {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...settings };
  const child = spawn(process.execPath, [DEV, "--port", "0", ...args], { stdio: ["ignore", "pipe", "pipe"], env });
  children.push(child);
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  for (let i = 0; i < 100; i++) {
    const m = /tracker page: (http:\/\/127\.0\.0\.1:\d+)\//.exec(out);
    if (m) return m[1];
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`the dev server did not start: ${out}`);
}

/** The fixture plan with another departure, as a file the dev server can be given. */
function planLeaving(depart: number): string {
  const file = join(tempDir(), "plan.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(FIXTURE, "utf8")), depart }));
  return file;
}

describe("the page dev server", () => {
  test("the clock at the car goes by the date: daylight time in July, standard time in November", async () => {
    // The drive scenario runs on the plan's own departure; ten miles out the car is in New Jersey.
    for (const [depart, offsetMin] of [[Date.UTC(2027, 6, 1, 5, 30), -240], [Date.UTC(2026, 10, 26, 6, 30), -300]]) {
      const base = await devServer(["--plan", planLeaving(depart)]);
      const feed = await (await fetch(`${base}/track/feed.json?scenario=drive&startMi=10`)).json();
      assert.equal(feed.state, "live");
      assert.deepEqual([feed.local.offsetMin, feed.local.abbr], [offsetMin, "ET"], new Date(depart).toISOString());
    }
  });

  /** plan.json and the feed's plan of one scenario. */
  async function scenario(base: string, name: string): Promise<{ text: string; feed: any }> {
    const text = await (await fetch(`${base}/track/plan.json?scenario=${name}`)).text();
    const feed = await (await fetch(`${base}/track/feed.json?scenario=${name}`)).json();
    return { text, feed };
  }

  test("plan.json is the server's own body for the plan in use, and the feed names its tag", async () => {
    const base = await devServer(["--plan", FIXTURE]);
    const plan = JSON.parse(readFileSync(FIXTURE, "utf8"));
    const bodies = planBodies(plan, REVEAL_DEFAULTS, { fileRev: plan.rev, sample: false });
    for (const [name, view] of [["pre", "quiet"], ["live", "open"], ["finished", "open"], ["paused", "hidden"], ["off", "hidden"]] as const) {
      const { text, feed } = await scenario(base, name);
      assert.equal(text, bodies[view].text, name);
      assert.deepEqual([feed.plan.rev, feed.plan.tag], [plan.rev, bodies[view].tag], name);
    }
  });

  test("the plan that ships without TRACK_DEPART is the sample plan, sent as a server sends it", async () => {
    const shipped = loadTrackPlan({ fresh: true });
    assert.ok(shipped);
    const bodies = planBodies(shipped, REVEAL_DEFAULTS, { fileRev: shipped.rev, sample: true });
    assert.deepEqual([JSON.parse(bodies.quiet.text).sample, JSON.parse(bodies.quiet.text).depart], [true, null]);
    // What a new deployment shows before a run: no departure anywhere, so no countdown and no
    // "any minute now" beside the "Sample plan" mark (track.js: "WAITING FOR THE START").
    const base = await devServer([]);
    for (const name of ["pre", "overdue"]) {
      const { text, feed } = await scenario(base, name);
      assert.equal(text, bodies.quiet.text, name);
      assert.deepEqual([feed.state, feed.plan.depart, feed.plan.tag], ["pre", null, bodies.quiet.tag], name);
    }
    // Only whether it is set counts: then no sample, and the fixtures' own departure (shown, as
    // the page showed it before the settings existed).
    const set = await devServer([], { TRACK_DEPART: "2030-05-01T01:30:00-04:00", TRACK_SHOW_DEPARTURE: "true" });
    const overdue = await scenario(set, "overdue");
    assert.equal(JSON.parse(overdue.text).sample, false);
    assert.equal(overdue.feed.state, "overdue");
    assert.equal(typeof overdue.feed.plan.depart, "number");
  });

  test("the settings of its own environment shape the page as they shape the server's", async () => {
    const settings = { TRACK_SHOW_STOPS: "after-start", TRACK_STOP_DETAIL: "name", TRACK_SHOW_DEPARTURE: "false" };
    const base = await devServer(["--plan", FIXTURE], settings);
    const pre = await scenario(base, "pre");
    assert.deepEqual(JSON.parse(pre.text).routes.map((r: any) => r.stops.length), [0, 0, 0]);
    assert.deepEqual([JSON.parse(pre.text).depart, pre.feed.plan.depart], [null, null]);
    assert.equal((await scenario(base, "overdue")).feed.state, "pre", "the departure is not given away by the state");
    const live = await scenario(base, "live");
    const stops = JSON.parse(live.text).routes[0].stops;
    assert.ok(stops.length > 0);
    for (const s of stops) assert.deepEqual(Object.keys(s), ["mi", "name"]);
    assert.ok(Number.isInteger(live.feed.next.mi) && Number.isInteger(live.feed.next.inMi), JSON.stringify(live.feed.next));
    // Current speed: hidden unless TRACK_SHOW_SPEED is true, where the operator's switch starts.
    assert.deepEqual([live.feed.speed.now, live.feed.speed.show], [null, false]);
    const fast = (await scenario(await devServer(["--plan", FIXTURE], { ...settings, TRACK_SHOW_SPEED: "true" }), "live")).feed;
    assert.deepEqual([fast.speed.now, fast.speed.show], [84, true]);
    // A setting that cannot be used: it does not start.
    await assert.rejects(devServer(["--plan", FIXTURE], { TRACK_SHOW_STOPS: "sometimes" }), /TRACK_SHOW_STOPS: "sometimes" is not one of after-start, always, never/);
  });
});

/** A script of scripts/ run with plain Node and only these settings: { code, out, err }. */
function script(file: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [file, ...args], { env: { PATH: process.env.PATH ?? "", ...env } }, (e, out, err) =>
      done({ code: e ? Number((e as { code?: unknown }).code ?? 1) : 0, out, err })
    );
  });
}

describe("what the page dev server says it shows (npm run demo:page)", () => {
  test("--help names every state it serves, the operator page's key, and how to start it; a wrong option is an error", async () => {
    const help = await script(DEV, ["--help"]);
    assert.equal(help.code, 0, help.err);
    const page: any = await import(new URL("../scripts/page-check.mjs", import.meta.url).href);
    const states = page.scenariosIn(await (await fetch(`${await devServer([])}/dev`)).text());
    assert.deepEqual(states.slice(0, 8), ["pre", "overdue", "live", "stopped", "lost", "paused", "finished", "off"]);
    assert.equal(states.length, 16);
    for (const state of states) assert.match(help.out, new RegExp(`\\n  ${state} +\\S`), state);
    for (const words of ["npm run demo:page", "/track/admin.html", "admin key: dev", "/dev", "TRACK_SHOW_DEPARTURE", "--port <n>"]) {
      assert.ok(help.out.includes(words), words);
    }
    const wrong = await script(DEV, ["--speed"]);
    assert.deepEqual([wrong.code, wrong.out, wrong.err], [1, "", "Unknown argument: --speed\nTry --help.\n"]);
    const unknown = await script(DEV, ["--scenario", "rain"]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /^Unknown scenario: rain \(there are pre, overdue, live, /);
  });
});

describe("the page check (scripts/page-check.mjs)", () => {
  test("without Playwright: says how to install it outside the project, and ends with exit code 2", async () => {
    const home = tempDir();
    const r = await script(PAGE_CHECK, [], { NODE_PATH: "", HOME: home });
    assert.equal(r.code, 2);
    assert.match(r.err, /^Playwright is not installed where Node can find it \(it is not one of the server's packages\)\./);
    assert.match(r.err, /npm i --no-save --prefix <folder> playwright@\d+\.\d+\.\d+\n/);
    assert.match(r.err, /NODE_PATH=<folder>\/node_modules node scripts\/page-check\.mjs\n$/);
  });

  test("its options, and the version CI installs", async () => {
    const page: any = await import(new URL("../scripts/page-check.mjs", import.meta.url).href);
    assert.deepEqual(page.parseArgs([]), { only: null, help: false });
    assert.deepEqual(page.parseArgs(["--only", "live, stopped"]), { only: ["live", "stopped"], help: false });
    assert.throws(() => page.parseArgs(["--only"]), /--only needs scenario names/);
    assert.throws(() => page.parseArgs(["--all"]), /unknown option --all/);
    const ci = readFileSync(fileURLToPath(new URL("../../.github/workflows/ci.yml", import.meta.url)), "utf8");
    assert.ok(ci.includes(`PLAYWRIGHT_VERSION: "${page.PLAYWRIGHT_VERSION}"`), "CI installs the version page-check.mjs names");
    // The stand-in street style asks nothing more of the network: no tiles, glyphs or sprite.
    assert.doesNotMatch(JSON.stringify(page.STAND_IN_STYLE), /https?:|glyphs|sprite/);
  });

  test("a console error fails a page, and so does an error the page caught and reported as its own warning; the browser's warnings do not", async () => {
    const page: any = await import(new URL("../scripts/page-check.mjs", import.meta.url).href);
    const js = "http://127.0.0.1:5173/track/track.js";
    assert.equal(page.consoleProblem("error", "boom", js), `console error: boom (${js})`);
    assert.equal(page.consoleProblem("error", "boom", ""), "console error: boom");
    // As track.js writes one: its warn() with what failed, then the error itself.
    const caught = "[tracker] map update failed ReferenceError: x is not defined";
    assert.equal(page.consoleProblem("warning", caught, js), `page warning: ${caught} (${js})`);
    assert.equal(page.consoleProblem("warning", "[.WebGL-0x1]GL Driver Message (OpenGL, Performance, GL_CLOSE_PATH_NV, High): GPU stall due to ReadPixels", ""), null);
    assert.equal(page.consoleProblem("log", "[tracker] map update failed", ""), null);
    // Every warning track.js writes begins with that prefix.
    const source = readFileSync(fileURLToPath(new URL("../public/track/track.js", import.meta.url)), "utf8");
    const written = (source.match(/console\.warn\(/g) ?? []).length;
    assert.ok(written > 0 && source.split(`console.warn('${page.PAGE_WARNING}'`).length - 1 === written, "every warning of track.js begins with PAGE_WARNING");
  });
});
