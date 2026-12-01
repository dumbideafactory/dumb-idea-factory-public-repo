import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLiveEngine, ENGINE_TUNING, type EngineFeed, type NumbersEngine } from "./liveEngine.js";
import { createPlayer, simulateDrive, type SimDrive } from "./liveEngineSim.js";
import { buildRouteIndex, haversineMiles, pointAtMile, project } from "./liveGeo.js";
import { loadTrackPlan, planFromEnv, validateTrackPlan } from "./livePlan.js";
import type { Feed, LiveOverrides, PlanRoute, TrackPlan } from "./liveTypes.js";

// The engine on the plan it really runs on: data/track-plan.json, as committed. The plan's
// miles and times come with that file (see livePlan.test.ts), and another file can replace
// it, so nothing here is a number out of one plan. Everything is read off the file, and has
// to hold for any plan file for Central: driver changes made at the pump or quick ones
// between the fuel stops, however many stops, of a few minutes or of fifteen, and a plan
// total up to 90 s either side of the plan route's own. If one of these tests fails after
// the file is replaced, the engine and the new plan do not fit together: it is not a number
// to update.
//
// The engine's rules are tested one by one, on a frozen plan, in liveEngine.test.ts; the file
// on its own in livePlan.test.ts. Nothing depends on today's date.
//
// The same two drives run on plans that settings make of the file (TRACK_PLAN_HOURS,
// TRACK_STOPS, TRACK_PLAN_ROUTE, TRACK_DEPART: livePlan.ts), at the edges of what the limits
// take: their assertions are what decides that those limits are right.

const FILE = new URL("../data/track-plan.json", import.meta.url);
const raw: unknown = JSON.parse(readFileSync(FILE, "utf8"));
const problems = validateTrackPlan(raw);
if (problems.length > 0) throw new Error(`server/data/track-plan.json: ${problems.join("; ")}`);
const FILE_PLAN = raw as TrackPlan;

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const KM_PER_MI = 1.609344;

/** A car exactly on plan must read within this of it, seconds. */
const ON_PLAN_MAX_S = 180;
/**
 * But for a planned stop too short for the engine to count (see stopsTaken), which it reads
 * behind by for a while. Only one shorter than this may be: a number of this test's own, not
 * the engine's, so that a whole fuel stop that goes uncounted fails.
 */
const TOO_SHORT_S = 240;
/**
 * And within this of the exact figure. The feed lags the car by one fix (5 s), one upload
 * (10 s) and its trip (0.4 s): as the car moves off, a stop still looks to be going on.
 */
const EXACT_S = 20;
/** This long after something happened, the fix that shows it is in (see EXACT_S). */
const SEEN_MS = 30 * SEC;

const OVERRIDES: LiveOverrides = {
  hidden: false,
  liveFrom: null,
  liveUntil: null,
  start: null,
  finish: null,
  noAutoFinishBefore: null,
  driver: null,
  showSpeed: true,
  delayS: 0,
  etaMode: "plan",
  note: null,
};

// ───────────────────────── planned stops, as the engine can know them ─────────────────────────

/** A planned stop as taken: the car stands from t0 to t1, and the engine uses the stop up between usedFrom and usedBy. */
interface Taken {
  mi: number;
  t0: number;
  t1: number;
  usedFrom: number;
  usedBy: number;
}

/**
 * The planned stops of a drive that takes each where, and for as long as, it is planned. The
 * engine uses one up as the car leaves it. Two kinds it cannot place by then: one shorter than
 * STOP_USE_MIN_MS (4 minutes, the length of a quick driver change: anything shorter is a halt
 * to the engine), and one made before it took the car to be on this route (`since`).
 * Those it drops STOP_MATCH_MI further on, and until then their time is still in its estimate.
 */
function stopsTaken(sim: SimDrive, since = -Infinity): Taken[] {
  return sim.stops.map(({ mi, t0, t1 }) => {
    const dropT = Math.max(since, sim.timeAtMile(mi + ENGINE_TUNING.STOP_MATCH_MI));
    const counts = t1 > since && t1 - t0 >= ENGINE_TUNING.STOP_USE_MIN_MS;
    // The engine times the standing from the fixes around it: seconds more than the stop itself.
    const mayCount = t1 > since && t1 - t0 > ENGINE_TUNING.STOP_USE_MIN_MS - MIN;
    return { mi, t0, t1, usedFrom: mayCount ? t1 : dropT, usedBy: counts ? t1 : dropT };
  });
}

/** Something that moves the reading happened too recently for the fix that shows it to be in. */
const justNow = (now: number, t: number): boolean => now >= t && now <= t + SEEN_MS;

/**
 * The clock and the planned stops of a car that keeps to its route's plan, stops and all.
 * `onClockS` is what it reads by: the plan's total less that route's own.
 */
function assertOnClock(f: EngineFeed, now: number, stops: Taken[], onClockS: number, where: string): void {
  const aheadS = (f.time as NonNullable<Feed["time"]>).aheadS;
  const stoodS = (end: "usedFrom" | "usedBy"): number => stops.reduce((sum, s) => sum + (now >= s.t1 && now < s[end] ? (s.t1 - s.t0) / SEC : 0), 0);
  const used = (end: "usedFrom" | "usedBy"): number => stops.filter((s) => s[end] < now).length;
  if (!stops.some((s) => s.usedBy > s.t1 && (justNow(now, s.t1) || justNow(now, s.usedBy)))) {
    const least = onClockS - stoodS("usedBy");
    const most = onClockS - stoodS("usedFrom");
    assert.ok(aheadS >= least - EXACT_S && aheadS <= most + EXACT_S, `${where}: ahead/behind ${aheadS} s, expected ${least === most ? least : `${least} to ${most}`} ± ${EXACT_S}`);
  }
  if (!stops.some((s) => justNow(now, s.usedFrom) || justNow(now, s.usedBy))) {
    const done = f.stopsDone ?? NaN;
    assert.ok(done >= used("usedBy") && done <= used("usedFrom"), `${where}: ${done} planned stops used, expected ${used("usedBy")}`);
  }
  const at = stops.find((s) => now >= s.t0 && now <= s.t1 + SEEN_MS);
  if (!at) assert.equal(f.state, "live", `${where}: under way`);
  else if (now >= at.t0 + ENGINE_TUNING.STOPPED_AFTER_MS + 5 * SEC && now < at.t1) assert.equal(f.state, "stopped", `${where}: standing`);
}

function within(actual: number, expected: number, tol: number, what: string): void {
  assert.ok(Math.abs(actual - expected) <= tol, `${what}: expected ${expected} ± ${tol}, got ${actual}`);
}

/** Every number anywhere in a value is finite (JSON would turn NaN and Infinity into null silently). */
function assertFinite(value: unknown, where: string): void {
  if (typeof value === "number") assert.ok(Number.isFinite(value), `${where} is ${value}`);
  else if (Array.isArray(value)) value.forEach((v, i) => assertFinite(v, `${where}[${i}]`));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) assertFinite(v, `${where}.${k}`);
}

/** Whole minutes ahead (+) or behind (-) as the page words aheadS: a half minute goes away from zero. Never -0. */
function pageMinutes(aheadS: number): number {
  return Math.sign(aheadS) * Math.round(Math.abs(aheadS) / 60) || 0;
}

/** The last moment the car is certainly not at the hotel yet: the first fix within 200 m of it finishes the run. */
const stillOut = (sim: SimDrive): number => sim.timeAtMile(sim.route.miles - 0.3);

// ───────────────────────── the drives, on one plan ─────────────────────────

/** The two drives on a plan: exactly to plan on its own route, and down each other route's line. */
function drivesOn(plan: TrackPlan): void {
  const planRoute = plan.routes.find((r) => r.id === plan.planRoute) as PlanRoute;
  const T0 = plan.depart;

  interface Car {
    engine: NumbersEngine;
    /** The public feed at a time, with what had been uploaded by then. Times ascend. */
    read(now: number): EngineFeed;
  }

  /** An engine on the plan, with the car's phone approved. */
  function follow(sim: SimDrive, etaMode: LiveOverrides["etaMode"] = "plan"): Car {
    const engine = createLiveEngine(plan);
    engine.onConfig({ approved: [sim.dev], primary: sim.dev, sharingOff: [], overrides: { ...OVERRIDES, etaMode } });
    const player = createPlayer(engine, sim.batches);
    return {
      engine,
      read(now) {
        player.to(now);
        return engine.feed(now, { preview: false });
      },
    };
  }

  /** What every feed with a run in it keeps to, wherever the car is. Returns its times. */
  function assertSound(f: EngineFeed, where: string): NonNullable<Feed["time"]> {
    assertFinite(f, where);
    assert.equal(f.start, T0, `${where}: the start is the Start press`);
    assert.ok(f.pos && f.route && f.mi && f.time, `${where}: no position, route, miles or times (${f.state})`);
    assert.equal(f.route.offRoute, false, `${where}: "off route"`);
    within(f.mi.done + f.mi.left, f.route.totalMi, 0.11, `${where}: miles done and left`);
    assert.equal(f.time.elapsedPct + f.time.toGoPct, 100, `${where}: percentages`);
    assert.ok(f.time.elapsedS >= 0 && f.time.toGoS >= 0, `${where}: ${f.time.elapsedS} s gone, ${f.time.toGoS} s to go`);
    within(f.time.elapsedS, ((f.finish ?? f.now) - T0) / SEC, 1, `${where}: seconds since the start`);
    if (f.state !== "finished") within(f.time.toGoS, Math.max(0, f.time.eta - f.now) / SEC, 1, `${where}: seconds to the projected finish`);
    if (f.state !== "finished") {
      // The projected finish is a whole number of minutes before the plan's own (the page's
      // "plan 2:12 PM"), and in plan mode those are the minutes the page says the car is ahead.
      const k = (T0 + plan.totalS * SEC - f.time.eta) / MIN;
      assert.ok(Number.isInteger(k), `${where}: the projected finish is ${k} minutes from the plan's`);
      if (f.time.mode === "plan") assert.equal(k, pageMinutes(f.time.aheadS), `${where}: finish ${k} min before the plan's, ahead/behind ${f.time.aheadS} s`);
    }
    return f.time;
  }

  // ───────────────────────── the hotel ─────────────────────────

  /** The run is over within a minute of the car pulling up at the hotel. */
  function assertFinish(car: Car, sim: SimDrive, stops: Taken[], onClockS: number): void {
    const [lon, lat] = sim.route.line[sim.route.line.length - 1];
    const doorKm = haversineMiles(lat, lon, plan.finish.lat, plan.finish.lon) * KM_PER_MI;
    // At the door the run finishes on the way in. A plan file's line may end 0.2 mile (320 m)
    // from the hotel: from there it takes five minutes standing, and finishes as of pulling up.
    const f = car.read(sim.arriveT + (doorKm <= ENGINE_TUNING.FINISH_NEAR_KM ? 1 : 6) * MIN);
    assert.equal(f.state, "finished", "at the hotel");
    const time = assertSound(f, "at the hotel");
    const finish = f.finish as number;
    // (Or what the plan takes over the last 0.3 mile, should that be more than a minute.)
    within(finish, sim.arriveT, Math.max(MIN, sim.arriveT - stillOut(sim)), "the finish is the arrival");
    within(time.aheadS, onClockS + (sim.arriveT - finish) / SEC, 1, "ahead/behind at the finish");
    assert.deepEqual(f.mi, { done: sim.route.miles, left: 0 });
    assert.deepEqual([f.route?.id, f.next, time.toGoS, time.elapsedPct], [sim.route.id, null, 0, 100]);
    const used = (end: "usedFrom" | "usedBy"): number => stops.filter((s) => s[end] < finish).length;
    assert.ok((f.stopsDone ?? NaN) >= used("usedBy") && (f.stopsDone ?? NaN) <= used("usedFrom"), `${f.stopsDone} of ${stops.length} planned stops used by the end`);
    assertFinite(car.engine.path(0, sim.arriveT + 6 * MIN, { preview: false }), "the path");
    const d = car.engine.diag();
    assert.deepEqual([d.start, d.startKind, d.finish, d.error], [T0, "latched", finish, null]);
  }

  test("a car driven exactly to plan reads on plan from the garage to the hotel, through every planned stop", (t) => {
    const sim = simulateDrive({ plan });
    const stops = stopsTaken(sim);
    assert.equal(stops.length, planRoute.stops.length, "every planned stop is taken");
    const onClockS = plan.totalS - planRoute.totalS;
    /** Stops too short for the engine to count as they end. None in a plan whose quickest change takes 4 minutes. */
    const short = stops.filter((s) => s.usedBy > s.t1);
    for (const s of short) {
      assert.ok(s.t1 - s.t0 < TOO_SHORT_S * SEC, `the planned stop at mile ${s.mi} is ${(s.t1 - s.t0) / SEC} s, and the engine would not count it`);
      t.diagnostic(`the planned stop at mile ${s.mi} is ${(s.t1 - s.t0) / SEC} s, too short to count: a car on plan reads that much behind for ${ENGINE_TUNING.STOP_MATCH_MI} miles after it`);
    }
    const onPlanMaxS = ON_PLAN_MAX_S + (short.length > 0 ? TOO_SHORT_S : 0);

    const moments = new Map<number, string>();
    const look = (at: number, label: string): void => {
      if (at < stillOut(sim)) moments.set(Math.round(at), label);
    };
    for (let at = T0 + MIN; at < sim.arriveT; at += 2 * MIN) look(at, `+${((at - T0) / HOUR).toFixed(2)} h`);
    for (const [mi] of planRoute.moving.slice(1, -1)) look(sim.timeAtMile(mi), `the knot at mile ${mi}`);
    stops.forEach((s, i) => {
      const what = `stop ${i + 1} at mile ${s.mi} (${planRoute.stops[i].name})`;
      look(s.t0 - MIN, `a minute before ${what}`);
      look(s.t0 + 15 * SEC, `pulling up at ${what}`);
      look((s.t0 + s.t1) / 2, `half way through ${what}`);
      look(s.t1 - 5 * SEC, `about to leave ${what}`);
      look(s.t1 + 2 * SEC, `moving off from ${what}`);
      look(s.t1 + SEEN_MS + SEC, `away from ${what}`);
      look(s.t1 + 5 * MIN, `five minutes past ${what}`);
    });
    for (const min of [30, 15, 5, 2, 1]) look(sim.arriveT - min * MIN, `${min} min short of the hotel`);

    const car = follow(sim);
    const paced = follow(sim, "paced");
    const pre = car.read(T0 - 10 * MIN);
    assert.deepEqual([pre.state, pre.start, pre.mi, pre.time, pre.next], ["pre", null, null, null, null]);
    assert.deepEqual(pre.plan, { depart: plan.depart, totalS: plan.totalS, route: plan.planRoute, rev: plan.rev });
    let miles = 0;
    const named: number[] = [];
    for (const now of [...moments.keys()].sort((a, b) => a - b)) {
      const where = moments.get(now) as string;
      const f = car.read(now);
      const time = assertSound(f, where);
      assert.deepEqual([f.route?.id, f.route?.totalMi], [planRoute.id, planRoute.miles], where);
      assert.ok(f.mi && f.mi.done >= miles, `${where}: miles went from ${miles} to ${f.mi?.done}`);
      miles = f.mi.done;
      assert.ok(f.near, `${where}: no place to be near`);
      assertOnClock(f, now, stops, onClockS, where);
      assert.ok(Math.abs(time.aheadS) <= onPlanMaxS, `${where}: ahead/behind ${time.aheadS} s is not within ${onPlanMaxS / 60} minutes of plan`);

      // The next planned stop is the first one further on (standing at one, it may be either).
      if (!stops.some((s) => now >= s.t0 - SEEN_MS && now <= s.t1 + SEEN_MS)) {
        const next = planRoute.stops.find((s) => s.mi > sim.mileAt(now));
        assert.deepEqual(f.next && [f.next.name, f.next.mi], next ? [next.name, next.mi] : null, `${where}: next planned stop`);
        if (f.next) within(f.next.inMi, f.next.mi - f.mi.done, 0.11, `${where}: miles to the next planned stop`);
        if (f.next && f.next.mi !== named[named.length - 1]) named.push(f.next.mi);
      }

      // The paced estimate of a car on plan is the plan's, give or take a minute's rounding.
      const p = assertSound(paced.read(now), `${where}, paced`);
      assert.equal(p.mode, "paced");
      within((p.eta - time.eta) / MIN, 0, 1, `${where}: minutes from the paced finish to plan mode's`);
    }
    // Each was named in its turn (but for one only a few minutes' drive beyond the one before).
    const wanted = stops.filter((s, i) => i === 0 || s.t0 - stops[i - 1].t1 > 3 * MIN).map((s) => s.mi);
    assert.deepEqual(named.filter((mi) => wanted.includes(mi)), wanted, "each planned stop was the next one in its turn");
    assertFinish(car, sim, stops, onClockS);
  });

  /**
   * Where another route's line leaves the plan route's as the engine sees it, in its own miles:
   * the first point further than SWITCH_OFF_MI away, and the first from which it stays that far
   * away for five miles (minutes: a switch takes SWITCH_HOLD_MS of it).
   */
  function partsAt(other: PlanRoute, from: PlanRoute = planRoute): { first: number; good: number } {
    const ix = buildRouteIndex(other);
    const onto = buildRouteIndex(from);
    let first = NaN;
    let since = NaN;
    for (let mi = 0; mi <= other.miles; mi += 0.25) {
      const p = pointAtMile(ix, mi);
      if (project(onto, p.lat, p.lon, null).offMi <= ENGINE_TUNING.SWITCH_OFF_MI) {
        since = NaN;
        continue;
      }
      if (Number.isNaN(first)) first = mi;
      if (Number.isNaN(since)) since = mi;
      if (mi - since >= 5) return { first, good: since };
    }
    throw new Error(`${other.id} never leaves the ${from.id} route`);
  }

  /**
   * Another route runs along `other`'s road for 20 miles from `fromMi`, as the engine sees it:
   * then a car on `other` cannot be told from one on it until the two part.
   */
  function runsAlong(route: PlanRoute, other: PlanRoute, fromMi: number): boolean {
    const ix = buildRouteIndex(other);
    const onto = buildRouteIndex(route);
    for (let mi = fromMi; mi <= Math.min(other.miles, fromMi + 20); mi += 1) {
      const p = pointAtMile(ix, mi);
      if (project(onto, p.lat, p.lon, null).offMi > ENGINE_TUNING.SWITCH_OFF_MI) return false;
    }
    return true;
  }

  for (const other of plan.routes.filter((r) => r.id !== plan.planRoute)) {
    test(`a car driven down the ${other.name} line at that route's own pace: the tracker switches to it once, and keeps its clock to the hotel`, () => {
      const sim = simulateDrive({ plan, route: other.id });
      const car = follow(sim);
      const seen: { now: number; f: EngineFeed }[] = [];
      for (let now = T0 + MIN; now < stillOut(sim); now += MIN) seen.push({ now, f: car.read(now) });

      // One switch, as the lines part (a minute of it to be sure, up to a minute till it is seen).
      // But where a third route runs along this one's road beyond the plan route (central and
      // southern share theirs to Harrisburg, so with northern planned), the car is on that one
      // until the two part: then the tracker goes through it, once, and never back.
      const ids = seen.map(({ f }) => f.route?.id).filter((id, i, a) => i === 0 || id !== a[i - 1]);
      const between = ids.slice(1, -1);
      if (between.length === 0) assert.deepEqual(ids, [planRoute.id, other.id], "exactly one switch");
      else {
        assert.deepEqual([ids[0], ids[ids.length - 1], new Set(ids).size], [planRoute.id, other.id, ids.length], `one way through: ${ids.join(", ")}`);
        const leaves = partsAt(other).first;
        for (const id of between) {
          const route = plan.routes.find((r) => r.id === id) as PlanRoute;
          assert.ok(runsAlong(route, other, leaves), `${id} runs along ${other.id} where it leaves ${planRoute.id}, at mile ${leaves}`);
        }
      }
      const switchT = (seen.find(({ f }) => f.route?.id === other.id) as { now: number }).now;
      const left = plan.routes.find((r) => r.id === ids[ids.length - 2]) as PlanRoute;
      const part = partsAt(other, left);
      const at = sim.mileAt(switchT);
      assert.ok(at >= part.first && at <= part.good + 8, `switched at mile ${at.toFixed(1)}; the lines part at ${part.first}, for good at ${part.good}`);

      const stops = stopsTaken(sim, switchT);
      const onClockS = plan.totalS - other.totalS;
      let last: EngineFeed | null = null;
      for (const { now, f } of seen) {
        const where = `+${((now - T0) / HOUR).toFixed(2)} h, ${f.route?.id}`;
        const time = assertSound(f, where);
        if (last && last.route?.id === f.route?.id) assert.ok((f.mi?.done ?? NaN) >= (last.mi?.done ?? NaN), `${where}: miles went from ${last.mi?.done} to ${f.mi?.done}`);
        last = f;
        if (now < switchT) {
          // Still read against the plan route's clock, stops and places: not what this car is
          // driving, but nothing wild either. (On a route that shares the road, by that one's.)
          assert.ok(Math.abs(time.aheadS) <= 3600, `${where}: ahead/behind ${time.aheadS} s`);
          if (f.route?.id === planRoute.id) assert.ok(f.near, where);
          else assert.deepEqual([f.next, f.near], [null, null], `${where}: the plan route's stops and places say nothing here`);
        } else {
          assert.equal(f.route?.totalMi, other.miles, where);
          assert.deepEqual([f.next, f.near], [null, null], `${where}: the plan route's stops and places say nothing here`);
          assert.ok(!f.route?.dim.includes(other.id), `${where}: the route being driven is not dimmed`);
          assertOnClock(f, now, stops, onClockS, where);
        }
      }
      assertFinish(car, sim, stops, onClockS);
    });
  }
}

// ───────────────────────── the plan file, and plans from settings ─────────────────────────

test("the plan file is valid, and it is the plan the server loads", () => {
  assert.deepEqual(problems, []);
  assert.deepEqual(loadTrackPlan(), FILE_PLAN);
  assert.equal(FILE_PLAN.routes.find((r) => r.id === FILE_PLAN.planRoute), FILE_PLAN.routes[0]);
});

drivesOn(FILE_PLAN);

/** The plan these settings make of the plan that ships. */
function fromSettings(env: NodeJS.ProcessEnv): TrackPlan {
  const p = planFromEnv(env);
  if (!p.ok) throw new Error(p.problems.join("; "));
  assert.deepEqual(validateTrackPlan(p.plan), []);
  return p.plan;
}

/** The fastest plan time the limits take for the plan route with its stops, from what the limits say of a plan time far too short. */
function fastest(env: NodeJS.ProcessEnv): string {
  const p = planFromEnv({ ...env, TRACK_PLAN_HOURS: "1" });
  const m = !p.ok && / a plan time from (\d+:\d\d) to /.exec(p.problems.join(" "));
  if (!m) throw new Error(`no range in ${JSON.stringify(p)}`);
  return m[1];
}

const SETTINGS: [string, NodeJS.ProcessEnv][] = [
  ["central in 30 hours, three stops, one of 30 minutes", { TRACK_DEPART: "2027-03-01T01:30:00-05:00", TRACK_PLAN_HOURS: "30:00", TRACK_STOPS: "466:12, 942:30, 1418:12" }],
  ["northern in 40 hours, two stops, leaving in July", { TRACK_DEPART: "2027-07-03T01:30:00-04:00", TRACK_PLAN_ROUTE: "northern", TRACK_PLAN_HOURS: "40", TRACK_STOPS: "466:12, 942:12" }],
  ["central at the fastest plan time the limits take", { TRACK_DEPART: "2027-05-01T01:30:00-04:00", TRACK_PLAN_HOURS: fastest({}) }],
  ["central at 60 hours, the longest plan time", { TRACK_DEPART: "2027-01-15T01:30:00-05:00", TRACK_PLAN_HOURS: "60" }],
];

for (const [name, env] of SETTINGS) describe(`a plan from settings: ${name}`, () => drivesOn(fromSettings(env)));
