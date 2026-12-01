/**
 * A team's own run through settings (livePlan.ts): retimePlan, planFromEnv and describePlan, the
 * limits of what settings may ask for, the revision, the places that name a stop, and the dry run
 * (scripts/track-plan.mjs) with the two modules it loads under plain Node.
 */
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRouteIndex, haversineMiles, movingSecondsAt, pointAtMile } from "./liveGeo.js";
import { describePlan, geometryForTests, loadTrackPlan, planFromEnv, retimePlan, validateTrackPlan, type PlanChanges } from "./livePlan.js";
import { REVEAL_ALL } from "./livePublic.js";
import type { PlanRoute, TrackPlan } from "./liveTypes.js";

const loaded = loadTrackPlan();
if (!loaded) throw new Error("the plan that ships does not load");
const SHIPPED: TrackPlan = loaded;
const SERVER = fileURLToPath(new URL("..", import.meta.url));
const H = 3600;
/** The clock the notes are told by. */
const NOW = Date.UTC(2026, 10, 30, 12);

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "track-plan-"));
  dirs.push(d);
  return d;
}

/** The plan these settings make, which must be usable. */
function ok(env: NodeJS.ProcessEnv): Extract<ReturnType<typeof planFromEnv>, { ok: true }> {
  const p = planFromEnv(env, { now: NOW });
  assert.ok(p.ok, `not usable: ${p.ok ? "" : p.problems.join(" | ")}`);
  assert.deepEqual(validateTrackPlan(p.plan), []);
  return p;
}

/** Every problem with these settings, which must not be usable. */
function refused(env: NodeJS.ProcessEnv): string[] {
  const p = planFromEnv(env, { now: NOW });
  assert.ok(!p.ok, `usable, but it should not be: ${JSON.stringify(env)}`);
  return p.problems;
}

/** retimePlan's plan, which must be usable. */
function retimed(plan: TrackPlan, changes: PlanChanges): TrackPlan {
  const r = retimePlan(plan, changes);
  assert.ok(r.ok, `not usable: ${r.ok ? "" : r.problems.join(" | ")}`);
  assert.deepEqual(validateTrackPlan(r.plan), []);
  return r.plan;
}

const lastKnot = (r: PlanRoute): number => r.moving[r.moving.length - 1][1];
const dwell = (r: PlanRoute): number => r.stops.reduce((a, s) => a + s.dwellS, 0);
const round2 = (n: number): number => Math.round(n * 100) / 100;

describe("retimePlan", () => {
  test("no change: the very same plan; and it never changes the plan it is given", () => {
    const before = JSON.stringify(SHIPPED);
    for (const changes of [{}, { route: "central" as const }, { depart: SHIPPED.depart }]) {
      const r = retimePlan(SHIPPED, changes);
      assert.ok(r.ok && r.plan === SHIPPED, JSON.stringify(changes));
    }
    for (const changes of [{ totalS: 30 * H }, { stops: [] }, { route: "southern" as const }, { depart: SHIPPED.depart + 1 }, { stops: [{ mi: 500, dwellS: 600 }] }]) {
      assert.ok(retimePlan(SHIPPED, changes).ok);
    }
    assert.equal(JSON.stringify(SHIPPED), before);
  });

  test("the plan time: the plan's total, the plan route's and its moving time with its stops are the time asked for, to the second", () => {
    for (const T of [25 * H, 30 * H, 36.5 * H, 59 * H + 59 * 60]) {
      const p = retimed(SHIPPED, { totalS: T });
      const R = p.routes[0];
      assert.deepEqual([p.totalS, R.totalS, lastKnot(R) + dwell(R)], [T, T, T], String(T));
      // Every route by one factor: each knot is its old one times it, to the second (the plan
      // route's last exactly so), and the routes keep their pace against each other.
      const k = (T - dwell(R)) / lastKnot(SHIPPED.routes[0]);
      p.routes.forEach((route, i) => {
        const was = SHIPPED.routes[i];
        route.moving.forEach(([mi, s], j) => {
          assert.equal(mi, was.moving[j][0]);
          if (!(i === 0 && j === route.moving.length - 1)) assert.equal(s, Math.round(was.moving[j][1] * k), `${route.id} knot ${j}`);
          if (j > 0) assert.ok(s > route.moving[j - 1][1], `${route.id}: knot ${j} rises`);
        });
        assert.equal(route.totalS, lastKnot(route) + dwell(route), route.id);
        assert.ok(Math.abs(lastKnot(route) / lastKnot(R) - lastKnot(was) / lastKnot(SHIPPED.routes[0])) < 1e-4, `${route.id} keeps its pace`);
      });
    }
  });

  test("the stops: at their miles, on the line there, named by the nearest place as the plan file names its own", () => {
    const own = SHIPPED.routes[0].stops;
    const p = retimed(SHIPPED, { stops: own.map(({ mi, dwellS }) => ({ mi, dwellS })) });
    const R = p.routes[0];
    assert.deepEqual(R.stops.map((s) => [s.mi, s.dwellS]), own.map((s) => [s.mi, s.dwellS]));
    // The file says "Driver change + fuel ..."; a stop from settings is a "Planned stop ...".
    assert.deepEqual(R.stops.map((s) => s.name), own.map((s) => s.name.replace("Driver change + fuel", "Planned stop")));
    for (const route of p.routes) {
      const ix = buildRouteIndex(route);
      for (const s of route.stops) {
        const on = pointAtMile(ix, s.mi);
        assert.ok(haversineMiles(on.lat, on.lon, s.lat, s.lon) <= 0.02, `${route.id} stop at mile ${s.mi}`);
      }
    }
  });

  test("the other routes get the same stops at the same share of their length, on their own lines, named by their own places", () => {
    const p = retimed(SHIPPED, { stops: [{ mi: 500, dwellS: 600 }, { mi: 1500, dwellS: 900 }] });
    for (const route of p.routes.slice(1)) {
      assert.deepEqual(route.stops.map((s) => [s.mi, s.dwellS]), [[round2((500 / 2817) * route.miles), 600], [round2((1500 / 2817) * route.miles), 900]], route.id);
      assert.ok(route.stops.every((s) => /^Planned stop (near|about \d+ miles (short of|past)) [A-Z]/.test(s.name)), route.id);
    }
    assert.deepEqual(p.routes.map((r) => r.stops[0].name), ["Planned stop about 30 miles short of Columbus", "Planned stop about 15 miles past Youngstown", "Planned stop about 5 miles short of Roanoke"].map((n, i) => (i === 0 ? n : p.routes[i].stops[0].name)));
    // "none" empties every route; their totals are their moving times.
    const none = retimed(SHIPPED, { stops: [] });
    for (const route of none.routes) assert.deepEqual([route.stops, route.totalS], [[], lastKnot(route)], route.id);
    assert.equal(none.totalS, none.routes[0].totalS);
  });

  test("a route without places names its stops by the mile", () => {
    const bare: TrackPlan = { ...SHIPPED, places: [], routes: SHIPPED.routes.map(({ places: _, ...r }) => r) };
    const p = retimed(bare, { stops: [{ mi: 466, dwellS: 720 }, { mi: 1418.4, dwellS: 720 }] });
    assert.deepEqual(p.routes[0].stops.map((s) => s.name), ["Planned stop at mile 466", "Planned stop at mile 1,418"]);
  });

  test("another plan route: it comes first, the places and the total are its own, the former plan route keeps its stops", () => {
    for (const id of ["northern", "southern"] as const) {
      const p = retimed(SHIPPED, { route: id });
      const own = SHIPPED.routes.find((r) => r.id === id) as PlanRoute;
      assert.deepEqual(p.routes.map((r) => r.id), [id, ...SHIPPED.routes.filter((r) => r.id !== id).map((r) => r.id)]);
      assert.deepEqual([p.planRoute, p.totalS], [id, own.totalS]);
      assert.deepEqual(p.places, own.places);
      assert.deepEqual(p.routes.find((r) => r.id === "central"), SHIPPED.routes[0]);
      assert.equal(p.routes[0].line, own.line, "the lines are shared, not copied");
    }
  });
});

describe("the limits: one case just inside each, one just outside, with what it says", () => {
  test("the plan time: the fastest and the slowest that every route's speed allows, and 60 hours at most", () => {
    const fits = "With these stops a plan time from 24:56 to 60:00 fits.";
    ok({ TRACK_PLAN_HOURS: "24:56" });
    assert.deepEqual(refused({ TRACK_PLAN_HOURS: "24:55" }), [`TRACK_PLAN_HOURS: 24.92 hours means driving the southern route at 120.1 mph. ${fits}`]);
    assert.deepEqual(refused({ TRACK_PLAN_HOURS: "3.6" }), [`TRACK_PLAN_HOURS: 3.6 hours means driving the central route at 1,093 mph. ${fits}`]);
    ok({ TRACK_PLAN_HOURS: "60:00" });
    assert.deepEqual(refused({ TRACK_PLAN_HOURS: "60:01" }), [`TRACK_PLAN_HOURS: 60.02 hours is more than 60: the public page follows a run for 72 hours after the planned departure. ${fits}`]);
    // Time to drive at all: none left once the stops are taken.
    assert.match(refused({ TRACK_PLAN_HOURS: "0:20", TRACK_STOPS: "466:30" })[0], /^TRACK_PLAN_HOURS: 0\.33 hours leaves no time to drive: the stops take 30 min\./);
  });

  test("40 mph at least: a plan of the team's own that moves slower is refused, as is a plan time that would make it", () => {
    const slow = (mph: number): string => {
      const file = join(tempDir(), "plan.json");
      const s = Math.round((2000 / mph) * H);
      const route = { ...SHIPPED.routes[0], miles: 2000, line: [[-74, 40.7], [-100, 38]], mi: [0, 2000], moving: [[0, 0], [2000, s]], stops: [], totalS: s };
      writeFileSync(file, JSON.stringify({ ...SHIPPED, totalS: s, routes: [route], places: [] }));
      return file;
    };
    ok({ TRACK_PLAN_FILE: slow(40.1) });
    assert.deepEqual(refused({ TRACK_PLAN_FILE: slow(39.9) }), ["TRACK_PLAN_FILE: the central route's plan moves at 39.9 mph. A plan moves at 40 to 120 mph."]);
    assert.deepEqual(refused({ TRACK_PLAN_FILE: slow(60), TRACK_PLAN_HOURS: "51" }), ["TRACK_PLAN_HOURS: 51 hours means driving the central route at 39.2 mph. With these stops a plan time from 16:40 to 50:00 fits."]);
    // The two ends the message names are taken.
    for (const hours of ["16:40", "50:00"]) ok({ TRACK_PLAN_FILE: slow(60), TRACK_PLAN_HOURS: hours });
  });

  test("the stops: twenty at most, from mile 1 to ten miles short of the finish, a mile apart, a minute to twelve hours", () => {
    const twenty = Array.from({ length: 20 }, (_, i) => `${(i + 1) * 100}:10`).join(", ");
    assert.equal(ok({ TRACK_STOPS: twenty }).plan.routes[0].stops.length, 20);
    assert.deepEqual(refused({ TRACK_STOPS: `${twenty}, 2500:10` }), ["TRACK_STOPS: 21 stops are planned, and at most 20 can be."]);
    const between = "A stop lies between mile 1 and mile 2,807.";
    ok({ TRACK_STOPS: "1:10, 2807:10" });
    assert.deepEqual(refused({ TRACK_STOPS: "0.99:10" }), [`TRACK_STOPS: stop 1 is at mile 0.99, before mile 1. ${between}`]);
    assert.deepEqual(refused({ TRACK_STOPS: "466:12, 2807.01:10" }), [`TRACK_STOPS: stop 2 is at mile 2807.01, within 10 miles of the finish. ${between}`]);
    assert.deepEqual(refused({ TRACK_STOPS: "466:12, 942:12, 2900:12" }), [`TRACK_STOPS: stop 3 is at mile 2900, but the central route is 2,817 miles long. ${between}`]);
    ok({ TRACK_STOPS: "466:12, 467:12" });
    assert.deepEqual(refused({ TRACK_STOPS: "466:12, 466.99:12" }), ["TRACK_STOPS: stop 2 (mile 466.99) is not at least 1 mile after stop 1 (mile 466). Write the stops in the order they come, a mile apart or more."]);
    ok({ TRACK_STOPS: "466:1, 942:720" });
    assert.deepEqual(refused({ TRACK_STOPS: "466:0.98, 942:720.5" }), [
      "TRACK_STOPS: stop 1 lasts 0.98 minutes. A stop lasts from 1 minute to 12 hours.",
      "TRACK_STOPS: stop 2 lasts 720.5 minutes. A stop lasts from 1 minute to 12 hours.",
    ]);
    assert.match(refused({ TRACK_STOPS: "466-12" })[0], /^TRACK_STOPS: "466-12" is not mile:minutes\. Write the stops like 466:12, 942:12/);
  });

  test("the departure: a day and time that exist, with the zone, in the years 2001 to 2099", () => {
    const at = (text: string): number => ok({ TRACK_DEPART: text }).plan.depart;
    assert.equal(at("2027-07-03T01:30Z"), Date.UTC(2027, 6, 3, 1, 30));
    assert.equal(at("2027-07-03T01:30:00-04:00"), Date.UTC(2027, 6, 3, 5, 30));
    assert.equal(at("2027-07-03T01:30:15.250+02:00"), Date.UTC(2027, 6, 2, 23, 30, 15, 250));
    assert.equal(at("2001-01-01T00:00:00Z"), Date.UTC(2001, 0, 1));
    assert.equal(at("2099-12-31T23:59:00Z"), Date.UTC(2099, 11, 31, 23, 59));
    const example = "Write it like 2030-05-01T01:30:00-04:00 (the clock time, then the zone's offset from UTC), or end it with Z for UTC.";
    for (const text of ["2030-05-01 01:30", "2027-07-03T01:30", "2027-07-03", "1795674600000", "next Tuesday", "2027-07-03T01:30:00 -04:00"]) {
      assert.deepEqual(refused({ TRACK_DEPART: text }), [`TRACK_DEPART: ${JSON.stringify(text)} is not a time with its zone. ${example}`], text);
    }
    for (const text of ["2027-02-30T01:30:00-05:00", "2027-07-03T24:00:00-04:00", "2027-07-03T01:30:00-04:60"]) {
      assert.deepEqual(refused({ TRACK_DEPART: text }), [`TRACK_DEPART: ${JSON.stringify(text)} is not a day and time that exists. ${example}`], text);
    }
    for (const text of ["2000-12-31T23:59:00Z", "2100-01-01T00:00:00Z"]) {
      assert.deepEqual(refused({ TRACK_DEPART: text }), [`TRACK_DEPART: ${JSON.stringify(text)} is not in the years 2001 to 2099. ${example}`], text);
    }
  });

  test("the route and the plan file: a route of the plan; a file that can be read and used, never the plan that ships instead", () => {
    assert.equal(ok({ TRACK_PLAN_ROUTE: " Northern " }).plan.planRoute, "northern");
    assert.deepEqual(refused({ TRACK_PLAN_ROUTE: "western" }), ['TRACK_PLAN_ROUTE: "western" is not a route of the plan. The plan has central, northern, southern.']);
    const dir = tempDir();
    writeFileSync(join(dir, "torn.json"), '{"v":1,"routes":[');
    writeFileSync(join(dir, "invalid.json"), JSON.stringify({ ...SHIPPED, totalS: 0 }));
    const no = "The tracker does not fall back to the plan that ships with it.";
    assert.deepEqual(refused({ TRACK_PLAN_FILE: join(dir, "missing.json") }), [`TRACK_PLAN_FILE: cannot read ${join(dir, "missing.json")} (no such file). ${no}`]);
    assert.match(refused({ TRACK_PLAN_FILE: join(dir, "torn.json") })[0], new RegExp(`^TRACK_PLAN_FILE: ${join(dir, "torn.json")} is not JSON \\(.*\\)\\. ${no}$`));
    assert.deepEqual(refused({ TRACK_PLAN_FILE: join(dir, "invalid.json") }), [`TRACK_PLAN_FILE: ${join(dir, "invalid.json")} is not a plan the tracker can use: totalS must be positive. ${no}`]);
    assert.match(refused({ TRACK_PLAN_FILE: dir })[0], /\(it is a folder\)/);
  });

  test("every problem is told at once, each led by its setting", () => {
    const all = refused({ TRACK_DEPART: "tomorrow", TRACK_PLAN_HOURS: "61", TRACK_STOPS: "466:12, 3000:12", TRACK_PLAN_ROUTE: "western" });
    assert.deepEqual(all.map((p) => p.split(":")[0]), ["TRACK_PLAN_ROUTE", "TRACK_DEPART", "TRACK_STOPS", "TRACK_PLAN_HOURS"]);
  });

  test("a plan file of the team's own is held to the limits whatever else is wrong: everything is told at once", () => {
    const dir = tempDir();
    // Moving at 39.9 mph, a stop within ten miles of the finish, and three routes' worth of nothing else.
    const s = Math.round((2000 / 39.9) * H);
    const route = { ...SHIPPED.routes[0], miles: 2000, line: [[-74, 40.7], [-100, 38]], mi: [0, 2000], moving: [[0, 0], [2000, s]], totalS: s + 600 };
    route.stops = [{ ...SHIPPED.routes[0].stops[0], mi: 1995, dwellS: 600 }];
    writeFileSync(join(dir, "ours.json"), JSON.stringify({ ...SHIPPED, totalS: s + 600, routes: [route], places: [] }));
    const file = join(dir, "ours.json");
    const limits = [
      "TRACK_PLAN_FILE: the plan route's stop 1 is at mile 1995, within 10 miles of the finish. A stop lies between mile 1 and mile 1,990.",
      "TRACK_PLAN_FILE: the central route's plan moves at 39.9 mph. A plan moves at 40 to 120 mph.",
    ];
    assert.deepEqual(refused({ TRACK_PLAN_FILE: file }), limits);
    // A departure that cannot be used is told with them, not instead of them.
    const both = refused({ TRACK_PLAN_FILE: file, TRACK_DEPART: "tomorrow" });
    assert.match(both[0], /^TRACK_DEPART: "tomorrow" is not a time with its zone\./);
    assert.deepEqual(both.slice(1), limits);
    // What a setting changes is judged as it is set, not as the file has it: stops of its own that
    // cannot be used are told, and the file's stop at the finish is not.
    const stops = refused({ TRACK_PLAN_FILE: file, TRACK_STOPS: "0.5:10" });
    assert.deepEqual(stops, ["TRACK_STOPS: stop 1 is at mile 0.5, before mile 1. A stop lies between mile 1 and mile 1,990.", limits[1]]);
  });

  test("stops long enough to take the plan over 60 hours, with no plan time set: TRACK_STOPS is named as the cause", () => {
    ok({ TRACK_STOPS: "466:600, 942:600" });
    assert.deepEqual(refused({ TRACK_STOPS: "466:720, 942:720, 1418:720" }), [
      "TRACK_STOPS: the stops take 36 h, which makes the plan time 71.15 hours, more than 60: the public page follows a run for 72 hours after the planned departure. Shorten the stops.",
    ]);
  });

  test("a mile apart on every route: the same stops at the same share of a shorter route lie closer together", () => {
    // The southern route is the longest: on the other two the same share of the way is fewer miles.
    ok({ TRACK_PLAN_ROUTE: "southern", TRACK_STOPS: "466:12, 467.1:12" });
    assert.deepEqual(refused({ TRACK_PLAN_ROUTE: "southern", TRACK_STOPS: "466:12, 467:12" }), [
      "TRACK_STOPS: on the central route stop 2 (mile 434.17) is not at least 1 mile after stop 1 (mile 433.24). Space the stops further apart.",
      "TRACK_STOPS: on the northern route stop 2 (mile 440.34) is not at least 1 mile after stop 1 (mile 439.39). Space the stops further apart.",
    ]);
    // A file of the team's own is held to it on each of its routes as well.
    const dir = tempDir();
    const [central, northern, southern] = SHIPPED.routes;
    const close = { ...northern, stops: [northern.stops[0], { ...northern.stops[0], mi: northern.stops[0].mi + 0.5 }] };
    writeFileSync(join(dir, "close.json"), JSON.stringify({ ...SHIPPED, routes: [central, close, southern] }));
    assert.deepEqual(refused({ TRACK_PLAN_FILE: join(dir, "close.json") }), [
      `TRACK_PLAN_FILE: on the northern route stop 2 (mile ${northern.stops[0].mi + 0.5}) is not at least 1 mile after stop 1 (mile ${northern.stops[0].mi}). Space the stops further apart.`,
    ]);
  });
});

describe("planFromEnv", () => {
  test("nothing set: the plan that ships, as it ships, and the sample plan", () => {
    const p = ok({});
    assert.deepEqual(p.plan, SHIPPED);
    assert.deepEqual([p.sample, p.from, p.fileRev, p.settings, p.notes], [true, "shipped", SHIPPED.rev, [], []]);
  });

  test("a departure alone: no sample, and only the departure and the revision differ", () => {
    const p = ok({ TRACK_DEPART: "2027-07-03T01:30:00-04:00" });
    assert.deepEqual([p.sample, p.settings], [false, ["TRACK_DEPART"]]);
    const { depart, rev, ...rest } = p.plan;
    const { depart: _d, rev: _r, ...shipped } = SHIPPED;
    assert.deepEqual(rest, shipped);
    assert.deepEqual([depart, rev.startsWith(`${SHIPPED.rev}~`)], [Date.UTC(2027, 6, 3, 5, 30), true]);
    // The departure the file has is no change at all: the same plan and revision, and no sample.
    const same = ok({ TRACK_DEPART: "2026-11-26T01:30:00-05:00" });
    assert.deepEqual([same.plan.rev, same.sample], [SHIPPED.rev, false]);
  });

  test("a plan file of the team's own: never a sample; a path of its own, or one from the server folder", () => {
    const dir = tempDir();
    const own = { ...SHIPPED, rev: "our-own-plan" };
    writeFileSync(join(dir, "ours.json"), JSON.stringify(own));
    const p = ok({ TRACK_PLAN_FILE: join(dir, "ours.json") });
    assert.deepEqual([p.sample, p.from, p.fileRev, p.plan.rev], [false, "file", "our-own-plan", "our-own-plan"]);
    const relative = planFromEnv({ TRACK_PLAN_FILE: "ours.json" }, { serverDir: dir, now: NOW });
    assert.ok(relative.ok && relative.plan.rev === "our-own-plan");
  });

  test("a value as a host's dashboard keeps it: spaces and one pair of quotes round it; empty is not set", () => {
    const want = ok({ TRACK_DEPART: "2027-07-03T01:30:00-04:00" }).plan.rev;
    for (const v of [' "2027-07-03T01:30:00-04:00" ', "'2027-07-03T01:30:00-04:00'", "  2027-07-03T01:30:00-04:00\n"]) assert.equal(ok({ TRACK_DEPART: v }).plan.rev, want, v);
    assert.deepEqual(ok({ TRACK_DEPART: "  ", TRACK_STOPS: '""' }).settings, []);
  });

  test("only the plan's settings are read: another variable that cannot be read does not matter", () => {
    const env = Object.defineProperty({ TRACK_PLAN_HOURS: "36" }, "TRACK_HOST", {
      enumerable: true,
      get() {
        throw new Error("not to be read");
      },
    });
    assert.deepEqual(ok(env).settings, ["TRACK_PLAN_HOURS"]);
  });

  test("the revision: one for each plan, the same for the same plan, never by the clock", () => {
    const envs: NodeJS.ProcessEnv[] = [
      {},
      { TRACK_DEPART: "2027-07-03T01:30:00-04:00" },
      { TRACK_DEPART: "2027-07-03T01:31:00-04:00" },
      { TRACK_PLAN_HOURS: "36" },
      { TRACK_PLAN_HOURS: "36:01" },
      { TRACK_STOPS: "466:12" },
      { TRACK_STOPS: "466:13" },
      { TRACK_STOPS: "none" },
      { TRACK_PLAN_ROUTE: "northern" },
    ];
    const revs = envs.map((env) => ok(env).plan.rev);
    assert.equal(new Set(revs).size, envs.length);
    for (const rev of revs.slice(1)) assert.match(rev, new RegExp(`^${SHIPPED.rev.replace(/[.]/g, "\\.")}~[0-9a-f]{12}$`));
    for (const [i, env] of envs.entries()) assert.equal(planFromEnv(env, { now: NOW + 400 * 86_400_000 }).ok && ok(env).plan.rev, revs[i]);
    // One plan time, written three ways: one plan, one revision.
    const ways = ["36", "36.0", "36:00"].map((v) => ok({ TRACK_PLAN_HOURS: v }).plan);
    assert.deepEqual(ways[1], ways[0]);
    assert.deepEqual(ways[2], ways[0]);
    // The plan route named as it is: no change at all.
    assert.equal(ok({ TRACK_PLAN_ROUTE: "central" }).plan.rev, SHIPPED.rev);
  });

  test("the notes: a departure long past or more than a year away, an offset that is not New York's that day, a stop too short to tick off", () => {
    assert.deepEqual(ok({ TRACK_DEPART: "2026-11-26T01:30:00-05:00" }).notes, ["The departure, Thu, Nov 26, 2026, 1:30 AM EST, was more than 72 hours ago: the public page shows no new run."]);
    assert.deepEqual(ok({ TRACK_DEPART: "2028-01-15T01:30:00-05:00" }).notes, ["The departure, Sat, Jan 15, 2028, 1:30 AM EST, is more than a year away: check the year."]);
    assert.deepEqual(ok({ TRACK_DEPART: "2027-07-03T01:30:00-05:00" }).notes, ["You wrote -05:00; New York is on -04:00 that day, so the departure is 2:30 AM EDT there."]);
    assert.deepEqual(ok({ TRACK_DEPART: "2027-07-03T05:30:00Z" }).notes, []);
    assert.deepEqual(ok({ TRACK_STOPS: "466:3, 942:12" }).notes, ["Stop 1 lasts under 4 minutes: too short for the tracker to tick off as it happens; its time stays in the estimate for 120 miles."]);
  });
});

describe("describePlan", () => {
  const settings = { TRACK_PLAN_HOURS: "36:30", TRACK_STOPS: "466:12, 942:12, 1418:12" };

  test("in July: daylight time in New York and Los Angeles, as the dry run prints it", () => {
    const p = ok({ ...settings, TRACK_DEPART: "2027-07-03T01:30:00-04:00" });
    const lines = describePlan(p, { ...REVEAL_ALL, stopDetail: "name", departure: false, speed: false });
    assert.match(lines[0], new RegExp(`^Plan {7}Central route, 2,817 miles {3}\\(rev ${SHIPPED.rev.replace(/[.]/g, "\\.")}~[0-9a-f]{12}\\)$`));
    assert.deepEqual(lines.slice(1), [
      "Departure  Sat, Jul 3, 2027, 1:30 AM EDT   (Fri, Jul 2, 10:30 PM PDT)",
      "Plan time  36 h 30 min door to door: 35 h 54 min driving at 78.5 mph, 36 min of stops",
      "Stops      1  mile   466  12 min  Planned stop about 60 miles short of Columbus        Sat 7:30 AM EDT",
      "           2  mile   942  12 min  Planned stop near St. Louis                          Sat 1:41 PM EDT",
      "           3  mile 1,418  12 min  Planned stop about 35 miles short of Oklahoma City   Sat 7:53 PM EDT",
      "Finish     Sun, Jul 4, 2027, 2:00 PM EDT   (11:00 AM PDT)",
      "Other routes  Northern 2,857 miles, 36 h 33 min, 3 stops; Southern 3,030 miles, 38 h 31 min, 3 stops",
      "The page follows a run from Fri, Jul 2, 10:30 PM EDT to Tue, Jul 6, 1:30 AM EDT",
      "The page shows  planned departure: no.  Stops: always, by name and whole mile.  Current speed: no.",
      "Settings in force  TRACK_DEPART, TRACK_PLAN_HOURS, TRACK_STOPS",
    ]);
  });

  test("in November: standard time; each stop's time and its length add up to the finish", () => {
    const p = ok({ ...settings, TRACK_DEPART: "2026-12-03T01:30:00-05:00" });
    const lines = describePlan(p);
    assert.equal(lines[1], "Departure  Thu, Dec 3, 2026, 1:30 AM EST   (Wed, Dec 2, 10:30 PM PST)");
    assert.equal(lines.find((l) => l.startsWith("Finish")), "Finish     Fri, Dec 4, 2026, 2:00 PM EST   (11:00 AM PST)");
    // The last stop: its arrival, its length and the driving after it make the finish.
    const R = p.plan.routes[0];
    const last = R.stops[R.stops.length - 1];
    const before = R.stops.slice(0, -1).reduce((a, s) => a + s.dwellS, 0);
    const arrival = p.plan.depart + (movingSecondsAt(R, last.mi) + before) * 1000;
    assert.equal(arrival + (last.dwellS + lastKnot(R) - movingSecondsAt(R, last.mi)) * 1000, p.plan.depart + p.plan.totalS * 1000);
    assert.ok(lines.some((l) => l.endsWith("Thu 7:53 PM EST")), lines.join("\n"));
  });

  test("the sample plan says so, and a plan with no stops says none", () => {
    const sample = describePlan(ok({}));
    assert.equal(sample[1], 'SAMPLE PLAN  no departure is set (TRACK_DEPART). The page says "Sample plan" and shows no run.');
    assert.match(sample[2], /^Departure {2}\(the sample's\) /);
    assert.equal(sample.at(-1), "Settings in force  none: the plan that ships with the tracker, as it ships");
    const none = describePlan(ok({ TRACK_STOPS: "none", TRACK_DEPART: "2027-07-03T01:30:00-04:00" }));
    assert.ok(none.includes("Stops      none"));
    assert.match(none.find((l) => l.startsWith("Other routes")) ?? "", /Northern 2,857 miles, [\d h min]+, no stops; Southern/);
  });
});

test("the line and the clock of the plan are liveGeo's own, to the last digit, at 200 miles spread over every route", () => {
  for (const route of SHIPPED.routes) {
    const ix = buildRouteIndex(route);
    for (let i = 0; i <= 200; i++) {
      // Past both ends as well: held to them.
      const mile = (i / 200) * (route.miles + 20) - 10;
      const p = pointAtMile(ix, mile);
      assert.deepEqual(geometryForTests.pointOnLine(route, mile), [p.lon, p.lat], `${route.id} at mile ${mile}`);
      assert.equal(geometryForTests.secondsAtMile(route.moving, mile), movingSecondsAt(route, mile), `${route.id} at mile ${mile}`);
    }
  }
});

// ───────────────────────────── under plain Node ─────────────────────────────

/** Run a command with plain Node, in a folder of its own: its exit code and what it said. */
function plain(args: string[], env: Record<string, string> = {}, cwd = tempDir()): Promise<{ code: number; out: string; err: string; cwd: string }> {
  return new Promise((done) => {
    execFile(process.execPath, args, { cwd, env: { PATH: process.env.PATH ?? "", HOME: cwd, ...env } }, (e, out, err) =>
      done({ code: e ? Number((e as { code?: unknown }).code ?? 1) : 0, out, err, cwd })
    );
  });
}

describe("under plain Node, as the tools load them", () => {
  test("livePlan.ts and livePublic.ts load with no flag and no warning, and import no other file of the server when they run", async () => {
    const urls = ["livePlan.ts", "livePublic.ts", "liveLocal.ts"].map((f) => new URL(`./${f}`, import.meta.url).href);
    const code = `for (const u of ${JSON.stringify(urls)}) console.log(Object.keys(await import(u)).sort().join(","));`;
    const r = await plain(["--input-type=module", "-e", code]);
    assert.deepEqual([r.code, r.err], [0, ""]);
    const [plan, pub] = r.out.trim().split("\n");
    for (const name of ["describePlan", "loadTrackPlan", "planFromEnv", "retimePlan", "validateTrackPlan"]) assert.ok(plan.split(",").includes(name), name);
    for (const name of ["pageIdOf", "planBodies", "publicFeed", "publicPlan", "revealFromEnv"]) assert.ok(pub.split(",").includes(name), name);
    // Node does not turn "./x.js" into "./x.ts": a sibling may be imported for its types only.
    for (const file of ["livePlan.ts", "livePublic.ts", "liveLocal.ts"]) {
      const text = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      const siblings = [...text.matchAll(/^import\s+(?!type\s)[^;]*?from\s+"\.\//gm)].map((m) => m[0]);
      assert.deepEqual(siblings, [], file);
    }
  });

  const TOOL = fileURLToPath(new URL("../scripts/track-plan.mjs", import.meta.url));
  const RUN = { TRACK_DEPART: "2027-07-03T01:30:00-04:00", TRACK_PLAN_HOURS: "36:30", TRACK_STOPS: "466:12, 942:12, 1418:12" };

  /** The files of a folder and their times, to see that nothing was written. */
  const snapshot = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort().map((f) => `${f} ${statSync(join(dir, f)).mtimeMs}`);

  test("the dry run: usable settings print the plan and end with 0; nothing is written anywhere", async () => {
    const data = snapshot(join(SERVER, "data"));
    const r = await plain([TOOL], RUN);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, "");
    assert.match(r.out, /^Plan {7}Central route, 2,817 miles {3}\(rev .+~[0-9a-f]{12}\)\nDeparture {2}Sat, Jul 3, 2027, 1:30 AM EDT {3}\(Fri, Jul 2, 10:30 PM PDT\)\n/);
    // None of the page's four settings is set: the quiet page.
    assert.match(r.out, /\nThe page shows {2}planned departure: no\. {2}Stops: once a run has started, by name and whole mile\. {2}Current speed: no\.\n/);
    assert.deepEqual(readdirSync(r.cwd), [], "nothing written where it ran");
    assert.deepEqual(snapshot(join(SERVER, "data")), data, "nor in the server folder");
  });

  test("the dry run: a setting that cannot be used ends with 1 and says what is wrong; NAME=value goes over the environment", async () => {
    const bad = await plain([TOOL, "TRACK_DEPART=2030-05-01 01:30"], RUN);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /^These settings cannot be used\. The tracker would not start:\n {2}TRACK_DEPART: "2030-05-01 01:30" is not a time with its zone\./);
    const over = await plain([TOOL, "TRACK_PLAN_HOURS=40", "TRACK_SHOW_STOPS=never"], RUN);
    assert.equal(over.code, 0, over.err);
    assert.match(over.out, /\nPlan time {2}40 h door to door: /);
    assert.match(over.out, /Stops: never\./);
    const json = JSON.parse((await plain([TOOL, "--json"], RUN)).out);
    assert.deepEqual([json.ok, json.sample, json.settings, json.file], [true, false, ["TRACK_DEPART", "TRACK_PLAN_HOURS", "TRACK_STOPS"], SHIPPED.rev]);
    assert.ok(json.rev.startsWith(`${SHIPPED.rev}~`) && Array.isArray(json.words));
    for (const args of [["TRACK_WHAT=1"], ["--fast"], ["TRACK_DEPART"]]) assert.equal((await plain([TOOL, ...args], RUN)).code, 2, args.join(" "));
  });

  test("the dry run reads server/.env when the environment does not have a setting", async () => {
    // A copy of the server folder's parts the tool needs, with its own .env.
    const root = tempDir();
    const cp = (from: string, to: string): void => {
      const target = join(root, to);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(join(SERVER, from)));
    };
    for (const f of ["scripts/track-plan.mjs", "scripts/lib/server-code.mjs", "scripts/lib/track-server.mjs", "src/livePlan.ts", "src/livePublic.ts", "data/track-plan.json"]) cp(f, f);
    writeFileSync(join(root, ".env"), "# the run\nTRACK_DEPART=2027-07-03T01:30:00-04:00\nTRACK_PLAN_HOURS=30\n");
    const r = await plain([join(root, "scripts", "track-plan.mjs")], { TRACK_PLAN_HOURS: "36" });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /\nDeparture {2}Sat, Jul 3, 2027, 1:30 AM EDT/);
    assert.match(r.out, /\nPlan time {2}36 h door to door/, "the environment wins over the file");
  });
});
