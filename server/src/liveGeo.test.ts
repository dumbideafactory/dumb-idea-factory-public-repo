import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildRouteIndex,
  haversineMiles,
  mileAtMovingSeconds,
  movingSecondsAt,
  pointAtMile,
  project,
  sliceByMiles,
  type RouteIndex,
} from "./liveGeo.js";
import type { PlanRoute, TrackPlan } from "./liveTypes.js";

// Synthetic routes, mostly: straight meridians and simple shapes whose answers can be worked
// out by hand. The real plan file is exercised in livePlan.test.ts, bar the two cases at the
// end, which are about how its densely drawn legs are searched.

/** Statute miles in one degree of latitude. */
const MI_PER_DEG = haversineMiles(0, 0, 1, 0);
const LAT0 = 40;
const LON0 = -100;
/** Latitude `mi` miles north of LAT0. */
const north = (mi: number) => LAT0 + mi / MI_PER_DEG;
/** Longitude `mi` miles east of LON0, measured at latitude `lat`. */
const east = (mi: number, lat: number) => LON0 + mi / (MI_PER_DEG * Math.cos((lat * Math.PI) / 180));

/**
 * A route through [lat, lon] points. Road miles are the great-circle length times `scale`,
 * the way the plan file stretches the straight-line length of its sparse middle.
 */
function routeOf(pts: [number, number][], scale = 1): PlanRoute {
  const mi = [0];
  for (let i = 1; i < pts.length; i++) {
    mi.push(mi[i - 1] + haversineMiles(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) * scale);
  }
  const miles = mi[mi.length - 1];
  return {
    id: "central",
    name: "Test",
    color: "#000000",
    miles,
    line: pts.map(([lat, lon]) => [lon, lat]),
    mi,
    moving: [
      [0, 0],
      [miles, miles * 45],
    ],
    stops: [],
    totalS: miles * 45,
  };
}

/** Due north from (LAT0, LON0): `segments` segments of `segMi` miles each. */
function meridian(segments: number, segMi: number, scale = 1): PlanRoute {
  const pts: [number, number][] = [];
  for (let i = 0; i <= segments; i++) pts.push([north(i * segMi), LON0]);
  return routeOf(pts, scale);
}

function near(actual: number, expected: number, tol: number, what: string): void {
  assert.ok(Math.abs(actual - expected) <= tol, `${what}: expected ${expected} ± ${tol}, got ${actual}`);
}

/** Deterministic pseudo-random numbers in [0, 1) (tests must not depend on Math.random). */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Every segment, no window and no bounding boxes: the answer project() must agree with. */
function bruteForce(ix: RouteIndex, lat: number, lon: number): { mile: number; offMi: number } {
  const cos = Math.cos((lat * Math.PI) / 180);
  let best = { d2: Infinity, mile: 0, pLat: 0, pLon: 0 };
  for (let s = 0; s + 1 < ix.n; s++) {
    const ax = (ix.lon[s] - lon) * cos;
    const ay = ix.lat[s] - lat;
    const dx = (ix.lon[s + 1] - lon) * cos - ax;
    const dy = ix.lat[s + 1] - lat - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len2)) : 0;
    const d2 = (ax + t * dx) ** 2 + (ay + t * dy) ** 2;
    if (d2 < best.d2) {
      best = {
        d2,
        mile: ix.mi[s] + t * (ix.mi[s + 1] - ix.mi[s]),
        pLat: ix.lat[s] + t * (ix.lat[s + 1] - ix.lat[s]),
        pLon: ix.lon[s] + t * (ix.lon[s + 1] - ix.lon[s]),
      };
    }
  }
  return { mile: best.mile, offMi: haversineMiles(lat, lon, best.pLat, best.pLon) };
}

test("haversineMiles: a degree of latitude is 69.09 miles; garage to hotel is about 2,450", () => {
  near(MI_PER_DEG, 69.093, 0.005, "one degree of latitude");
  assert.equal(haversineMiles(40, -100, 40, -100), 0);
  near(haversineMiles(40, -100, 41, -99), haversineMiles(41, -99, 40, -100), 1e-9, "symmetry");
  const flight = haversineMiles(40.74413, -73.98021, 33.84488, -118.39537);
  assert.ok(flight > 2400 && flight < 2500, `Red Ball Garage to the Portofino as the crow flies: ${flight}`);
});

test("project: a fix beside the middle of an 8-mile segment lands on the fractional mile", () => {
  const ix = buildRouteIndex(meridian(3, 8));
  // 0.3 miles east of the point 4 miles up the first segment: nowhere near a vertex.
  const p = project(ix, north(4), east(0.3, north(4)));
  near(p.mile, 4, 0.002, "mile");
  near(p.offMi, 0.3, 0.002, "offMi");
  assert.equal(p.seg, 0);
  near(p.t, 0.5, 0.001, "t");

  // Any fraction, on any segment.
  const q = project(ix, north(10.5), east(-0.2, north(10.5)));
  near(q.mile, 10.5, 0.002, "mile on the second segment");
  assert.equal(q.seg, 1);
  near(q.t, 2.5 / 8, 0.001, "t on the second segment");
});

test("project: the mile is interpolated in the route's own road miles", () => {
  // Road miles run 2.5% longer than the straight segments, as in the plan file's middle.
  const ix = buildRouteIndex(meridian(3, 8, 1.025));
  near(ix.miles, 24 * 1.025, 1e-6, "route length");
  near(project(ix, north(4), east(0.3, north(4))).mile, 4 * 1.025, 0.002, "mile");
  near(project(ix, north(20), LON0).mile, 20 * 1.025, 0.002, "mile on the last segment");
});

test("project: off-route distance, beside the route and beyond its ends", () => {
  const ix = buildRouteIndex(meridian(40, 0.5));
  for (const off of [0.05, 0.5, 3, 20]) {
    const p = project(ix, north(10), east(off, north(10)));
    near(p.offMi, off, off * 0.005 + 0.001, `offMi ${off} miles east`);
    near(p.mile, 10, 0.05, `mile ${off} miles east`);
  }
  // Past the last vertex: clamped to the end of the last segment.
  const beyond = project(ix, north(22), LON0);
  near(beyond.mile, 20, 1e-6, "mile beyond the end");
  near(beyond.offMi, 2, 0.002, "offMi beyond the end");
  assert.equal(beyond.seg, 39);
  assert.equal(beyond.t, 1);
  // Before the first vertex.
  const before = project(ix, north(-1.5), LON0);
  assert.equal(before.mile, 0);
  near(before.offMi, 1.5, 0.002, "offMi before the start");
});

/**
 * A hairpin: north for `legMi` miles, across, then back south. Two parallel stretches of
 * half-mile segments, `gapMi` apart where the route is `gapAtMi` miles north of its start
 * (meridians converge, so the gap is exact only at one latitude).
 */
function hairpin(legMi: number, gapMi: number, gapAtMi: number): PlanRoute {
  const lon2 = east(gapMi, north(gapAtMi));
  const pts: [number, number][] = [];
  for (let m = 0; m <= legMi; m += 0.5) pts.push([north(m), LON0]);
  for (let m = legMi; m >= 0; m -= 0.5) pts.push([north(m), lon2]);
  return routeOf(pts);
}
/** Road mile of the point on a hairpin's second stretch that is `atMi` miles north of the start. */
function stretch2Mile(route: PlanRoute, legMi: number, atMi: number): number {
  const across = route.mi[legMi * 2 + 1] - route.mi[legMi * 2];
  return legMi + across + (legMi - atMi);
}

test("project: the window keeps progress on the stretch being driven, not a nearer parallel one", () => {
  // Stretch 1 runs north for 40 miles; stretch 2 comes back south a mile to the east.
  // A fix 0.6 miles east of stretch 1 is nearer to stretch 2.
  const route = hairpin(40, 1, 10);
  const ix = buildRouteIndex(route);
  const lat = north(10);
  const lon = east(0.6, lat);

  const anywhere = project(ix, lat, lon);
  near(anywhere.mile, stretch2Mile(route, 40, 10), 0.01, "with no hint the nearer stretch wins");
  near(anywhere.offMi, 0.4, 0.005, "offMi to the nearer stretch");

  const hinted = project(ix, lat, lon, 18); // last seen around mile 9 of stretch 1
  near(hinted.mile, 10, 0.01, "with a hint progress stays on stretch 1");
  near(hinted.offMi, 0.6, 0.005, "offMi to stretch 1");

  // Driving up stretch 1 with that offset the whole way, feeding each answer back in.
  let prev = project(ix, north(2), lon, 0);
  for (let m = 2.25; m <= 14; m += 0.25) {
    const p = project(ix, north(m), lon, prev);
    near(p.mile, m, 0.01, `mile while driving stretch 1 at ${m}`);
    assert.ok(p.mile >= prev.mile, "progress never goes backwards");
    prev = p;
  }
});

test("project: up to 2 miles off, the hinted stretch is kept even though another is nearer", () => {
  // 30-mile stretches, 3 miles apart: the second is beyond the window (100 segments on)
  // but well inside the ±400 second stage.
  const route = hairpin(30, 3, 5);
  const ix = buildRouteIndex(route);
  const lat = north(5);
  const onStretch2 = stretch2Mile(route, 30, 5);

  // 1.8 miles east of stretch 1, 1.2 from stretch 2: within 2 miles, so no second look.
  const kept = project(ix, lat, east(1.8, lat), 10);
  near(kept.mile, 5, 0.01, "1.8 miles off keeps the hinted stretch");
  near(kept.offMi, 1.8, 0.005, "offMi 1.8");
  near(project(ix, lat, east(1.8, lat)).mile, onStretch2, 0.01, "without a hint the nearer stretch wins");

  // 2.2 miles east, 0.8 from stretch 2: past 2 miles, the second stage finds the nearer one.
  const moved = project(ix, lat, east(2.2, lat), 10);
  near(moved.mile, onStretch2, 0.01, "2.2 miles off moves to the nearer stretch");
  near(moved.offMi, 0.8, 0.005, "offMi 0.8");
});

test("project: widens to hint±400 beyond 2 miles off, and to the whole route beyond 5", () => {
  // Stretch 1 north for 300 miles (segments 0-599), 6 miles across, stretch 2 back south.
  const route = hairpin(300, 6, 100);
  const ix = buildRouteIndex(route);
  const lat = north(100);

  // 3.5 miles east of stretch 1 is only 2.5 from stretch 2, but stretch 2 is 800 segments
  // away: between 2 and 5 miles off, the answer stays within 400 segments of the hint.
  const nearish = project(ix, lat, east(3.5, lat), 200);
  near(nearish.mile, 100, 0.01, "3.5 miles off stays on the hinted stretch");
  near(nearish.offMi, 3.5, 0.01, "offMi 3.5");

  // 5.5 miles off the hinted stretch: the hint is dropped and the nearest stretch wins.
  const far = project(ix, lat, east(5.5, lat), 200);
  near(far.mile, stretch2Mile(route, 300, 100), 0.01, "5.5 miles off goes to the nearest stretch");
  near(far.offMi, 0.5, 0.01, "offMi 0.5");

  // A stale hint on the same stretch: 60 miles on is found by the ±400 stage, 250 miles on
  // (500 segments) by the whole-route stage.
  near(project(ix, north(160), LON0, 200).mile, 160, 1e-6, "120 segments ahead of the hint");
  near(project(ix, north(250.1), LON0, 0).mile, 250.1, 1e-6, "500 segments ahead of the hint");
  near(project(ix, north(20.3), LON0, 550).mile, 20.3, 1e-6, "far behind the hint");
});

test("project: a fix just past the end of the window is followed, not pinned to the window's edge", () => {
  // Dense line, like the garage and hotel legs: 0.05-mile segments, so 60 segments ahead is
  // only 3 miles. After a dead zone the car is 3.4 miles on: 0.35 miles past the window's
  // edge, which is under the 2-mile widening threshold, so widening alone would never fire
  // and the car would be reported 0.35 miles off the route at the window's last vertex.
  const ix = buildRouteIndex(meridian(2000, 0.05));
  const ahead = project(ix, north(13.4), LON0, 200); // hint at mile 10; window ends at mile 13.05
  near(ahead.mile, 13.4, 1e-6, "mile ahead of the window");
  near(ahead.offMi, 0, 1e-6, "offMi ahead of the window");

  // The same the other way: the window reaches only 8 segments (0.4 miles) back.
  const behind = project(ix, north(8.7), LON0, 200);
  near(behind.mile, 8.7, 1e-6, "mile behind the window");
  near(behind.offMi, 0, 1e-6, "offMi behind the window");
});

test("project: the hint may be a segment, a previous projection, or missing or nonsense", () => {
  const ix = buildRouteIndex(meridian(400, 0.25));
  const lat = north(37.3);
  const want = project(ix, lat, LON0);
  near(want.mile, 37.3, 1e-6, "no hint");
  for (const hint of [149, { seg: 149 }, want, null, undefined, NaN, Infinity, -5, 1e9, 148.7]) {
    const got = project(ix, lat, LON0, hint);
    near(got.mile, 37.3, 1e-6, `hint ${JSON.stringify(hint)}`);
    assert.equal(got.seg, want.seg);
  }
});

test("project: non-finite coordinates match nothing", () => {
  const ix = buildRouteIndex(meridian(10, 1));
  for (const [lat, lon] of [
    [NaN, LON0],
    [LAT0, Infinity],
  ]) {
    const p = project(ix, lat, lon, 3);
    assert.equal(p.offMi, Infinity);
    assert.ok(Number.isFinite(p.mile));
  }
});

/** A wandering route that always heads north, so it never crosses itself. */
function wander(points: number, seed: number, scale = 1.03): PlanRoute {
  const rnd = lcg(seed);
  const pts: [number, number][] = [[LAT0, LON0]];
  for (let i = 1; i < points; i++) {
    const [lat, lon] = pts[i - 1];
    // Segments from a few hundred feet to about 7 miles (the plan's own run to 5 at most).
    const step = rnd() < 0.3 ? 0.001 + rnd() * 0.004 : 0.01 + rnd() * 0.09;
    pts.push([lat + step, lon + (rnd() - 0.5) * step * 2]);
  }
  return routeOf(pts, scale);
}

test("pointAtMile and project agree all along a route", () => {
  const route = wander(600, 7);
  const ix = buildRouteIndex(route);
  let prev: { seg: number } | null = null;
  for (let m = 0; m <= route.miles; m += 0.37) {
    const pt = pointAtMile(ix, m);
    const free = project(ix, pt.lat, pt.lon);
    near(free.mile, m, 1e-6, `mile ${m} without a hint`);
    near(free.offMi, 0, 1e-6, `offMi at mile ${m}`);
    // The same vertex is the end of one segment and the start of the next.
    assert.ok(Math.abs(free.seg - pt.seg) <= 1, `segment at mile ${m}: ${free.seg} vs ${pt.seg}`);
    const hinted = project(ix, pt.lat, pt.lon, prev);
    near(hinted.mile, m, 1e-6, `mile ${m} with a hint`);
    prev = hinted;
  }
  const end = pointAtMile(ix, route.miles);
  assert.deepEqual([end.lon, end.lat], route.line[route.line.length - 1]);
  assert.deepEqual(pointAtMile(ix, -3), { lat: route.line[0][1], lon: route.line[0][0], seg: 0 });
  assert.deepEqual(pointAtMile(ix, route.miles + 50), { ...end });
  assert.deepEqual(pointAtMile(ix, NaN), pointAtMile(ix, 0));
});

test("project: the bounding-box search gives the same answer as checking every segment", () => {
  const route = wander(900, 11);
  const ix = buildRouteIndex(route);
  const rnd = lcg(99);
  const [lon0, lat0] = route.line[0];
  const [lon1, lat1] = route.line[route.line.length - 1];
  for (let i = 0; i < 400; i++) {
    // Fixes scattered around and well beyond the route, near and far.
    const lat = lat0 - 1 + rnd() * (lat1 - lat0 + 2);
    const lon = Math.min(lon0, lon1) - 2 + rnd() * (Math.abs(lon1 - lon0) + 4);
    const want = bruteForce(ix, lat, lon);
    const got = project(ix, lat, lon);
    near(got.mile, want.mile, 1e-9, `mile for fix ${i}`);
    near(got.offMi, want.offMi, 1e-9, `offMi for fix ${i}`);
    // A hint can only keep the answer on a nearby stretch; it can never beat the nearest
    // point (to within the flat frame's accuracy, which is what ranks the candidates).
    const hinted = project(ix, lat, lon, Math.floor(rnd() * ix.n));
    assert.ok(hinted.offMi >= want.offMi * 0.999 - 1e-9, `hinted answer for fix ${i} is nearer than the nearest point`);
    if (want.offMi > 5.1) near(hinted.mile, want.mile, 1e-9, `far fix ${i} ignores its hint`);
  }
});

test("project: repeated points and repeated miles are harmless", () => {
  const base = meridian(6, 1);
  // Vertex 3 twice (a zero-length segment), and two different points sharing a mile.
  const line: [number, number][] = [...base.line.slice(0, 4), base.line[3], ...base.line.slice(4)];
  const mi = [0, 1, 2, 3, 3, 4, 4, 6];
  const ix = buildRouteIndex({ ...base, line, mi });
  for (let m = 0; m <= 6; m += 0.25) {
    const pt = pointAtMile(ix, m);
    assert.ok(Number.isFinite(pt.lat) && Number.isFinite(pt.lon), `point at mile ${m}`);
    const p = project(ix, pt.lat, pt.lon, pt.seg);
    assert.ok(Number.isFinite(p.mile) && Number.isFinite(p.t), `projection at mile ${m}`);
    near(p.offMi, 0, 1e-6, `offMi at mile ${m}`);
  }
  const onDuplicate = project(ix, north(3), LON0);
  near(onDuplicate.mile, 3, 1e-9, "mile at the repeated vertex");
});

test("sliceByMiles: follows the route between two miles, either way round", () => {
  // Vertices every 2 miles; the road miles are set by hand so they are exactly 0, 2, … 20.
  const base = meridian(10, 2);
  const route: PlanRoute = { ...base, miles: 20, mi: base.mi.map((_, i) => i * 2) };
  const ix = buildRouteIndex(route);

  const slice = sliceByMiles(ix, 3, 9);
  assert.equal(slice.length, 5); // mile 3, the vertices at 4, 6 and 8, mile 9
  assert.equal(slice[0][0], LON0);
  near(slice[0][1], north(3), 1e-9, "starts at mile 3");
  near(slice[4][1], north(9), 1e-9, "ends at mile 9");
  assert.deepEqual(slice.slice(1, 4), [route.line[2], route.line[3], route.line[4]]);
  let length = 0;
  for (let i = 1; i < slice.length; i++) {
    length += haversineMiles(slice[i - 1][1], slice[i - 1][0], slice[i][1], slice[i][0]);
  }
  near(length, 6, 1e-6, "length of the slice");

  assert.deepEqual(sliceByMiles(ix, 9, 3), [...slice].reverse());
  // Ends that fall exactly on vertices are not repeated.
  assert.deepEqual(sliceByMiles(ix, 4, 8), [route.line[2], route.line[3], route.line[4]]);
  // Inside one segment, and a zero-length request: both ends are always there.
  assert.equal(sliceByMiles(ix, 4.5, 5.5).length, 2);
  const point = sliceByMiles(ix, 5, 5);
  assert.equal(point.length, 2);
  assert.deepEqual(point[0], point[1]);
  near(point[0][1], north(5), 1e-9, "a zero-length slice is the point itself");
  // Clamped to the route.
  assert.deepEqual(sliceByMiles(ix, -10, 500), route.line);
});

test("movingSecondsAt / mileAtMovingSeconds: monotonic, exact at the knots, inverse of each other", () => {
  // The shape of the real curve: a slow first few miles, a long steady middle, a slow end.
  const route: Pick<PlanRoute, "moving"> = {
    moving: [
      [0, 0],
      [4.33, 771],
      [168.55, 7927],
      [1452.89, 63893],
      [2798.54, 122495],
      [2817, 124361],
    ],
  };
  for (const [mile, seconds] of route.moving) {
    assert.equal(movingSecondsAt(route, mile), seconds);
    assert.equal(mileAtMovingSeconds(route, seconds), mile);
  }
  near(movingSecondsAt(route, 2.165), 385.5, 1e-9, "halfway to the first knot");
  let prev = -1;
  for (let mile = 0; mile <= 2817; mile += 1.7) {
    const s = movingSecondsAt(route, mile);
    assert.ok(s > prev, `moving seconds must rise with the miles (mile ${mile})`);
    near(mileAtMovingSeconds(route, s), mile, 1e-8, `inverse at mile ${mile}`);
    prev = s;
  }
  // Held flat outside the route; NaN is treated as the start.
  assert.equal(movingSecondsAt(route, -10), 0);
  assert.equal(movingSecondsAt(route, 5000), 124361);
  assert.equal(mileAtMovingSeconds(route, -60), 0);
  assert.equal(mileAtMovingSeconds(route, 1e9), 2817);
  assert.equal(movingSecondsAt(route, NaN), 0);
});

test("buildRouteIndex: refuses a route it could not project onto", () => {
  const route = meridian(4, 1);
  assert.throws(() => buildRouteIndex({ ...route, line: route.line.slice(0, 1), mi: [0] }), RangeError);
  assert.throws(() => buildRouteIndex({ ...route, mi: route.mi.slice(1) }), RangeError);
  const ix = buildRouteIndex(route);
  assert.equal(ix.n, 5);
  assert.equal(ix.id, "central");
  near(ix.miles, 4, 1e-9, "miles");
});

// ───────────────────────────── the real plan file ─────────────────────────────

// The plan route's first 53 and last 92 miles are drawn densely (0.06 to 0.075 mile a
// segment), so there even the second-stage window, 400 segments either way, is only some 20
// to 30 miles. After a longer gap the car has outrun it, and the windows' best point was
// accepted 2 to 5 miles off the line, miles short of the car (and the gap's fill was drawn
// from there).
const planFile = JSON.parse(readFileSync(new URL("../data/track-plan.json", import.meta.url), "utf8")) as TrackPlan;
const planRoute = planFile.routes.find((r) => r.id === planFile.planRoute) as PlanRoute;
const planIx = buildRouteIndex(planRoute);
/** Segments of the plan route between two of its road miles. */
const segmentsBetween = (a: number, b: number): number => pointAtMile(planIx, b).seg - pointAtMile(planIx, a).seg;

test("project (plan file): after a 35-mile gap on the hotel leg the car is where it is (hint at Central mile 2778.8, fix at 2813.8)", (t) => {
  // The reviewer's case. It needs the gap to outrun the second-stage window.
  const hintMi = 2778.8;
  const fixMi = 2813.8;
  if (planRoute.miles < fixMi + 0.5 || segmentsBetween(hintMi, fixMi) <= 400) {
    return t.skip(`the plan route is no longer drawn densely from mile ${hintMi} to ${fixMi} (${segmentsBetween(hintMi, fixMi)} segments): a regenerated plan without the case`);
  }
  const hint = pointAtMile(planIx, hintMi);
  const at = pointAtMile(planIx, fixMi);
  const p = project(planIx, at.lat, at.lon, hint.seg);
  // (It used to come out at mile 2808.9, 3.8 miles off the line.)
  near(p.mile, fixMi, 0.1, "mile");
  near(p.offMi, 0, 0.01, "offMi");
  // The same with the previous projection as the hint, as the engine passes it.
  near(project(planIx, at.lat, at.lon, project(planIx, hint.lat, hint.lon, hint.seg)).mile, fixMi, 0.1, "mile, hinted by a projection");
});

test("project (plan file): every forward gap of up to 40 miles on the dense legs and across the hotel junction lands on the car", (t) => {
  // The hotel leg begins where the saved route ends: the plan clock's last knot but one.
  const junction = planRoute.moving[planRoute.moving.length - 2][0];
  assert.ok(junction > planRoute.miles - 90 && junction < planRoute.miles, `the hotel junction at mile ${junction}`);
  const bands: [string, number, number, (fixMi: number) => boolean][] = [
    ["out of Manhattan", 0, 60, () => true],
    ["across the hotel junction", junction - 40, junction, (b) => b > junction],
    ["on the hotel leg", junction, planRoute.miles, () => true],
  ];
  let beyondWindows = 0;
  let checked = 0;
  for (const [what, lo, hi, wanted] of bands) {
    let worst = 0;
    let worstOff = 0;
    let worstAt = "";
    for (let a = lo; a <= hi; a += 0.5) {
      const hint = pointAtMile(planIx, a);
      for (let g = 0.5; g <= 40 && a + g <= planRoute.miles; g += 0.5) {
        const b = a + g;
        if (!wanted(b)) continue;
        const at = pointAtMile(planIx, b);
        const p = project(planIx, at.lat, at.lon, hint.seg);
        checked++;
        if (segmentsBetween(a, b) > 400) beyondWindows++;
        worstOff = Math.max(worstOff, p.offMi);
        if (Math.abs(p.mile - b) > worst) {
          worst = Math.abs(p.mile - b);
          worstAt = `hint at mile ${a}, car at ${b}: mile ${p.mile.toFixed(2)}, ${p.offMi.toFixed(2)} off`;
        }
      }
    }
    // A car on the line is never left more than RECHECK_OFF_MI (0.3) off it; and the mile is
    // within half a mile (0.39 at worst on this plan, where a hinted answer just inside
    // 0.3 mile off stands). Before: up to 6.2 miles short and 5 miles off.
    assert.ok(worstOff <= 0.301, `${what}: a fix on the line was taken to be ${worstOff.toFixed(2)} miles off it`);
    assert.ok(worst <= 0.6, `${what}: ${worst.toFixed(2)} miles out (${worstAt})`);
  }
  if (beyondWindows === 0) return t.skip("no gap on this plan's lines outruns the search windows");
  assert.ok(checked > 10_000, `${checked} gaps`);
  t.diagnostic(`${checked} forward gaps, ${beyondWindows} of them beyond the second-stage window`);
});
