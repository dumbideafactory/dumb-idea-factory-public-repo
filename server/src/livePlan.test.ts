import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadTrackPlan, validateTrackPlan } from "./livePlan.js";
import {
  buildRouteIndex,
  haversineMiles,
  mileAtMovingSeconds,
  movingSecondsAt,
  pointAtMile,
  project,
  type RouteIndex,
} from "./liveGeo.js";
import type { PlanRoute, RouteId, TrackPlan } from "./liveTypes.js";

// The committed plan file (server/data/track-plan.json), exactly as the server loads it.
// Nothing else is read. The plan's miles and times come with the file; its lines are drawn
// from OpenStreetMap by scripts/route-geometry.mjs, which keeps every mile and time.
// Nothing here depends on today's date or on one plan. The checks on its clock and its stops
// hold for any plan file, whatever the length of the drive and the number of stops. A new
// plan file for the same routes may change the times, but not the lines or the towns.
// (What the engine makes of the plan is livePlanDrive.test.ts.)
const FILE = new URL("../data/track-plan.json", import.meta.url);
const readPlan = (): unknown => JSON.parse(readFileSync(FILE, "utf8"));
const plan = readPlan() as TrackPlan;
const planRoute = plan.routes[0];
const HOUR = 3600;

const last = <T>(xs: T[]): T => xs[xs.length - 1];
/** Planned moving seconds for the whole route. */
const movingTotalS = (r: PlanRoute): number => last(r.moving)[1];
/** Knot-to-knot speeds of a moving-time curve, mph. */
const speeds = (r: PlanRoute): number[] =>
  r.moving.slice(1).map(([mi, s], i) => (mi - r.moving[i][0]) / ((s - r.moving[i][1]) / HOUR));

test("plan file: validateTrackPlan finds nothing wrong, and it loads", () => {
  assert.deepEqual(validateTrackPlan(readPlan()), []);
  const loaded = loadTrackPlan({ fresh: true });
  assert.ok(loaded, "loadTrackPlan() returned null");
  assert.deepEqual(loaded, plan);
  assert.equal(loadTrackPlan(), loaded, "the second load is served from the cache");
});

test("plan file: the plan of record is Central, with an example departure of Wed 1 May 2030 at 1:30 AM Eastern", () => {
  assert.equal(plan.v, 1);
  assert.equal(plan.planRoute, "central");
  assert.equal(plan.depart, Date.UTC(2030, 4, 1, 5, 30, 0));
  assert.deepEqual(
    plan.routes.map((r) => [r.id, r.name, r.color]),
    [
      ["central", "Central", "#4a87de"],
      ["northern", "Northern", "#33a06a"],
      ["southern", "Southern", "#cf6f28"],
    ]
  );
  assert.deepEqual(plan.start, { name: "Example garage", lat: 40.74413, lon: -73.98021 });
  assert.deepEqual(plan.finish, { name: "Example hotel", lat: 33.84488, lon: -118.39537 });
  // Provenance: when the plan was made, and when this file was built.
  assert.ok(Number.isFinite(Date.parse(plan.rev)), `rev ${plan.rev}`);
  assert.ok(Number.isFinite(Date.parse(plan.builtAt)), `builtAt ${plan.builtAt}`);
});

test("plan file: the lines are drawn from OpenStreetMap data, and the file credits it", () => {
  assert.ok(plan.source, "no source block");
  assert.equal(plan.source.licence, "ODbL-1.0");
  assert.match(plan.source.attribution, /OpenStreetMap contributors/);
});

test("plan file: lines run door to door and end at 2817, 2857 and 3030 road miles", () => {
  const want: Record<string, number> = { central: 2817, northern: 2857, southern: 3030 };
  for (const r of plan.routes) {
    assert.ok(Math.abs(r.miles - want[r.id]) <= 0.5, `${r.id}: ${r.miles} miles`);
    assert.equal(r.mi.length, r.line.length);
    assert.equal(r.mi[0], 0);
    assert.ok(Math.abs(last(r.mi) - want[r.id]) <= 0.5, `${r.id}: last vertex at mile ${last(r.mi)}`);

    const [lon0, lat0] = r.line[0];
    const [lon1, lat1] = last(r.line);
    const fromGarage = haversineMiles(lat0, lon0, plan.start.lat, plan.start.lon);
    const fromHotel = haversineMiles(lat1, lon1, plan.finish.lat, plan.finish.lon);
    assert.ok(fromGarage < 0.2, `${r.id} starts ${fromGarage.toFixed(2)} miles from the garage`);
    assert.ok(fromHotel < 0.2, `${r.id} ends ${fromHotel.toFixed(2)} miles from the hotel`);

    let crow = 0;
    for (let i = 1; i < r.line.length; i++) {
      const at = `${r.id} vertex ${i}`;
      const step = r.mi[i] - r.mi[i - 1];
      const straight = haversineMiles(r.line[i - 1][1], r.line[i - 1][0], r.line[i][1], r.line[i][0]);
      crow += straight;
      assert.ok(step >= 0, `${at}: miles go backwards`);
      // No teleports where the legs were stitched on, and road miles track the line's own
      // length (to within the rounding of a mile to two places).
      assert.ok(straight < 9, `${at}: a ${straight.toFixed(1)}-mile jump`);
      const slack = 0.04 * straight + 0.011;
      assert.ok(Math.abs(step - straight) <= slack, `${at}: ${step} road miles over ${straight.toFixed(3)}`);
    }
    // Straight segments cut the corners, so the line is 1.3 to 1.6% short of the road.
    const ratio = r.miles / crow;
    assert.ok(ratio > 1.01 && ratio < 1.04, `${r.id}: road ÷ line length is ${ratio.toFixed(4)}`);

    // Stored rounded: 5 decimals of a degree, hundredths of a mile.
    const mid = r.line.length >> 1;
    for (const [lon, lat] of [r.line[1], r.line[mid]]) {
      assert.equal(Math.round(lon * 1e5) / 1e5, lon);
      assert.equal(Math.round(lat * 1e5) / 1e5, lat);
    }
    assert.equal(Math.round(r.mi[mid] * 100) / 100, r.mi[mid]);
  }
});

test("plan file: the plan route's total is the plan's with-driver-changes figure, within 90 s", () => {
  for (const r of plan.routes) {
    const dwellS = r.stops.reduce((a, s) => a + s.dwellS, 0);
    assert.equal(r.totalS, movingTotalS(r) + dwellS, `${r.id}: totalS is not moving time plus stops`);
  }
  const gapS = Math.abs(planRoute.totalS - plan.totalS);
  assert.ok(gapS <= 90, `plan route ${planRoute.totalS} s, plan figure ${plan.totalS} s`);
  // A day and a half, with room for a fast day and for a storm (bad weather can move a
  // plan's total by most of an hour): beyond either end it is a figure misread, not a forecast.
  assert.ok(plan.totalS > 30 * HOUR && plan.totalS < 48 * HOUR, `a ${(plan.totalS / HOUR).toFixed(1)}-hour plan`);
});

test("plan file: moving-time curves", () => {
  for (const r of plan.routes) {
    assert.deepEqual(r.moving[0], [0, 0]);
    assert.equal(last(r.moving)[0], r.miles);
    const avg = r.miles / (movingTotalS(r) / HOUR);
    // About 80; a route with a storm on it has less.
    assert.ok(avg > 60 && avg < 100, `${r.id}: ${avg.toFixed(1)} mph moving average`);
    for (const m of [0, 1, 4.2, 50, 471, 1500.5, r.miles - 10, r.miles]) {
      const back = mileAtMovingSeconds(r, movingSecondsAt(r, m));
      assert.ok(Math.abs(back - m) < 1e-6, `${r.id}: curve does not invert at mile ${m}`);
    }
  }
  // The plan route's curve is the plan's clock: a slow start out of Manhattan, one
  // steady pace across the country (whatever pace the plan sets), and slow last miles on
  // Los Angeles streets.
  const v = speeds(planRoute);
  assert.ok(v.length >= 12, "the plan route's curve has the timeline's rows");
  const across = v.slice(1, -1);
  const pace = across.reduce((a, mph) => a + mph, 0) / across.length;
  assert.ok(v[0] > 10 && v[0] < 30, `first knot ${v[0].toFixed(1)} mph`);
  assert.ok(last(v) > 5 && last(v) < pace - 5, `last knot ${last(v).toFixed(1)} mph, after ${pace.toFixed(1)} across the country`);
  for (const mph of across) assert.ok(Math.abs(mph - pace) < 2, `a mid-route knot at ${mph.toFixed(1)} mph, where the pace is ${pace.toFixed(1)}`);
  // The other two have no timeline in the plan: one uniform pace.
  for (const r of plan.routes.slice(1)) assert.equal(r.moving.length, 2);
});

/**
 * The plan makes no change in the last 45 minutes of its own clock, which carries the fuel
 * time spread along the route: in moving time that is up to a minute less.
 */
const LAST_STOP_TAIL_H = 0.73;
/** And the plan file has no stop nearer the hotel than this, in miles. */
const LAST_STOP_MIN_MI = 10;
/**
 * A stop of the plan route as late as its uniform pace lasts (the last knot but one), or later:
 * the hotel leg. The plan runs its clock no further than that, so a change due beyond it is
 * put there. Within a mile: the timeline's miles are whole ones, and a little off the line's.
 */
const onHotelLeg = (mi: number): boolean => mi >= planRoute.moving[planRoute.moving.length - 2][0] - 1;

test("plan file: every stop is on its line, in order, with a sensible dwell", () => {
  for (const r of plan.routes) {
    const ix = buildRouteIndex(r);
    let prev = 0;
    // Five when every driver change is a fuel stop, seven or eight when they are not; on the
    // longer Southern one more. Changing drivers more or less often moves that either way.
    assert.ok(r.stops.length >= 1 && r.stops.length <= 20, `${r.id}: ${r.stops.length} stops`);
    for (const s of r.stops) {
      const what = `${r.id} stop "${s.name}" at mile ${s.mi}`;
      assert.ok(s.mi > prev && s.mi < r.miles, `${what} is out of place`);
      assert.ok(s.dwellS >= 3 * 60 && s.dwellS <= 20 * 60, `${what} lasts ${s.dwellS} s`);
      assert.match(s.name, /^(Driver change|Fuel|Planned stop)/);
      const at = pointAtMile(ix, s.mi);
      assert.ok(haversineMiles(s.lat, s.lon, at.lat, at.lon) < 0.02, `${what} is not at that mile of its line`);
      prev = s.mi;
    }
    // No stop in the last 45 minutes of the plan's clock; on the hotel leg, the rule in miles.
    const lastStopMi = last(r.stops).mi;
    if (r === planRoute && onHotelLeg(lastStopMi)) {
      assert.ok(r.miles - lastStopMi >= LAST_STOP_MIN_MI, `${r.id}: a stop ${(r.miles - lastStopMi).toFixed(1)} miles from the hotel`);
    } else {
      const afterLastS = movingTotalS(r) - movingSecondsAt(r, lastStopMi);
      assert.ok(afterLastS >= LAST_STOP_TAIL_H * HOUR, `${r.id}: a stop ${Math.round(afterLastS / 60)} minutes from the end`);
    }
  }
});

const topUp = planRoute.stops.every((s) => s.name.startsWith("Driver change + fuel"));

test("plan file: when every driver change is a fuel stop, the changes fall evenly apart", (t) => {
  if (!topUp) return t.skip("not every driver change in this plan is a fuel stop");
  // Such a plan puts a change at each mark of its own clock (every six hours), which carries
  // 45 minutes of fuel time spread along the route. In moving time that is a little under six
  // hours a shift, and the same for each. This holds for any plan file, wherever the marks
  // happen to fall, and however often the drivers change. The one exception: a last change
  // due on the slow hotel leg is put where that leg begins, so its shift comes out short.
  const lastOnHotelLeg = onHotelLeg(last(planRoute.stops).mi);
  const at = [0, ...planRoute.stops.map((s) => movingSecondsAt(planRoute, s.mi))];
  const shifts = at.slice(1).map((s, i) => (s - at[i]) / HOUR);
  for (const [i, shiftH] of shifts.entries()) {
    const cutShort = lastOnHotelLeg && i === shifts.length - 1 && shiftH < shifts[0];
    assert.ok(cutShort || Math.abs(shiftH - shifts[0]) < 0.05, `shift ${i + 1} is ${shiftH.toFixed(2)} moving hours, the first ${shifts[0].toFixed(2)}`);
  }
  // The last shift is what is left: no change is made for its last 45 minutes, so it can be
  // that much longer than the others (and no shorter).
  const lastH = (movingTotalS(planRoute) - last(at)) / HOUR;
  assert.ok((lastOnHotelLeg || lastH > LAST_STOP_TAIL_H) && lastH < shifts[0] + 0.8, `the last shift is ${lastH.toFixed(2)} moving hours, the others ${shifts[0].toFixed(2)}`);
});

test("plan file: city centres project onto the plan route near the plan's timeline miles", () => {
  const ix = buildRouteIndex(planRoute);
  const cities: [string, number, number, number][] = [
    ["Harrisburg, PA", 40.2732, -76.8867, 167],
    ["Columbus, OH", 39.9612, -82.9988, 527],
    ["Oklahoma City, OK", 35.4676, -97.5164, 1453],
    ["Albuquerque, NM", 35.0844, -106.6504, 2003],
  ];
  for (const [name, lat, lon, timelineMi] of cities) {
    const p = project(ix, lat, lon);
    const gap = Math.abs(p.mile - timelineMi);
    assert.ok(gap <= 8, `${name} projects to mile ${p.mile.toFixed(1)}, the timeline says ${timelineMi}`);
    assert.ok(p.offMi < 3, `${name} is ${p.offMi.toFixed(1)} miles off the route`);
    // The same town in the places list, for "N mi past X" labels.
    const place = plan.places.find((x) => x.name === name);
    assert.ok(place, `${name} is not among the places`);
    assert.ok(Math.abs(place.mi - timelineMi) <= 3, `${name} is listed at mile ${place.mi}`);
  }
  // Both doors, on every route.
  for (const r of plan.routes) {
    const rx = buildRouteIndex(r);
    const start = project(rx, plan.start.lat, plan.start.lon);
    const finish = project(rx, plan.finish.lat, plan.finish.lon);
    assert.ok(start.mile < 0.1 && start.offMi < 0.2, `${r.id}: the garage projects to mile ${start.mile}`);
    assert.ok(finish.mile > r.miles - 0.1 && finish.offMi < 0.2, `${r.id}: the hotel projects to mile ${finish.mile}`);
  }
});

/** Another route's line is on the plan route's road while it is this close to its line. */
const SAME_ROAD_MI = 1;
/**
 * Off the plan route's road and back on it within this many road miles is a way round
 * something. Where the routes really part they stay apart for 2,700 miles and more.
 */
const WAY_ROUND_MAX_MI = 100;
/** The furthest a way round may stray from the plan route's line (see the test below). */
const WAY_ROUND_MAX_WIDTH_MI = 6;
/** How finely the other line is walked, road miles. */
const WALK_STEP_MI = 0.25;

/** A stretch of another route that leaves the plan route's road and comes back to it. */
interface WayRound {
  route: RouteId;
  /** Plan-route miles where it leaves and where it is back. */
  fromMi: number;
  toMi: number;
  /** Its own length in between, road miles. */
  lengthMi: number;
  /** The furthest it gets from the plan route's line, miles. */
  widthMi: number;
}

/** Walk `other` from door to door and note each stretch that leaves the plan route and returns. */
function waysRound(other: PlanRoute, onto: RouteIndex): WayRound[] {
  const ox = buildRouteIndex(other);
  const found: WayRound[] = [];
  // The last point that was on the plan route's road, and how far the line has strayed since.
  let last = { own: 0, plan: 0 };
  let strayed = 0;
  for (let own = 0; ; own = Math.min(own + WALK_STEP_MI, other.miles)) {
    const at = pointAtMile(ox, own);
    // No hint: the nearest point anywhere on the plan route.
    const p = project(onto, at.lat, at.lon);
    if (p.offMi > SAME_ROAD_MI) {
      strayed = Math.max(strayed, p.offMi);
    } else {
      if (strayed > 0) {
        found.push({ route: other.id, fromMi: last.plan, toMi: p.mile, lengthMi: own - last.own, widthMi: strayed });
      }
      strayed = 0;
      last = { own, plan: p.mile };
    }
    if (own >= other.miles) break;
  }
  return found.filter((w) => w.lengthMi <= WAY_ROUND_MAX_MI);
}

test("plan file: where another route leaves the plan route and comes back, it stays within 6 miles of it", () => {
  // The saved lines run through city centres, so a route's line is not always the road the
  // traffic takes. Round Harrisburg the plan route turns off I-81 for downtown and reaches
  // the Turnpike south of the river, while Southern goes back to I-81 and stays on it: the
  // usual way to the Turnpike, at Carlisle, where the two lines cross again. A car driving
  // the plan that way is 4.8 miles from the plan route's line and exactly on Southern's.
  //
  // The engine must still read that car as on the plan route. Taken for a Southern run it
  // is shown on a route some 200 miles longer, finishing nearly three hours late. So the
  // distance the route being driven has to be off by before the engine will consider a
  // switch to another route (liveEngine.ts, ENGINE_TUNING.SWITCH_OFF_MI: more than
  // OFF_ROUTE_MI, which only raises the "off route" flag) must not be less than the widest
  // stretch of this kind. This test holds the plan file to its side of that, whatever
  // lines a rebuilt plan carries. If it fails, check the engine's distance before raising
  // the bound here.
  const ix = buildRouteIndex(planRoute);
  const found = plan.routes.slice(1).flatMap((r) => waysRound(r, ix));
  for (const w of found) {
    // The bound is the engine's SWITCH_OFF_MI: a car this far from the plan route's line,
    // and no further, is never taken to be leaving it.
    assert.ok(
      w.widthMi <= WAY_ROUND_MAX_WIDTH_MI,
      `${w.route} leaves the plan route at its mile ${w.fromMi.toFixed(1)}, strays ${w.widthMi.toFixed(1)} miles from it ` +
        `and is back at mile ${w.toMi.toFixed(1)}. A car on that road is still driving the plan, so the engine's ` +
        `SWITCH_OFF_MI (liveEngine.ts) must be at least that, and this test's bound of ${WAY_ROUND_MAX_WIDTH_MI} with it`
    );
  }

  // The one in this plan: I-81 round Harrisburg, 4.8 miles from the plan route.
  const harrisburg = found.find((w) => w.route === "southern" && w.fromMi > 160 && w.fromMi < 172);
  assert.ok(harrisburg, "Southern's way round Harrisburg was not found");
  assert.ok(harrisburg.toMi > 178 && harrisburg.toMi < 190, `it is back on the plan route at mile ${harrisburg.toMi}`);
  assert.ok(harrisburg.lengthMi > 10 && harrisburg.lengthMi < 20, `it is ${harrisburg.lengthMi} miles long`);
  assert.ok(harrisburg.widthMi > 4.5, `it strays only ${harrisburg.widthMi} miles`);
});

test("plan file: places run from the garage to the hotel in order", () => {
  const { places } = plan;
  assert.ok(places.length >= 13, `${places.length} places`);
  assert.equal(places[0].mi, 0);
  assert.equal(last(places).mi, planRoute.miles);
  assert.equal(new Set(places.map((p) => p.name)).size, places.length, "a place is listed twice");
  for (let i = 1; i < places.length; i++) {
    const gap = places[i].mi - places[i - 1].mi;
    assert.ok(gap > 0, `${places[i].name} is out of order`);
    // Close enough together for a "N mi past X" label to mean something.
    assert.ok(gap < 300, `${gap.toFixed(0)} miles with no place before ${places[i].name}`);
  }
});

// A route's own places name the stops that settings put on it, and are the plan's places when it
// is the plan route (livePlan.ts): Northern and Southern carry them, Central's are the plan's.
for (const route of plan.routes.filter((r) => r.places !== undefined)) {
  test(`plan file: the ${route.id} route's places run from the garage to the hotel in order, each on its line`, () => {
    const places = route.places ?? [];
    assert.ok(places.length >= 13, `${places.length} places`);
    assert.deepEqual([places[0].name, places[0].mi], [plan.places[0].name, 0], "it starts where the plan's places start");
    assert.deepEqual([last(places).name, last(places).mi], [last(plan.places).name, route.miles], "it ends where they end, at its own last mile");
    assert.equal(new Set(places.map((p) => p.name)).size, places.length, "a place is listed twice");
    for (let i = 1; i < places.length; i++) {
      const gap = places[i].mi - places[i - 1].mi;
      assert.ok(gap > 0, `${places[i].name} is out of order`);
      assert.ok(gap < 300, `${gap.toFixed(0)} miles with no place before ${places[i].name}`);
    }
  });
}

test("plan file: Northern and Southern have places of their own; Central's are the plan's", () => {
  assert.deepEqual(plan.routes.map((r) => [r.id, r.places !== undefined]), [["central", false], ["northern", true], ["southern", true]]);
});

test("plan file: 30,000 hinted projections along the route take well under a second", () => {
  const ix = buildRouteIndex(planRoute);
  // One fix every ~500 feet from door to door (a full run is about 30,000 fixes), each
  // nudged up to ~100 feet off the line the way GPS is.
  const N = 30_000;
  const mileOf = (i: number): number => (i / (N - 1)) * planRoute.miles;
  const fixes = new Float64Array(N * 2);
  for (let i = 0; i < N; i++) {
    const at = pointAtMile(ix, mileOf(i));
    fixes[i * 2] = at.lat + Math.sin(i * 0.7) * 0.0003;
    fixes[i * 2 + 1] = at.lon + Math.cos(i * 1.3) * 0.0003;
  }
  const miles = new Float64Array(N);
  let hint: number | undefined;
  const t0 = performance.now();
  for (let i = 0; i < N; i++) {
    const p = project(ix, fixes[i * 2], fixes[i * 2 + 1], hint);
    hint = p.seg;
    miles[i] = p.mile;
  }
  const ms = performance.now() - t0;

  let worst = 0;
  for (let i = 0; i < N; i++) worst = Math.max(worst, Math.abs(miles[i] - mileOf(i)));
  assert.ok(worst < 0.25, `a hinted projection was ${worst.toFixed(3)} miles out`);
  // Typically 20-30 ms; the bound is loose enough for a busy CI runner. (It is no test of
  // the hint: with its bounding boxes even a search of the whole route every time is fast.)
  assert.ok(ms < 500, `${N} hinted projections took ${ms.toFixed(0)} ms`);
});

// ───────────────────────────── the validator ─────────────────────────────

// The validator is tested on the frozen plan the engine tests use, not on the plan in use,
// so that what is broken below (the third stop, the fourth knot) is there to break.
const frozen = JSON.parse(readFileSync(new URL("./testing/track-plan.fixture.json", import.meta.url), "utf8")) as TrackPlan;

// The plan as loose JSON, so a test can write nonsense into it.
type Obj = Record<string, unknown>;
interface LooseRoute extends Obj {
  line: unknown[];
  mi: unknown[];
  moving: unknown[];
  stops: Obj[];
}
interface LoosePlan extends Obj {
  start: Obj;
  finish: Obj;
  routes: LooseRoute[];
  places: Obj[];
}
type Edit = (p: LoosePlan) => unknown;

/** A deep copy of the frozen plan with one thing broken. */
function broken(edit: Edit): unknown {
  const copy = structuredClone(frozen) as unknown as LoosePlan;
  edit(copy);
  return copy;
}

test("validateTrackPlan: names what is wrong with a broken plan", () => {
  assert.deepEqual(validateTrackPlan(frozen), [], "nothing, before it is broken");
  const cases: [what: string, error: RegExp, edit: Edit][] = [
    ["wrong version", /v must be 1/, (p) => (p.v = 2)],
    ["no departure", /depart/, (p) => (p.depart = NaN)],
    ["zero total", /totalS must be positive/, (p) => (p.totalS = 0)],
    ["rev not a string", /rev/, (p) => (p.rev = 5)],
    ["start without a position", /start needs lat\/lon/, (p) => (p.start.lat = undefined)],
    ["finish off the planet", /finish needs lat\/lon/, (p) => (p.finish.lon = 200)],
    ["no routes", /routes must be a non-empty array/, (p) => (p.routes = [])],
    ["unknown plan route", /planRoute is not among routes/, (p) => (p.planRoute = "eastern")],
    ["plan route not first", /plan route must be the first/, (p) => p.routes.reverse()],
    ["two routes with one id", /route ids must be unique/, (p) => (p.routes[1].id = "central")],
    ["a route id with capitals", /id must be 1 to 24 lower-case letters/, (p) => (p.routes[2].id = "Eastern")],
    ["a route id with a space", /id must be 1 to 24 lower-case letters/, (p) => (p.routes[2].id = "the coast")],
    ["a route id too long", /id must be 1 to 24 lower-case letters/, (p) => (p.routes[2].id = "a".repeat(25))],
    ["no miles", /central: miles must be positive/, (p) => (p.routes[0].miles = 0)],
    ["one-point line", /line needs at least 2 points/, (p) => (p.routes[0].line = [[0, 0]])],
    ["a bad latitude", /line point 7 is not a \[lon, lat\] pair/, (p) => (p.routes[0].line[7] = [-74, 95])],
    ["a point that is not a pair", /line point 3/, (p) => (p.routes[0].line[3] = [-74, 40, 0])],
    ["miles shorter than the line", /mi must match line length/, (p) => p.routes[0].mi.pop()],
    ["a mile that is not a number", /mi must be all numbers/, (p) => (p.routes[0].mi[9] = "9")],
    ["line does not start at mile 0", /first mi must be 0/, (p) => (p.routes[0].mi[0] = 3)],
    [
      "miles go backwards",
      /northern: mi decreases at vertex 100/,
      (p) => (p.routes[1].mi[100] = Number(p.routes[1].mi[99]) - 1),
    ],
    [
      "line ends short of the route",
      /last mi must equal miles/,
      (p) => (p.routes[0].miles = Number(p.routes[0].miles) + 5),
    ],
    ["no moving curve", /moving needs at least 2 knots/, (p) => (p.routes[0].moving = [[0, 0]])],
    ["a knot that is not a pair", /moving knots must be \[mile, seconds\] pairs/, (p) => (p.routes[0].moving[1] = [5])],
    ["curve does not start at zero", /moving must start at \[0, 0\]/, (p) => (p.routes[0].moving[0] = [0, 60])],
    [
      "curve stalls",
      /moving knots must strictly increase \(knot 3\)/,
      (p) => {
        const knots = p.routes[0].moving as number[][];
        knots[3][1] = knots[2][1];
      },
    ],
    [
      "curve ends short of the route",
      /last moving knot must be at miles/,
      (p) => ((p.routes[2].moving as number[][])[1][0] = 2000),
    ],
    ["stops not a list", /stops must be an array/, (p) => Object.assign(p.routes[0], { stops: null })],
    [
      "a stop without a position",
      /stop 1 needs mi, dwellS, name, lat and lon/,
      (p) => (p.routes[0].stops[1].lat = "x"),
    ],
    ["stops out of order", /stops must ascend by mile/, (p) => p.routes[0].stops.reverse()],
    ["a stop past the end", /stay on the route \(stop 0\)/, (p) => (p.routes[1].stops[0].mi = 9999)],
    ["a negative dwell", /stop 2 has a negative dwell/, (p) => (p.routes[0].stops[2].dwellS = -1)],
    ["route total missing", /southern: totalS must be positive/, (p) => (p.routes[2].totalS = undefined)],
    ["places not a list", /places must be an array/, (p) => Object.assign(p, { places: {} })],
    ["a place without a mile", /place 2 needs a name and a mile/, (p) => (p.places[2].mi = null)],
    ["places out of order", /places must ascend by mile/, (p) => p.places.reverse()],
    // A route's own places (optional), named by the route's id.
    ["a route's places not a list", /northern: places must be an array/, (p) => Object.assign(p.routes[1], { places: {} })],
    ["a route's place without a mile", /southern: place 1 needs a name and a mile/, (p) => Object.assign(p.routes[2], { places: [{ name: "A", mi: 0 }, { name: "B" }] })],
    ["a route's places out of order", /northern: places must ascend by mile \(place 1\)/, (p) => Object.assign(p.routes[1], { places: [{ name: "A", mi: 50 }, { name: "B", mi: 10 }] })],
    ["source not an object", /source must be an object/, (p) => (p.source = "OpenStreetMap")],
    ["source without its credit", /source\.attribution must be a string/, (p) => delete (p.source as Obj).attribution],
    ["a licence that is not a string", /source\.licence must be a string/, (p) => ((p.source as Obj).licence = 1)],
  ];
  for (const [what, error, edit] of cases) {
    const errs = validateTrackPlan(broken(edit));
    const found = errs.some((e) => error.test(e));
    assert.ok(found, `${what}: expected ${error}, got ${JSON.stringify(errs.slice(0, 4))}`);
  }
  // The source block is optional: a plan file without one is valid. So are a route's places.
  assert.deepEqual(validateTrackPlan(broken((p) => delete p.source)), [], "a plan without a source block");
  assert.deepEqual(validateTrackPlan(broken((p) => Object.assign(p.routes[1], { places: [{ name: "A", mi: 0 }] }))), [], "a route with places of its own");
  // A team's own plan names its routes as it likes (scripts/team-route.mjs).
  const renamed = broken((p) => {
    p.routes[0].id = "coast-1";
    p.planRoute = "coast-1";
    p.routes[1].id = "i80";
  });
  assert.deepEqual(validateTrackPlan(renamed), [], "routes with a team's own ids");
});

test("validateTrackPlan: never throws, whatever it is given", () => {
  const line = [
    [0, 0],
    [1, 1],
  ];
  const route = { id: "central", miles: 10, line, mi: [0, 10] };
  const junk: unknown[] = [
    null,
    undefined,
    42,
    "plan",
    [],
    {},
    { v: 1, routes: [null] },
    { v: 1, routes: [7, "x", []] },
    { v: 1, planRoute: "central", routes: [{ id: "central", miles: 10 }] },
    { v: 1, planRoute: "central", routes: [{ ...route, line: [null, 4] }] },
    { v: 1, planRoute: "central", routes: [{ ...route, moving: [null, 3] }] },
    { v: 1, planRoute: "central", routes: [{ ...route, moving: [[0, 0], [10, 600]], stops: [null] }] },
    { v: 1, start: 5, finish: "here", routes: "none", places: [null] },
  ];
  for (const j of junk) {
    const errs = validateTrackPlan(j);
    assert.ok(Array.isArray(errs) && errs.length > 0, `accepted ${JSON.stringify(j)}`);
    for (const e of errs) assert.equal(typeof e, "string");
  }
});

test("loadTrackPlan: a missing, unreadable or invalid file gives null, never an exception", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const dir = mkdtempSync(join(tmpdir(), "track-plan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, text: string): string => {
    const f = join(dir, name);
    writeFileSync(f, text);
    return f;
  };

  const invalid = JSON.stringify(broken((p) => (p.routes[0].mi[5] = -1)));
  assert.equal(loadTrackPlan({ file: join(dir, "missing.json") }), null);
  assert.equal(loadTrackPlan({ file: file("torn.json", '{"v":1,"routes":[') }), null);
  assert.equal(loadTrackPlan({ file: file("invalid.json", invalid) }), null);
  assert.equal(warn.mock.callCount(), 3, "each failure is logged once");
  // Loading another file never replaces the server's own cached plan: not even with a
  // failure (here, where a load that did would leave null behind).
  assert.deepEqual(loadTrackPlan(), plan);

  // A good file loads from anywhere, by path or URL.
  const copy = file("copy.json", readFileSync(FILE, "utf8"));
  assert.deepEqual(loadTrackPlan({ file: copy }), plan);
  assert.deepEqual(loadTrackPlan({ file: pathToFileURL(copy) }), plan);
  assert.equal(warn.mock.callCount(), 3);
});
