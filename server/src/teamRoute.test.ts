/**
 * scripts/team-route.mjs: a team's own start, finish and routes, made into a plan file that
 * the tracker runs. Against a made-up router on this computer (testing/fakeOsrm.ts): no test
 * asks a real router.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describePlan, planFromEnv, validateTrackPlan } from "./livePlan.js";
import { publicPlan, REVEAL_DEFAULTS } from "./livePublic.js";
import type { TrackPlan } from "./liveTypes.js";
import { startFakeOsrm, type FakeOsrm } from "./testing/fakeOsrm.js";

const SCRIPT = fileURLToPath(new URL("../scripts/team-route.mjs", import.meta.url));
const EXAMPLE = fileURLToPath(new URL("../data/team-route.example.json", import.meta.url));
const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));

let router: FakeOsrm;
let dir: string;

before(async () => {
  router = await startFakeOsrm();
  dir = mkdtempSync(join(tmpdir(), "team-route-"));
});
after(async () => {
  await router.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Run the script; the made-up router answers it. Never execFileSync: the router runs in this process. */
function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [SCRIPT, "--router", router.url, "--cache", join(dir, "cache"), ...args], { timeout: 60_000 }, (e: any, out, err) =>
      done({ code: e ? (typeof e.code === "number" ? e.code : -1) : 0, out, err })
    );
  });
}

/** A route file in the temp folder. */
function routeFile(name: string, body: unknown): string {
  const file = join(dir, name);
  writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body, null, 1));
  return file;
}

const readPlan = (file: string): TrackPlan => JSON.parse(readFileSync(file, "utf8"));

describe("team-route.mjs: the example file", () => {
  let out: string;
  let plan: TrackPlan;

  before(async () => {
    out = join(dir, "example-plan.json");
    const r = await run(["--file", EXAMPLE, "--out", out]);
    assert.equal(r.code, 0, r.out + r.err);
    plan = readPlan(out);
  });

  test("makes a plan the server's validator passes", () => {
    assert.deepEqual(validateTrackPlan(plan), []);
  });

  test("keeps the routes' names, in order, the first as the plan route", () => {
    assert.deepEqual(
      plan.routes.map((r) => [r.id, r.name]),
      [
        ["central", "Central"],
        ["northern", "Northern"],
      ]
    );
    assert.equal(plan.planRoute, "central");
    assert.equal(plan.totalS, plan.routes[0].totalS);
  });

  test("the lines run from the start to the finish, and their miles are the road's", () => {
    for (const r of plan.routes) {
      assert.deepEqual(r.line[0], [plan.start.lon, plan.start.lat]);
      assert.deepEqual(r.line[r.line.length - 1], [plan.finish.lon, plan.finish.lat]);
      assert.equal(r.mi[r.mi.length - 1], r.miles);
      assert.ok(r.miles > 2000 && r.miles < 3500, `${r.id}: ${r.miles} miles`);
    }
  });

  test("names the towns along each route, in order, between the two ends", () => {
    const central = plan.routes[0];
    const names = (central.places ?? []).map((p) => p.name);
    assert.equal(names[0], "Example garage, New York, NY");
    assert.equal(names[names.length - 1], "Example hotel, Redondo Beach, CA");
    assert.deepEqual(names.slice(1, 4), ["Harrisburg, PA", "Columbus, OH", "Indianapolis, IN"]);
    assert.deepEqual(plan.places, central.places);
  });

  test("keeps the short names and the time zones of the two ends", () => {
    assert.deepEqual([plan.start.label, plan.start.zone], ["NYC", "America/New_York"]);
    assert.deepEqual([plan.finish.label, plan.finish.zone], ["LA", "America/Los_Angeles"]);
  });

  test("credits OpenStreetMap for the lines", () => {
    assert.equal(plan.source?.attribution, "© OpenStreetMap contributors");
    assert.equal(plan.source?.licence, "ODbL-1.0");
  });

  test("the tracker runs it with the usual settings", () => {
    const got = planFromEnv({ TRACK_PLAN_FILE: out, TRACK_DEPART: "2030-05-01T01:30:00-04:00", TRACK_PLAN_HOURS: "36", TRACK_STOPS: "450:12, 900:12" }, { serverDir: SERVER_DIR });
    assert.ok(got.ok, JSON.stringify(!got.ok && got.problems));
    if (!got.ok) return;
    assert.equal(got.plan.routes[0].stops.length, 2);
    assert.match(got.plan.routes[0].stops[0].name, /Columbus|Harrisburg/);
    assert.equal(TRACK_PLAN_ROUTE_OK(out), true);
  });

  test("a second run asks the router for nothing new", async () => {
    const before = { ...router.asked };
    const again = join(dir, "again.json");
    const r = await run(["--file", EXAMPLE, "--out", again]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(router.asked, before);
  });
});

/** The other route of the example can be chosen by its short name. */
function TRACK_PLAN_ROUTE_OK(file: string): boolean {
  const got = planFromEnv({ TRACK_PLAN_FILE: file, TRACK_PLAN_ROUTE: "Northern" }, { serverDir: SERVER_DIR });
  return got.ok && got.plan.planRoute === "northern";
}

describe("team-route.mjs: a drive that is not New York to Los Angeles", () => {
  let plan: TrackPlan;
  let out: string;

  before(async () => {
    const file = routeFile("denver.json", {
      start: { name: "Example shop, Denver, CO", zone: "Mountain", at: "39.7392, -104.9903" },
      finish: { name: "Example inn, Columbus, OH", label: "CMH", zone: "America/New_York", at: { lat: 39.9612, lon: -82.9988 } },
      routes: [
        { name: "I-70 all the way", through: [{ name: "St. Louis, MO", at: "38.627, -90.1994" }, { name: "Indianapolis, IN", at: "39.7684, -86.1581" }] },
        { name: "By Omaha", through: [{ name: "Omaha, NE", at: "41.2565, -95.9345" }, { name: "Des Moines, IA", at: "41.5868, -93.625" }, { name: "Joliet, IL", at: "41.525, -88.0817" }] },
      ],
    });
    out = join(dir, "denver-plan.json");
    const r = await run(["--file", file, "--out", out]);
    assert.equal(r.code, 0, r.out + r.err);
    plan = readPlan(out);
  });

  test("its routes get short names from their names", () => {
    assert.deepEqual(
      plan.routes.map((r) => r.id),
      ["i-70-all-the-way", "by-omaha"]
    );
    assert.deepEqual(validateTrackPlan(plan), []);
  });

  test("an end without a label gets its name up to the comma; zones by everyday name", () => {
    assert.deepEqual([plan.start.label, plan.start.zone], ["Example shop", "America/Denver"]);
    assert.deepEqual([plan.finish.label, plan.finish.zone], ["CMH", "America/New_York"]);
  });

  test("the plan in words tells the departure on the start's clock and the finish on the finish's", () => {
    const got = planFromEnv({ TRACK_PLAN_FILE: out, TRACK_DEPART: "2030-05-01T01:30:00-06:00", TRACK_PLAN_HOURS: "20" }, { serverDir: SERVER_DIR, now: Date.parse("2030-05-01T00:00:00Z") });
    assert.ok(got.ok, JSON.stringify(!got.ok && got.problems));
    if (!got.ok) return;
    const words = describePlan(got).join("\n");
    assert.match(words, /Departure {2}Wed, May 1, 2030, 1:30 AM MDT/);
    assert.match(words, /Finish .* EDT/);
    assert.match(words, /I-70 all the way route/);
    assert.deepEqual(got.notes, []);
    const wrong = planFromEnv({ TRACK_PLAN_FILE: out, TRACK_DEPART: "2030-05-01T01:30:00-04:00" }, { serverDir: SERVER_DIR, now: Date.parse("2030-05-01T00:00:00Z") });
    assert.ok(wrong.ok);
    if (wrong.ok) assert.ok(wrong.notes.some((n) => /Example shop is on -06:00 that day/.test(n)), wrong.notes.join(" | "));
  });

  test("plan.json publishes the short names and zones with the ends", () => {
    const body = publicPlan(plan, "quiet", REVEAL_DEFAULTS, { fileRev: plan.rev, sample: false });
    assert.equal(body.start?.label, "Example shop");
    assert.equal(body.finish?.zone, "America/New_York");
    const hidden = publicPlan(plan, "hidden", REVEAL_DEFAULTS, { fileRev: plan.rev, sample: false });
    assert.equal(hidden.start, null);
  });
});

describe("team-route.mjs: says what is wrong, in words, and writes nothing", () => {
  const good = JSON.parse(readFileSync(EXAMPLE, "utf8"));
  const cases: [what: string, body: unknown, said: RegExp][] = [
    ["a missing comma", readFileSync(EXAMPLE, "utf8").replace('"label": "NYC",', '"label": "NYC"'), /not written right: .* near line 6\. A missing or extra comma/],
    ["no start", { ...good, start: undefined }, /needs "start"/],
    ["a position that is not two numbers", { ...good, start: { ...good.start, at: "New York" } }, /"at" must be the two numbers of a position, latitude first/],
    ["a latitude past the pole", { ...good, finish: { ...good.finish, at: "-118.39, 33.84" } }, /is not a position\. The latitude comes first/],
    ["a point far from any road", { ...good, finish: { ...good.finish, at: "33.84, 18.39" } }, /m from the nearest road; 300 m at most\. Check its numbers/],
    ["an unknown time zone", { ...good, finish: { ...good.finish, zone: "Atlantis" } }, /"Atlantis" is not a time zone/],
    ["a label too long", { ...good, start: { ...good.start, label: "New York City, NY" } }, /12 letters at most/],
    ["no routes", { ...good, routes: [] }, /needs "routes"/],
    ["two routes of one name", { ...good, routes: [good.routes[0], good.routes[0]] }, /two routes have the short name "central"/],
    ["a town twice", { ...good, routes: [{ name: "A", through: [good.routes[0].through[0], good.routes[0].through[0]] }] }, /passes "Harrisburg, PA" twice/],
    ["a route id that cannot be one", { ...good, routes: [{ ...good.routes[0], id: "Route 66" }] }, /must be lower-case letters, digits and dashes/],
    ["the start at the finish", { ...good, finish: { ...good.start } }, /less than a mile apart/],
  ];
  for (const [what, body, said] of cases) {
    test(what, async () => {
      const out = join(dir, "never.json");
      const r = await run(["--file", routeFile("bad.json", body), "--out", out]);
      assert.equal(r.code, 1, r.out + r.err);
      assert.match(r.err, said);
      assert.equal(existsSync(out), false);
    });
  }

  test("no route file: says to copy the example", async () => {
    const r = await run(["--file", join(dir, "nothing-here.json")]);
    assert.equal(r.code, 1);
    assert.match(r.err, /there is no route file at/);
  });

  test("a wrong option is a usage error", async () => {
    const r = await run(["--nonsense"]);
    assert.equal(r.code, 2);
    assert.match(r.err, /unknown option --nonsense/);
  });

  test("--dry-run writes nothing", async () => {
    const out = join(dir, "dry.json");
    const r = await run(["--file", EXAMPLE, "--out", out, "--dry-run"]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /--dry-run: .* not written/);
    assert.equal(existsSync(out), false);
  });
});
