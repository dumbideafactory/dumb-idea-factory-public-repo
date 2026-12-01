import { test } from "node:test";
import assert from "node:assert/strict";
import { createLiveEngine, ENGINE_INTERNALS, ENGINE_TUNING, type EngineFeed, type LiveEngineDiag, type NumbersEngine } from "./liveEngine.js";
import {
  createPlayer,
  delayBatches,
  duplicateBatches,
  lcg,
  mergeBatches,
  shuffleBatches,
  simulateDrive,
  standingPhone,
  type Player,
  type SimDrive,
  type SimOptions,
  type StandingOptions,
} from "./liveEngineSim.js";
import { buildRouteIndex, haversineMiles, pointAtMile, project, sliceByMiles } from "./liveGeo.js";
import { localAt } from "./liveLocal.js";
import { loadTrackPlan } from "./livePlan.js";
import type { Feed, FeedLeg, IngestEvent, LiveEngine, LiveOverrides, PathChunk, PlanRoute, StoredBatch, TrackPlan, WirePoint } from "./liveTypes.js";

// Every drive here runs on a FROZEN plan, testing/track-plan.fixture.json: a copy of a plan
// file, with the miles and times that came with it and its lines drawn from OpenStreetMap by
// scripts/route-geometry.mjs (which keeps every mile and time). These tests are about the
// engine's logic, and the file the server runs on (data/track-plan.json) can be replaced by
// another plan, so none of them may hang on what one plan says. (A plan with a first stop of
// 4 minutes instead of 12, or with totals 90 s apart instead of 6, could break many of them
// with nothing wrong in the engine.) Leave the fixture as it is when the plan file changes:
// that the engine fits the plan in use is livePlanDrive.test.ts, the file itself
// livePlan.test.ts.
//
// Times are taken from the plan (never from today's date) and every mile that matters is read
// off it.

const FROZEN_PLAN = new URL("./testing/track-plan.fixture.json", import.meta.url);
const loaded = loadTrackPlan({ file: FROZEN_PLAN });
if (!loaded) throw new Error("server/src/testing/track-plan.fixture.json is missing or invalid");
// Neither the plan in use nor a fixture somebody refreshed (see above).
if (loaded.rev !== "2026-11-30T16:52:16.149Z") throw new Error(`the engine tests run on the frozen fixture, not on a plan of rev ${loaded.rev}`);
const plan: TrackPlan = loaded;

// The engine is what liveHttp.ts expects behind the LiveEngine interface (checked by the compiler).
const asContract: LiveEngine = createLiveEngine(null);
void asContract;

const T0 = plan.depart;
const PLAN_END = T0 + plan.totalS * 1000;
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const KM_PER_MI = 1.609344;

const central = plan.routes.find((r) => r.id === plan.planRoute)!;
const centralIx = buildRouteIndex(central);
/** The first planned stop on the plan route. */
const STOP1 = central.stops[0];
const STOP2 = central.stops[1];
/** Planned moving seconds for the whole plan route. */
const CENTRAL_MOVING_S = central.moving[central.moving.length - 1][1];
/**
 * What a car exactly on the plan route's clock reads, seconds ahead of plan: the plan's total
 * is the plan file's own figure, and the plan route's (moving time and stops) is up to 90 s
 * either side of it, which is what livePlan.test.ts accepts. In this plan, 6 s.
 */
const ON_PLAN_S = plan.totalS - central.totalS;

const PRIMARY = "sim-primary-device-01";
const SPARE = "sim-spare-device-0002";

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

type Config = Parameters<NumbersEngine["onConfig"]>[0];

function config(devs: string[], o: Partial<LiveOverrides> = {}, extra: { primary?: string | null; sharingOff?: string[] } = {}): Config {
  return {
    approved: devs,
    primary: extra.primary === undefined ? (devs[0] ?? null) : extra.primary,
    sharingOff: extra.sharingOff ?? [],
    overrides: { ...OVERRIDES, ...o },
  };
}

interface Rig {
  engine: NumbersEngine;
  player: Player;
}

/** An engine with its devices approved, and a player holding the batches it will receive. */
function rig(batches: StoredBatch[], devs: string[] = [PRIMARY], o: Partial<LiveOverrides> = {}): Rig {
  const engine = createLiveEngine(plan);
  engine.onConfig(config(devs, o));
  return { engine, player: createPlayer(engine, batches) };
}

/** Deliver what has arrived by `now`, then read the public feed. */
function pub(r: Rig, now: number): EngineFeed {
  r.player.to(now);
  return r.engine.feed(now, { preview: false });
}

function preview(r: Rig, now: number): EngineFeed {
  r.player.to(now);
  return r.engine.feed(now, { preview: true });
}

function drive(o: Partial<SimOptions> = {}): SimDrive {
  return simulateDrive({ plan, ...o });
}

let onPlanDrive: SimDrive | null = null;
/** The whole plan route, driven exactly to plan (built once, shared). */
function onPlan(): SimDrive {
  return (onPlanDrive ??= drive());
}

function time(f: Feed): NonNullable<Feed["time"]> {
  assert.ok(f.time, `feed has no times (state ${f.state})`);
  return f.time;
}

function within(actual: number, expected: number, tol: number, what: string): void {
  assert.ok(Math.abs(actual - expected) <= tol, `${what}: expected ${expected} ± ${tol}, got ${actual}`);
}

/**
 * Whole minutes ahead (+) or behind (-) as the page words aheadS ("N min ahead of plan",
 * track.js minsRounded): to the nearest minute, a half minute away from zero. That is
 * Math.round(aheadS / 60) for every aheadS but an exact half minute behind plan.
 */
function pageMinutes(aheadS: number): number {
  const m = aheadS < 0 ? -Math.round(-aheadS / 60) : Math.round(aheadS / 60);
  return m === 0 ? 0 : m; // never -0
}

/** The plan's own finish for a feed with a start: the page's "plan" time (track.js: start + plan.totalS). */
function planFinishOf(f: Feed): number {
  return (f.start as number) + f.plan.totalS * 1000;
}

/**
 * The published finish tells one story with ahead/behind: for a run not yet finished it
 * is a whole number of minutes, k, before the plan's own finish, and in plan mode k is
 * what the page says the car is ahead by. Returns k.
 */
function assertOneStory(f: Feed, where: string): number {
  const t = time(f);
  const k = (planFinishOf(f) - t.eta) / MIN;
  assert.ok(Number.isInteger(k), `${where}: the published finish is ${k} minutes from the plan's`);
  if (t.mode === "plan") assert.equal(k, pageMinutes(t.aheadS), `${where}: finish ${k} min before the plan's, aheadS ${t.aheadS} s`);
  return k;
}

/** Every number anywhere in a value is finite (JSON would turn NaN and Infinity into null silently). */
function assertFinite(value: unknown, where: string): void {
  if (typeof value === "number") {
    assert.ok(Number.isFinite(value), `${where} is ${value}`);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => assertFinite(v, `${where}[${i}]`));
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) assertFinite(v, `${where}.${k}`);
  }
}

/** A feed without the path epoch (two engines that reached the same data by different roads). */
function sansEpoch(f: Feed): Feed {
  return { ...f, path: { ...f.path, epoch: 0 } };
}

function kmFrom(p: { lat: number; lon: number }, q: { lat: number; lon: number }): number {
  return haversineMiles(p.lat, p.lon, q.lat, q.lon) * KM_PER_MI;
}

/**
 * True when the feed's position is one of this phone's own fixes. (Two phones in one car
 * are simulated metres apart, so the place tells them apart where the time does not.)
 */
function positionFrom(f: Feed, sim: SimDrive): boolean {
  const pos = f.pos;
  if (!pos) return false;
  return sim.fixes.some((p) => p[0] === pos.t && Math.abs(p[1] - pos.lat) < 2e-5 && Math.abs(p[2] - pos.lon) < 2e-5);
}

/** The stretches a feed with miles must carry. */
function legsOf(f: Feed): FeedLeg[] {
  assert.ok(Array.isArray(f.legs), `the feed has no legs (state ${f.state})`);
  return f.legs;
}

/**
 * The rules every feed keeps for the parts that say who drove, what time it is at the car
 * and how long the car has stood or been silent. `limit` is the moment the feed is "as
 * of" (now - delay on the public page): nothing in those parts may be newer, and the feed
 * says that moment itself (asOf) whenever it has a run in it.
 */
function assertExtrasSound(f: EngineFeed, limit: number, where: string): void {
  if (f.start !== null || f.asOf !== undefined) assert.equal(f.asOf, limit, `${where}: asOf`);
  if (f.asOf !== undefined) {
    // No moment of the drive anywhere in the feed is later than the moment it is as of.
    const moments: [string, number | null | undefined][] = [
      ["start", f.start],
      ["finish", f.finish],
      ["pos.t", f.pos?.t],
      ["heard", f.heard],
      ["stateSince", f.stateSince],
      ["driver.since", f.driver?.since],
      ...(f.legs ?? []).map((l, i): [string, number] => [`legs[${i}].since`, l.since]),
    ];
    for (const [what, t] of moments) if (typeof t === "number") assert.ok(t <= f.asOf, `${where}: ${what} ${t} is after asOf ${f.asOf}`);
  }
  if (f.mi) {
    const legs = legsOf(f);
    assert.ok(legs.length >= 1 && legs.length <= ENGINE_TUNING.LEGS_MAX, `${where}: ${legs.length} legs`);
    assert.equal(legs[0].fromMi, 0, `${where}: the first stretch starts at mile 0`);
    assert.equal(legs[0].since, f.start, `${where}: and at the start`);
    legs.forEach((leg, i) => {
      const at = `${where}: leg ${i} of ${legs.length} (${JSON.stringify(leg)})`;
      assert.ok(typeof leg.name === "string" && leg.name !== "", at);
      assert.ok(leg.toMi >= leg.fromMi, `${at} runs backwards`);
      assert.ok(Number.isFinite(leg.since) && leg.since >= (f.start as number) && leg.since <= limit, `${at}: since`);
      // One decimal, as published.
      assert.equal(Math.round(leg.fromMi * 10) / 10, leg.fromMi, at);
      assert.equal(Math.round(leg.toMi * 10) / 10, leg.toMi, at);
      if (i > 0) {
        assert.equal(leg.fromMi, legs[i - 1].toMi, `${at} does not begin where the one before ended`);
        assert.ok(leg.since >= legs[i - 1].since, `${at} began before the one before`);
        assert.notEqual(leg.name, legs[i - 1].name, `${at}: neighbours with one name`);
      }
      if (i < legs.length - 1) assert.ok(Math.round((leg.toMi - leg.fromMi) * 10) >= 5, `${at} is shorter than half a mile and not the last`);
    });
    const last = legs[legs.length - 1];
    assert.equal(last.toMi, f.mi.done, `${where}: the last stretch ends at the car`);
    // Who is driving is whoever has the last stretch.
    if (f.driver) assert.deepEqual(f.driver, { name: last.name, since: last.since }, `${where}: driver`);
    else assert.deepEqual(legs.map((l) => l.name), ["Driver"], `${where}: nobody named, one stretch by the unknown driver`);
  } else {
    assert.ok(!("legs" in f), `${where}: legs without miles (state ${f.state})`);
    assert.equal(f.driver, null, `${where}: a driver without a run`);
  }
  assert.equal("local" in f, f.pos !== null, `${where}: local goes with pos (state ${f.state})`);
  if (f.pos) {
    assert.deepEqual(f.local, localAt(f.pos.lat, f.pos.lon, limit), `${where}: local`);
    assert.ok(f.local && Number.isFinite(f.local.offsetMin) && ["ET", "CT", "MT", "PT"].includes(f.local.abbr), `${where}: ${JSON.stringify(f.local)}`);
  }
  if (f.state === "stopped" || f.state === "lost") {
    assert.ok(typeof f.stateSince === "number" && f.stateSince >= (f.start as number) && f.stateSince <= limit, `${where}: ${f.state} since ${f.stateSince}`);
  } else {
    assert.equal(f.stateSince, null, `${where}: stateSince ${f.stateSince} while ${f.state}`);
  }
}

/** A hand-made message carrying trip events only. */
function eventBatch(dev: string, rx: number, ev: IngestEvent[]): StoredBatch {
  return {
    rx,
    dev,
    sentAt: rx,
    share: true,
    run: { id: ev[0]?.t ?? rx, active: true },
    driver: null,
    ev,
    pts: [],
  };
}

function allPath(engine: NumbersEngine, now: number, opts = { preview: false }): PathChunk {
  const first = engine.path(0, now, opts);
  const pts = first.pts.slice();
  while (pts.length < engine.feed(now, opts).path.n) {
    const more = engine.path(pts.length, now, opts);
    if (more.pts.length === 0) break;
    pts.push(...more.pts);
  }
  return { epoch: first.epoch, from: 0, pts };
}

// ───────────────────────── 1. on plan ─────────────────────────

test("1. a car driven exactly to plan reads on plan from the garage to the hotel", () => {
  const sim = onPlan();
  const r = rig(sim.batches);
  const stop = sim.stops[0];
  // The end of the saved route before the hotel leg (the plan clock's last knot but one).
  const lastKnotMile = Math.floor(central.moving[central.moving.length - 2][0]);
  const checkpoints = new Map<number, string>([
    [Math.round(sim.timeAtMile(5)), "mile 5"],
    [Math.round(sim.timeAtMile(16)), "mile 16"],
    [Math.round(sim.timeAtMile(100)), "mile 100"],
    [Math.round(stop.t0 + 15 * SEC), "arriving at the first planned stop"],
    [Math.round(stop.t0 + 5 * MIN), "during the first planned stop"],
    [Math.round(stop.t1 + 30 * SEC), "leaving the first planned stop"],
    [Math.round(sim.timeAtMile(lastKnotMile)), `mile ${lastKnotMile}`],
    [Math.round(sim.arriveT + 30 * SEC), `mile ${central.miles} (the hotel)`],
  ]);
  const times = new Set<number>(checkpoints.keys());
  for (let now = T0 + MIN; now < sim.arriveT; now += 5 * MIN) times.add(now);

  const seen: string[] = [];
  for (const now of [...times].sort((a, b) => a - b)) {
    const f = pub(r, now);
    const label = checkpoints.get(now) ?? `+${((now - T0) / HOUR).toFixed(2)} h`;
    assert.equal(f.start, T0, `${label}: start is the Start press`);
    const t = time(f);
    assert.ok(Math.abs(t.aheadS) <= 180, `${label}: ahead/behind ${t.aheadS} s is not within 3 minutes of plan`);
    assert.ok(Math.abs(t.eta - PLAN_END) <= 180 * SEC, `${label}: finish ${new Date(t.eta).toISOString()} is not within 3 minutes of the plan's`);
    assert.equal(t.mode, "plan");
    if (f.state !== "finished") assertOneStory(f, label);
    if (checkpoints.has(now)) seen.push(`${label}: ${f.state}`);
  }
  assert.deepEqual(seen, [
    "mile 5: live",
    "mile 16: live",
    "mile 100: live",
    "arriving at the first planned stop: live",
    "during the first planned stop: stopped",
    "leaving the first planned stop: live",
    `mile ${lastKnotMile}: live`,
    `mile ${central.miles} (the hotel): finished`,
  ]);
  const d = r.engine.diag();
  assert.equal(d.start, T0);
  assert.equal(d.startKind, "latched");
  assert.equal(d.startEstimated, false);
  assert.ok(d.finish !== null && Math.abs(d.finish - sim.arriveT) <= MIN, "finish is the arrival");
  assert.equal(d.error, null);
});

test("1b. the projected finish is to the minute and tells one story with ahead/behind: on plan, and 3, 7 and 22 minutes either side", () => {
  // The car keeps exactly to the plan's clock from the moment it pulls out at T0, the
  // planned stops included. The start is set by hand that many minutes after it pulled out
  // (the car is ahead by as much) or before (behind). Were the finish rounded on the clock to
  // five minutes, a car exactly on plan could show a finish two minutes after the plan's.
  const sim = onPlan();
  const stop = sim.stops[0];
  const lastKnotMile = central.moving[central.moving.length - 2][0];
  const checkpoints: [string, number, string][] = [
    ["mile 5", sim.timeAtMile(5), "live"],
    ["mile 100", sim.timeAtMile(100), "live"],
    ["mile 300", sim.timeAtMile(300), "live"],
    ["during the first planned stop", stop.t0 + 5 * MIN, "stopped"],
    ["just past the first planned stop, which it has used", stop.t1 + 2 * MIN, "live"],
    [`mile ${Math.round(STOP1.mi + 300)}`, sim.timeAtMile(STOP1.mi + 300), "live"],
    ["mile 2000", sim.timeAtMile(2000), "live"],
    ["on the run-in", sim.timeAtMile(lastKnotMile - 5), "live"],
  ];
  const toMinute = (ms: number): number => Math.round(ms / MIN) * MIN;
  for (const minutes of [0, 3, 7, 22, -3, -7, -22]) {
    const r = rig(sim.batches, [PRIMARY], { start: T0 + minutes * MIN });
    for (const [label, at, state] of checkpoints) {
      if (at < T0 + (minutes + 2) * MIN) continue; // the car is there before a late start
      const f = pub(r, Math.round(at));
      const where = `${Math.abs(minutes)} min ${minutes < 0 ? "behind" : "ahead"}, ${label}`;
      assert.equal(f.state, state, where);
      const t = time(f);
      within(t.aheadS, minutes * 60 + ON_PLAN_S, 10, `${where}: ahead/behind`);
      const k = assertOneStory(f, where);
      // The rule as it was asked for: nearest minute of ahead/behind (an exact half minute
      // behind plan goes the page's way instead, see pageMinutes). Less than half a minute
      // behind, Math.round() gives -0, which is not the 0 that k is to a strict comparison.
      if (t.aheadS % 60 !== -30) assert.equal(k, Math.round(t.aheadS / 60) || 0, where);
      within(k, minutes + ON_PLAN_S / 60, 0.5 + 10 / 60, `${where}: minutes before the plan's finish`);
      // As the page shows them, each rounded to the clock minute: the plan's finish and the
      // projected one are k minutes apart, and the page says k minutes ahead (or behind).
      assert.equal((toMinute(planFinishOf(f)) - toMinute(t.eta)) / MIN, k, `${where}: on the page`);
      if (Math.abs(t.aheadS) >= 180) assert.equal(Math.max(1, Math.round(Math.abs(t.aheadS) / 60)), Math.abs(k), `${where}: the page's words`);
    }
  }
  // Paced mode keeps its own estimate, published the same way.
  const paced = rig(drive({ speed: 1.05, toMile: 900 }).batches, [PRIMARY], { etaMode: "paced" });
  for (let now = T0 + 10 * MIN; now < T0 + 10 * HOUR; now += 17 * MIN) {
    const f = pub(paced, now);
    if (f.state === "finished") break;
    assert.equal(time(f).mode, "paced");
    assertOneStory(f, `paced at +${((now - T0) / HOUR).toFixed(2)} h`);
  }
});

// ───────────────────────── 2. numbers stay sane ─────────────────────────

test("2. percentages always sum to exactly 100, nothing is NaN, miles never decrease", () => {
  const sim = onPlan();
  const r = rig(sim.batches);
  let lastMiles = 0;
  let samples = 0;
  const states = new Set<string>();
  // Every five minutes from an hour before the start (the grid lands one minute after it).
  for (let now = T0 - HOUR + MIN; now <= sim.arriveT + 20 * MIN; now += 5 * MIN) {
    const f = pub(r, now);
    samples++;
    states.add(f.state);
    assertFinite(f, `feed at +${((now - T0) / HOUR).toFixed(2)} h`);
    assertFinite(r.engine.path(Math.max(0, f.path.n - 5), now, { preview: false }), "path");
    assert.equal(f.now, now);
    if (f.time) {
      assert.equal(f.time.elapsedPct + f.time.toGoPct, 100, `percentages at +${(now - T0) / MIN} min`);
      if (f.state === "finished") {
        assert.equal(f.time.elapsedPct, 100);
        assert.equal(f.time.toGoS, 0);
      } else {
        assert.ok(f.time.elapsedPct >= 1 && f.time.elapsedPct <= 99, `elapsed % held to 1..99, got ${f.time.elapsedPct}`);
        assert.ok(f.time.elapsedS >= 0 && f.time.toGoS >= 0);
      }
    }
    if (f.mi) {
      assert.ok(f.mi.done >= lastMiles, `miles went from ${lastMiles} to ${f.mi.done}`);
      lastMiles = f.mi.done;
      within(f.mi.done + f.mi.left, central.miles, 0.11, "done + left");
    } else {
      assert.ok(f.state === "pre" || f.state === "overdue", `no miles in state ${f.state}`);
    }
  }
  assert.ok(samples > 400);
  assert.deepEqual([...states].sort(), ["finished", "live", "pre", "stopped"]);
  assert.equal(lastMiles, central.miles);

  // Whole tenths always make an exact 100 (the engine works in tenths for this reason).
  for (let tenths = 0; tenths <= 1000; tenths++) assert.equal(tenths / 10 + (1000 - tenths) / 10, 100);
});

test("2b. past the projected finish without a finish: nothing to go, 99% and 1%", () => {
  // The car stops short of the hotel (too far for any finish rule) and sits there for hours.
  const short = central.miles - 30;
  const sim = drive({ fromMile: short - 40, toMile: short, departT: T0, stops: [], end: { tailS: 4 * 3600 } });
  const r = rig(sim.batches, [PRIMARY], { start: T0 - 34 * HOUR });
  const late = pub(r, sim.arriveT + 3 * HOUR);
  assert.equal(late.state, "stopped");
  const t = time(late);
  assert.ok(t.toGoS > 0, "a stopped car still has the rest of the plan ahead of it");
  // Force the clock past the published finish by freezing the estimate: a car last seen at speed.
  const lost = drive({ fromMile: short - 40, toMile: short, departT: T0, stops: [], gpsPauses: [{ fromT: T0 + 10 * MIN, toT: T0 + 10 * HOUR }], end: { tailS: 4 * 3600 } });
  const r2 = rig(lost.batches, [PRIMARY], { start: T0 - 34 * HOUR });
  const f = pub(r2, T0 + 3 * HOUR);
  assert.equal(f.state, "lost");
  const t2 = time(f);
  assert.ok(t2.eta < f.now, "the frozen estimate is in the past");
  assert.equal(t2.toGoS, 0);
  assert.equal(t2.elapsedPct, 99);
  assert.equal(t2.toGoPct, 1);
});

// ───────────────────────── 3. stops ─────────────────────────

for (const offset of [-17, 18]) {
  const at = Math.round(STOP1.mi + offset);
  test(`3. a 12-minute stop at mile ${at} (planned for mile ${STOP1.mi}) holds the estimate and uses the planned stop`, () => {
    const sim = drive({ toMile: STOP1.mi + 60, stops: [{ mi: at, durS: 720 }] });
    const r = rig(sim.batches);
    const stop = sim.stops[0];
    // Sampled while the stop is still inside the planned dwell (12.3 minutes in this plan).
    const inside = Math.min(720, STOP1.dwellS) - 60;
    assert.ok(inside > 300, "the planned dwell is long enough to sample");

    const before = pub(r, stop.t0 - MIN);
    assert.equal(before.state, "live");
    assert.equal(before.stopsDone, 0);
    // The first unused planned stop BEYOND the car.
    assert.equal(before.next?.mi, offset < 0 ? STOP1.mi : STOP2.mi);

    // Inside the stop, a minute apart: nothing moves.
    const a = pub(r, stop.t0 + 200 * SEC);
    const b = pub(r, stop.t0 + 260 * SEC);
    const c = pub(r, stop.t0 + inside * SEC);
    for (const f of [a, b, c]) assert.equal(f.state, "stopped");
    assert.equal(time(a).eta, time(b).eta, "published finish unchanged over 60 s");
    assert.equal(time(a).aheadS, time(b).aheadS, "ahead/behind unchanged over 60 s");
    assert.equal(time(a).aheadS, time(c).aheadS, "and still unchanged near the end of the stop");
    assert.equal(time(a).eta, time(c).eta);
    within(time(a).aheadS, time(before).aheadS, 10, "the stop costs nothing while it is within the planned dwell");
    assert.equal(a.stopsDone, 0, "not used up until it is over");
    assert.equal(a.speed.now, 0);

    const after = pub(r, stop.t1 + MIN);
    assert.equal(after.state, "live");
    assert.equal(after.stopsDone, 1, "the first planned stop is used up");
    assert.equal(after.next?.mi, STOP2.mi);
    // 12 minutes against the planned dwell: the difference is banked (or owed).
    within(time(after).aheadS, time(before).aheadS + (STOP1.dwellS - 720), 10, "ahead/behind after the stop");

    // Driving past the planned stop's own mile afterwards changes nothing.
    const later = pub(r, sim.arriveT - MIN);
    assert.equal(later.stopsDone, 1);
    within(time(later).aheadS, time(after).aheadS, 5, "ahead/behind past the planned stop");
  });
}

test("3b. a 3-minute halt uses nothing", () => {
  const at = Math.round(STOP1.mi - 17);
  const sim = drive({ toMile: STOP1.mi - 4, stops: [{ mi: at, durS: 180 }] });
  const r = rig(sim.batches);
  const halt = sim.stops[0];
  const before = pub(r, halt.t0 - MIN);
  const during = pub(r, halt.t0 + 150 * SEC);
  assert.equal(during.state, "stopped");
  within(time(during).aheadS, time(before).aheadS, 10, "held while it might be the planned stop");
  const after = pub(r, halt.t1 + MIN);
  assert.equal(after.state, "live");
  assert.equal(after.stopsDone, 0);
  assert.equal(after.next?.mi, STOP1.mi, "the planned stop is still to come");
  within(time(after).aheadS, time(before).aheadS - 180, 10, "the halt is simply extra time");
});

test("3d. GPS jitter while parked (fixes trickling in) is still one stop", () => {
  // A fix every 45 s, up to 25 m from the pump, for the whole of the planned stop.
  const sim = drive({ toMile: STOP1.mi + 30, jitter: { everyS: 45, meters: 25 } });
  const stop = sim.stops[0];
  const during = sim.fixes.filter((p) => p[0] > stop.t0 && p[0] < stop.t1);
  assert.ok(during.length >= 10, `${during.length} fixes arrived during the stop`);
  const r = rig(sim.batches);
  const before = pub(r, stop.t0 - MIN);
  let fixesSeen = 0;
  let lastT = 0;
  for (let at = stop.t0 + 130 * SEC; at < stop.t1 - 10 * SEC; at += 20 * SEC) {
    const f = pub(r, at);
    assert.equal(f.state, "stopped", `+${Math.round((at - stop.t0) / SEC)} s into the stop`);
    assert.equal(f.speed.now, 0);
    within(time(f).aheadS, time(before).aheadS, 10, "the estimate holds through the jitter");
    assert.equal(time(f).eta, time(before).eta);
    assert.equal(f.stopsDone, 0);
    within(f.mi?.done ?? 0, STOP1.mi, 0.2, "and the car does not creep");
    if (f.pos && f.pos.t !== lastT) fixesSeen++;
    lastT = f.pos?.t ?? 0;
  }
  assert.ok(fixesSeen >= 8, "the position did follow the jitter fixes");
  const after = pub(r, stop.t1 + MIN);
  assert.equal(after.state, "live");
  assert.equal(after.stopsDone, 1);
  within(time(after).aheadS, time(before).aheadS, 10, "a stop of the planned length costs nothing");
});

/**
 * Hand-made fixes along the plan route:
 * [seconds after t0, metres past a road mile, speed in m/s, metres north of the route (optional)].
 */
function handFixes(t0: number, baseMile: number, rows: [number, number, number, number?][], dev = PRIMARY): StoredBatch[] {
  return rows.map(([sec, metres, mps, northM = 0]) => {
    const p = pointAtMile(centralIx, baseMile + metres / 1609.344);
    const t = t0 + sec * SEC;
    return {
      rx: t + 400,
      dev,
      sentAt: t,
      share: true,
      run: { id: T0, active: true },
      driver: { name: "Joe", since: T0 },
      ev: [],
      pts: [[t, Math.round((p.lat + northM / 111_320) * 1e6) / 1e6, Math.round(p.lon * 1e6) / 1e6, mps, 5, null, 0]],
    };
  });
}

/** A hand-made message carrying one fix at a place. */
function oneFix(dev: string, t: number, lat: number, lon: number, mps: number | null, acc: number): StoredBatch {
  return {
    rx: t + 400,
    dev,
    sentAt: t,
    share: true,
    run: { id: t, active: true },
    driver: { name: "Joe", since: t },
    ev: [],
    pts: [[t, Math.round(lat * 1e6) / 1e6, Math.round(lon * 1e6) / 1e6, mps, acc, null, 0]],
  };
}

for (const jitter of [false, true]) {
  test(`3e. rolling in to a stop: the car stands 145 m past where it slowed down${jitter ? ", with GPS jitter" : ""}`, () => {
    // Motorway pace, then the last 145 m at a roll, twelve minutes at the pump, and the
    // first fix afterwards 20 m further on: 165 m from where the car first slowed.
    const t0 = T0 + 6 * HOUR;
    const rows: [number, number, number][] = [];
    for (let i = 0; i <= 10; i++) rows.push([i * 5, -2070 + i * 175, 35]);
    const rollIn: [number, number, number][] = [[55, -145, 6], [60, -115, 6], [65, -85, 6], [70, -55, 5], [75, -25, 3], [80, 0, 0.5]];
    rows.push(...rollIn);
    const stopAt = 80;
    // Twelve minutes, or as near to it as leaves the stop no longer than the planned dwell
    // (12.3 minutes in this plan) when it is timed, as the engine times it, from the roll-in.
    const stopS = Math.min(720, STOP1.dwellS - 18);
    assert.ok(stopS >= 420, "the planned dwell is long enough to sample");
    if (jitter) {
      const wander = [12, -8, 18, -15, 9, 20, -19, 4, 16, -11, 7, -5, 14, -17, 10, 3, -9];
      wander.forEach((m, i) => {
        if (40 * (i + 1) < stopS - 20) rows.push([stopAt + 40 * (i + 1), m, 0.3]);
      });
    }
    rows.push([stopAt + stopS, 20, 2.5], [stopAt + stopS + 5, 60, 8], [stopAt + stopS + 10, 160, 15]);
    for (let i = 1; i <= 24; i++) rows.push([stopAt + stopS + 10 + i * 5, 160 + i * 175, 35]);
    const r = rig(handFixes(t0, STOP1.mi, rows), [PRIMARY], { start: T0 });

    const before = pub(r, t0 + 52 * SEC);
    assert.equal(before.state, "live");
    assert.equal(before.stopsDone, 0);
    for (const sec of [stopAt + 130, stopAt + 300, stopAt + stopS - 120, stopAt + stopS - 5]) {
      const f = pub(r, t0 + sec * SEC);
      assert.equal(f.state, "stopped", `${sec - stopAt} s into the stop`);
      assert.equal(f.stopsDone, 0);
      within(time(f).aheadS, time(before).aheadS, 40, "the estimate holds while the car stands");
    }
    // Moving off: the first fix is outside the circle round the first slow fix, yet it is the same stop.
    const off = pub(r, t0 + (stopAt + stopS + 2) * SEC);
    assert.equal(off.stopsDone, 0, "not over until the car is clear of the place");
    within(time(off).aheadS, time(before).aheadS, 40, "no lurch as it moves off");
    const after = pub(r, t0 + (stopAt + stopS + 60) * SEC);
    assert.equal(after.state, "live");
    assert.equal(after.stopsDone, 1, "one stop, and it used the planned one");
    assert.equal(after.next?.mi, STOP2.mi);
    within(time(after).aheadS, time(before).aheadS + (STOP1.dwellS - stopS), 40, "ahead/behind after the stop");
  });
}

test("3c. a planned stop passed by 120 miles without stopping is dropped", () => {
  const sim = drive({ toMile: STOP1.mi + 130, stops: [] });
  const r = rig(sim.batches);
  const near = pub(r, sim.timeAtMile(STOP1.mi + 100));
  assert.equal(near.stopsDone, 0);
  assert.equal(near.next?.mi, STOP2.mi);
  const past = pub(r, sim.timeAtMile(STOP1.mi + 125));
  assert.equal(past.stopsDone, 1);
  within(time(past).aheadS, time(near).aheadS + STOP1.dwellS, 10, "the skipped dwell is banked when the stop is dropped");
});

test("3f. a stop the phone slept through: quiet a minute into the planned stop, back at speed 40 minutes later", () => {
  // Twelve minutes at the first planned stop. The parked phone reports for its first minute
  // (GPS wandering under the canopy) and then nothing at all until 40 minutes after the car
  // pulled up, by when it is 28 minutes down the road. The same drive with the phone awake
  // throughout is the truth.
  const stopS = 720;
  const common: Partial<SimOptions> = { toMile: STOP1.mi + 80, stops: [{ mi: STOP1.mi, durS: stopS }], jitter: { everyS: 20, meters: 10 } };
  const watched = drive(common);
  const stop = watched.stops[0];
  const quiet = { fromT: stop.t0 + MIN, toT: stop.t0 + 40 * MIN };
  const slept = drive({ ...common, gpsPauses: [quiet] });
  const lastBefore = slept.fixes.filter((p) => p[0] < quiet.toT).pop()!;
  const firstAfter = slept.fixes.find((p) => p[0] >= quiet.toT)!;
  assert.ok(lastBefore[0] < stop.t0 + MIN && (lastBefore[3] as number) < ENGINE_TUNING.REST_MPS, "the last fix before is the parked phone's, at rest");
  assert.ok((firstAfter[3] as number) > 25 && slept.mileAt(firstAfter[0]) > STOP1.mi + 20, "the first after is at speed, miles on");
  const r = rig(slept.batches);
  const truth = rig(watched.batches);
  const before = pub(r, stop.t0 - MIN);
  // While the phone is quiet the page can only say the car is standing there.
  const during = pub(r, stop.t0 + 20 * MIN);
  assert.equal(during.state, "stopped");
  assert.equal(during.stopsDone, 0);
  // It is back: the planned stop is used, the finish holds and ahead/behind is the truth's.
  for (const now of [quiet.toT + 30 * SEC, quiet.toT + 10 * MIN, slept.arriveT - MIN]) {
    const f = pub(r, now);
    const g = pub(truth, now);
    const at = `${((now - stop.t0) / MIN).toFixed(1)} min after pulling up`;
    assert.equal(f.state, "live", at);
    assert.equal(f.stopsDone, 1, `${at}: the planned stop is used`);
    assert.equal(f.next?.mi, STOP2.mi, at);
    within(time(f).aheadS, time(g).aheadS, 60, `${at}: ahead/behind`);
    within(time(f).eta, time(g).eta, MIN, `${at}: the finish`);
    within(time(f).eta, time(before).eta, MIN + (STOP1.dwellS - stopS) * SEC, `${at}: the finish held through the stop`);
  }

  // A dead zone at speed is not a stop: twenty minutes without a fix at 80 mph is driving,
  // as it always was, and reads exactly as the same drive with every fix in.
  const base = drive({ toMile: 400, stops: [] });
  const gapT = Math.round(base.timeAtMile(200) / 5000) * 5000;
  const lastFix = base.fixes.filter((p) => p[0] < gapT).pop()!;
  assert.ok((lastFix[3] as number) * 2.2369 > 75, `${((lastFix[3] as number) * 2.2369).toFixed(0)} mph into the dead zone`);
  const dark = drive({ toMile: 400, stops: [], gpsPauses: [{ fromT: gapT, toT: gapT + 20 * MIN }] });
  for (const o of [{}, { etaMode: "paced" as const }]) {
    const a = rig(dark.batches, [PRIMARY], o);
    const b = rig(base.batches, [PRIMARY], o);
    for (const now of [gapT + 20 * MIN + 30 * SEC, Math.round(base.timeAtMile(390))]) {
      const f = pub(a, now);
      const g = pub(b, now);
      assert.equal(f.stopsDone, 0);
      assert.deepEqual([f.state, f.mi, f.next, time(f).aheadS, time(f).eta], [g.state, g.mi, g.next, time(g).aheadS, time(g).eta]);
    }
  }
});

test("3g. a crawl that loses its fixes near a planned stop is still the crawl, not a stop the phone slept through", () => {
  // A 30-minute crawl at 5 or 7.5 mph some 70 miles before the first planned stop, with no
  // usable fix for 20 minutes of it: the GPS out (a tunnel, the app paused) or every fix
  // coarse (an urban canyon). The planned stop is then taken as planned. The same drive with
  // every fix in is the truth. (The gap was taken for a stop: the planned stop used up early,
  // the page some 12 minutes too good for an hour, and the finish slipping at the real stop.)
  const at = STOP1.mi - 70;
  assert.ok(at > ENGINE_TUNING.BIN_FIRST_MI && STOP1.mi - at < ENGINE_TUNING.STOP_MATCH_MI, "within reach of the first planned stop");
  for (const mph of [5, 7.5]) {
    assert.ok((mph * 1609.344) / 3600 > ENGINE_TUNING.REST_MPS && (mph * 1609.344) / 3600 < ENGINE_TUNING.SLOW_MPS, "slow, but not at rest");
    const common: Partial<SimOptions> = { toMile: STOP1.mi + 20, crawls: [{ mi: at, durS: 1800, mph }] };
    const awake = drive(common);
    const c = awake.crawls[0];
    const s = awake.stops[0];
    const lost = { fromT: c.t0 + 5 * MIN, toT: c.t0 + 25 * MIN };
    const variants: [string, SimDrive][] = [
      ["GPS out", drive({ ...common, gpsPauses: [lost] })],
      ["coarse fixes", drive({ ...common, coarse: [{ ...lost, accM: 150 }] })],
    ];
    for (const [how, sim] of variants) {
      for (const o of how === "GPS out" && mph === 5 ? [{}, { etaMode: "paced" as const }] : [{}]) {
        const r = rig(sim.batches, [PRIMARY], o);
        const truth = rig(awake.batches, [PRIMARY], o);
        const what = `${mph} mph, ${how} for 20 min${o.etaMode ? ", paced" : ""}`;
        const etas: number[] = [];
        for (const now of [lost.toT + 30 * SEC, c.t1 + 5 * MIN, s.t0 - MIN, s.t1 + 2 * MIN].map(Math.round)) {
          const f = pub(r, now);
          const g = pub(truth, now);
          const when = `${what}, +${((now - c.t0) / MIN).toFixed(1)} min`;
          assert.equal(f.stopsDone, g.stopsDone, `${when}: planned stops used`);
          within(time(f).aheadS, time(g).aheadS, 5, `${when}: ahead/behind`);
          assert.equal(time(f).eta, time(g).eta, `${when}: the finish`);
          etas.push(time(f).eta);
        }
        assert.equal(etas[3], etas[2], `${what}: the finish holds through the planned stop`);
      }
    }
  }
});

// ───────────────────────── 4. a crawl ─────────────────────────

test("4. a 30-minute crawl moves the finish by 25 to 35 minutes", () => {
  const sim = drive({ toMile: 420, stops: [], crawls: [{ mi: 300, durS: 1800, mph: 4 }] });
  const r = rig(sim.batches);
  const crawl = sim.crawls[0];
  const before = pub(r, crawl.t0 - MIN);
  const mid = pub(r, crawl.t0 + 15 * MIN);
  assert.equal(mid.state, "live", "a crawl is not a stop");
  const after = pub(r, crawl.t1 + 2 * MIN);
  const etaShiftMin = (time(after).eta - time(before).eta) / MIN;
  const aheadShiftMin = (time(before).aheadS - time(after).aheadS) / 60;
  assert.ok(etaShiftMin >= 25 && etaShiftMin <= 35, `published finish moved ${etaShiftMin} min`);
  assert.ok(aheadShiftMin >= 25 && aheadShiftMin <= 35, `ahead/behind moved ${aheadShiftMin} min`);
  assert.ok(time(mid).eta > time(before).eta && time(mid).eta < time(after).eta, "it slips gradually");
});

// ───────────────────────── 5. five percent fast ─────────────────────────

test("5. running 5% fast: plan mode gains smoothly; paced mode follows without lurching and lands on the true finish", (t) => {
  const sim = drive({ speed: 1.05 });
  const planMode = rig(sim.batches);
  const paced = rig(sim.batches, [PRIMARY], { etaMode: "paced" });
  const truth = sim.arriveT;
  let lastAhead: number | null = null;
  let lastPaced: number | null = null;
  let biggestStep = 0;
  let biggestGap2h = 0;
  let pacedErrMid = 0;
  let planErrMid = 0;
  const mid = Math.round((T0 + truth) / 2 / MIN) * MIN;
  for (let now = T0 + MIN; now <= truth - 30 * MIN; now += MIN) {
    const fp = pub(planMode, now);
    const fq = pub(paced, now);
    const a = time(fp).aheadS;
    if (lastAhead !== null) {
      // A fast car only gains, but for one thing. As it moves off from a planned stop the
      // page still has it standing, so the stop reads as running past its planned dwell
      // until the fix that shows it moving is in: one upload (10 s) and its trip (0.4 s) at
      // most. Once that fix is in, the stop is measured from the last fix before the car
      // stood, up to one fix (5 s) before it pulled up. Under 15.4 s, 16 in rounded seconds;
      // how much of it a look a minute apart catches depends on where the stops fall. That
      // allowance is only for the look whose minute includes the car moving off a stop;
      // everywhere else the old 5 s holds, so a steady error in the stop credit still fails.
      const movingOff = sim.stops.some((s) => now >= s.t1 - 5 * SEC && now - MIN <= s.t1 + 11 * SEC);
      assert.ok(a >= lastAhead - (movingOff ? 16 : 5), `plan-mode ahead/behind fell from ${lastAhead} to ${a} at +${(now - T0) / MIN} min`);
      assert.ok(a - lastAhead <= 20, `plan-mode ahead/behind jumped from ${lastAhead} to ${a} at +${(now - T0) / MIN} min`);
    }
    lastAhead = a;
    assert.equal(time(fq).mode, "paced");
    assert.equal(time(fq).aheadS, a, "ahead/behind is the same in both modes");
    // Both published to the minute from the plan's own finish (plan mode: by ahead/behind).
    assertOneStory(fp, `plan mode at +${(now - T0) / MIN} min`);
    assertOneStory(fq, `paced at +${(now - T0) / MIN} min`);
    const eq = time(fq).eta;
    if (lastPaced !== null) biggestStep = Math.max(biggestStep, Math.abs(eq - lastPaced));
    lastPaced = eq;
    if (now <= T0 + 2 * HOUR) biggestGap2h = Math.max(biggestGap2h, Math.abs(eq - time(fp).eta));
    if (now === mid) {
      pacedErrMid = Math.abs(eq - truth);
      planErrMid = Math.abs(time(fp).eta - truth);
    }
  }
  // Moving time is 1/1.05 of plan; stops are as planned.
  const expectedGain = CENTRAL_MOVING_S * (1 - 1 / 1.05);
  assert.ok(lastAhead !== null && lastAhead > expectedGain * 0.95 && lastAhead < expectedGain * 1.02, `gained ${lastAhead} s, expected about ${Math.round(expectedGain)} s`);
  assert.ok(biggestGap2h <= 20 * MIN, `paced was ${biggestGap2h / MIN} min from plan mode in the first two hours`);
  assert.ok(biggestStep <= 10 * MIN, `paced published a step of ${biggestStep / MIN} min`);
  assert.ok(pacedErrMid < planErrMid, `half way, paced (${pacedErrMid / MIN} min off) should beat plan mode (${planErrMid / MIN} min off)`);
  const nearEnd = pub(paced, truth - 30 * MIN);
  assert.ok(Math.abs(time(nearEnd).eta - truth) <= 5 * MIN, `paced ends ${(time(nearEnd).eta - truth) / MIN} min from the true finish`);
  const done = pub(paced, truth + MIN);
  assert.equal(done.state, "finished");
  t.diagnostic(
    `5% fast: biggest paced step ${biggestStep / MIN} min; first-2-hours gap ${biggestGap2h / MIN} min; half way paced is ${(pacedErrMid / MIN).toFixed(1)} min off, plan mode ${(planErrMid / MIN).toFixed(1)} min`
  );
});

test("5b. an on-plan car reads the same in paced mode", () => {
  const sim = drive({ toMile: 400, stops: [] });
  const planMode = rig(sim.batches);
  const paced = rig(sim.batches, [PRIMARY], { etaMode: "paced" });
  for (let now = T0 + 10 * MIN; now < sim.arriveT; now += 10 * MIN) {
    assert.equal(time(pub(paced, now)).eta, time(pub(planMode, now)).eta);
  }
});

// ───────────────────────── 6. another route ─────────────────────────

test("6. a Northern run switches route once, soon after the routes part, and never flips back", () => {
  const northern = plan.routes.find((x) => x.id === "northern")!;
  const sim = drive({ route: "northern" });
  const r = rig(sim.batches);
  const ids: string[] = [];
  let switchedAtMile: number | null = null;
  let lastState = "";
  for (let now = T0 + MIN; now <= sim.arriveT + 2 * MIN; now += MIN) {
    const f = pub(r, now);
    assert.ok(f.route, "a route once started");
    if (ids[ids.length - 1] !== f.route.id) {
      ids.push(f.route.id);
      if (f.route.id === "northern") switchedAtMile = sim.mileAt(now);
    }
    if (f.route.id === "northern") {
      assert.equal(f.next, null, "no next planned stop off the plan route");
      assert.equal(f.near, null);
      assert.equal(f.route.totalMi, northern.miles);
      assert.ok(!f.route.dim.includes("northern"));
    }
    assert.equal(f.route.offRoute, false);
    lastState = f.state;
  }
  assert.deepEqual(ids, ["central", "northern"], "exactly one switch");
  assert.ok(switchedAtMile !== null && switchedAtMile < 15, `switched at mile ${switchedAtMile}`);
  assert.equal(lastState, "finished");
  // Where the two routes share road again (the run-in to Los Angeles) the route stays Northern,
  // and Central is no longer dimmed.
  const shared = pub(rig(sim.batches), sim.timeAtMile(northern.miles - 60));
  assert.equal(shared.route?.id, "northern");
  assert.ok(!shared.route?.dim.includes("central"), "Central is back in view where the road is shared");
  // Mid-country both other routes are far away and dimmed.
  const mid = pub(rig(sim.batches), sim.timeAtMile(1400));
  assert.deepEqual(mid.route?.dim.slice().sort(), ["central", "southern"]);
  // Behind the 35 h 35 m Central plan from the outset, by the difference between the two routes' plans.
  within(time(mid).aheadS, plan.totalS - northern.totalS, 180, "Northern against the Central plan");
});

// ───────────────────────── 7. gates ─────────────────────────

test("7a. a device that is un-approved later disappears at once", () => {
  const sim = drive({ toMile: 40, stops: [] });
  const r = rig(sim.batches);
  const now = sim.timeAtMile(30);
  const live = pub(r, now);
  assert.equal(live.state, "live");
  assert.ok(live.pos);
  assert.equal(r.engine.pubState(PRIMARY, now), "live");

  r.engine.onConfig(config([]));
  const gone = pub(r, now + SEC);
  assert.equal(gone.state, "overdue");
  assert.equal(gone.pos, null);
  assert.equal(gone.start, null);
  assert.equal(gone.path.n, 0);
  assert.deepEqual(r.engine.path(0, now + SEC, { preview: false }).pts, []);
  assert.equal(r.engine.pubState(PRIMARY, now + SEC), "unapproved");
  assert.equal(preview(r, now + SEC).pos, null, "a preview shows approved devices only");

  r.engine.onConfig(config([PRIMARY]));
  assert.equal(pub(r, now + 2 * SEC).state, "live");
});

test("7b. nothing is public before the window opens", () => {
  const departT = T0 - 6 * HOUR; // the window opens three hours before the planned departure
  const sim = drive({ departT, toMile: 60, stops: [] });
  const r = rig(sim.batches);
  const now = departT + 30 * MIN;
  const f = pub(r, now);
  assert.equal(f.state, "pre");
  assert.equal(f.pos, null);
  assert.equal(f.start, null);
  assert.equal(f.mi, null);
  assert.equal(f.time, null);
  assert.equal(f.path.n, 0);
  assert.equal(r.engine.pubState(PRIMARY, now), "armed");
  assert.equal(r.engine.diag().start, null);

  const p = preview(r, now);
  assert.equal(p.state, "live");
  assert.ok(p.pos);
  assert.equal(p.start, departT);

  // Still nothing once the window is open: the run began outside it and is nowhere near the garage.
  assert.equal(pub(r, T0 - 2 * HOUR).state, "pre");
  assert.equal(pub(r, T0 + MIN).state, "overdue");

  // The admin can move the window.
  r.engine.onConfig(config([PRIMARY], { liveFrom: departT - HOUR }));
  const moved = pub(r, T0 + 2 * MIN);
  assert.equal(moved.start, departT);
  assert.ok(moved.pos);
});

test("7c. a rehearsal far from the garage stays private; the preview shows it", () => {
  const departT = T0 - HOUR; // inside the window
  const sim = drive({ departT, fromMile: 1000, toMile: 1030, stops: [] });
  const r = rig(sim.batches);
  const now = departT + 15 * MIN;
  const f = pub(r, now);
  assert.equal(f.state, "pre");
  assert.equal(f.pos, null);
  assert.equal(f.start, null);
  assert.equal(f.path.n, 0);
  assert.equal(r.engine.pubState(PRIMARY, now), "armed");

  const p = preview(r, now);
  assert.equal(p.state, "live");
  assert.equal(p.start, departT);
  assert.ok(p.pos && p.mi && p.mi.done > 1000 && p.mi.done < 1030);
  assert.ok(p.path.n > 30);
  within(p.pos.t, now, 15 * SEC, "the preview is current");

  const after = pub(r, T0 + 5 * MIN);
  assert.equal(after.state, "overdue");
  assert.equal(after.pos, null);
  assert.equal(r.engine.diag().start, null);
});

test("7d. dead GPS in the garage: the run starts at the Start press once the first fix is on the route", () => {
  // No fix until the car is well outside the 1.5 km garage zone.
  const mile = 1.3;
  assert.ok(kmFrom(pointAtMile(centralIx, mile), plan.start) > ENGINE_TUNING.GARAGE_ZONE_KM);
  const sim = drive({ toMile: 30, stops: [], gpsFromMile: mile });
  const r = rig(sim.batches);
  const dark = pub(r, T0 + MIN);
  assert.equal(dark.state, "overdue");
  assert.equal(dark.pos, null);
  assert.equal(r.engine.pubState(PRIMARY, T0 + MIN), "armed");

  const now = sim.timeAtMile(mile) + 15 * SEC;
  const f = pub(r, now);
  assert.equal(f.state, "live");
  assert.equal(f.start, T0, "the start is the press, not the first fix");
  assert.ok(f.pos);
  const d = r.engine.diag();
  assert.equal(d.startKind, "estimated");
  assert.equal(d.startEstimated, true);
  assert.equal(r.engine.pubState(PRIMARY, now), "live");
});

test("7d2. only coarse fixes in the garage: the zone rule still places the press", () => {
  const until = drive({ toMile: 30, stops: [] }).timeAtMile(1.3);
  const sim = drive({ toMile: 30, stops: [], coarse: [{ fromT: T0, toT: until, accM: 400 }] });
  const r = rig(sim.batches);
  const early = pub(r, T0 + 30 * SEC);
  assert.equal(early.start, T0, "provisional start at the press");
  assert.deepEqual(early.pos, atGarage(T0), "a coarse fix is never a position: the car is shown at the garage it started in");
  assert.equal(early.state, "live");
  assert.equal(early.path.n, 0);
  assert.equal(r.engine.diag().startKind, "provisional");
  const f = pub(r, until + 30 * SEC);
  assert.equal(f.start, T0);
  assert.ok(f.pos);
  assert.equal(r.engine.diag().startKind, "latched");
});

test("7e. a late Start press near the garage starts the run there; one too far away does not", () => {
  const base = drive({ toMile: 60, stops: [] });
  const pressT = Math.round(base.timeAtMile(12));
  const late = drive({ toMile: 60, stops: [], pressT });
  const r = rig(late.batches);
  assert.equal(pub(r, pressT - MIN).state, "overdue");
  const f = pub(r, pressT + 20 * SEC);
  assert.equal(f.state, "live");
  assert.equal(f.start, pressT);
  assert.equal(r.engine.diag().startEstimated, true);

  const farPressT = Math.round(base.timeAtMile(45));
  const tooFar = drive({ toMile: 60, stops: [], pressT: farPressT });
  const r2 = rig(tooFar.batches);
  const g = pub(r2, farPressT + MIN);
  assert.equal(g.state, "overdue");
  assert.equal(g.pos, null);
  assert.equal(r2.engine.diag().start, null);
  assert.ok(preview(r2, farPressT + MIN).pos, "the preview shows it all the same");
  // The admin can still set the start by hand.
  r2.engine.onConfig(config([PRIMARY], { start: T0 }));
  const fixed = pub(r2, farPressT + 2 * MIN);
  assert.equal(fixed.start, T0);
  assert.equal(fixed.state, "live");
  assert.equal(r2.engine.diag().startKind, "admin");
});

test("7f. the provisional start follows the presses in the garage; once latched nothing moves it", () => {
  // Start pressed four minutes before pulling out; then Stop and Start again as the car leaves.
  const pressT = T0 - 4 * MIN;
  const sim = drive({ toMile: 60, stops: [], pressT });
  const repress = [
    eventBatch(PRIMARY, T0 - 10 * SEC + 300, [{ t: T0 - 10 * SEC, type: "stop" }]),
    eventBatch(PRIMARY, T0 - 5 * SEC + 300, [{ t: T0 - 5 * SEC, type: "start" }]),
  ];
  // Long after the car has left: Stop, Start and Reset on the phone.
  const tLate = Math.round(sim.timeAtMile(40));
  const lateEvents = [
    eventBatch(PRIMARY, tLate + 300, [{ t: tLate, type: "stop" }]),
    eventBatch(PRIMARY, tLate + 20 * SEC + 300, [{ t: tLate + 20 * SEC, type: "start" }]),
    eventBatch(PRIMARY, tLate + 60 * SEC + 300, [{ t: tLate + 60 * SEC, type: "reset" }]),
  ];
  const r = rig(mergeBatches(sim.batches, repress, lateEvents));

  const waiting = pub(r, pressT + 3 * MIN);
  assert.equal(waiting.start, pressT, "provisional: the press in the garage");
  assert.equal(waiting.state, "stopped");
  assert.ok(waiting.pos && kmFrom(waiting.pos, plan.start) < 0.2);
  assert.equal(r.engine.diag().startKind, "provisional");
  assert.equal(r.engine.pubState(PRIMARY, pressT + 3 * MIN), "live");

  const stopped = pub(r, T0 - 7 * SEC);
  assert.equal(stopped.start, null, "Stop in the garage ends the provisional run");

  const rolling = pub(r, T0 + 30 * SEC);
  assert.equal(rolling.start, T0 - 5 * SEC, "the latest press in the garage");
  assert.equal(rolling.state, "live");

  const out = pub(r, sim.timeAtMile(20));
  assert.equal(out.start, T0 - 5 * SEC);
  assert.equal(r.engine.diag().startKind, "latched");
  const nBefore = out.path.n;
  const epoch = out.path.epoch;

  const after = pub(r, tLate + 2 * MIN);
  assert.equal(after.start, T0 - 5 * SEC, "latched: later presses change nothing");
  assert.equal(after.state, "live");
  assert.ok(after.pos && after.path.n > nBefore);
  assert.equal(after.path.epoch, epoch);
  assert.equal(after.finish, null);
});

test("7g. only the primary phone's Start press counts — unless the primary never reports at all", () => {
  const primary = drive({ toMile: 40, stops: [] });
  const spare = drive({ toMile: 40, stops: [], dev: SPARE, driver: "Bob", pressT: T0 - 90 * SEC, offsetM: { north: 4, east: 0 } });
  // The spare is fiddled with on the way out, too.
  const tMid = Math.round(primary.timeAtMile(10));
  const fiddle = [eventBatch(SPARE, tMid + 300, [{ t: tMid, type: "stop" }]), eventBatch(SPARE, tMid + 9300, [{ t: tMid + 9 * SEC, type: "start" }])];
  const r = rig(mergeBatches(primary.batches, spare.batches, fiddle), [PRIMARY, SPARE]);
  assert.equal(pub(r, T0 - 30 * SEC).start, T0 - 90 * SEC, "before the primary says anything, the spare stands in");
  assert.equal(pub(r, T0 + 30 * SEC).start, T0, "the primary's press takes over as soon as it exists");
  const f = pub(r, primary.timeAtMile(30));
  assert.equal(f.start, T0);
  assert.equal(f.state, "live");
  assert.equal(f.driver?.name, "Joe");

  // The primary never sends a thing: the same rules apply to the phone that is filling in.
  const only = rig(spare.batches, [PRIMARY, SPARE]);
  const g = pub(only, primary.timeAtMile(30));
  assert.equal(g.start, T0 - 90 * SEC);
  assert.equal(g.state, "live");
  assert.equal(g.driver?.name, "Bob");
  assert.equal(only.engine.diag().startKind, "latched");
});

/** The garage pin, as the feed reports a car that is standing there with no usable fix of its own. */
function atGarage(t: number): NonNullable<Feed["pos"]> {
  return { lat: Math.round(plan.start.lat * 1e5) / 1e5, lon: Math.round(plan.start.lon * 1e5) / 1e5, hdg: null, t };
}

/**
 * The car driven BACK along the plan route to the garage at city pace, a fix every 5 s
 * (hand-made: the simulator only drives away from it). `northM` moves it off the route.
 */
function approach(t0: number, fromMile: number, o: { dev?: string; northM?: (mile: number) => number } = {}): { batches: StoredBatch[]; arriveT: number } {
  const mps = 9; // 20 mph
  const total = fromMile * 1609.344;
  const rows: [number, number, number, number][] = [];
  let sec = 0;
  for (let gone = 0; gone < total; gone += mps * 5, sec += 5) rows.push([sec, -gone, mps, o.northM ? o.northM(fromMile - gone / 1609.344) : 0]);
  rows.push([sec, -total, 0, 0]); // at the door
  return { batches: handFixes(t0, fromMile, rows, o.dev), arriveT: t0 + sec * SEC };
}

/** Six kilometres south of the route between miles 1 and 5 (eased out and back): clear of every plan route. */
function wanderSouth(mile: number): number {
  const ease = mile >= 3.5 ? (5 - mile) / 1.5 : mile >= 2.5 ? 1 : (mile - 1) / 1.5;
  return -6000 * Math.max(0, Math.min(1, ease));
}

for (const wander of [false, true]) {
  test(`7h. a test press on the way to the garage${wander ? ", then off every route," : ""} is not the start: the estimate gives way to the next press`, () => {
    const mile = 5;
    assert.ok(kmFrom(pointAtMile(centralIx, mile), plan.start) > 3 * ENGINE_TUNING.GARAGE_ZONE_KM, "well outside the garage zone");
    assert.ok(mile < ENGINE_TUNING.FALLBACK_ROAD_MI);
    const press = T0 - 55 * MIN; // inside the public window
    const back = approach(press + 5 * SEC, mile, wander ? { northM: wanderSouth } : {});
    assert.ok(back.arriveT < T0 - 20 * MIN);
    if (wander) {
      // For minutes the car is further from every plan route than the fallback reaches,
      // which is not the same as being on its way: it is still close to the garage.
      const clear = back.batches.filter((b) => plan.routes.every((route) => project(buildRouteIndex(route), b.pts[0][1], b.pts[0][2], null).offMi > ENGINE_TUNING.FALLBACK_OFF_MI + 0.5));
      assert.ok(clear.length > 24, `${clear.length} fixes clear of every route`);
    }
    const stopT = back.arriveT + 2 * MIN;
    const real = drive({ toMile: 40, stops: [] }); // Start pressed at T0, as the car pulls out
    const r = rig(
      mergeBatches(
        [eventBatch(PRIMARY, press + 300, [{ t: press, type: "start" }])],
        back.batches,
        [eventBatch(PRIMARY, stopT + 300, [{ t: stopT, type: "stop" }]), eventBatch(PRIMARY, stopT + MIN + 300, [{ t: stopT + MIN, type: "reset" }])],
        real.batches
      )
    );

    // The fallback as written: a press on a route near the garage starts the run, as an estimate.
    const testing = pub(r, press + MIN);
    assert.equal(testing.start, press);
    assert.equal(r.engine.diag().startKind, "estimated");
    const parked = pub(r, back.arriveT + MIN);
    assert.equal(parked.start, press, "only a press moves an estimate");
    assert.ok(parked.pos && kmFrom(parked.pos, plan.start) < 0.1);

    // Stop at the garage ends it. The page is back to the countdown.
    const stopped = pub(r, stopT + 10 * SEC);
    assert.equal(stopped.start, null, "Stop ends an estimated run");
    assert.equal(stopped.state, "pre");
    assert.equal(stopped.pos, null);
    assert.equal(stopped.path.n, 0);
    assert.equal(r.engine.pubState(PRIMARY, stopT + 10 * SEC), "armed");
    assert.equal(pub(r, T0 - MIN).start, null, "Reset changes nothing more");

    // The real Start, in the garage, is the start.
    const rolling = pub(r, T0 + 30 * SEC);
    assert.equal(rolling.start, T0);
    assert.equal(rolling.state, "live");
    const at20 = Math.round(real.timeAtMile(20));
    const out = pub(r, at20);
    assert.equal(out.start, T0);
    assert.equal(r.engine.diag().startKind, "latched");
    assert.equal(r.engine.diag().startEstimated, false);
    within(out.mi?.done ?? 0, 20, 0.5, "the miles are the real drive's");
    assert.ok(Math.abs(time(out).aheadS) <= 180, `on plan, not ${time(out).aheadS} s off it`);
    within(out.path.n, (at20 - T0) / (20 * SEC), 3, "nothing of the drive to the garage is in the path");
    // While the test run lasted, a car that had gained no miles showed no average speed.
    assert.equal(parked.speed.avg, null);
  });
}

test("7h2. a test press with no Stop after it, and one on the spare phone: the primary's Start in the garage replaces either", () => {
  const press = T0 - 50 * MIN;
  const real = drive({ toMile: 40, stops: [] });
  const at20 = Math.round(real.timeAtMile(20));

  // The primary's own test press, left running. Pressing Start again as the car pulls out is enough.
  const back = approach(press + 5 * SEC, 5);
  const a = rig(mergeBatches([eventBatch(PRIMARY, press + 300, [{ t: press, type: "start" }])], back.batches, real.batches));
  assert.equal(pub(a, T0 - MIN).start, press);
  assert.equal(pub(a, T0 + 30 * SEC).start, T0);
  assert.equal(pub(a, at20).start, T0);
  assert.equal(a.engine.diag().startKind, "latched");

  // The spare is pressed on the way in while the primary, with no run yet, only sends heartbeats.
  const spareBack = approach(press + 5 * SEC, 5, { dev: SPARE });
  const heartbeats: StoredBatch[] = [];
  for (let t = T0 - HOUR; t < T0; t += 30 * SEC) heartbeats.push(eventBatch(PRIMARY, t, []));
  const b = rig(mergeBatches([eventBatch(SPARE, press + 300, [{ t: press, type: "start" }])], spareBack.batches, heartbeats, real.batches), [PRIMARY, SPARE]);
  const standIn = pub(b, T0 - MIN);
  assert.equal(standIn.start, press, "until the primary has a run of its own, the spare stands in");
  assert.equal(b.engine.diag().startKind, "estimated");
  assert.equal(pub(b, T0 + 30 * SEC).start, T0, "the primary's own press, in the garage, takes over");
  const out = pub(b, at20);
  assert.equal(out.start, T0);
  assert.equal(b.engine.diag().startKind, "latched");
  assert.ok(Math.abs(time(out).aheadS) <= 180);
  within(out.mi?.done ?? 0, 20, 0.5, "miles");

  // The other approved phone is not in the car: it waits at the hotel. With the car parked
  // and its own phone quiet, that phone's fixes are taken for the car's; being 2,400 miles
  // "past the fallback's reach" in no time, they settle nothing, and Stop in the garage
  // still ends the test run.
  const stopT = back.arriveT + 12 * MIN;
  const c = rig(
    mergeBatches(
      [eventBatch(PRIMARY, press + 300, [{ t: press, type: "start" }])],
      back.batches,
      atHotel(back.arriveT + 2 * MIN, back.arriveT + 10 * MIN),
      [eventBatch(PRIMARY, stopT + 300, [{ t: stopT, type: "stop" }])],
      real.batches
    ),
    [PRIMARY, SPARE]
  );
  const confused = pub(c, back.arriveT + 9 * MIN);
  assert.ok(confused.pos && kmFrom(confused.pos, plan.finish) < 0.3, "the hotel phone's position is on the page");
  assert.equal(confused.start, press);
  assert.equal(confused.finish, null);
  assert.equal(pub(c, stopT + 10 * SEC).start, null, "the estimate was still open");
  assert.equal(pub(c, at20).start, T0);
  assert.equal(c.engine.diag().startKind, "latched");
});

test("7i. an estimated start stays open to the phone's presses near the garage and latches once the car is on its way", () => {
  const base = drive({ toMile: 70, stops: [] });
  const pressT = Math.round(base.timeAtMile(8));
  const late = drive({ toMile: 70, stops: [], pressT });
  // Stop and Start again at mile 20 (inside the fallback's reach) and at mile 33: past it by
  // road, though not yet so far from the garage that it could be nowhere else.
  const inReach = Math.round(base.timeAtMile(20));
  const past = Math.round(base.timeAtMile(33));
  const reach = ENGINE_TUNING.FALLBACK_ROAD_MI;
  assert.ok(20 < reach && 33 > reach + 2);
  const at33 = pointAtMile(centralIx, 33);
  assert.ok(haversineMiles(at33.lat, at33.lon, plan.start.lat, plan.start.lon) < reach + ENGINE_TUNING.FALLBACK_OFF_MI);
  const pressAgain = (t: number): StoredBatch[] => [
    eventBatch(PRIMARY, t + 300, [{ t, type: "stop" }]),
    eventBatch(PRIMARY, t + 10 * SEC + 300, [{ t: t + 10 * SEC, type: "start" }]),
  ];
  const r = rig(mergeBatches(late.batches, pressAgain(inReach), pressAgain(past), [eventBatch(PRIMARY, past + MIN + 300, [{ t: past + MIN, type: "reset" }])]));

  assert.equal(pub(r, inReach - MIN).start, pressT);
  assert.equal(r.engine.diag().startKind, "estimated");
  assert.equal(pub(r, inReach + 5 * SEC).start, null, "Stop ends an estimated start that has not latched");
  const second = pub(r, inReach + 40 * SEC);
  assert.equal(second.start, inReach + 10 * SEC, "and a press that is still near the garage is the new estimate");
  assert.equal(second.state, "live");
  assert.equal(r.engine.diag().startKind, "estimated");

  // Past the fallback's reach it has latched: Stop, Start and Reset change nothing.
  const before = pub(r, past - MIN);
  const after = pub(r, past + 2 * MIN);
  assert.equal(after.start, inReach + 10 * SEC);
  assert.equal(after.state, "live");
  assert.ok(after.path.n > before.path.n);
  assert.equal(after.path.epoch, before.path.epoch);
  assert.equal(after.finish, null);
  assert.equal(r.engine.diag().startEstimated, true, "still flagged as an estimate, for the operator to correct");
});

test("7i2. off every route, an estimated start stays open until the car is too far from the garage to be coming back", () => {
  const base = drive({ toMile: 70, stops: [] });
  const pressT = Math.round(base.timeAtMile(12));
  // From mile 26 to mile 60 the car runs 6 km to the side of the route (another road out).
  const detour = { fromT: Math.round(base.timeAtMile(26)), toT: Math.round(base.timeAtMile(60)), northM: 6000, rampS: 120 };
  const sim = drive({ toMile: 70, stops: [], pressT, detours: [detour] });
  const offRoutes = (mile: number): { off: number; garageMi: number } => {
    const p = sim.fixes.find((f) => f[0] >= base.timeAtMile(mile))!;
    return {
      off: Math.min(...plan.routes.map((route) => project(buildRouteIndex(route), p[1], p[2], null).offMi)),
      garageMi: haversineMiles(p[1], p[2], plan.start.lat, plan.start.lon),
    };
  };
  const far = ENGINE_TUNING.FALLBACK_ROAD_MI + ENGINE_TUNING.FALLBACK_OFF_MI;
  // At mile 31 it is off every route and still within reach of the garage; at mile 45 it is not.
  const near = offRoutes(31);
  const gone = offRoutes(45);
  assert.ok(near.off > ENGINE_TUNING.FALLBACK_OFF_MI + 0.5 && near.garageMi < far - 2, JSON.stringify(near));
  assert.ok(gone.off > ENGINE_TUNING.FALLBACK_OFF_MI + 0.5 && gone.garageMi > far + 2, JSON.stringify(gone));

  for (const [mile, latched] of [[31, false], [45, true]] as const) {
    const stopT = Math.round(base.timeAtMile(mile));
    const r = rig(mergeBatches(sim.batches, [eventBatch(PRIMARY, stopT + 300, [{ t: stopT, type: "stop" }])]));
    assert.equal(pub(r, stopT - 10 * SEC).start, pressT);
    assert.equal(r.engine.diag().startKind, "estimated");
    const f = pub(r, stopT + MIN);
    if (latched) {
      assert.equal(f.start, pressT, `a Stop press at mile ${mile} changes nothing: the start has latched`);
      assert.equal(f.state, "live");
      // Six kilometres from every route is within OFF_FLAG_MI: not yet "off route" on the
      // page (it was, at the old 3 miles), though far enough to be out of the fallback's reach.
      assert.equal(f.route?.offRoute, false);
    } else {
      assert.equal(f.start, null, `a Stop press at mile ${mile} still ends it: off the routes near the garage is not "on its way"`);
    }
  }
});

test("7k. Start in the garage is live at once, at the garage pin, and never 'lost' before the car has moved", () => {
  const garage = plan.start;
  const fixAt = (t: number, acc = 10): StoredBatch => oneFix(PRIMARY, t, garage.lat, garage.lon, 0, acc);

  // (a) The phone's one fix is stamped two seconds BEFORE the press (a parked phone sends no
  //     more until it moves), and the car pulls out six minutes later.
  {
    const out = drive({ departT: T0 + 365 * SEC, pressT: null, toMile: 10, stops: [] });
    const r = rig(mergeBatches([fixAt(T0 - 2 * SEC)], [eventBatch(PRIMARY, T0 + 300, [{ t: T0, type: "start" }])], out.batches));
    for (const sec of [5, 30, 100]) {
      const f = pub(r, T0 + sec * SEC);
      assert.equal(f.start, T0, `the press is the start ${sec} s after it`);
      assert.equal(f.state, "live");
      assert.deepEqual(f.pos, atGarage(T0), "shown at the garage");
      assert.equal(f.path.n, 0, "with no path yet");
      assert.deepEqual(f.mi, { done: 0, left: central.miles });
      assert.equal(r.engine.pubState(PRIMARY, T0 + sec * SEC), "live", "the panel reads 'Live on site'");
      assert.equal(r.engine.diag().startKind, "provisional");
    }
    for (const sec of [125, 200, 360]) {
      const f = pub(r, T0 + sec * SEC);
      assert.equal(f.state, "stopped", `standing in the garage, not lost, ${sec} s after the press`);
      assert.deepEqual(f.pos, atGarage(T0));
      assert.equal(f.speed.now, 0);
      assert.equal(f.start, T0);
      within(time(f).aheadS, ON_PLAN_S - sec, 10, "the wait counts against the plan, as for any car standing at the start");
    }
    const moving = pub(r, T0 + 380 * SEC);
    assert.equal(moving.state, "live");
    assert.equal(moving.start, T0);
    assert.ok(moving.pos && moving.pos.t > T0 + 360 * SEC && moving.path.n > 0, "its own fixes take over");
    const away = pub(r, out.timeAtMile(8));
    assert.equal(away.start, T0);
    assert.equal(r.engine.diag().startKind, "latched");
  }

  // (b) An indoor garage: nothing but coarse fixes until the car is out in the street.
  {
    const pressT = T0 - 4 * MIN;
    const firstGood = drive({ toMile: 10, stops: [] }).timeAtMile(0.6);
    const sim = drive({ toMile: 10, stops: [], pressT, jitter: { everyS: 30, meters: 10 }, coarse: [{ fromT: pressT, toT: firstGood, accM: 150 }] });
    assert.ok(sim.fixes.filter((p) => p[0] < T0).length >= 5, "the phone uploads fixes all the while");
    const r = rig(sim.batches);
    for (let now = pressT + 5 * SEC; now < firstGood; now += 15 * SEC) {
      const f = pub(r, now);
      assert.equal(f.start, pressT);
      assert.equal(f.state, now - pressT >= ENGINE_TUNING.STOPPED_AFTER_MS ? "stopped" : "live", `never lost (+${(now - pressT) / SEC} s)`);
      assert.deepEqual(f.pos, atGarage(pressT), "a coarse fix is never the position: the garage is");
      assert.equal(f.path.n, 0);
    }
    const f = pub(r, firstGood + 15 * SEC);
    assert.equal(f.state, "live");
    assert.ok(f.pos && f.pos.t >= firstGood);
  }

  // (c) Stop and Start again in the garage, the car still parked: the new run is there at once.
  {
    const first = T0 - 10 * MIN;
    const stopT = T0 - 5 * MIN;
    const again = T0 - 4 * MIN;
    const out = drive({ departT: T0 + MIN, pressT: null, toMile: 10, stops: [] });
    const r = rig(
      mergeBatches(
        [eventBatch(PRIMARY, first + 300, [{ t: first, type: "start" }]), fixAt(first + SEC)],
        [eventBatch(PRIMARY, stopT + 300, [{ t: stopT, type: "stop" }]), eventBatch(PRIMARY, again + 300, [{ t: again, type: "start" }])],
        out.batches
      )
    );
    assert.equal(pub(r, stopT - MIN).start, first);
    assert.equal(pub(r, stopT + 30 * SEC).start, null, "Stop ends the provisional run");
    const states: string[] = [];
    for (let now = again + 5 * SEC; now <= T0 + 50 * SEC; now += 5 * SEC) {
      const f = pub(r, now);
      assert.equal(f.start, again, `the second press is the start ${(now - again) / SEC} s after it`);
      assert.deepEqual(f.pos, atGarage(again));
      if (states[states.length - 1] !== f.state) states.push(f.state);
    }
    assert.deepEqual(states, ["live", "stopped"], "live, then standing: never dark, never lost");
    assert.equal(pub(r, out.timeAtMile(8)).start, again);
    assert.equal(r.engine.diag().startKind, "latched");
  }
});

test("7k2. a press begun 'in the garage' is taken back when its first fix shows the car had left unseen", () => {
  const garage = plan.start;
  const seen = T0 - 100 * MIN;
  // A fix in the garage early in the window, Stop, and then nothing: the phone is not
  // recording while the car is driven away. Start is pressed again miles down the road.
  const earlier = [
    eventBatch(PRIMARY, seen + 300, [{ t: seen, type: "start" }]),
    oneFix(PRIMARY, seen + SEC, garage.lat, garage.lon, 0, 10),
    eventBatch(PRIMARY, seen + MIN + 300, [{ t: seen + MIN, type: "stop" }]),
  ];
  const base = drive({ toMile: 70, stops: [] });
  for (const [mile, kind] of [[12, "estimated"], [45, null]] as const) {
    const pressT = Math.round(base.timeAtMile(mile));
    const late = drive({ toMile: 70, stops: [], pressT });
    // The fixes begin a few seconds after the press here, so the press is seen on its own first.
    const batches = mergeBatches(earlier, late.batches.map((b) => ({ ...b, pts: b.pts.filter((p) => p[0] >= pressT + 20 * SEC) })));
    const r = rig(batches);
    assert.equal(pub(r, pressT - MIN).start, null);
    const begun = pub(r, pressT + 15 * SEC);
    assert.equal(begun.start, pressT, "begun at once: the car was last seen in the garage");
    assert.deepEqual(begun.pos, atGarage(pressT));
    const placed = pub(r, pressT + MIN);
    if (kind === null) {
      assert.equal(placed.start, null, `mile ${mile} is too far for the fallback: no start, as for any press made out there`);
      assert.equal(placed.pos, null);
      assert.equal(r.engine.diag().start, null);
    } else {
      assert.equal(placed.start, pressT, `mile ${mile} is within the fallback's reach: the press stands, as an estimate`);
      assert.ok(placed.pos && kmFrom(placed.pos, garage) > 5, "at the car's own position");
      assert.equal(r.engine.diag().startKind, kind);
    }
  }
});

test("7k3. a press no fix has placed yet is not latched by the spare phone's fixes", () => {
  const garage = plan.start;
  const seen = T0 - 100 * MIN;
  // As 7k2: the primary was last seen in the garage, then driven away without recording.
  const earlier = [
    eventBatch(PRIMARY, seen + 300, [{ t: seen, type: "start" }]),
    oneFix(PRIMARY, seen + SEC, garage.lat, garage.lon, 0, 10),
    eventBatch(PRIMARY, seen + MIN + 300, [{ t: seen + MIN, type: "stop" }]),
  ];
  // Start is pressed on it three miles out, and its own first fix comes 150 s later. The
  // spare, in the same car, has been reporting since the real departure.
  const base = drive({ toMile: 40, stops: [] });
  const pressT = Math.round(base.timeAtMile(3));
  const primary = drive({ toMile: 40, stops: [], pressT });
  const spare = drive({ toMile: 40, stops: [], dev: SPARE, driver: "Bob", offsetM: { north: 4, east: 0 } });
  const stopT = pressT + 4 * MIN;
  const r = rig(
    mergeBatches(
      earlier,
      primary.batches.map((b) => ({ ...b, pts: b.pts.filter((p) => p[0] >= pressT + 150 * SEC) })),
      spare.batches,
      [eventBatch(PRIMARY, stopT + 300, [{ t: stopT, type: "stop" }])]
    ),
    [PRIMARY, SPARE]
  );
  assert.equal(pub(r, pressT - MIN).start, null, "the spare's own press does not count: the primary has spoken");
  const begun = pub(r, pressT + 2 * MIN);
  assert.equal(begun.start, pressT, "begun at once, where the primary was last seen");
  assert.ok(begun.pos && kmFrom(begun.pos, garage) > ENGINE_TUNING.GARAGE_ZONE_KM, "the spare shows the car well outside the garage zone");
  assert.equal(r.engine.diag().startKind, "provisional", "which latches nothing: the press has not been placed");
  const placed = pub(r, pressT + 3 * MIN);
  assert.equal(placed.start, pressT);
  assert.equal(r.engine.diag().startKind, "estimated", "the primary's own first fix places it on the road: an estimate");
  assert.equal(pub(r, stopT + 10 * SEC).start, null, "still open to the primary's presses");
});

test("7l. the primary has no GPS at all: its press starts the run, the spare's fixes carry and latch it", () => {
  // The spare is pressed first and stands in; the primary's press at T0 is the start. The
  // primary never produces a fix (heartbeats only).
  const spare = drive({ toMile: 120, stops: [], dev: SPARE, driver: "Bob", pressT: T0 - 90 * SEC, offsetM: { north: 4, east: 0 } });
  const heartbeats: StoredBatch[] = [];
  for (let t = T0 - 5 * MIN; t < T0 + 100 * MIN; t += 30 * SEC) heartbeats.push(eventBatch(PRIMARY, t + 7, []));
  const tLate = T0 + HOUR;
  const presses = [
    eventBatch(PRIMARY, T0 + 300, [{ t: T0, type: "start" }]),
    eventBatch(PRIMARY, tLate + 300, [{ t: tLate, type: "stop" }]),
    eventBatch(PRIMARY, tLate + 20 * SEC + 300, [{ t: tLate + 20 * SEC, type: "start" }]),
  ];
  const r = rig(mergeBatches(presses, heartbeats, spare.batches), [PRIMARY, SPARE]);
  assert.equal(pub(r, T0 - 30 * SEC).start, T0 - 90 * SEC, "the spare stands in until the primary says anything");

  // No dark spell after the press, and the path begins at the garage door.
  for (let now = T0 + 5 * SEC; now <= T0 + 5 * MIN; now += 5 * SEC) {
    const f = pub(r, now);
    assert.equal(f.start, T0, `the primary's press is the start at +${(now - T0) / SEC} s`);
    assert.ok(f.state === "live" || f.state === "stopped", f.state);
    assert.ok(f.pos);
  }
  const first = r.engine.path(0, T0 + 5 * MIN, { preview: false }).pts[0];
  assert.ok(kmFrom({ lat: first[1], lon: first[0] }, plan.start) < 0.2, "the first mile of the path is there");

  // The spare's fixes, the only ones there are, latch the start once the car is out of the zone.
  const out = pub(r, spare.timeAtMile(5));
  assert.equal(out.start, T0);
  assert.equal(r.engine.diag().startKind, "latched");

  // So an hour on, Stop and Start on the primary change nothing.
  const before = pub(r, tLate - MIN);
  const after = pub(r, tLate + 10 * MIN);
  assert.equal(after.start, T0);
  assert.equal(after.state, "live");
  assert.ok(after.path.n > before.path.n);
  assert.equal(after.path.epoch, before.path.epoch);
  assert.ok(Math.abs(time(after).aheadS) <= 180, `ahead/behind ${time(after).aheadS} s`);
  assert.ok(after.speed.avg !== null && after.speed.avg > 60 && after.speed.avg < 85, `average ${after.speed.avg} mph`);
  assert.equal(after.driver?.name, "Bob");
});

test("7l2. the primary's GPS dies in the garage after one fix: the spare still latches the start", () => {
  const pressT = T0 - 2 * MIN;
  const primary = drive({ toMile: 60, stops: [], pressT, gpsPauses: [{ fromT: pressT + SEC, toT: T0 + 10 * HOUR }] });
  assert.equal(primary.fixes.length, 1, "one fix, in the garage, as Start was pressed");
  const spare = drive({ toMile: 60, stops: [], dev: SPARE, driver: "Bob", pressT: T0 - 60 * SEC, offsetM: { north: 4, east: 0 } });
  const tLate = Math.round(spare.timeAtMile(40));
  const fiddle = [eventBatch(PRIMARY, tLate + 300, [{ t: tLate, type: "stop" }]), eventBatch(PRIMARY, tLate + 15 * SEC + 300, [{ t: tLate + 15 * SEC, type: "start" }])];
  const r = rig(mergeBatches(primary.batches, spare.batches, fiddle), [PRIMARY, SPARE]);
  const parked = pub(r, T0 - 30 * SEC);
  assert.equal(parked.start, pressT);
  assert.equal(r.engine.diag().startKind, "provisional");
  const out = pub(r, spare.timeAtMile(5));
  assert.equal(out.start, pressT);
  assert.ok(positionFrom(out, spare), "the spare supplies the position");
  assert.equal(out.driver?.name, "Joe", "who is driving is still the primary's word: it named its driver");
  assert.equal(r.engine.diag().startKind, "latched", "the car left the garage zone, as the spare saw it");
  const after = pub(r, tLate + 5 * MIN);
  assert.equal(after.start, pressT, "so the primary's later presses change nothing");
  assert.equal(after.state, "live");
  assert.ok(after.mi && after.mi.done > 40);
});

test("7m. dead GPS in an indoor garage: a Start press no fix could place for minutes is still the start, flagged as an estimate", () => {
  // Start pressed at T0 with no fix before it or for minutes after. The car pulls out two
  // and a half minutes later and the phone's first fix comes at about +4:00, at mile 0.5,
  // still inside the garage zone. (Were the start that first fix, latched, the car would
  // read 95 s ahead when it is some 150 s behind.)
  const firstMile = 0.5;
  assert.ok(kmFrom(pointAtMile(centralIx, firstMile), plan.start) < ENGINE_TUNING.GARAGE_ZONE_KM, "mile 0.5 is in the garage zone");
  const departT = T0 + 150 * SEC;
  const dark = drive({ toMile: 40, stops: [], pressT: T0, departT, gpsFromMile: firstMile });
  const seen = drive({ toMile: 40, stops: [], pressT: T0, departT }); // the same drive, with GPS in the garage
  const firstFixT = dark.fixes[0][0];
  assert.ok(firstFixT - T0 > ENGINE_TUNING.START_PLACE_MS + 30 * SEC, `the first fix comes ${(firstFixT - T0) / SEC} s after the press`);
  const r = rig(dark.batches);
  const truth = rig(seen.batches);
  assert.equal(pub(r, firstFixT - 20 * SEC).start, null, "nothing to show before the first fix");
  const first = pub(r, firstFixT + 20 * SEC);
  assert.equal(first.start, T0, "the start is the press, not the first fix");
  assert.equal(first.state, "live");
  assert.deepEqual([r.engine.diag().startKind, r.engine.diag().startEstimated], ["estimated", true], "flagged for the operator to check");
  assert.equal(r.engine.pubState(PRIMARY, firstFixT + 20 * SEC), "live");
  for (const mile of [1, 5, 20, 35]) {
    const now = Math.round(dark.timeAtMile(mile));
    const a = pub(r, now);
    const b = pub(truth, now);
    assert.equal(a.start, T0);
    within(time(a).aheadS, time(b).aheadS, 5, `ahead/behind at mile ${mile}, against the same drive with GPS in the garage`);
    within(time(a).aheadS, ON_PLAN_S - (departT - T0) / SEC, 10, `ahead/behind at mile ${mile}: behind plan, as the car is, by what it pulled out late`);
    assert.deepEqual([a.time?.elapsedS, a.time?.eta], [b.time?.elapsedS, b.time?.eta]);
  }
  assert.equal(r.engine.diag().startKind, "estimated", "still flagged once it has latched");
  assert.equal(truth.engine.diag().startKind, "latched");
  // Once out of the zone a press changes nothing, as for any start that has latched.
  const tLate = Math.round(dark.timeAtMile(30));
  const r2 = rig(mergeBatches(dark.batches, [eventBatch(PRIMARY, tLate + 300, [{ t: tLate, type: "stop" }])]));
  assert.equal(pub(r2, tLate + MIN).start, T0);

  // The first fix finds the car still parked (GPS back at +4:00, away at +6:00): the press,
  // an estimate, and the car standing there since it (not since that fix).
  const parked = drive({ toMile: 20, stops: [], pressT: T0, departT: T0 + 6 * MIN, jitter: { everyS: 30, meters: 5 }, gpsPauses: [{ fromT: T0 - MIN, toT: T0 + 4 * MIN }] });
  assert.equal(parked.fixes[0][0], T0 + 4 * MIN);
  const p = rig(parked.batches);
  assert.equal(pub(p, T0 + 3.5 * MIN).start, null);
  const waiting = pub(p, T0 + 5 * MIN);
  assert.deepEqual([waiting.start, waiting.state, waiting.stateSince], [T0, "stopped", T0]);
  assert.equal(p.engine.diag().startKind, "estimated");
  assert.equal(pub(p, Math.round(parked.timeAtMile(5))).start, T0);

  // Not a press that a fix had something to say about: one shortly before it, outside the
  // zone (the car was coming in). The press is let go as before, and the car's arrival in
  // the zone is the start.
  const coming = pointAtMile(centralIx, 2);
  const before = oneFix(PRIMARY, T0 - MIN, coming.lat, coming.lon, 12, 10);
  const r3 = rig(mergeBatches([before], dark.batches));
  const g = pub(r3, firstFixT + 20 * SEC);
  assert.equal(g.start, firstFixT, "the moment the car was seen in the zone, as the rule has it");
  assert.notEqual(r3.engine.diag().startKind, "estimated");
  // Nor a press whose first fix after it is outside the zone: that is the fallback's (7d).
  const out = drive({ toMile: 40, stops: [], pressT: T0, departT, gpsFromMile: 1.3 });
  const r4 = rig(out.batches);
  assert.equal(pub(r4, out.fixes[0][0] + 20 * SEC).start, T0);
  assert.equal(r4.engine.diag().startKind, "estimated");
});

test("7m2. a primary with no GPS at all, pressed before the spare: the spare's fix in the garage places the primary's press", () => {
  // The primary sends heartbeats and its Start press at T0, and never a fix. The spare in
  // the same car is pressed half a minute later and reports from then on, parked until the
  // car pulls out at +2:00. (With the spare pressed first, 7l, it stood in from the start.)
  const heartbeats: StoredBatch[] = [];
  for (let t = T0 - 10 * MIN; t < T0 + 100 * MIN; t += 30 * SEC) heartbeats.push(eventBatch(PRIMARY, t + 7, []));
  const press = [eventBatch(PRIMARY, T0 + 300, [{ t: T0, type: "start" }])];
  const spareOpts = { toMile: 60, stops: [] as SimOptions["stops"], dev: SPARE, driver: "Bob", pressT: T0 + 30 * SEC, offsetM: { north: 4, east: 0 } };
  const spare = drive({ ...spareOpts, departT: T0 + 2 * MIN });
  const r = rig(mergeBatches(heartbeats, press, spare.batches), [PRIMARY, SPARE]);
  assert.equal(pub(r, T0 + 20 * SEC).start, null, "until a fix places it");
  const placed = pub(r, T0 + 45 * SEC);
  assert.equal(placed.start, T0, "the primary's press, placed by the spare's fix in the garage");
  assert.deepEqual(placed.pos && kmFrom(placed.pos, plan.start) < 0.2, true);
  assert.equal(r.engine.pubState(PRIMARY, T0 + 45 * SEC), "live", "the primary's panel reads 'Live on site'");
  assert.equal(r.engine.diag().startKind, "provisional");
  const out = pub(r, Math.round(spare.timeAtMile(10)));
  assert.equal(out.start, T0, "the spare's own press never counted");
  assert.ok(positionFrom(out, spare));
  assert.equal(r.engine.diag().startKind, "latched", "the spare's fixes latch it once the car is out of the zone (7l)");
  within(time(out).aheadS, ON_PLAN_S - 120, 15, "two minutes behind: it pulled out at +2:00");

  // The spare's GPS is dead in the garage as well: its first fix comes four minutes after the
  // primary's press, the car still parked. The primary's press, as an estimate (7m).
  const late = drive({ ...spareOpts, departT: T0 + 6 * MIN, jitter: { everyS: 30, meters: 5 }, gpsPauses: [{ fromT: T0, toT: T0 + 4 * MIN }] });
  assert.equal(late.fixes[0][0], T0 + 4 * MIN);
  const r2 = rig(mergeBatches(heartbeats, press, late.batches), [PRIMARY, SPARE]);
  assert.equal(pub(r2, T0 + 3.5 * MIN).start, null);
  const waiting = pub(r2, T0 + 5 * MIN);
  assert.deepEqual([waiting.start, waiting.state, waiting.stateSince], [T0, "stopped", T0]);
  assert.equal(r2.engine.diag().startKind, "estimated");
  assert.equal(pub(r2, Math.round(late.timeAtMile(10))).start, T0);

  // A spare that is not in the car (waiting at the hotel) places nothing: its fixes are
  // nowhere near the garage. The page stays dark until the operator sets the start, as before.
  const r3 = rig(mergeBatches(heartbeats, press, atHotel(T0 + 30 * SEC, T0 + 20 * MIN)), [PRIMARY, SPARE]);
  assert.equal(pub(r3, T0 + 10 * MIN).start, null);
  assert.equal(r3.engine.pubState(PRIMARY, T0 + 10 * MIN), "armed");
  // Nor does a phone stand in once the primary has a fix of its own: then the primary's
  // fixes place its presses (a primary whose only fix is outside the zone, a minute before).
  const away = pointAtMile(centralIx, 6);
  const own = oneFix(PRIMARY, T0 - MIN, away.lat, away.lon, 0, 10);
  const r4 = rig(mergeBatches([own], heartbeats, press, spare.batches), [PRIMARY, SPARE]);
  assert.equal(pub(r4, T0 + 45 * SEC).start, null, "the primary's own last fix, outside the zone, has the say");
});

test("7m3. a spare reporting from the garage zone does not make a test press elsewhere the start: the primary's own first fix has the say", () => {
  // Say that inside the public window someone has the spare at the garage, 300 m from it,
  // reporting every 20 s (or it reported there and went quiet five minutes before the press).
  // The primary, with no fix yet in the window, is pressed for a test elsewhere (on the route
  // six miles out, or 3 km away), gets its first fix 20 s, 60 s or four minutes later (a good
  // one, or coarse indoors) and is stopped four minutes after that. The real Start is pressed
  // at T0 in the garage. (Without this rule, the spare's fix could place the test press in the
  // garage. Or the run begun at the press, because the spare had last seen the car there,
  // could stand after three minutes, and the primary's first fix outside the zone would
  // latch it: the start 90 minutes early, "Live on site" after the Stop, the real press
  // ignored.)
  const garage = plan.start;
  const spareAt = { lat: garage.lat - 0.3 / 111.32, lon: garage.lon };
  assert.ok(kmFrom(spareAt, garage) < ENGINE_TUNING.GARAGE_ZONE_KM);
  const sites: [string, { lat: number; lon: number }][] = [
    ["on the route at mile 6", pointAtMile(centralIx, 6)],
    ["3 km from the garage", { lat: garage.lat + 3 / 111.32, lon: garage.lon }],
  ];
  const press = T0 - 90 * MIN;
  const spares: [string, StoredBatch[]][] = [
    ["spare reporting", standingPhone({ dev: SPARE, lat: spareAt.lat, lon: spareAt.lon, fromT: T0 - 150 * MIN, toT: T0 - 30 * MIN, press: false, everyS: 20 })],
    ["spare quiet", standingPhone({ dev: SPARE, lat: spareAt.lat, lon: spareAt.lon, fromT: T0 - 150 * MIN, toT: press - 5 * MIN, press: false, everyS: 60 })],
  ];
  const real = drive({ toMile: 30, stops: [] });
  const at20 = Math.round(real.timeAtMile(20));
  for (const [name, site] of sites) {
    assert.ok(kmFrom(site, garage) > ENGINE_TUNING.GARAGE_ZONE_KM + 1, `${name}: well outside the garage zone`);
    for (const [spareHow, spare] of spares) {
      for (const firstS of [20, 60, 240]) {
        for (const acc of [10, 150]) {
          const what = `${spareHow}, ${name}, first fix +${firstS} s${acc > ENGINE_TUNING.COARSE_ACC_M ? ", coarse" : ""}`;
          const stopT = press + (firstS + 240) * SEC;
          const testRun: StoredBatch[] = [eventBatch(PRIMARY, press + 300, [{ t: press, type: "start" }])];
          for (let t = press + firstS * SEC; t < stopT; t += 10 * SEC) testRun.push(oneFix(PRIMARY, t, site.lat, site.lon, 0.2, acc));
          testRun.push(eventBatch(PRIMARY, stopT + 300, [{ t: stopT, type: "stop" }]));
          const r = rig(mergeBatches(spare, testRun, real.batches), [PRIMARY, SPARE]);
          pub(r, press + (firstS + 40) * SEC);
          assert.notEqual(r.engine.diag().startKind, "latched", `${what}: the test press has not latched`);
          assert.equal(pub(r, stopT + 30 * SEC).start, null, `${what}: Stop ends the test run`);
          assert.equal(r.engine.pubState(PRIMARY, stopT + 30 * SEC), "armed", `${what}: the panel no longer reads 'Live on site'`);
          assert.equal(pub(r, T0 + 30 * SEC).start, T0, `${what}: the real press is the start`);
          const out = pub(r, at20);
          assert.deepEqual([out.start, r.engine.diag().startKind], [T0, "latched"], what);
          assert.ok(Math.abs(time(out).aheadS) <= 180, `${what}: ahead/behind ${time(out).aheadS} s`);
        }
      }
    }
  }

  // A spare that is in the car still places a GPS-less primary's press (7m2), whether the
  // primary's GPS comes back in the zone or out on the road: the same start, latched.
  const heartbeats: StoredBatch[] = [];
  for (let t = T0 - 10 * MIN; t < T0 + HOUR; t += 30 * SEC) heartbeats.push(eventBatch(PRIMARY, t + 7, []));
  const inCar = drive({ toMile: 30, stops: [], dev: SPARE, driver: "Bob", pressT: T0 + 30 * SEC, departT: T0 + 2 * MIN, offsetM: { north: 4, east: 0 } });
  for (const mile of [0.5, 2]) {
    const primary = drive({ toMile: 30, stops: [], pressT: null, departT: T0 + 2 * MIN, gpsFromMile: mile });
    assert.ok(primary.fixes[0][0] > T0 + 45 * SEC);
    const r = rig(mergeBatches(heartbeats, [eventBatch(PRIMARY, T0 + 300, [{ t: T0, type: "start" }])], inCar.batches, primary.batches), [PRIMARY, SPARE]);
    assert.equal(pub(r, T0 + 45 * SEC).start, T0, `GPS back at mile ${mile}: placed by the spare`);
    const out = pub(r, Math.round(primary.timeAtMile(20)));
    assert.deepEqual([out.start, r.engine.diag().startKind], [T0, "latched"], `GPS back at mile ${mile}`);
  }
  // The price of the rule: had the spare gone quiet in the zone (its GPS dead as well) and the
  // primary's own first fix come out on the road before the spare saw the car leave, the
  // two cannot be told from two phones apart. The start is the same press all the same, as
  // the fallback's estimate, flagged for the operator.
  const quiet = drive({ toMile: 30, stops: [], dev: SPARE, driver: "Bob", pressT: T0 + 30 * SEC, departT: T0 + 2 * MIN, offsetM: { north: 4, east: 0 }, gpsPauses: [{ fromT: T0 + 150 * SEC, toT: T0 + HOUR }] });
  const late = drive({ toMile: 30, stops: [], pressT: null, departT: T0 + 2 * MIN, gpsFromMile: 2 });
  const r = rig(mergeBatches(heartbeats, [eventBatch(PRIMARY, T0 + 300, [{ t: T0, type: "start" }])], quiet.batches, late.batches), [PRIMARY, SPARE]);
  assert.equal(pub(r, T0 + 45 * SEC).start, T0);
  const out = pub(r, Math.round(late.timeAtMile(20)));
  assert.deepEqual([out.start, r.engine.diag().startKind], [T0, "estimated"]);
  within(time(out).aheadS, ON_PLAN_S - 120, 15, "two minutes behind: it pulled out at +2:00");
});

test("7m4. an indoor test press 2 km from the garage is not the start: a cell fix is in the garage zone only when it is inside by more than its accuracy", () => {
  // A test made indoors, 2 km from the garage, once the public window is open. Indoors the
  // phone has cell fixes only, 600 to 1500 m wide, some centred inside the zone and some
  // outside it. The test ends ten minutes later; the car leaves at T0 with a new press. With
  // no such rule, a fix 1.2 km out and 1.45 km wide would place the test in the garage and
  // put the page live, and one 2.3 km out and 600 m wide would then latch that start, 75
  // minutes early, so that the Stop and the new press would count for nothing. The bearing
  // does not matter: so coarse a fix is checked against the zone alone, never the route.
  const garage = plan.start;
  const zone = ENGINE_TUNING.GARAGE_ZONE_KM;
  const away = (km: number): { lat: number; lon: number } => ({
    lat: garage.lat + (km * Math.cos((20 * Math.PI) / 180)) / 111.32,
    lon: garage.lon + (km * Math.sin((20 * Math.PI) / 180)) / (111.32 * Math.cos((garage.lat * Math.PI) / 180)),
  });
  const press = T0 - 75 * MIN;
  const stopT = press + 10 * MIN;
  const cell = (sec: number, km: number, acc: number): StoredBatch => oneFix(PRIMARY, press + sec * SEC, away(km).lat, away(km).lon, null, acc);
  const site = [cell(45, 1.2, 1450), cell(60, 1.9, 850), cell(255, 2.3, 600), cell(300, 1.95, 800)];
  within(kmFrom(away(1.2), garage), 1.2, 0.01, "the wide fix is centred inside the zone");
  assert.ok(1.2 + 1.45 > zone && 2.3 - 0.6 > zone, "inside by its centre only; the later one clearly outside");
  const real = drive({ toMile: 30, stops: [] });
  const r = rig(
    mergeBatches(
      [eventBatch(PRIMARY, press + 300, [{ t: press, type: "start" }])],
      site,
      [eventBatch(PRIMARY, stopT + 300, [{ t: stopT, type: "stop" }])],
      real.batches
    )
  );
  for (const now of [press + MIN, press + 5 * MIN, stopT - 10 * SEC]) {
    const at = `+${(now - press) / SEC} s into the test`;
    assert.equal(pub(r, now).start, null, `${at}: the test press is not placed in the garage`);
    assert.equal(r.engine.pubState(PRIMARY, now), "armed", `${at}: the panel does not read 'Live on site'`);
  }
  assert.equal(pub(r, stopT + 30 * SEC).start, null);
  assert.equal(pub(r, T0 + 30 * SEC).start, T0, "the real press is the start");
  const out = pub(r, Math.round(real.timeAtMile(20)));
  assert.deepEqual([out.start, r.engine.diag().startKind], [T0, "latched"]);
  assert.ok(Math.abs(time(out).aheadS) <= 180, `ahead/behind ${time(out).aheadS} s`);

  // A cell fix inside the zone by more than its accuracy still places a press made there.
  const early = T0 - 20 * MIN;
  const g = rig(mergeBatches([eventBatch(PRIMARY, early + 300, [{ t: early, type: "start" }])], [oneFix(PRIMARY, early + 45 * SEC, away(1).lat, away(1).lon, null, 300)]));
  assert.equal(pub(g, early + MIN).start, early);
  assert.equal(g.engine.diag().startKind, "provisional");

  // The price: a garage whose only fixes are cell fixes wider than the zone places nothing.
  // Pressed as the car pulls out, the run is public with the first street fix, from the press.
  const wide = drive({ toMile: 30, stops: [], coarse: [{ fromT: T0, toT: T0 + 15 * SEC, accM: 1600 }] });
  assert.ok(wide.fixes[0][0] === T0 && wide.fixes[0][4] === 1600 && wide.fixes.find((p) => (p[4] ?? 0) <= 100)?.[0] === T0 + 15 * SEC);
  const w = rig(wide.batches);
  assert.equal(pub(w, T0 + 12 * SEC).start, null, "nothing yet: a 1.6 km fix says nothing of a 1.5 km zone");
  assert.equal(w.engine.pubState(PRIMARY, T0 + 12 * SEC), "armed");
  assert.equal(pub(w, T0 + 25 * SEC).start, T0, "the first street fix places the press");
  assert.deepEqual([pub(w, Math.round(wide.timeAtMile(20))).start, w.engine.diag().startKind], [T0, "latched"]);
});

test("7m5. a press long before the first fix in a dark garage (a test press left running) is not taken for the start: the car's first fix in the zone is", () => {
  // The tracker is pressed in the garage with no GPS indoors and not pressed again; the car
  // pulls out at T0 and the first fix comes 15 s later, in the street. A press within
  // START_INFER_MS of that fix is the start, as an estimate (7m); one longer before it (half
  // an hour, or two and a half hours for a test press left running) is let go, and the start
  // is that first fix, as it was before presses were inferred. (Were any press taken, the
  // start would be half an hour or two and a half hours early, "estimated".)
  const firstFixT = T0 + 15 * SEC;
  const dark = (pressT: number, o: Partial<SimOptions> = {}): SimDrive =>
    drive({ toMile: 30, stops: [], pressT, gpsPauses: [{ fromT: pressT - MIN, toT: firstFixT }], ...o });
  const at20 = Math.round(drive({ toMile: 30, stops: [] }).timeAtMile(20));
  const bound = ENGINE_TUNING.START_INFER_MS;
  for (const pressT of [T0 - 30 * MIN, T0 - 150 * MIN, firstFixT - bound - 5 * SEC]) {
    const what = `pressed ${(firstFixT - pressT) / SEC} s before the first fix`;
    const sim = dark(pressT);
    assert.equal(sim.fixes[0][0], firstFixT);
    const r = rig(sim.batches);
    assert.equal(pub(r, T0 - MIN).start, null, `${what}: nothing to show before the first fix`);
    assert.equal(pub(r, firstFixT + 15 * SEC).start, firstFixT, `${what}: the start is the first fix in the zone`);
    const out = pub(r, at20);
    assert.deepEqual([out.start, r.engine.diag().startKind], [firstFixT, "latched"], what);
  }
  // Up to START_INFER_MS before the first fix the press is the start, an estimate (7m): here
  // pressed exactly that long before it, and pressed two minutes before pulling out with the
  // GPS dead until mile 0.5.
  const kept: [number, Partial<SimOptions>][] = [
    [firstFixT - bound, {}],
    [T0 - 2 * MIN, { gpsFromMile: 0.5, gpsPauses: [] }],
  ];
  for (const [pressT, o] of kept) {
    const what = `pressed ${(T0 - pressT) / SEC} s before pulling out`;
    const sim = dark(pressT, o);
    const gap = sim.fixes[0][0] - pressT;
    assert.ok(gap > ENGINE_TUNING.START_PLACE_MS && gap <= bound, `${what}: first fix ${gap / SEC} s after the press`);
    const r = rig(sim.batches);
    const out = pub(r, at20);
    assert.deepEqual([out.start, r.engine.diag().startKind], [pressT, "estimated"], what);
  }
  // Nor does a phone at the garage stand in for a press that old: the spare, left there and
  // reporting from an hour before, places nothing, and the start is the tracker's first fix.
  const spareAt = { lat: plan.start.lat - 0.3 / 111.32, lon: plan.start.lon };
  const spare = standingPhone({ dev: SPARE, lat: spareAt.lat, lon: spareAt.lon, fromT: T0 - HOUR, toT: T0 + HOUR, everyS: 20 });
  const s = rig(mergeBatches(dark(T0 - 150 * MIN).batches, spare), [PRIMARY, SPARE]);
  assert.equal(pub(s, T0 - 30 * MIN).start, null, "the spare's fixes in the garage do not place a press made two and a half hours before");
  const out = pub(s, at20);
  assert.deepEqual([out.start, s.engine.diag().startKind], [firstFixT, "latched"]);
});

test("7m6. through the urban canyon: the tracker's coarse first fixes outside the zone do not take back a start the spare placed, and the page never goes dark", () => {
  // Start pressed at T0 as the car pulls out. Both phones get only coarse fixes (200 m) in the
  // street until mile 2.4, and the tracker none at all until mile 1.2. The spare's coarse fix
  // in the garage places the tracker's press; the spare's coarse fixes cannot latch it. (Were
  // the tracker's first coarse fix clearly outside the zone to take the run back, the page
  // would read "any minute now" and both panels "Armed" for minutes mid-drive, until the
  // tracker's first usable fix granted the same press back as an estimate.)
  const base = drive({ toMile: 30, stops: [] });
  const canal = Math.round(base.timeAtMile(2.4));
  const tracker = drive({ toMile: 30, stops: [], gpsFromMile: 1.2, coarse: [{ fromT: T0, toT: canal, accM: 200 }] });
  const spare = drive({ toMile: 30, stops: [], dev: SPARE, driver: "Bob", pressT: T0 + 20 * SEC, departT: T0, offsetM: { north: 4, east: 0 }, coarse: [{ fromT: T0, toT: canal, accM: 200 }] });
  const out = tracker.fixes.find((p) => kmFrom({ lat: p[1], lon: p[2] }, plan.start) - (p[4] ?? 0) / 1000 > ENGINE_TUNING.GARAGE_ZONE_KM);
  assert.ok(out && out[0] < canal - 2 * MIN && (out[4] ?? 0) > ENGINE_TUNING.COARSE_ACC_M, "the tracker's coarse fixes are clearly outside the zone minutes before its first usable one");
  const r = rig(mergeBatches(tracker.batches, spare.batches), [PRIMARY, SPARE]);
  assert.equal(pub(r, T0 + 10 * SEC).start, null);
  for (let now = T0 + 30 * SEC; now <= canal + MIN; now += 10 * SEC) {
    const at = `+${(now - T0) / SEC} s`;
    const f = pub(r, now);
    assert.equal(f.start, T0, `${at}: the page shows the run`);
    assert.deepEqual([r.engine.pubState(PRIMARY, now), r.engine.pubState(SPARE, now)], ["live", "live"], `${at}: both panels read 'Live on site'`);
  }
  const f = pub(r, Math.round(base.timeAtMile(20)));
  assert.ok(positionFrom(f, tracker), "the tracker's own fixes carry it from its first usable one");
  assert.deepEqual([f.start, r.engine.diag().startKind], [T0, "estimated"], "the same press, as the fallback's estimate (7m3)");
});

test("7n. a start set by hand opens the public page only inside the public window", () => {
  // Say the team rehearses from the garage long before the public window opens, and the
  // operator sets "start now" during it. (Without this rule the public page would go live: a
  // start, a running clock, the driver's name and "near" the garage, long before anything is
  // meant to be public.)
  const departT = T0 - 44 * HOUR;
  const rehearsal = drive({ departT, toMile: 30, stops: [] });
  const forced = departT + 10 * MIN;
  const r = rig(rehearsal.batches, [PRIMARY], { start: forced });
  for (const now of [forced + 30 * SEC, forced + 10 * MIN, rehearsal.arriveT + MIN]) {
    const f = pub(r, now);
    const at = `${((now - forced) / MIN).toFixed(1)} min after the forced start`;
    assert.equal(f.state, "pre", at);
    for (const key of ["start", "finish", "pos", "mi", "time", "driver", "near", "heard"] as const) assert.equal(f[key], null, `${at}: ${key}`);
    assert.equal(f.path.n, 0);
    assert.equal(r.engine.pubState(PRIMARY, now), "armed", at);
    assert.equal(r.engine.diag(now).start, null, at);
    assert.ok(preview(r, now).pos, "the preview shows the rehearsal");
    assertExtrasSound(f, now, at);
  }
  // Left in place, that start opens the public run only when the window opens: from then on
  // it is the run, as a start set by hand always was (no fix of it in the window: "lost").
  const opens = T0 - ENGINE_TUNING.WINDOW_BEFORE_MS;
  assert.equal(pub(r, opens - MIN).start, null);
  const open = pub(r, opens + 5 * MIN);
  assert.deepEqual([open.start, open.state, open.pos], [forced, "lost", null]);
  assert.equal(r.engine.diag(opens + 5 * MIN).startKind, "admin");
  // Inside the window a start set by hand is live at once, as before.
  const day = drive({ departT: T0 - HOUR, toMile: 30, stops: [] });
  const set = T0 - HOUR + 5 * MIN;
  const r2 = rig(day.batches, [PRIMARY], { start: set });
  const g = pub(r2, set + 5 * MIN);
  assert.deepEqual([g.state, g.start, g.driver?.name], ["live", set, "Joe"]);
  assert.ok(g.pos && g.near && g.time);
  assert.equal(r2.engine.diag(set + 5 * MIN).startKind, "admin");
  // And not after the window has closed either.
  const r3 = rig(day.batches, [PRIMARY], { start: T0 + 5 * HOUR, liveUntil: T0 + 2 * HOUR });
  assert.equal(pub(r3, T0 + 6 * HOUR).start, null);
});

test("7k4. a garage start: the 'stopped' clock carries on from the press when the parked phone's first usable fix comes", () => {
  // Start pressed with the car last seen in the garage; no fix for three minutes; then the
  // phone's first fix of its own, 8 m away at a walking 0.3 m/s, the car still parked. It
  // pulls out at +8:00. (Without this rule the page could read "stopped 3 min", then LIVE,
  // then "stopped 2 min" for a car that never moved.)
  const garage = plan.start;
  const out = drive({ departT: T0 + 8 * MIN, pressT: null, toMile: 10, stops: [] });
  const batches = mergeBatches(
    [oneFix(PRIMARY, T0 - 2 * SEC, garage.lat, garage.lon, 0, 10)],
    [eventBatch(PRIMARY, T0 + 300, [{ t: T0, type: "start" }])],
    [oneFix(PRIMARY, T0 + 3 * MIN, garage.lat + 8 / 111_320, garage.lon, 0.3, 8)],
    out.batches
  );
  const r = rig(batches);
  const states: string[] = [];
  for (let now = T0 + 5 * SEC; now < T0 + 8 * MIN; now += 5 * SEC) {
    const f = pub(r, now);
    assert.equal(f.start, T0);
    const want = now - T0 >= ENGINE_TUNING.STOPPED_AFTER_MS ? "stopped" : "live";
    assert.equal(f.state, want, `+${(now - T0) / SEC} s`);
    if (f.state === "stopped") {
      assert.equal(f.stateSince, T0, `stopped since the press, +${(now - T0) / SEC} s`);
      within(time(f).aheadS, ON_PLAN_S - (now - T0) / SEC, 6, "the wait counts against the plan");
    }
    if (states[states.length - 1] !== f.state) states.push(f.state);
  }
  assert.deepEqual(states, ["live", "stopped"], "never live again before the car moves");
  const moving = pub(r, T0 + 8 * MIN + 30 * SEC);
  assert.equal(moving.state, "live");
  assert.equal(moving.stateSince, null);
  // Not for a car first seen on its way: a fix at speed, or one outside the zone, opens its own cluster.
  const away = rig(mergeBatches([oneFix(PRIMARY, T0 - 2 * SEC, garage.lat, garage.lon, 0, 10)], [eventBatch(PRIMARY, T0 + 300, [{ t: T0, type: "start" }])], [oneFix(PRIMARY, T0 + 3 * MIN, garage.lat + 8 / 111_320, garage.lon, 9, 8)]));
  const f = pub(away, T0 + 4 * MIN);
  assert.equal(f.state, "live", "last seen moving off: not standing since the start");
});

// ───────────────────────── 8. the finish ─────────────────────────

/** The last miles into the hotel, with the start set by hand so the run is public. */
function arrival(o: Partial<SimOptions> = {}): SimDrive {
  return drive({ departT: T0 + 34 * HOUR, fromMile: central.miles - 45, stops: [], ...o });
}
const ARRIVAL_START = T0 + 10 * MIN;

function assertFrozen(f: Feed, finish: number, what: string): void {
  assert.equal(f.state, "finished", what);
  assert.equal(f.finish, finish, what);
  assert.deepEqual(f.pos, { lat: plan.finish.lat, lon: plan.finish.lon, hdg: null, t: finish }, `${what}: frozen on the hotel`);
  assert.deepEqual(f.mi, { done: central.miles, left: 0 });
  const t = time(f);
  assert.equal(t.eta, finish);
  assert.equal(t.toGoS, 0);
  assert.equal(t.elapsedPct, 100);
  assert.equal(t.toGoPct, 0);
  assert.equal(t.elapsedS, Math.floor((finish - (f.start as number)) / 1000));
  assert.equal(t.aheadS, Math.round(((f.start as number) + plan.totalS * 1000 - finish) / 1000));
  assert.deepEqual(f.path.tail[f.path.tail.length - 1].slice(0, 2), [plan.finish.lon, plan.finish.lat], `${what}: the path ends at the hotel`);
  assert.equal(f.next, null);
}

test("8a. finish rule 1: a fix within 200 m of the hotel — and nothing later is ever public", () => {
  const sim = arrival({ end: { driveAway: { afterS: 180, km: 12, bearingDeg: 60 } } });
  const r = rig(sim.batches, [PRIMARY], { start: ARRIVAL_START });
  const approaching = pub(r, sim.arriveT - 5 * MIN);
  assert.equal(approaching.state, "live");
  assert.equal(approaching.finish, null);

  const f = pub(r, sim.arriveT + 20 * SEC);
  const finish = f.finish as number;
  assert.ok(finish <= sim.arriveT && sim.arriveT - finish < MIN, "finished on the way in to the door");
  assertFrozen(f, finish, "at the hotel");
  assert.equal(r.engine.diag().finishBy, "near");
  assert.equal(r.engine.pubState(PRIMARY, sim.arriveT + 20 * SEC), "finished");
  const n = f.path.n;
  const epoch = f.path.epoch;

  // The car drives 12 km away. The page does not move.
  const later = pub(r, sim.endT);
  assert.ok(sim.fixes.some((p) => p[0] > finish + 5 * MIN && kmFrom({ lat: p[1], lon: p[2] }, plan.finish) > 10), "the phone did report the drive away");
  assertFrozen(later, finish, "after driving away");
  assert.equal(later.path.n, n);
  assert.equal(later.path.epoch, epoch);
  const pts = allPath(r.engine, sim.endT).pts;
  assert.ok(pts.every((p) => kmFrom({ lat: p[1], lon: p[0] }, plan.finish) < 80), "no point of the drive away is in the path");
  // The preview is frozen the same way.
  assert.equal(preview(r, sim.endT).state, "finished");
});

test("8b. finish rule 2: a Stop press within 3 km of the hotel", () => {
  const sim = arrival({ toMile: central.miles - 1, end: { stopPressAfterS: 20 } });
  const stopPoint = pointAtMile(centralIx, central.miles - 1);
  const km = kmFrom(stopPoint, plan.finish);
  assert.ok(km > ENGINE_TUNING.FINISH_NEAR_KM && km < ENGINE_TUNING.FINISH_STOP_KM);
  const r = rig(sim.batches, [PRIMARY], { start: ARRIVAL_START });
  assert.equal(pub(r, sim.arriveT + 15 * SEC).state, "live");
  const f = pub(r, sim.arriveT + 30 * SEC);
  assertFrozen(f, Math.round(sim.arriveT + 20 * SEC), "after the Stop press: finished at the press");
  assert.equal(r.engine.diag().finishBy, "stop");

  // The same press 20 miles out is just a press.
  const far = arrival({ toMile: central.miles - 20, end: { stopPressAfterS: 20 } });
  const r2 = rig(far.batches, [PRIMARY], { start: ARRIVAL_START });
  const g = pub(r2, far.arriveT + 10 * MIN);
  assert.equal(g.finish, null);
  assert.equal(g.state, "stopped");
});

test("8c. finish rule 3: five minutes standing still within 1.5 km of the hotel", () => {
  const sim = arrival({ toMile: central.miles - 0.5 });
  const km = kmFrom(pointAtMile(centralIx, central.miles - 0.5), plan.finish);
  assert.ok(km > ENGINE_TUNING.FINISH_NEAR_KM && km < ENGINE_TUNING.FINISH_ZONE_KM);
  const r = rig(sim.batches, [PRIMARY], { start: ARRIVAL_START });
  const waiting = pub(r, sim.arriveT + 280 * SEC);
  assert.equal(waiting.state, "stopped");
  assert.equal(waiting.finish, null);
  const f = pub(r, sim.arriveT + 310 * SEC);
  assert.equal(f.state, "finished");
  const finish = f.finish as number;
  // (The fix as the car comes to rest is stamped in whole milliseconds, so it can be a
  // fraction of one after the moment the simulated car arrives.)
  assert.ok(finish <= Math.round(sim.arriveT) && sim.arriveT - finish <= 15 * SEC, "the finish is when the car came to rest, not five minutes later");
  assertFrozen(f, finish, "after five minutes");
  assert.equal(r.engine.diag().finishBy, "still");

  // GPS jitter while parked changes nothing: still five minutes from coming to rest.
  const jittery = arrival({ toMile: central.miles - 0.5, jitter: { everyS: 40, meters: 20 } });
  const rj = rig(jittery.batches, [PRIMARY], { start: ARRIVAL_START });
  assert.equal(pub(rj, jittery.arriveT + 280 * SEC).finish, null);
  const fj = pub(rj, jittery.arriveT + 310 * SEC);
  assert.equal(fj.state, "finished");
  assert.ok(Math.abs((fj.finish as number) - jittery.arriveT) <= 15 * SEC);
  assert.equal(rj.engine.diag().finishBy, "still");

  // The same halt further out than 1.5 km finishes nothing.
  const far = arrival({ toMile: central.miles - 2 });
  const r2 = rig(far.batches, [PRIMARY], { start: ARRIVAL_START });
  assert.equal(pub(r2, far.arriveT + 12 * MIN).finish, null);
});

test("8d. finish rule 4: within 1.5 km of the hotel, then more than 5 km away — finished at the closest approach", () => {
  const sim = arrival({ toMile: central.miles - 0.5, end: { driveAway: { afterS: 60, km: 8, bearingDeg: 60 } } });
  const r = rig(sim.batches, [PRIMARY], { start: ARRIVAL_START });
  const paused = pub(r, sim.arriveT + 50 * SEC);
  assert.equal(paused.finish, null);
  // On the way out, not yet 5 km away: still public.
  const leaving = pub(r, sim.arriveT + 60 * SEC + 200 * SEC);
  assert.equal(leaving.finish, null);
  assert.ok(leaving.pos && kmFrom(leaving.pos, plan.finish) > 2 && kmFrom(leaving.pos, plan.finish) < 5);
  const nLeaving = leaving.path.n;
  const epochLeaving = leaving.path.epoch;

  const f = pub(r, sim.endT);
  assert.equal(f.state, "finished");
  const finish = f.finish as number;
  assert.ok(Math.abs(finish - sim.arriveT) <= 15 * SEC, "finished at the closest approach");
  assertFrozen(f, finish, "after leaving the 5 km circle");
  assert.equal(r.engine.diag().finishBy, "left");
  // The stretch driven after the closest approach is taken back off the path.
  assert.ok(f.path.n < nLeaving, "the path was cut back to the finish");
  assert.notEqual(f.path.epoch, epochLeaving, "so the page must fetch it again");
  const pts = allPath(r.engine, sim.endT).pts;
  assert.ok(pts.every((p) => kmFrom({ lat: p[1], lon: p[0] }, plan.finish) < 80));
  const closest = kmFrom(pointAtMile(centralIx, central.miles - 0.5), plan.finish);
  const beyond = pts.slice(0, -1).filter((p) => kmFrom({ lat: p[1], lon: p[0] }, plan.finish) < closest - 0.05);
  assert.equal(beyond.length, 0, "nothing nearer the hotel than the closest approach, bar the hotel itself");
});

test("8e. the admin's finish wins, and 'unfinish' (noAutoFinishBefore) holds automatic detection off", () => {
  const sim = arrival({ end: { driveAway: { afterS: 20 * 60, km: 9, bearingDeg: 60 } } });
  const r = rig(sim.batches, [PRIMARY], { start: ARRIVAL_START });
  const auto = pub(r, sim.arriveT + MIN);
  assert.equal(auto.state, "finished");
  const autoFinish = auto.finish as number;

  // Unfinish, issued ten minutes after the automatic finish: every fix up to then is ignored.
  const issued = autoFinish + 10 * MIN;
  r.engine.onConfig(config([PRIMARY], { start: ARRIVAL_START, noAutoFinishBefore: issued }));
  const undone = pub(r, issued + SEC);
  assert.equal(undone.finish, null);
  assert.equal(undone.state, "stopped");
  assert.ok(undone.pos && kmFrom(undone.pos, plan.finish) < 0.2, "back to the last real fix");
  assert.equal(r.engine.pubState(PRIMARY, issued + SEC), "live");

  // Fixes after that are judged afresh. The next one — the car moving off, still at the
  // door — is within 200 m of the hotel, so the run finishes again, at that fix.
  const movedOff = Math.round(sim.arriveT + 20 * MIN);
  assert.ok(movedOff > issued);
  const again = pub(r, sim.endT);
  assertFrozen(again, movedOff, "finished again by the first fix after the unfinish");
  assert.equal(r.engine.diag().finishBy, "near");

  // A finish set by hand wins over everything.
  const byHand = autoFinish + 90 * SEC;
  r.engine.onConfig(config([PRIMARY], { start: ARRIVAL_START, noAutoFinishBefore: issued, finish: byHand }));
  const forced = pub(r, sim.endT + SEC);
  assertFrozen(forced, byHand, "admin finish");
  assert.equal(r.engine.diag().finishBy, "admin");

  // And it applies before the car gets there, too: nothing after it is shown.
  const early = sim.arriveT - 10 * MIN;
  const r2 = rig(sim.batches, [PRIMARY], { start: ARRIVAL_START, finish: early });
  assert.equal(pub(r2, early - MIN).state, "live");
  const cut = pub(r2, sim.endT);
  assert.equal(cut.state, "finished");
  assert.equal(cut.finish, early);
  assert.deepEqual(cut.pos, { lat: plan.finish.lat, lon: plan.finish.lon, hdg: null, t: early });
});

/** An approved second phone that is not in the car: waiting 100 m from the hotel door, a run active on it. */
function atHotel(fromT: number, toT: number, o: Partial<StandingOptions> = {}): StoredBatch[] {
  return standingPhone({ dev: SPARE, lat: plan.finish.lat + 0.1 / 111.32, lon: plan.finish.lon, fromT, toT, ...o });
}

test("8f. a phone waiting at the hotel cannot finish the run: 95% of the miles have to be driven first", () => {
  assert.ok(kmFrom({ lat: plan.finish.lat + 0.1 / 111.32, lon: plan.finish.lon }, plan.finish) < ENGINE_TUNING.FINISH_NEAR_KM);
  const base = drive({ toMile: 60, stops: [] });
  const gapT = Math.round(base.timeAtMile(14) / 5000) * 5000;
  const end = Math.round(base.timeAtMile(55));
  // The car's own phone has no fix for 90 s at mile 14. Any other approved phone fills in after 45 s.
  const car = drive({ toMile: 60, stops: [], gpsPauses: [{ fromT: gapT + 1, toT: gapT + 90 * SEC }] });
  /** `lateS`: how long after the Start press the car pulled out. */
  const unfinished = (r: Rig, what: string, lateS = 0): void => {
    for (let now = gapT; now <= end; now += 20 * SEC) {
      const f = pub(r, now);
      assert.equal(f.finish, null, `${what}: finished at +${((now - T0) / MIN).toFixed(1)} min`);
      assert.notEqual(f.state, "finished");
    }
    const f = pub(r, end);
    assert.equal(f.state, "live", what);
    within(f.mi?.done ?? 0, 55, 0.5, `${what}: miles done are the car's own`);
    within(time(f).aheadS, ON_PLAN_S - lateS, 10, `${what}: ahead/behind`);
    assert.ok(f.speed.avg !== null && f.speed.avg > 40 && f.speed.avg < 90, `${what}: average ${f.speed.avg} mph`);
    assert.equal(r.engine.diag().finishBy, null);
    assert.equal(r.engine.pubState(PRIMARY, end), "live");
  };

  // 1. Good fixes from the hotel all along: after three in a row the position is believed
  //    (rule 1 would have finished the run on the spot).
  {
    const r = rig(mergeBatches(car.batches, atHotel(T0 + MIN, base.arriveT)), [PRIMARY, SPARE]);
    const before = pub(r, gapT);
    const during = pub(r, gapT + 85 * SEC);
    assert.ok(during.pos && kmFrom(during.pos, plan.finish) < 0.3, "the hotel phone's position was taken for the car's");
    assert.equal(during.finish, null, "which is not the car arriving");
    // Miles done grow no faster than a car can drive: 150 mph since the last fix, and half a mile.
    const grown = (during.mi?.done ?? 0) - (before.mi?.done ?? 0);
    assert.ok(grown > 0 && grown < 10, `miles done grew by ${grown} during the gap, not to ${central.miles}`);
    assert.ok(during.speed.avg !== null && during.speed.avg < 90, `average ${during.speed.avg} mph`);
    const back = pub(r, gapT + 2 * MIN);
    assert.ok(back.pos && kmFrom(back.pos, plan.start) < 60, "the car's own phone again");
    unfinished(r, "good fixes from the hotel");
  }

  // 2. A single coarse fix from the hotel, then the car's own fixes again, 4,000 km away
  //    (rule 4, "been by the hotel and left", would have finished it).
  {
    const one = atHotel(gapT + 45 * SEC, gapT + 52 * SEC, { accuracyM: 300, press: false });
    assert.equal(one.length, 1);
    unfinished(rig(mergeBatches(car.batches, one), [PRIMARY, SPARE]), "one coarse fix from the hotel");
  }

  // 3. The same fix, and Stop pressed on that phone while it is the newest (rule 2).
  {
    const stopped = atHotel(gapT + 45 * SEC, gapT + 52 * SEC, { accuracyM: 300, press: false, stopPressT: gapT + 52 * SEC });
    assert.equal(stopped.length, 2);
    unfinished(rig(mergeBatches(car.batches, stopped), [PRIMARY, SPARE]), "a Stop press at the hotel");
  }

  // 4. Before the car has a usable fix of its own (an indoor garage), the hotel phone's is
  //    the run's very first: from the garage, even that one is held to what a car can drive.
  {
    const pressT = T0 - 3 * MIN;
    const indoors = drive({ toMile: 60, stops: [], pressT, coarse: [{ fromT: pressT, toT: T0 - 5 * SEC, accM: 150 }] });
    const r = rig(mergeBatches(indoors.batches, atHotel(T0 - 70 * SEC, T0 - 10 * SEC)), [PRIMARY, SPARE]);
    const f = pub(r, T0 - 12 * SEC);
    assert.equal(f.start, pressT);
    assert.ok(f.pos && kmFrom(f.pos, plan.finish) < 0.3, "the first usable fix the run has is the hotel phone's");
    assert.equal(f.finish, null);
    assert.equal(r.engine.diag().startKind, "provisional", "nor has the car 'left the garage': it cannot have got there");
    assert.ok(f.mi && f.mi.done < 15, `${f.mi?.done} miles done three minutes after the start`);
    unfinished(r, "the hotel phone first", (T0 - pressT) / SEC);
    assert.equal(pub(r, end).start, pressT);
  }
});

test("8g. being 'by the hotel' counts only once the miles are done (rule 4 finishes at the car's own closest approach)", () => {
  // The last 200 miles, starting 60 short of the 95% mark. While the car's own phone is
  // quiet for a minute, 180 miles out, a coarse fix arrives from a phone at the hotel. Hours
  // later the car pulls up 800 m short of the door, waits a minute and drives off.
  const fromMile = Math.floor(central.miles * ENGINE_TUNING.FINISH_FRACTION) - 60;
  const departT = T0 + 32 * HOUR;
  const base = drive({ departT, fromMile, toMile: central.miles - 0.5, stops: [] });
  const gapT = Math.round(base.timeAtMile(fromMile + 20) / 5000) * 5000;
  const sim = drive({
    departT,
    fromMile,
    toMile: central.miles - 0.5,
    stops: [],
    gpsPauses: [{ fromT: gapT + 1, toT: gapT + 60 * SEC }],
    end: { driveAway: { afterS: 60, km: 8, bearingDeg: 60 } },
  });
  const one = atHotel(gapT + 45 * SEC, gapT + 52 * SEC, { accuracyM: 300, press: false });
  assert.equal(one.length, 1);
  const r = rig(mergeBatches(sim.batches, one), [PRIMARY, SPARE], { start: ARRIVAL_START });
  const early = pub(r, gapT + 5 * MIN);
  assert.equal(early.finish, null, "a fix by the hotel while the car is 180 miles out is not the car");
  assert.equal(early.state, "live");
  assert.ok(early.mi && early.mi.done < central.miles * ENGINE_TUNING.FINISH_FRACTION);
  assert.equal(pub(r, sim.arriveT + 50 * SEC).finish, null);
  const f = pub(r, sim.endT);
  assert.equal(f.state, "finished");
  assert.equal(r.engine.diag().finishBy, "left");
  assert.ok(Math.abs((f.finish as number) - sim.arriveT) <= 15 * SEC, "finished when the car itself was closest, not at the stray fix hours before");
  assertFrozen(f, f.finish as number, "after leaving");
});

// ───────────────────────── 9. hidden ─────────────────────────

function assertNoCoordinates(f: Feed, path: PathChunk, what: string): void {
  assert.equal(f.state, "paused", what);
  for (const key of ["start", "finish", "pos", "route", "mi", "time", "driver", "next", "near", "heard"] as const) {
    assert.equal(f[key], null, `${what}: ${key}`);
  }
  assert.deepEqual({ n: f.path.n, tail: f.path.tail }, { n: 0, tail: [] }, `${what}: path`);
  assert.deepEqual(f.speed, { avg: null, now: null, plan: f.speed.plan, show: true });
  assert.deepEqual(path.pts, [], `${what}: path.json`);
  // Nor who drove, the time at the car or how long it has stood.
  assert.ok(!("legs" in f) && !("local" in f), `${what}: legs or local`);
  assert.equal(f.stateSince, null, `${what}: stateSince`);
  // And no number anywhere in the answer could be a coordinate: besides the plan's
  // average speed, every number is whole.
  const walk = (v: unknown, where: string): void => {
    if (typeof v === "number") assert.ok(Number.isInteger(v) || where === "feed.speed.plan", `${what}: ${where} = ${v}`);
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${where}.${k}`);
  };
  walk(f, "feed");
  walk(path, "path");
}

test("9. hidden, and the primary's Share switch off, give a feed and a path with no coordinates", () => {
  const sim = drive({ toMile: 60, stops: [] });
  const r = rig(sim.batches);
  const now = Math.round(sim.timeAtMile(40));
  const live = pub(r, now);
  assert.ok(live.pos && live.path.n > 50);

  r.engine.onConfig(config([PRIMARY], { hidden: true, note: "Back soon" }));
  const hidden = pub(r, now + SEC);
  assertNoCoordinates(hidden, r.engine.path(0, now + SEC, { preview: false }), "hidden");
  assert.equal(hidden.note, "Back soon");
  assert.equal(r.engine.pubState(PRIMARY, now + SEC), "hidden");
  // The operator's status still knows the run is on (so a reset still asks for "force").
  assert.equal(r.engine.diag().start, T0);
  assert.equal(r.engine.diag().finish, null);
  assert.equal(r.engine.diag().liveSilentS, null, "but a hidden page raises no silence alarm");
  assert.ok(preview(r, now + SEC).pos, "the preview ignores 'hidden'");
  // The fold keeps moving behind the curtain: uploads keep arriving while hidden.
  const during = Math.round(sim.timeAtMile(50));
  r.player.to(during);
  assert.equal(r.engine.pubState(PRIMARY, during), "hidden");
  assert.equal(pub(r, during).state, "paused");

  r.engine.onConfig(config([PRIMARY]));
  const back = pub(r, during + SEC);
  assert.equal(back.state, "live");
  assert.equal(back.start, T0);
  assert.ok(back.path.n > live.path.n, "the path is whole again, including what was driven while hidden");
  assert.ok(back.mi && back.mi.done > 49);
  assert.equal(r.engine.diag().folds, 1, "hiding and showing needs no refold");

  // The in-car switch: the primary stops sharing.
  r.engine.onConfig(config([PRIMARY, SPARE], {}, { sharingOff: [PRIMARY] }));
  const off = pub(r, during + 2 * SEC);
  assertNoCoordinates(off, r.engine.path(0, during + 2 * SEC, { preview: false }), "share off");
  assert.equal(r.engine.pubState(PRIMARY, during + 2 * SEC), "hidden");
  assert.equal(r.engine.pubState(SPARE, during + 2 * SEC), "armed");
  assert.equal(preview(r, during + 2 * SEC).pos, null, "a phone that stopped sharing is not previewed either");
  assert.equal(r.engine.diag(during + 2 * SEC).liveSilentS, null);
});

test("9b. the public feed says nothing of the phones while it has no run, nor anything heard or tapped after the finish or the window's end", () => {
  // 1. A test drive long before the public window opens: the phones are on and being tried
  //    out. Without this rule the public "pre" feed would carry a new "last heard" at nearly
  //    every poll.
  const rehearsal = drive({ departT: T0 - 44 * HOUR, fromMile: 1000, toMile: 1010, stops: [] });
  const r = rig(rehearsal.batches);
  const heardInPreview = new Set<number | null>();
  for (let now = rehearsal.departT - MIN; now < rehearsal.endT; now += 37 * SEC) {
    const f = pub(r, now);
    assert.equal(f.state, "pre");
    assert.equal(f.heard, null, `+${((now - rehearsal.departT) / MIN).toFixed(1)} min`);
    heardInPreview.add(preview(r, now).heard);
  }
  assert.ok(heardInPreview.size > 20, "the preview still says when the phone was heard");
  // Inside the window, before the start: likewise.
  const early = drive({ departT: T0 - HOUR, fromMile: 1000, toMile: 1010, stops: [] });
  assert.equal(pub(rig(early.batches), T0 - HOUR + 5 * MIN).heard, null);

  // 2. After the finish the phone goes on sending heartbeats for half an hour, and a name is
  //    tapped: the finished feed keeps the last heard of the run itself.
  const plain = arrival({ end: { stopPressAfterS: 20, tailS: 1800 } });
  const inn = arrival({ end: { stopPressAfterS: 20, tailS: 1800 }, changes: [{ t: Math.round(plain.arriveT + 5 * MIN), name: "Zed" }] });
  const r2 = rig(inn.batches, [PRIMARY], { start: ARRIVAL_START });
  const done = pub(r2, inn.arriveT + MIN);
  assert.equal(done.state, "finished");
  assert.ok(done.heard !== null && done.heard <= (done.finish as number), "heard by the finish");
  const later = new Set<number | null>();
  for (let now = inn.arriveT + 2 * MIN; now <= inn.endT; now += 61 * SEC) {
    const f = pub(r2, now);
    assert.equal(f.state, "finished");
    later.add(f.heard);
    assert.deepEqual([f.driver, f.legs], [done.driver, done.legs]);
  }
  assert.deepEqual([...later], [done.heard], "one value after the finish");
  assert.ok((preview(r2, inn.endT).heard as number) > (done.finish as number) + 20 * MIN, "the preview hears the heartbeats");

  // 3. The window closes with the run unfinished. Nothing heard after it, and no name tapped
  //    after it, reaches the public feed.
  const closeT = T0 + 2 * HOUR;
  const sim = drive({ toMile: 250, stops: [], changes: [{ t: closeT + 10 * MIN, name: "Bob" }] });
  const r3 = rig(sim.batches, [PRIMARY], { liveUntil: closeT });
  for (const now of [closeT + 5 * MIN, closeT + 15 * MIN, closeT + 40 * MIN]) {
    const f = pub(r3, now);
    assert.ok(f.heard !== null && f.heard <= closeT, `heard ${f.heard === null ? null : (f.heard - closeT) / SEC} s after the window closed`);
    assert.deepEqual(f.driver, { name: "Joe", since: T0 });
    assert.deepEqual(legsOf(f).map((l) => l.name), ["Joe"]);
    assert.ok(f.pos && f.pos.t <= closeT);
  }
  assert.equal(preview(r3, closeT + 15 * MIN).driver?.name, "Bob", "the preview has the tap");
});

// ───────────────────────── 10. heartbeats, lost, stopped, speed ─────────────────────────

test("10a. a GPS pause with heartbeats reads 'lost' and never moves the car", () => {
  const base = drive({ toMile: 90, stops: [] });
  const pauseT = Math.round(base.timeAtMile(40));
  const sim = drive({ toMile: 90, stops: [], gpsPauses: [{ fromT: pauseT, toT: pauseT + 6 * MIN }] });
  const r = rig(sim.batches);
  const before = pub(r, pauseT + 20 * SEC);
  assert.equal(before.state, "live");
  assert.ok(before.pos && before.speed.now !== null && before.speed.now > 60);

  const soon = pub(r, pauseT + 80 * SEC);
  assert.equal(soon.state, "live", "not lost until 90 s have passed");
  const lost = pub(r, pauseT + 100 * SEC);
  const later = pub(r, pauseT + 5 * MIN);
  for (const f of [lost, later]) {
    assert.equal(f.state, "lost");
    assert.deepEqual(f.pos, before.pos, "heartbeats never move the car");
    assert.deepEqual(f.mi, before.mi);
    assert.equal(f.path.n, before.path.n);
    assert.equal(f.speed.now, null, "no current speed while lost");
    assert.equal(time(f).eta, time(before).eta, "the estimate assumes the car is still moving");
    assert.equal(time(f).aheadS, time(before).aheadS);
  }
  assert.ok(later.heard !== null && later.heard > pauseT + 4 * MIN, "the phone is still being heard");
  assert.ok(later.pos && later.pos.t < pauseT);
  assert.equal(r.engine.diag(pauseT + 5 * MIN).liveSilentS, later.heard === null ? null : Math.round((pauseT + 5 * MIN - later.heard) / 1000));

  const back = pub(r, pauseT + 6 * MIN + 30 * SEC);
  assert.equal(back.state, "live");
  assert.ok(back.mi && before.mi && back.mi.done > before.mi.done + 5);
});

test("10b. a stop reads 'stopped' after two minutes, heartbeats or not", () => {
  const sim = drive({ toMile: 60, stops: [{ mi: 30, durS: 420 }] });
  const r = rig(sim.batches);
  const stop = sim.stops[0];
  assert.equal(pub(r, stop.t0 + 100 * SEC).state, "live");
  const f = pub(r, stop.t0 + 200 * SEC);
  assert.equal(f.state, "stopped");
  assert.equal(f.speed.now, 0);
  assert.ok(f.heard !== null && f.pos !== null && f.heard > f.pos.t + 60 * SEC, "heartbeats keep arriving");
  // Silence instead of heartbeats makes no difference: the phone goes dark as it stops.
  const silent = drive({ toMile: 60, stops: [{ mi: 30, durS: 420 }], offline: [{ fromT: stop.t0 + 20 * SEC, toT: stop.t1 - 5 * SEC }] });
  const r2 = rig(silent.batches);
  const g = pub(r2, stop.t0 + 200 * SEC);
  assert.equal(g.state, "stopped");
  assert.ok(g.heard !== null && g.heard < stop.t0 + 30 * SEC);
  assert.deepEqual(g.pos, f.pos);
});

test("10c. current speed is the same whether or not the newest batch arrived 25 s late", () => {
  const sim = drive({ toMile: 12, stops: [], end: { tailS: 0 } });
  // Look at a moment in the Manhattan exit's wake, where speed is changing between fixes.
  const cut = sim.batches.findIndex((b) => b.pts.length > 0 && b.sentAt >= sim.timeAtMile(4.33) + 20 * SEC);
  const upTo = sim.batches.slice(0, cut + 1);
  const newest = upTo[upTo.length - 1];
  const onTime = rig(upTo);
  const late = rig(delayBatches(upTo, 25 * SEC, (b) => b === newest));
  const tOn = newest.rx + SEC;
  const a = pub(onTime, tOn);
  // Before the late batch lands the other engine still shows the speed it had: no dash, no zero.
  const stale = pub(late, tOn);
  assert.ok(stale.speed.now !== null && stale.speed.now > 0);
  assert.equal(stale.state, "live");
  const b = pub(late, newest.rx + 25 * SEC + SEC);
  assert.equal(b.speed.now, a.speed.now);
  assert.deepEqual(b.pos, a.pos);
  // The median of the fixes within 20 s of the newest one, in mph.
  const newestT = newest.pts[newest.pts.length - 1][0];
  const window = sim.fixes.filter((p) => p[0] <= newestT && p[0] >= newestT - 20 * SEC).map((p) => p[3] as number).sort((x, y) => x - y);
  const mid = window.length >> 1;
  const medianMps = window.length % 2 ? window[mid] : (window[mid - 1] + window[mid]) / 2;
  within(a.speed.now as number, medianMps * 2.2369363, 0.06, "current speed");
  assert.equal(pub(rig(upTo, [PRIMARY], { showSpeed: false }), tOn).speed.now, null, "showSpeed off hides it");
});

test("10d. fixes without a speed get one from the fix before", () => {
  // Start pressed five minutes before pulling out; the phone reports no speed at all.
  const pressT = T0 - 5 * MIN;
  const sim = drive({ toMile: 40, stops: [], pressT, nullSpeed: true });
  assert.ok(sim.fixes.every((p) => p[3] === null));
  const r = rig(sim.batches);
  const parked = pub(r, pressT + 3 * MIN);
  assert.equal(parked.state, "stopped", "a lone fix with no speed counts as standing still");
  assert.equal(parked.speed.now, 0);
  const f = pub(r, sim.timeAtMile(20));
  assert.equal(f.state, "live");
  const planMph = (central.moving[2][0] - central.moving[1][0]) / ((central.moving[2][1] - central.moving[1][1]) / 3600);
  within(f.speed.now as number, planMph, 1.5, "speed derived from consecutive fixes at highway pace");
});

test("10e. a run that began on the road averages from where the car was first seen", () => {
  const base = drive({ toMile: 200, stops: [] });
  // The plan's pace on the open road, which the simulated car keeps to.
  const planMph = (central.moving[2][0] - central.moving[1][0]) / ((central.moving[2][1] - central.moving[1][1]) / 3600);

  // A late Start press at mile 8. The run's clock starts there, eight miles along: "miles
  // done over time since the start" would read 176 mph five minutes later.
  const pressT = Math.round(base.timeAtMile(8));
  const late = drive({ toMile: 200, stops: [], pressT });
  const r = rig(late.batches);
  assert.equal(pub(r, pressT + 4 * MIN).speed.avg, null, "nothing before five minutes and two miles since it was first seen");
  for (const min of [5.2, 6, 10, 30, 60, 120]) {
    const f = pub(r, pressT + min * MIN);
    within(f.speed.avg ?? 0, planMph, 1, `average ${min} min after a late press`);
  }
  assert.equal(r.engine.diag().startEstimated, true, "ahead/behind is off until the operator sets the start: the estimate is flagged");

  // An admin start later than the real departure: the same.
  const admin = rig(base.batches, [PRIMARY], { start: T0 + 20 * MIN });
  assert.equal(pub(admin, T0 + 24 * MIN).speed.avg, null);
  for (const min of [26, 30, 60, 120]) within(pub(admin, T0 + min * MIN).speed.avg ?? 0, planMph, 1, `average at +${min} min with a late admin start`);

  // With speeds hidden only the current speed is withheld; the average is a sane number.
  const hidden = pub(rig(late.batches, [PRIMARY], { showSpeed: false }), pressT + 10 * MIN);
  assert.equal(hidden.speed.now, null);
  within(hidden.speed.avg ?? 0, planMph, 1, "average with showSpeed off");

  // On another route, too: a late press on Northern, where the plan route's own line is
  // miles away and the route switches a little later.
  const northernBase = drive({ route: "northern", toMile: 120, stops: [] });
  const northPress = Math.round(northernBase.timeAtMile(8));
  const north = rig(drive({ route: "northern", toMile: 120, stops: [], pressT: northPress }).batches);
  const northMph = plan.routes.find((x) => x.id === "northern")!.miles / (plan.routes.find((x) => x.id === "northern")!.moving.slice(-1)[0][1] / 3600);
  for (const min of [10, 30, 60]) {
    const f = pub(north, northPress + min * MIN);
    assert.equal(f.route?.id, "northern");
    within(f.speed.avg ?? 0, northMph, 3, `average ${min} min after a late press on Northern`);
  }

  // A run that began at the garage averages from its start however late its first usable
  // fix: the miles in between were driven, and the start is known.
  const sinceStart = (f: Feed, what: string): void => {
    assert.equal(f.start, T0);
    assert.ok(f.pos && f.mi && f.mi.done > 20);
    within(f.speed.avg ?? 0, f.mi.done / ((f.pos.t - T0) / HOUR), 0.2, what);
    assert.ok((f.speed.avg ?? 0) < planMph - 3, "slower than the open-road pace: the Manhattan exit counts");
  };
  const firstGood = base.timeAtMile(3);
  const indoors = rig(drive({ toMile: 200, stops: [], coarse: [{ fromT: T0, toT: firstGood, accM: 400 }] }).batches);
  sinceStart(pub(indoors, T0 + 30 * MIN), "average since the start in the garage");
  assert.equal(indoors.engine.diag().startKind, "latched");

  // So does any run whose start the car CAN have left the garage at. Dead GPS until the far
  // side of the tunnel: the estimated start is the press in the garage, ten minutes before
  // the first fix at mile 3.5.
  const tunnel = rig(drive({ toMile: 200, stops: [], gpsFromMile: 3.5 }).batches);
  sinceStart(pub(tunnel, T0 + 30 * MIN), "average since a press in the garage, first seen at mile 3.5");
  assert.equal(tunnel.engine.diag().startKind, "estimated");
  // And a phone that only came alive at mile 45, once the operator has set the real departure.
  const lateOn = rig(drive({ toMile: 200, stops: [], pressT: Math.round(base.timeAtMile(45)) }).batches, [PRIMARY], { start: T0 });
  sinceStart(pub(lateOn, T0 + 90 * MIN), "average since an admin start the car can have left at");
});

// ───────────────────────── 11. two phones ─────────────────────────

test("11. two phones: the primary is preferred, the spare fills a gap after 45 s and hands back", () => {
  const base = drive({ toMile: 70, stops: [] });
  // The primary goes off just after one of its uploads (every 10 s from the Start press),
  // so the last fix it took is one the server has.
  const gapT = T0 + Math.round((base.timeAtMile(30) - T0) / (10 * SEC)) * 10 * SEC;
  const gap = { fromT: gapT + 1, toT: gapT + 3 * MIN };
  const primary = drive({ toMile: 70, stops: [], outages: [gap] });
  const spare = drive({ toMile: 70, stops: [], dev: SPARE, driver: "Bob", pressT: T0 + 15 * SEC, offsetM: { north: 30, east: 0 } });
  const r = rig(mergeBatches(primary.batches, spare.batches), [PRIMARY, SPARE]);
  const lastPrimaryT = primary.fixes.filter((p) => p[0] < gap.fromT).pop()![0];
  const primaryAt = (t: number) => primary.fixes.find((p) => p[0] === t);
  const spareAt = (t: number) => spare.fixes.find((p) => p[0] === t);

  const before = pub(r, gapT - MIN);
  assert.equal(before.driver?.name, "Joe");
  assert.ok(before.pos && primaryAt(before.pos.t), "the position is one of the primary's fixes");
  within(before.pos.lat, primaryAt(before.pos.t)![1], 1e-5, "primary latitude");

  // 30 s into the gap: the spare is reporting, but the primary reported within 45 s of each of its fixes.
  const held = pub(r, gapT + 40 * SEC);
  assert.equal(held.pos?.t, lastPrimaryT, "still the primary's last fix");
  assert.equal(held.driver?.name, "Joe");
  assert.equal(held.state, "live");

  // Past 45 s the spare takes over.
  const filled = pub(r, gapT + 75 * SEC);
  assert.ok(filled.pos && filled.pos.t > lastPrimaryT + 45 * SEC, "a newer position, from the spare");
  assert.ok(spareAt(filled.pos.t) && !primaryAt(filled.pos.t));
  within(filled.pos.lat, spareAt(filled.pos.t)![1], 1e-5, "spare latitude");
  assert.equal(filled.driver?.name, "Joe", "who is driving stays the primary's word, whichever phone supplies the position");
  assert.equal(filled.state, "live");
  assert.ok(filled.mi && before.mi && filled.mi.done > before.mi.done);

  // The primary comes back: its fixes are used again at once.
  const back = pub(r, gap.toT + 30 * SEC);
  assert.ok(back.pos && primaryAt(back.pos.t), "the primary again");
  assert.equal(back.driver?.name, "Joe");
  const end = pub(r, base.timeAtMile(60));
  assert.ok(end.pos && primaryAt(end.pos.t));
  assert.equal(end.start, T0, "the spare's own Start press never counted");

  // With both reporting, the path is the primary's alone: no point 30 m to the north.
  const pts = allPath(r.engine, base.timeAtMile(60)).pts;
  const fromSpare = pts.filter((p) => project(centralIx, p[1], p[0], null).offMi * 1609 > 15);
  assert.ok(fromSpare.length > 0 && fromSpare.length <= 3 * 60 / 20, `only the gap is drawn from the spare (${fromSpare.length} points)`);
});

test("11b. a late backlog from the primary refolds to exactly what in-order delivery gives", () => {
  const base = drive({ toMile: 80, stops: [] });
  const gapT = Math.round(base.timeAtMile(30) / 5000) * 5000;
  // The primary has no signal for six minutes: it keeps taking fixes and uploads them afterwards.
  const primary = drive({ toMile: 80, stops: [], offline: [{ fromT: gapT, toT: gapT + 6 * MIN }] });
  const spare = drive({ toMile: 80, stops: [], dev: SPARE, driver: "Bob", pressT: T0 + 15 * SEC, offsetM: { north: 30, east: 0 } });
  const all = mergeBatches(primary.batches, spare.batches);

  const live = rig(all, [PRIMARY, SPARE]);
  let epoch = 0;
  let spareSeen = false;
  for (let now = T0 + 10 * SEC; now <= gapT + 6 * MIN - 5 * SEC; now += 10 * SEC) {
    const f = pub(live, now);
    epoch = f.path.epoch;
    if (now > gapT + MIN) spareSeen ||= positionFrom(f, spare);
  }
  assert.ok(spareSeen, "the spare filled in while the primary was silent");
  const foldsBefore = live.engine.diag().folds;

  // The backlog lands. From here on both engines hold the same data.
  const end = gapT + 9 * MIN;
  for (let now = gapT + 6 * MIN; now <= end; now += 10 * SEC) pub(live, now);
  const inOrder = rig([], [PRIMARY, SPARE]);
  for (const b of all.filter((x) => x.rx <= end)) inOrder.engine.onBatch(b, { replay: true });

  const a = pub(live, end);
  const b = inOrder.engine.feed(end, { preview: false });
  assert.deepEqual(sansEpoch(a), sansEpoch(b));
  assert.deepEqual(allPath(live.engine, end).pts, allPath(inOrder.engine, end).pts);
  assert.equal(a.driver?.name, "Joe");
  assert.ok(live.engine.diag().folds > foldsBefore, "it took a refold");
  assert.notEqual(a.path.epoch, epoch, "the spare's stretch was replaced, so the path epoch moved");
  assert.equal(inOrder.engine.diag().folds, 1);
});

// ───────────────────────── 12. arrival order ─────────────────────────

test("12. shuffled and duplicated delivery gives the same feed as in-order delivery", () => {
  const primary = drive({ toMile: 230, stops: [{ mi: 60, durS: 400 }], crawls: [{ mi: 120, durS: 600, mph: 5 }], deadZones: [{ fromMile: 150, toMile: 190 }] });
  const spare = drive({ toMile: 230, stops: [{ mi: 60, durS: 400 }], crawls: [{ mi: 120, durS: 600, mph: 5 }], dev: SPARE, driver: "Bob", pressT: T0 + 15 * SEC, offsetM: { north: 30, east: 0 }, outages: [{ fromT: T0 + 20 * MIN, toT: T0 + 40 * MIN }] });
  const inOrder = mergeBatches(primary.batches, spare.batches);
  const now = Math.round(primary.arriveT + 3 * MIN);

  const a = rig(inOrder, [PRIMARY, SPARE]);
  a.player.rest();
  const fa = a.engine.feed(now, { preview: false });
  assert.equal(fa.state, "stopped");
  assert.ok(fa.path.n > 400);

  for (const seed of [1, 7, 42]) {
    const scrambled = duplicateBatches(shuffleBatches(inOrder, seed), seed + 100, 0.3);
    assert.ok(scrambled.length > inOrder.length);
    const b = rig(scrambled, [PRIMARY, SPARE]);
    b.player.rest();
    assert.deepEqual(b.engine.feed(now, { preview: false }), fa, `seed ${seed}`);
    assert.deepEqual(allPath(b.engine, now).pts, allPath(a.engine, now).pts, `path, seed ${seed}`);
    assert.deepEqual(b.engine.feed(now, { preview: true }), a.engine.feed(now, { preview: true }), `preview, seed ${seed}`);
  }

  // The same, but with the page being served all the while (views advance, get dirty, refold).
  const c = rig(duplicateBatches(shuffleBatches(inOrder, 3), 5, 0.3), [PRIMARY, SPARE]);
  let clock = now;
  let fed = 0;
  while (c.player.left > 0) {
    // Hand over a handful of batches, then serve the feed three seconds later.
    c.player.step(40);
    clock += 3 * SEC;
    c.engine.feed(clock, { preview: false });
    fed++;
  }
  assert.ok(fed > 20);
  const settled = clock + 10 * SEC;
  const fc = c.engine.feed(settled, { preview: false });
  const fresh = rig(inOrder, [PRIMARY, SPARE]);
  fresh.player.rest();
  assert.deepEqual(sansEpoch(fc), sansEpoch(fresh.engine.feed(settled, { preview: false })));
  assert.deepEqual(allPath(c.engine, settled).pts, allPath(fresh.engine, settled).pts);
  assert.ok(c.engine.diag().folds > 5, "late data caused refolds");
  assert.ok(c.engine.diag().folds <= fed + 1, "but never more than one per request");
});

// ───────────────────────── 13. publication delay ─────────────────────────

test("13. delayS: the public feed and path hold nothing newer than now - delay", () => {
  const sim = drive({ toMile: 120, stops: [{ mi: 50, durS: 300 }] });
  const delayS = 600;
  const delayed = rig(sim.batches, [PRIMARY], { delayS });
  const undelayed = rig(sim.batches);
  for (const now of [T0 + 5 * MIN, T0 + 9 * MIN + 59 * SEC, T0 + 10 * MIN + SEC, T0 + 25 * MIN, sim.stops[0].t0 + 12 * MIN, sim.stops[0].t0 + 14 * MIN, sim.arriveT]) {
    const f = pub(delayed, now);
    const then = now - delayS * SEC;
    // The same data in an engine with no delay, read as of ten minutes earlier.
    undelayed.player.to(now);
    const g = undelayed.engine.feed(then, { preview: false });
    assert.equal(f.now, now, "the page's clock is the real one");
    // Before the start, "pre" or "overdue" goes by the real clock; after it, state is as of then.
    if (g.start === null) assert.equal(f.state, now < T0 ? "pre" : "overdue");
    else assert.equal(f.state, g.state, `state at +${(now - T0) / MIN} min`);
    assert.equal(f.start, g.start);
    assert.deepEqual(f.pos, g.pos);
    assert.deepEqual(f.mi, g.mi);
    assert.deepEqual(f.route, g.route);
    assert.deepEqual(f.speed, g.speed);
    assert.deepEqual({ n: f.path.n, tail: f.path.tail }, { n: g.path.n, tail: g.path.tail });
    assert.deepEqual(delayed.engine.path(0, now, { preview: false }).pts, undelayed.engine.path(0, then, { preview: false }).pts);
    if (f.pos) assert.ok(f.pos.t <= then, "no position newer than now - delay");
    if (f.heard !== null) assert.ok(f.heard <= then, "nor a 'last heard'");
    if (f.time && g.time) {
      assert.equal(f.time.aheadS, g.time.aheadS);
      assert.equal(f.time.eta, g.time.eta);
      assert.equal(f.time.elapsedS, g.time.elapsedS + delayS, "elapsed runs on the real clock");
    } else {
      assert.equal(f.time, g.time);
    }
    // The preview is not delayed.
    const p = delayed.engine.feed(now, { preview: true });
    if (now > T0 + MIN) assert.ok(p.pos && p.pos.t > then);
  }
  // Before the delay has run out since the start, the car is not public at all. The phone's
  // panel and the operator are not kept waiting, though: they see the start at once.
  // (Otherwise the panel would read "Armed" here for the whole delay.)
  const early = rig(sim.batches, [PRIMARY], { delayS });
  const f = pub(early, T0 + 5 * MIN);
  assert.equal(f.state, "overdue");
  assert.equal(f.pos, null);
  assert.equal(early.engine.pubState(PRIMARY, T0 + 5 * MIN), "live");
  assert.equal(early.engine.diag(T0 + 5 * MIN).start, T0);
});

test("13b. with a publication delay the phone's panel and the operator read the run as of now; the page and its path stay behind", () => {
  // Start pressed in the garage four minutes before pulling out; the page runs ten minutes
  // behind. A team may press Start again, which moves a provisional start, if the panel does
  // not read "Live on site" within 30 s. Then a stop, and the hotel.
  const delayS = 600;
  const sim = arrival({ departT: T0 + 34 * HOUR, toMile: central.miles - 0.5, end: { stopPressAfterS: 30 } });
  const garage = drive({ toMile: 40, stops: [{ mi: 20, durS: 300 }], pressT: T0 - 4 * MIN });
  const runs: [string, StoredBatch[], Partial<LiveOverrides>][] = [
    ["from the garage", garage.batches, {}],
    ["into the hotel", sim.batches, { start: ARRIVAL_START }],
  ];
  for (const [what, batches, o] of runs) {
    const delayed = rig(batches, [PRIMARY], { ...o, delayS });
    const now0 = rig(batches, [PRIMARY], o); // the same gates and no delay
    const from = what === "from the garage" ? T0 - 5 * MIN : sim.departT;
    const to = what === "from the garage" ? garage.arriveT + 15 * MIN : sim.endT;
    for (let now = from; now <= to; now += 7 * SEC) {
      delayed.player.to(now);
      now0.player.to(now);
      const at = `${what}, +${((now - T0) / MIN).toFixed(1)} min`;
      // Every upload's reply, and the operator's status, as an undelayed page would have them now.
      assert.equal(delayed.engine.pubState(PRIMARY, now), now0.engine.pubState(PRIMARY, now), `pubState, ${at}`);
      const a = delayed.engine.diag(now);
      const b = now0.engine.diag(now);
      assert.deepEqual([a.start, a.finish, a.startKind, a.startEstimated, a.finishBy, a.liveSilentS, a.run], [b.start, b.finish, b.startKind, b.startEstimated, b.finishBy, b.liveSilentS, b.run], `diag, ${at}`);
      // The page, though, shows nothing newer than now - delay: what the undelayed one showed then.
      if ((now - from) % (63 * SEC) === 0) {
        const f = delayed.engine.feed(now, { preview: false });
        assertExtrasSound(f, now - delayS * SEC, at);
        const g = now0.engine.feed(now - delayS * SEC, { preview: false });
        assert.deepEqual([f.start, f.finish, f.pos, f.mi, f.stateSince, f.path.n], [g.start, g.finish, g.pos, g.mi, g.stateSince, g.path.n], `feed, ${at}`);
        assert.deepEqual(delayed.engine.path(0, now, { preview: false }).pts, now0.engine.path(0, now - delayS * SEC, { preview: false }).pts, `path, ${at}`);
      }
    }
  }
  // The press itself: "Live on site" at once, while the page still counts down.
  const r = rig(garage.batches, [PRIMARY], { delayS });
  assert.equal(r.engine.pubState(PRIMARY, T0 - 4 * MIN + 2 * SEC), "armed", "before the press reaches the server");
  r.player.to(T0 - 4 * MIN + 2 * SEC);
  assert.equal(r.engine.pubState(PRIMARY, T0 - 4 * MIN + 2 * SEC), "live", "the press has: 'Live on site'");
  assert.deepEqual([r.engine.diag(T0 - 4 * MIN + 3 * SEC).start, r.engine.diag().startKind], [T0 - 4 * MIN, "provisional"]);
  assert.equal(pub(r, T0 - 4 * MIN + 30 * SEC).start, null, "the page is ten minutes behind");
  // What it costs: one fold of each view, then fix by fix; none per upload.
  const cost = rig(garage.batches, [PRIMARY], { delayS });
  for (const b of garage.batches) {
    cost.engine.onBatch(b, { replay: false });
    cost.engine.pubState(PRIMARY, b.rx);
    if (Math.round(b.rx / 1000) % 10 === 0) cost.engine.feed(b.rx, { preview: false });
  }
  assert.equal(cost.engine.diag(garage.endT).folds, 2, "the undelayed view and the page's, each folded once");
});

// ───────────────────────── 14. the path ─────────────────────────

test("14a. path: one point per 20 s, the feed carries the last 30, path(from) slices", () => {
  const sim = onPlan();
  const r = rig(sim.batches);
  const now = Math.round(sim.timeAtMile(200));
  const f = pub(r, now);
  // Every fourth 5-second fix becomes a display point.
  within(f.path.n, (now - T0) / (20 * SEC), 3, "points for a steady drive");
  assert.equal(f.path.tail.length, ENGINE_TUNING.PATH_TAIL);
  assert.ok(f.path.tail.every((p) => p.length === 3 && p[2] === 0), "no inferred points on a clean drive");
  const epoch = f.path.epoch;

  const whole = r.engine.path(0, now, { preview: false });
  assert.equal(whole.epoch, epoch);
  assert.equal(whole.from, 0);
  assert.equal(whole.pts.length, f.path.n);
  assert.deepEqual(whole.pts.slice(-ENGINE_TUNING.PATH_TAIL), f.path.tail);
  // Consecutive display points are about 20 s of driving apart.
  const gaps = whole.pts.slice(-200).map((p, i, a) => (i === 0 ? 0 : haversineMiles(a[i - 1][1], a[i - 1][0], p[1], p[0])));
  assert.ok(Math.max(...gaps) < 0.6, "20 s at highway speed is under half a mile");

  const tail = r.engine.path(f.path.n - 10, now, { preview: false });
  assert.equal(tail.from, f.path.n - 10);
  assert.deepEqual(tail.pts, whole.pts.slice(-10));
  assert.deepEqual(r.engine.path(f.path.n, now, { preview: false }), { epoch, from: f.path.n, pts: [] });
  assert.deepEqual(r.engine.path(f.path.n + 500, now, { preview: false }), { epoch, from: f.path.n, pts: [] }, "from is held to the path's length");
  assert.equal(r.engine.path(-3, now, { preview: false }).from, 0);
  assert.equal(r.engine.path(Number.NaN, now, { preview: false }).pts.length, f.path.n);

  // A whole run is longer than one call returns.
  const end = pub(r, sim.arriveT + MIN);
  assert.ok(end.path.n > ENGINE_TUNING.PATH_CHUNK_MAX);
  assert.equal(end.path.epoch, epoch, "the epoch never moved on a drive with no late data");
  const first = r.engine.path(0, sim.arriveT + MIN, { preview: false });
  assert.equal(first.pts.length, ENGINE_TUNING.PATH_CHUNK_MAX);
  const second = r.engine.path(ENGINE_TUNING.PATH_CHUNK_MAX, sim.arriveT + MIN, { preview: false });
  assert.equal(second.from, ENGINE_TUNING.PATH_CHUNK_MAX);
  assert.equal(first.pts.length + second.pts.length, end.path.n);
});

test("14b. path: a gap is filled along the route (inferred), and late data replaces it under a new epoch", () => {
  const zone = { fromMile: 100, toMile: 220 };
  const sim = drive({ toMile: 260, stops: [], deadZones: [zone] });
  const r = rig(sim.batches);
  const tIn = sim.timeAtMile(zone.fromMile);
  const tOut = sim.timeAtMile(zone.toMile);
  const inside = pub(r, tOut - MIN);
  assert.equal(inside.state, "lost");
  const epoch = inside.path.epoch;

  // The first upload after the dead zone: the 300 oldest fixes and the newest one.
  const first = sim.batches.find((b) => b.rx > tOut && b.pts.length > 0)!;
  assert.equal(first.pts.length, 301);
  const f = pub(r, first.rx);
  assert.equal(f.state, "live");
  assert.ok(f.mi && f.mi.done > zone.toMile - 1, "the marker jumps to the newest fix");
  assert.equal(f.path.epoch, epoch, "appending does not need a new epoch");
  const pts = r.engine.path(0, first.rx, { preview: false }).pts;
  const inferred = pts.filter((p) => p[2] === 1);
  assert.ok(inferred.length >= 10, `the gap is drawn with ${inferred.length} inferred points`);
  for (const p of inferred) assert.ok(project(centralIx, p[1], p[0], null).offMi < 0.02, "inferred points lie on the route");
  // They sit together, between real points, and the newest real fix follows them.
  const firstInferred = pts.findIndex((p) => p[2] === 1);
  const lastInferred = pts.length - 1 - pts.slice().reverse().findIndex((p) => p[2] === 1);
  assert.equal(lastInferred - firstInferred + 1, inferred.length, "one contiguous run");
  assert.equal(lastInferred, pts.length - 2);
  assert.equal(pts[pts.length - 1][2], 0);
  const fillMiles = inferred.map((p) => project(centralIx, p[1], p[0], null).mile);
  assert.ok(fillMiles.every((m, i) => i === 0 || m >= fillMiles[i - 1]), "in driving order");
  assert.ok(fillMiles[0] > zone.fromMile && fillMiles[fillMiles.length - 1] <= zone.toMile + 1);

  // The rest of the backlog lands; a few seconds later the path is rebuilt from real fixes.
  const later = sim.timeAtMile(250);
  let g = f;
  for (let now = first.rx + SEC; now <= later; now += 5 * SEC) g = pub(r, now);
  // Bring this rig to `later` exactly, as the clean rig below is: otherwise an upload that
  // lands between the last 5 s step and `later` is in one path and not the other.
  g = pub(r, later);
  assert.notEqual(g.path.epoch, epoch, "history changed: the page must refetch from 0");
  const rebuilt = allPath(r.engine, later).pts;
  assert.equal(rebuilt.filter((p) => p[2] === 1).length, 0, "nothing inferred is left");
  const clean = rig(drive({ toMile: 260, stops: [] }).batches);
  pub(clean, later);
  assert.deepEqual(rebuilt, allPath(clean.engine, later).pts, "the same path as a drive with no dead zone");
  within(g.path.n, (later - T0) / (20 * SEC), 3, "one point per 20 s again");
  assert.ok(tIn < tOut);
});

test("14c. path: off the route, a gap is a straight jump with the later point flagged", () => {
  const base = drive({ fromMile: 300, toMile: 340, stops: [] });
  const gapT = Math.round(base.timeAtMile(315) / 5000) * 5000;
  // 4 km to the side of the route (too far for the route's shape to stand in), phone off for 5 minutes.
  const sim = drive({ fromMile: 300, toMile: 340, stops: [], offsetM: { north: 4000, east: 0 }, outages: [{ fromT: gapT, toT: gapT + 5 * MIN }] });
  const r = rig(sim.batches, [PRIMARY], { start: T0 });
  const f = pub(r, gapT + 5 * MIN + MIN);
  assert.equal(f.route?.offRoute, false, "2.5 miles off is still on the route");
  const pts = r.engine.path(0, gapT + 6 * MIN, { preview: false }).pts;
  const flagged = pts.filter((p) => p[2] === 1);
  assert.equal(flagged.length, 1, "exactly the point after the gap");
  const i = pts.indexOf(flagged[0]);
  assert.ok(haversineMiles(pts[i - 1][1], pts[i - 1][0], pts[i][1], pts[i][0]) > 5, "a five-minute jump");
  assert.ok(pts.slice(i + 1).every((p) => p[2] === 0));
});

// ───────────────────────── 15. speed of the engine ─────────────────────────

test("15. a full run folds well inside the budget, and one fix costs far less than a millisecond", (t) => {
  // A fix every 4.25 s gives about 30,000 over the run.
  const sim = drive({ fixEveryS: 4.25 });
  const fixes = sim.fixes.length;
  assert.ok(fixes > 28_000 && fixes < 32_000, `${fixes} fixes`);
  const now = sim.arriveT - 5 * MIN;

  // Boot: replay everything, then fold once.
  const folds: number[] = [];
  for (let i = 0; i < 4; i++) {
    const engine = createLiveEngine(plan);
    for (const b of sim.batches) engine.onBatch(b, { replay: true });
    engine.onConfig(config([PRIMARY]));
    const t0 = performance.now();
    const f = engine.feed(now, { preview: false });
    folds.push(performance.now() - t0);
    assert.equal(f.state, "live");
    assert.ok(f.mi && f.mi.done > central.miles - 10);
    const d = engine.diag();
    assert.equal(d.folds, 1);
    // diag reports the fold itself, which is all but the whole of that first request.
    assert.ok(d.foldMs !== null && d.foldMs > 0 && d.foldMs <= folds[i] + 1, `foldMs ${d.foldMs} of ${folds[i].toFixed(1)} ms`);
  }
  const best = Math.min(...folds);
  assert.ok(Math.max(...folds) < 1500, `a full refold took ${Math.max(...folds).toFixed(0)} ms`);

  // Live: every batch as it arrives, with the ingest reply's pubState after each one.
  const arrived = sim.batches.filter((b) => b.rx <= now);
  const engine = createLiveEngine(plan);
  engine.onConfig(config([PRIMARY]));
  const t0 = performance.now();
  for (const b of arrived) {
    engine.onBatch(b, { replay: false });
    engine.pubState(PRIMARY, b.rx);
  }
  const liveMs = performance.now() - t0;
  const perFix = liveMs / fixes;
  assert.ok(perFix < 0.25, `one fix cost ${perFix.toFixed(4)} ms`);
  assert.equal(engine.diag().folds, 1, "in-order data never needs a refold");
  const again = createLiveEngine(plan);
  for (const b of arrived) again.onBatch(b, { replay: true });
  again.onConfig(config([PRIMARY]));
  assert.deepEqual(engine.feed(now, { preview: false }), again.feed(now, { preview: false }), "advancing fix by fix gives exactly what one fold gives");
  assert.deepEqual(engine.path(5000, now, { preview: false }), again.path(5000, now, { preview: false }));

  // With the page open (a poll every 10 s), with and without a publication delay. With one,
  // the uploads' pubState moves the undelayed view and the polls the page's delayed one:
  // each is folded once and then advanced fix by fix, nothing per upload.
  const polled = (delayS: number): number => {
    const e = createLiveEngine(plan);
    e.onConfig(config([PRIMARY], { delayS }));
    let poll = -Infinity;
    const t1 = performance.now();
    for (const b of arrived) {
      e.onBatch(b, { replay: false });
      e.pubState(PRIMARY, b.rx);
      if (b.rx >= poll + 10 * SEC) {
        e.feed(b.rx, { preview: false });
        poll = b.rx;
      }
    }
    const perFixMs = (performance.now() - t1) / fixes;
    assert.ok(perFixMs < 0.25, `one fix cost ${perFixMs.toFixed(4)} ms with a ${delayS} s delay`);
    assert.equal(e.diag().folds, delayS > 0 ? 2 : 1, `delay ${delayS} s: the views folded once each`);
    return perFixMs;
  };
  const pagePlain = polled(0);
  const pageDelayed = polled(600);
  t.diagnostic(
    `${fixes} fixes: full refold ${folds.map((ms) => ms.toFixed(0)).join(", ")} ms (best ${best.toFixed(0)} ms); live ${(perFix * 1000).toFixed(1)} µs per fix; ` +
      `with the page polled every 10 s ${(pagePlain * 1000).toFixed(1)} µs, and with a 600 s delay ${(pageDelayed * 1000).toFixed(1)} µs per fix`
  );
});

// ───────────────────────── 16. never throws ─────────────────────────

test("16. no method throws before any config, with no data, or with rubbish", () => {
  const now = T0 + HOUR;
  const check = (engine: NumbersEngine, state: string, pubState: string): void => {
    const f = engine.feed(now, { preview: false });
    assert.equal(f.state, state);
    assert.equal(f.pos, null);
    assert.deepEqual({ n: f.path.n, tail: f.path.tail }, { n: 0, tail: [] });
    assertFinite(f, "feed");
    assertExtrasSound(f, now, `no run (${state})`);
    assert.equal(engine.feed(now, { preview: true }).pos, null);
    assert.equal(engine.feed(now, { preview: true, asOfLatest: true }).pos, null);
    assert.deepEqual(engine.path(0, now, { preview: false }).pts, []);
    assert.deepEqual(engine.path(99, now, { preview: true, asOfLatest: true }).pts, []);
    assert.equal(engine.pubState(PRIMARY, now), pubState);
    const d = engine.diag();
    assert.deepEqual([d.start, d.finish, d.liveSilentS], [null, null, null]);
    assert.equal(d.error, null);
  };

  const engine = createLiveEngine(plan);
  check(engine, "off", "off");
  engine.reset();
  check(engine, "off", "off");
  // Data before any config (the boot replay), then the config.
  const sim = drive({ toMile: 5, stops: [] });
  for (const b of sim.batches) engine.onBatch(b, { replay: true });
  check(engine, "off", "off");
  engine.onConfig(config([]));
  check(engine, "overdue", "unapproved");
  assert.equal(engine.feed(T0 - HOUR, { preview: false }).state, "pre");
  engine.reset();
  engine.onConfig(config([PRIMARY]));
  check(engine, "overdue", "armed");
  assert.equal(engine.diag(now).liveSilentS, null);

  // Rubbish in every argument.
  const rubbish: unknown[] = [undefined, null, 7, "x", {}, { dev: 3 }, { dev: PRIMARY }, { dev: PRIMARY, rx: "soon", pts: "many", ev: 5 }, { dev: PRIMARY, rx: now, pts: [null, [], [1, 2], ["a", "b", "c"], [now, NaN, 0, 0, 0, 0, 0]], ev: [null, {}, { t: "x", type: "start" }, { t: now, type: "dance" }] }];
  for (const b of rubbish) assert.doesNotThrow(() => engine.onBatch(b as StoredBatch, { replay: false }));
  for (const c of [undefined, null, {}, { approved: "all" }, { approved: [PRIMARY], overrides: null }, { approved: [PRIMARY, 5], primary: 9, sharingOff: "x", overrides: { delayS: "long", liveFrom: "now", etaMode: "fast" } }]) {
    assert.doesNotThrow(() => engine.onConfig(c as unknown as Config));
    assert.doesNotThrow(() => engine.feed(now, { preview: false }));
    assert.doesNotThrow(() => engine.feed(NaN, undefined as unknown as { preview: boolean }));
    assert.doesNotThrow(() => engine.path(NaN, NaN, { preview: true }));
    assert.doesNotThrow(() => engine.pubState(undefined as unknown as string, NaN));
    assert.doesNotThrow(() => engine.diag());
    assert.doesNotThrow(() => engine.diag(NaN));
  }
  assert.doesNotThrow(() => engine.reset());

  // No plan file at all: the engine still answers, with the countdown only.
  const bare = createLiveEngine(null);
  assert.equal(bare.feed(now, { preview: false }).state, "off");
  bare.onConfig(config([PRIMARY], { hidden: true }));
  bare.onBatch(sim.batches[0], { replay: false });
  assert.equal(bare.feed(now, { preview: false }).state, "paused");
  assert.equal(bare.pubState(PRIMARY, now), "hidden");
  bare.onConfig(config([PRIMARY]));
  assert.equal(bare.pubState(PRIMARY, now), "armed");
  assert.equal(bare.pubState("someone-else", now), "unapproved");
  assert.deepEqual(bare.path(0, now, { preview: false }).pts, []);
  assert.equal(bare.diag().start, null);
  bare.reset();
});

// ───────────────────────── more of the rules ─────────────────────────

test("a wild fix is skipped; three that agree with each other are believed", () => {
  const sim = drive({ fromMile: 300, toMile: 330, stops: [] });
  const tJump = Math.round(sim.timeAtMile(310) / 5000) * 5000;
  const here = sim.fixes.find((p) => p[0] === tJump)!;
  // One fix 60 miles away, then back to normal.
  const wild: StoredBatch = { rx: tJump + 2500 + 400, dev: PRIMARY, sentAt: tJump + 2500, share: true, run: null, driver: null, ev: [], pts: [[tJump + 2500, here[1] + 0.9, here[2], 30, 5, null, 0]] };
  const r = rig(mergeBatches(sim.batches, [wild]), [PRIMARY], { start: T0 });
  const f = pub(r, tJump + 30 * SEC);
  assert.ok(f.pos && Math.abs(f.pos.lat - here[1]) < 0.05, "the wild fix was not used");
  assert.ok(f.mi && f.mi.done > 309 && f.mi.done < 312);
  const pts = r.engine.path(0, tJump + 30 * SEC, { preview: false }).pts;
  assert.ok(pts.every((p) => Math.abs(p[1] - here[1]) < 0.5), "nor drawn");

  // The car really is somewhere else (the phone was carried 60 miles in no time, as far as the
  // data shows): the first two fixes there are skipped, the third is accepted. It goes on
  // reporting from there, a fix every 5 s, for four minutes.
  const moved: StoredBatch[] = Array.from({ length: 48 }, (_, i) => ({
    rx: tJump + 60 * SEC + i * 5000 + 400,
    dev: PRIMARY,
    sentAt: tJump + 60 * SEC + i * 5000,
    share: true,
    run: null,
    driver: null,
    ev: [],
    pts: [[tJump + 60 * SEC + i * 5000, here[1] + 0.9 + i * 0.001, here[2], 25, 5, null, 0] as [number, number, number, number, number, null, number]],
  }));
  const stopHere = sim.batches.filter((b) => b.rx <= tJump + 55 * SEC);
  const r2 = rig(mergeBatches(stopHere, moved), [PRIMARY], { start: T0 });
  const two = pub(r2, tJump + 60 * SEC + 7 * SEC);
  assert.ok(two.pos && Math.abs(two.pos.lat - here[1]) < 0.2, "two fixes there are not enough");
  const three = pub(r2, tJump + 60 * SEC + 12 * SEC);
  assert.ok(three.pos && Math.abs(three.pos.lat - (here[1] + 0.902)) < 1e-4, "the third is believed");
  assert.ok(three.mi && three.mi.done >= 309, "progress stays on the route it was driving");
  // Off every route by far more than OFF_FLAG_MI, but "off route" only once it has been so
  // for OFF_FLAG_HOLD_MS, not at the first fix out there.
  const believedT = tJump + 70 * SEC;
  assert.equal(three.route?.offRoute, false, "not at the first fix out there");
  assert.equal(pub(r2, believedT + ENGINE_TUNING.OFF_FLAG_HOLD_MS - 5 * SEC).route?.offRoute, false, "nor before the hold is up");
  assert.equal(pub(r2, believedT + ENGINE_TUNING.OFF_FLAG_HOLD_MS + SEC).route?.offRoute, true, "and then it is off every route");
});

for (const [northMi, flagged] of [[5, false], [12, true]] as const) {
  test(`off every route on a ${northMi}-mile detour: ${flagged ? "flagged once the hold is up, and no longer on return" : "not 'off route' (a through road can stray that far)"}; progress and the estimate carry on`, () => {
    // Twenty-five minutes running north of the route, easing out and back over five
    // minutes each way, with no other route anywhere near. Five miles is the old test's
    // detour: past the old 3-mile flag, inside OFF_FLAG_MI, as a city's through road is.
    const base = drive({ fromMile: 600, toMile: 680, stops: [] });
    const t1 = Math.round(base.timeAtMile(620));
    const t2 = t1 + 25 * MIN;
    const sim = drive({ fromMile: 600, toMile: 680, stops: [], detours: [{ fromT: t1, toT: t2, northM: northMi * 1609.344, rampS: 300 }] });
    // How far each fix is from the plan route's line, and from the nearest other route's.
    const others = plan.routes.filter((x) => x.id !== plan.planRoute).map((x) => buildRouteIndex(x));
    const offs = sim.fixes.map((p) => ({ t: p[0], off: project(centralIx, p[1], p[2], null).offMi, other: Math.min(...others.map((ix) => project(ix, p[1], p[2], null).offMi)) }));
    assert.ok(offs.every((o) => o.other > ENGINE_TUNING.ON_ROUTE_MI + 1), "no other route fits anywhere on the detour");
    const widest = Math.max(...offs.map((o) => o.off));
    within(widest, northMi, 0.6, "the furthest the car gets from the route");
    const r = rig(sim.batches, [PRIMARY], { start: T0 });
    const before = pub(r, t1 - MIN);
    assert.equal(before.route?.offRoute, false);
    const out = pub(r, t1 + 12 * MIN);
    assert.equal(out.state, "live", "the eased detour is plausible driving");
    assert.equal(out.route?.id, plan.planRoute, "it keeps projecting on the route it was driving");
    assert.equal(out.route?.offRoute, flagged);
    assert.ok(out.pos && project(centralIx, out.pos.lat, out.pos.lon, null).offMi > northMi - 0.6);
    assert.ok(out.mi && before.mi && out.mi.done > before.mi.done + 12, "miles keep counting alongside the route");
    within(time(out).aheadS, time(before).aheadS, 90, "and the estimate with them");
    assertOneStory(out, "on the detour");
    assert.ok(Math.abs(time(out).eta - time(before).eta) <= 2 * MIN, "the published finish moves by the minute or two the estimate does");
    assert.ok(out.path.tail.every((p) => p[2] === 0), "real fixes, drawn as driven");
    const back = pub(r, t2 + 2 * MIN);
    assert.equal(back.route?.offRoute, false);
    assert.equal(back.route?.id, plan.planRoute);
    within(time(back).aheadS, time(before).aheadS, 90, "back on the route, still on the same clock");

    // When exactly the flag goes up and comes down, from the fixes themselves: up at the
    // first fix OFF_FLAG_HOLD_MS after the first one beyond OFF_FLAG_MI, down at the first
    // fix back inside it. (A fix reaches the engine with the next upload, within 10.4 s.)
    const beyond = offs.filter((o) => o.off > ENGINE_TUNING.OFF_FLAG_MI);
    assert.equal(beyond.length > 0, flagged, "the detour goes beyond OFF_FLAG_MI only when it is the long one");
    const upAt = flagged ? offs.find((o) => o.t >= beyond[0].t + ENGINE_TUNING.OFF_FLAG_HOLD_MS)!.t : Infinity;
    const downAt = flagged ? offs.find((o) => o.t > beyond[beyond.length - 1].t)!.t : Infinity;
    const again = rig(sim.batches, [PRIMARY], { start: T0 });
    let last = 0;
    let seenUp = false;
    for (let now = t1 - 5 * MIN; now <= t2 + 5 * MIN; now += 5 * SEC) {
      const f = pub(again, now);
      const at = `+${((now - t1) / SEC).toFixed(0)} s into the detour`;
      if (now < upAt || now >= downAt + 11 * SEC) assert.equal(f.route?.offRoute, false, at);
      else if (now >= upAt + 11 * SEC && now < downAt) assert.equal(f.route?.offRoute, true, at);
      seenUp ||= f.route?.offRoute === true;
      // The whole way, miles never went backwards.
      assert.ok(f.mi && f.mi.done >= last, at);
      last = f.mi.done;
    }
    assert.equal(seenUp, flagged);
  });
}

test("the preview follows the newest fix when asked (a replay runs on the data's own clock)", () => {
  const sim = drive({ departT: T0 - 40 * HOUR, toMile: 120, stops: [] });
  const r = rig(sim.batches);
  r.player.rest();
  const wallClock = T0 + 5 * HOUR; // long after the replayed drive's own timestamps
  const newest = sim.fixes[sim.fixes.length - 1][0];
  const f = r.engine.feed(wallClock, { preview: true, asOfLatest: true });
  assert.equal(f.now, newest, "the feed's clock is the newest fix");
  assert.equal(f.pos?.t, newest);
  assert.equal(f.state, "live");
  assert.equal(f.start, T0 - 40 * HOUR);
  within(time(f).elapsedS, (newest - (T0 - 40 * HOUR)) / 1000, 1, "elapsed on the data's clock");
  assert.ok(f.heard !== null && f.heard <= newest);
  assert.equal(r.engine.path(0, wallClock, { preview: true, asOfLatest: true }).pts.length, f.path.n);
  // Without it the preview is as of the wall clock: the car went quiet days ago.
  const g = r.engine.feed(wallClock, { preview: true });
  assert.equal(g.now, wallClock);
  assert.equal(g.state, "stopped");
  // The public page shows none of it (outside the window).
  assert.equal(r.engine.feed(wallClock, { preview: false }).pos, null);
});

test("late data is refolded at most once per five seconds; the previous result is served in between", () => {
  const sim = drive({ toMile: 200, stops: [], deadZones: [{ fromMile: 60, toMile: 180 }] });
  const r = rig(sim.batches);
  const tOut = sim.timeAtMile(180);
  const backlog = sim.batches.filter((b) => b.rx > tOut && b.pts.length > 100);
  assert.ok(backlog.length >= 3, "the backlog arrives in several uploads");
  const t1 = backlog[0].rx;
  pub(r, sim.timeAtMile(30)); // the page has been open all along
  pub(r, t1 - SEC);
  const folds0 = r.engine.diag().folds;
  assert.equal(folds0, 1);
  const first = pub(r, t1); // head + oldest 300: the head is newer than anything seen, no refold needed
  assert.equal(r.engine.diag().folds, folds0);
  const second = pub(r, backlog[1].rx); // older than the head: dirty, and the last fold was long ago
  assert.equal(r.engine.diag().folds, folds0 + 1);
  const third = pub(r, backlog[2].rx); // dirty again, but within five seconds of that refold
  assert.equal(r.engine.diag().folds, folds0 + 1, "no second refold yet");
  assert.equal(third.path.n, second.path.n, "the previous fold is served");
  assert.equal(third.now, backlog[2].rx, "at the current time");
  const fourth = pub(r, backlog[1].rx + 5 * SEC + 1);
  assert.equal(r.engine.diag().folds, folds0 + 2);
  assert.ok(fourth.path.n >= third.path.n);
  assert.ok(first.mi && fourth.mi && fourth.mi.done >= first.mi.done);
});

test("admin overrides: driver name, banner, and who is driving", () => {
  const sim = drive({ toMile: 30, stops: [] });
  const r = rig(sim.batches, [PRIMARY], { driver: "Alex", note: "Fuel stop ahead" });
  const now = sim.timeAtMile(20);
  const f = pub(r, now);
  assert.deepEqual(f.driver, { name: "Alex", since: T0 });
  assert.equal(f.note, "Fuel stop ahead");
  r.engine.onConfig(config([PRIMARY]));
  const g = pub(r, now + SEC);
  assert.deepEqual(g.driver, { name: "Joe", since: T0 });
  assert.equal(g.note, null);
  assert.equal(g.path.epoch, f.path.epoch, "a change that does not alter the path keeps its epoch");
  assert.equal(r.engine.diag().folds, 1, "and needs no refold");
});

test("feed shape: plan block, labels and the fields the page reads", () => {
  const sim = onPlan();
  const r = rig(sim.batches);
  const pre = pub(r, T0 - 10 * MIN);
  assert.equal(pre.state, "pre");
  assert.deepEqual(pre.plan, { depart: plan.depart, totalS: plan.totalS, route: plan.planRoute, rev: plan.rev });
  assert.deepEqual(pre.speed, { avg: null, now: null, plan: Math.round((central.miles / (plan.totalS / 3600)) * 10) / 10, show: true });
  for (const key of ["start", "finish", "pos", "route", "mi", "time", "driver", "next", "near"] as const) assert.equal(pre[key], null, key);
  assert.equal(pre.page, "");
  assert.equal(pre.v, 1);
  assert.equal(pre.pollSec, 10);

  const early = pub(r, T0 + 3 * MIN);
  assert.equal(early.speed.avg, null, "no average before 5 minutes and 2 miles");
  const place = plan.places.find((p) => p.mi > 100 && p.mi < central.miles - 100)!;
  const at = pub(r, sim.timeAtMile(place.mi));
  assert.equal(at.near, `near ${place.name}`);
  const past = pub(r, sim.timeAtMile(place.mi + 20));
  assert.match(past.near ?? "", new RegExp(`^(20 mi past ${place.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|\\d+ mi to .+)$`));
  assert.ok(past.speed.avg !== null && past.speed.avg > 70 && past.speed.avg < 85);
  assert.equal(past.route?.id, plan.planRoute);
  assert.equal(past.route?.totalMi, central.miles);
  const nextStop = central.stops.find((st) => st.mi > (past.mi?.done ?? 0));
  assert.ok(nextStop && past.mi && past.next);
  assert.deepEqual([past.next.name, past.next.mi], [nextStop.name, nextStop.mi]);
  // One decimal, worked from the unrounded miles done: up to a tenth from what the published miles give.
  assert.equal(Math.round(past.next.inMi * 10) / 10, past.next.inMi);
  within(past.next.inMi, nextStop.mi - past.mi.done, 0.1001, "miles to the next planned stop");
  assert.ok(past.pos && past.pos.hdg !== null && past.pos.hdg >= 0 && past.pos.hdg <= 360);
  assert.equal(past.driver?.name, "Joe");
});

const southern = plan.routes.find((x) => x.id === "southern")!;
const southernIx = buildRouteIndex(southern);

/** Two lines are on the same road where they are this close, miles. */
const SAME_ROAD_MI = 0.05;

/**
 * A way round, read off the plan: the first stretch of Southern's line, between two of its
 * own road miles, that leaves the plan route's line by more than OFF_ROUTE_MI and comes
 * back onto it. (In this plan: I-81 round Harrisburg, whose centre the plan route's line goes
 * into.) In plan-route miles, with the furthest the two lines get apart.
 */
function wayRound(fromOwnMi: number, toOwnMi: number): { fromMi: number; toMi: number; widthMi: number } | null {
  let together = Number.NaN;
  let width = 0;
  for (let own = fromOwnMi; own <= toOwnMi; own += 0.05) {
    const at = pointAtMile(southernIx, own);
    const p = project(centralIx, at.lat, at.lon, null);
    if (p.offMi > SAME_ROAD_MI) {
      width = Math.max(width, p.offMi);
    } else {
      if (width > ENGINE_TUNING.OFF_ROUTE_MI) return { fromMi: together, toMi: p.mile, widthMi: width };
      together = p.mile;
      width = 0;
    }
  }
  return null;
}

test("a Southern run stays on the plan route while the road is shared, then switches once", () => {
  const sim = drive({ route: "southern", toMile: 260 });
  const r = rig(sim.batches);
  const shared = pub(r, sim.timeAtMile(100));
  assert.equal(shared.route?.id, "central", "the first 168 miles are the same road");
  assert.ok(shared.next && shared.near, "so the plan route's labels still apply");
  // Where the two lines part for good: from here on Southern's is beyond the switch distance.
  let parts = 260;
  while (parts > 100) {
    const at = pointAtMile(southernIx, parts - 0.1);
    if (project(centralIx, at.lat, at.lon, null).offMi <= ENGINE_TUNING.SWITCH_OFF_MI) break;
    parts -= 0.1;
  }
  assert.ok(parts > 150 && parts < 250, `Southern's line parts from the plan route's at its mile ${parts}`);
  const ids: string[] = [];
  let switchedAtMile = 0;
  for (let now = Math.round(sim.timeAtMile(100)) + MIN; now <= sim.arriveT; now += MIN) {
    const f = pub(r, now);
    if (ids[ids.length - 1] !== f.route?.id) {
      ids.push(f.route?.id ?? "-");
      switchedAtMile = sim.mileAt(now);
    }
    assert.equal(f.route?.offRoute, false);
  }
  assert.deepEqual(ids, ["central", "southern"]);
  // Not on its own way round Harrisburg (that road serves the plan route too, see the next
  // test), but within a few miles of the lines parting: a minute to be sure, a minute to be seen.
  assert.ok(switchedAtMile > parts && switchedAtMile < parts + 5, `switched at mile ${switchedAtMile}, the lines part at ${parts}`);
  const end = pub(r, sim.arriveT + MIN);
  assert.equal(end.next, null);
  assert.equal(end.route?.totalMi, southern.miles);
});

test("driving the plan on another route's road round a city (I-81 round Harrisburg) stays on the plan route", () => {
  const way = wayRound(100, 300);
  assert.ok(way, "the plan has a way round on Southern's line");
  // Further from the plan route's line than "off", for miles — yet not a car that has left it.
  assert.ok(way.widthMi > ENGINE_TUNING.OFF_ROUTE_MI && way.widthMi < ENGINE_TUNING.SWITCH_OFF_MI, `it strays ${way.widthMi} miles`);
  const sim = drive({ toMile: way.toMi + 40, stops: [], via: [{ route: "southern", fromMile: way.fromMi, toMile: way.toMi }] });
  const tIn = Math.round(sim.timeAtMile(way.fromMi));
  const tOut = Math.round(sim.timeAtMile(way.toMi));
  assert.ok(tOut - tIn > 10 * MIN, "long enough for a switch several times over");
  const r = rig(sim.batches);
  const before = pub(r, tIn - 2 * MIN);
  assert.equal(before.route?.id, plan.planRoute);
  let widest = 0;
  let lastMiles = 0;
  let worstBehind = 0;
  for (let now = tIn - MIN; now <= tOut + 5 * MIN; now += 20 * SEC) {
    const f = pub(r, now);
    const at = `+${((now - T0) / MIN).toFixed(1)} min`;
    assert.equal(f.route?.id, plan.planRoute, `still the plan route at ${at}`);
    assert.equal(f.route?.totalMi, central.miles);
    assert.equal(f.route?.offRoute, false, `on a plan road, so not "off route", at ${at}`);
    assert.ok(f.next && f.near, `the plan route's labels at ${at}`);
    assert.equal(f.state, "live");
    assertOneStory(f, at);
    assert.ok(Math.abs(time(f).eta - time(before).eta) <= 5 * MIN, `the published finish moves by no more than a few minutes at ${at}`);
    assert.ok(f.mi && f.mi.done >= lastMiles, "miles never go back");
    lastMiles = f.mi.done;
    worstBehind = Math.min(worstBehind, time(f).aheadS - time(before).aheadS);
    assert.ok(f.pos);
    widest = Math.max(widest, project(centralIx, f.pos.lat, f.pos.lon, null).offMi);
    // The car really is on the other route's line all the while.
    if (now > tIn + MIN && now < tOut - MIN) assert.ok(project(southernIx, f.pos.lat, f.pos.lon, null).offMi < 0.05);
  }
  assert.ok(widest > ENGINE_TUNING.OFF_ROUTE_MI, `the car was ${widest} miles from the plan route's line`);
  // Projected onto a line it is not on, progress stalls and then catches up: minutes, not
  // the hours a longer route would put it behind.
  assert.ok(worstBehind > -10 * 60, `read ${-worstBehind} s behind on the way round`);
  const after = pub(r, tOut + 6 * MIN);
  within(time(after).aheadS, time(before).aheadS, 90, "back on its own line, on the same clock");
  // The published finish follows ahead/behind to the minute: back to where it was, give or
  // take the minute or so ahead/behind may be off.
  assertOneStory(after, "after the way round");
  assert.ok(Math.abs(time(after).eta - time(before).eta) <= 2 * MIN, "and the same published finish, to within a minute or two");
  assert.equal(after.stopsDone, 0);
  assert.equal(r.engine.diag().error, null);
});

test("a way round Los Angeles on another route's freeway (I-15 to SR-91) keeps the route, the miles and the result of the one driven", () => {
  const from = central.miles - 67;
  const onto = southern.miles - 60;
  let polls = 0;
  // The plan route to the edge of the city, straight across to Southern's line, down that to the hotel.
  const sim = drive({ toMile: from, fixEveryS: 10 });
  const at = pointAtMile(centralIx, from);
  const ways: [number, number][] = [[at.lat, at.lon], ...sliceByMiles(southernIx, onto, southern.miles).map(([lon, lat]): [number, number] => [lat, lon])];
  const last = sim.batches[sim.batches.length - 1];
  const extra: StoredBatch[] = [];
  let t = sim.arriveT;
  for (let i = 1; i < ways.length; i++) {
    const [a, b] = [ways[i - 1], ways[i]];
    const mi = haversineMiles(a[0], a[1], b[0], b[1]);
    const n = Math.max(1, Math.ceil(mi / 0.2));
    for (let k = 1; k <= n; k++) {
      t += (mi / n / 60) * HOUR;
      const when = Math.round(t);
      const [lat, lon] = [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n];
      extra.push({ ...last, rx: when + 500, sentAt: when, ev: [], pts: [[when, lat, lon, 26.8, 8, 240, 0]] });
    }
  }
  const r = rig([...sim.batches.filter((b) => b.rx < sim.arriveT), ...extra]);
  let done = from - 30;
  let lastSeen: EngineFeed | null = null;
  for (let now = Math.round(sim.timeAtMile(from - 20)); now < t; now += 20 * SEC) {
    const f = pub(r, now);
    const where = `+${((now - sim.arriveT) / MIN).toFixed(1)} min`;
    assert.equal(f.route?.id, plan.planRoute, `still the plan route at ${where}`);
    assert.equal(f.route?.totalMi, central.miles);
    const mi = f.mi?.done ?? NaN;
    assert.ok(mi >= done && mi <= done + 15, `${where}: miles went from ${done} to ${mi}`);
    done = mi;
    assert.ok(f.pos);
    const offCentral = project(centralIx, f.pos.lat, f.pos.lon, null).offMi;
    if (project(southernIx, f.pos.lat, f.pos.lon, null).offMi < 0.1 && offCentral > 2 * ENGINE_TUNING.SWITCH_OFF_MI) {
      // Exactly on Southern's line and far from its own, for long enough to have switched: "off
      // route" is what the page says of it (after the two minutes that takes).
      polls++;
      if (polls > 9) assert.equal(f.route?.offRoute, true, `off route at ${where}`);
    }
    lastSeen = f;
  }
  assert.ok(polls > 15, `the drive was on Southern's line alone for ${polls} polls`);
  assert.equal(lastSeen?.route?.offRoute, false, "back on its own line before the hotel");
  const end = pub(r, Math.round(t) + MIN);
  assert.equal(end.state, "finished");
  assert.deepEqual([end.route?.id, end.mi?.done, end.mi?.left], [plan.planRoute, central.miles, 0]);
  assert.equal(legsOf(end)[legsOf(end).length - 1].toMi, central.miles, "and so does the last leg");
  assert.equal(r.engine.diag().error, null);
});

/**
 * A run that leaves the plan route for Southern's line where a car last really can (Needles to
 * Blythe, some 90% of the way), the desert road between the two taken as a straight line.
 * `quietToMi`: both phones are off from the turn until that mile of Southern.
 */
function viaBlythe(quietToMi = 0): { sim: SimDrive; batches: StoredBatch[]; t: number } {
  const sim = drive({ toMile: 2535, stops: [] });
  const from = pointAtMile(centralIx, 2535);
  const ways: [number, number][] = [[from.lat, from.lon], ...sliceByMiles(southernIx, 2800, southern.miles).map(([lon, lat]): [number, number] => [lat, lon])];
  const heard = pointAtMile(southernIx, quietToMi);
  const batches = sim.batches.filter((b) => b.rx < sim.arriveT);
  const last = batches[batches.length - 1];
  let t = sim.arriveT;
  let quiet = quietToMi > 0;
  for (let i = 1; i < ways.length; i++) {
    const [a, b] = [ways[i - 1], ways[i]];
    const mi = haversineMiles(a[0], a[1], b[0], b[1]);
    const n = Math.max(1, Math.ceil(mi / 0.4));
    for (let k = 1; k <= n; k++) {
      t += (mi / n / 75) * HOUR;
      const when = Math.round(t);
      const [lat, lon] = [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n];
      if (quiet && haversineMiles(lat, lon, heard.lat, heard.lon) < 1) quiet = false;
      if (!quiet) batches.push({ ...last, rx: when + 500, sentAt: when, ev: [], pts: [[when, lat, lon, 33.5, 8, 240, 0]] });
    }
  }
  return { sim, batches, t: Math.round(t) };
}

test("a true change of routes late in the drive (Needles to Blythe) still switches", () => {
  const way = viaBlythe();
  const r = rig(way.batches);
  const before = pub(r, way.sim.arriveT);
  assert.equal(before.route?.id, plan.planRoute);
  assert.ok((before.mi?.done ?? 0) > 0.89 * central.miles, "late in the drive");
  // 83 miles across, then on Southern's line for good: a few minutes there is plenty.
  const f = pub(r, way.sim.arriveT + 80 * MIN);
  assert.deepEqual([f.route?.id, f.route?.totalMi, f.route?.offRoute], ["southern", southern.miles, false]);
  const end = pub(r, way.t + MIN);
  assert.deepEqual([end.state, end.route?.id, end.mi?.done], ["finished", "southern", southern.miles]);
});

test("a change of routes nobody heard, first seen near Los Angeles, still switches", () => {
  // Palm Springs: near enough along the plan route's line to count as 95% of it, and far from it.
  const way = viaBlythe(2905);
  const r = rig(way.batches);
  const end = pub(r, way.t + MIN);
  assert.deepEqual([end.state, end.route?.id, end.mi?.done], ["finished", "southern", southern.miles]);
});

/**
 * Every stretch of another route's line that leaves `onto`'s line and comes back to it
 * within 100 road miles (as livePlan.test.ts finds them): where it leaves and rejoins, in
 * `onto`'s own miles, and the furthest it strays from `onto`'s line.
 */
function waysRoundOf(other: PlanRoute, onto: ReturnType<typeof buildRouteIndex>): { fromMi: number; toMi: number; widthMi: number }[] {
  const ox = buildRouteIndex(other);
  const found: { fromMi: number; toMi: number; widthMi: number; lengthMi: number }[] = [];
  let last = { own: 0, mile: 0 };
  let strayed = 0;
  for (let own = 0; ; own = Math.min(own + 0.25, other.miles)) {
    const at = pointAtMile(ox, own);
    const p = project(onto, at.lat, at.lon, null);
    if (p.offMi > 1) {
      strayed = Math.max(strayed, p.offMi);
    } else {
      if (strayed > 0) found.push({ fromMi: last.mile, toMi: p.mile, widthMi: strayed, lengthMi: own - last.own });
      strayed = 0;
      last = { own, mile: p.mile };
    }
    if (own >= other.miles) break;
  }
  return found.filter((w) => w.lengthMi <= 100 && w.toMi > w.fromMi + 1);
}

test("the through road at each plan route's widest way round is never 'off route', even with no other route there to fit", () => {
  // The saved lines run through city centres and the road a car drives may go round them,
  // miles from the line: with the flag at OFF_ROUTE_MI the page would say "off route" for
  // minutes at a time to a car driving the plan. The plan has such roads in it: where another
  // route's line leaves a route's and comes back. A car driving one route on the other's
  // line there is miles from its own; here that other route is left out of the engine's
  // plan, so nothing fits the car either. It is on a road that no plan route's line follows,
  // such as a bypass round a city, further from the plan route's line than any way round in
  // the plan.
  let widestOverall = 0;
  for (const driven of plan.routes) {
    const ix = buildRouteIndex(driven);
    const ways = plan.routes.filter((x) => x.id !== driven.id).flatMap((x) => waysRoundOf(x, ix).map((w) => ({ ...w, via: x })));
    if (ways.length === 0) continue;
    const way = ways.reduce((a, b) => (b.widthMi > a.widthMi ? b : a));
    widestOverall = Math.max(widestOverall, way.widthMi);
    assert.ok(way.widthMi < ENGINE_TUNING.OFF_FLAG_MI, `${driven.id}: ${way.via.id}'s way round strays ${way.widthMi} miles`);
    // The engine's plan: the driven route as the plan route, without the route whose road it is.
    const engPlan: TrackPlan = { ...plan, planRoute: driven.id, routes: [driven, ...plan.routes.filter((x) => x.id !== driven.id && x.id !== way.via.id)] };
    const fromMile = Math.max(0, way.fromMi - 15);
    const sim = drive({ route: driven.id, fromMile, toMile: Math.min(driven.miles, way.toMi + 15), stops: [], via: [{ route: way.via.id, fromMile: way.fromMi, toMile: way.toMi }] });
    const engine = createLiveEngine(engPlan);
    engine.onConfig(config([PRIMARY], { start: sim.departT }));
    const r: Rig = { engine, player: createPlayer(engine, sim.batches) };
    let furthest = 0;
    let lastMiles = 0;
    for (let now = sim.departT + MIN; now <= sim.arriveT + MIN; now += 10 * SEC) {
      const f = pub(r, now);
      const at = `${driven.id} by ${way.via.id}'s road, at ${driven.id} mile ${sim.mileAt(now).toFixed(1)}`;
      assert.equal(f.route?.id, driven.id, at);
      assert.equal(f.route?.offRoute, false, `${at}: not "off route"`);
      assert.ok(f.mi && f.mi.done >= lastMiles, `${at}: miles never go back`);
      lastMiles = f.mi.done;
      if (f.pos) furthest = Math.max(furthest, project(ix, f.pos.lat, f.pos.lon, null).offMi);
    }
    within(furthest, way.widthMi, 0.5, `${driven.id}: how far from its own line the car got`);
  }
  // At least one of them is wider than OFF_ROUTE_MI, 3 miles (in this plan, 4.8 to 5.4).
  assert.ok(widestOverall > ENGINE_TUNING.OFF_ROUTE_MI, `the widest way round in the plan is ${widestOverall} miles`);
});

test("three phones: each gives way to a more trusted one, without a refold per upload", () => {
  const third = "sim-third-device-00003";
  const base = drive({ toMile: 70, stops: [] });
  const g = Math.round(base.timeAtMile(30) / 5000) * 5000;
  const a = drive({ toMile: 70, stops: [], outages: [{ fromT: g + 1, toT: g + 4 * MIN }] });
  const b = drive({ toMile: 70, stops: [], dev: SPARE, driver: "Bob", pressT: T0 + 15 * SEC, offsetM: { north: 30, east: 0 }, outages: [{ fromT: g + 90 * SEC + 1, toT: g + 150 * SEC }] });
  const c = drive({ toMile: 70, stops: [], dev: third, driver: "Cal", pressT: T0 + 25 * SEC, offsetM: { north: 60, east: 0 } });
  const r = rig(mergeBatches(a.batches, b.batches, c.batches), [PRIMARY, SPARE, third]);
  // Whose fix the position is (the phones sit 30 m apart). Who is driving is the primary's word throughout.
  const who = (now: number): string => {
    const f = pub(r, now);
    assert.equal(f.driver?.name, "Joe", `the driver at +${((now - T0) / MIN).toFixed(1)} min`);
    return positionFrom(f, a) ? "first" : positionFrom(f, b) ? "second" : positionFrom(f, c) ? "third" : "nobody";
  };
  for (let now = T0 + 10 * SEC; now < g; now += 10 * SEC) assert.equal(who(now), "first");
  assert.equal(who(g + 40 * SEC), "first", "the primary's last fix holds for 45 s");
  assert.equal(who(g + 75 * SEC), "second", "then the second phone");
  assert.equal(who(g + 120 * SEC), "second", "whose last fix holds for 45 s in turn");
  assert.equal(who(g + 148 * SEC), "third", "then the third");
  assert.equal(who(g + 175 * SEC), "second", "the second is back");
  assert.equal(who(g + 4 * MIN + 30 * SEC), "first", "and the primary");
  for (let now = g + 5 * MIN; now < base.arriveT; now += 10 * SEC) assert.equal(who(now), "first");
  const folds = r.engine.diag().folds;
  assert.ok(folds <= 8, `${folds} folds for three phones over ${Math.round((base.arriveT - T0) / MIN)} minutes`);

  // The same data folded once gives the same answer.
  const once = rig(mergeBatches(a.batches, b.batches, c.batches), [PRIMARY, SPARE, third]);
  const end = Math.round(base.arriveT) + 10 * SEC;
  once.player.to(end);
  assert.deepEqual(sansEpoch(pub(r, end)), sansEpoch(once.engine.feed(end, { preview: false })));
  assert.deepEqual(allPath(r.engine, end).pts, allPath(once.engine, end).pts);
});

test("the preview starts over at each Start press, and at the first fix after a reset", () => {
  const tA = T0 - 60 * HOUR;
  const tB = tA + 10 * HOUR;
  const tC = tB + 10 * HOUR;
  const a = drive({ departT: tA, fromMile: 1000, toMile: 1012, stops: [] });
  const b = drive({ departT: tB, fromMile: 500, toMile: 512, stops: [] });
  // A third outing with no Start press on record, after a Reset on the phone.
  const c = drive({ departT: tC, fromMile: 100, toMile: 112, stops: [], pressT: null });
  const reset = eventBatch(PRIMARY, tC - HOUR + 300, [{ t: tC - HOUR, type: "reset" }]);
  const r = rig(mergeBatches(a.batches, b.batches, [reset], c.batches));

  const first = preview(r, tA + 5 * MIN);
  assert.equal(first.start, tA);
  assert.ok(first.mi && first.mi.done > 1000 && first.mi.done < 1012);
  const epochA = first.path.epoch;

  const second = preview(r, tB + 5 * MIN);
  assert.equal(second.start, tB, "the newest run only");
  assert.ok(second.mi && second.mi.done > 500 && second.mi.done < 512);
  assert.notEqual(second.path.epoch, epochA, "a new run is a new path");
  assert.ok(second.path.n < 20);
  const pts = r.engine.path(0, tB + 5 * MIN, { preview: true }).pts;
  assert.ok(pts.every((p) => project(centralIx, p[1], p[0], null).mile < 600), "nothing of the earlier outing is drawn");

  // After the reset the old run is still what there is to show, until a fix arrives.
  const between = preview(r, tC - 30 * MIN);
  assert.equal(between.start, tB);
  const third = preview(r, tC + 5 * MIN);
  assert.equal(third.start, tC, "no press on record: the run begins at its first fix");
  assert.ok(third.mi && third.mi.done > 100 && third.mi.done < 112);
  // None of this was ever public (days before the window).
  assert.equal(pub(r, tC + 5 * MIN).pos, null);
});

test("garage details: a press with no fix after it stands on the last fix before it; a vague fix cannot latch the start", () => {
  const garage = plan.start;
  const fix = (t: number, lat: number, lon: number, acc: number): StoredBatch => ({
    rx: t + 400,
    dev: PRIMARY,
    sentAt: t,
    share: true,
    run: { id: t, active: true },
    driver: { name: "Joe", since: t },
    ev: [],
    pts: [[t, lat, lon, 0, acc, null, 0]],
  });
  const north = (km: number): number => garage.lat + km / 111.32;

  // 1. A run in the garage (one fix there), Stop, then Start with no GPS at all until the car
  //    is two kilometres away, more than three minutes later.
  const te1 = T0 - 10 * MIN;
  const te2 = T0 - 4 * MIN;
  const out = drive({ toMile: 20, stops: [], pressT: null, gpsFromMile: 1.3 });
  const firstFixT = out.fixes[0][0];
  assert.ok(firstFixT - te2 > ENGINE_TUNING.START_PLACE_MS);
  const r = rig(
    mergeBatches(
      [eventBatch(PRIMARY, te1 + 300, [{ t: te1, type: "start" }]), fix(te1 + SEC, garage.lat, garage.lon, 10)],
      [eventBatch(PRIMARY, T0 - 5 * MIN + 300, [{ t: T0 - 5 * MIN, type: "stop" }]), eventBatch(PRIMARY, te2 + 300, [{ t: te2, type: "start" }])],
      out.batches
    )
  );
  assert.equal(pub(r, te1 + MIN).start, te1);
  assert.equal(pub(r, T0 - 4.5 * MIN).start, null, "stopped: no run");
  // The last fix before the new press was in the garage, so the run begins on it at once
  // (it does not wait three minutes for a fix that a parked phone will not send).
  const begun = pub(r, te2 + 10 * SEC);
  assert.equal(begun.start, te2, "the new press is the start straight away");
  assert.equal(begun.state, "live");
  assert.deepEqual(begun.pos, atGarage(te2));
  const placed = pub(r, te2 + 3 * MIN + SEC);
  assert.equal(placed.start, te2, "three minutes with no fix: it stays placed by the last fix before it, in the garage");
  assert.deepEqual(placed.pos, atGarage(te2), "no usable fix of its own yet: shown at the garage");
  assert.equal(placed.state, "stopped", "standing there, not lost");
  assert.equal(r.engine.diag().startKind, "provisional");
  const rolling = pub(r, firstFixT + 20 * SEC);
  assert.equal(rolling.start, te2);
  assert.equal(rolling.state, "live");
  assert.ok(rolling.pos);
  assert.equal(r.engine.diag().startKind, "latched");
  assert.equal(r.engine.diag().startEstimated, false);

  // 2. Parked with a provisional start. A coarse fix that might or might not be outside the
  //    zone is ignored; one that is outside whatever its error latches the start.
  const press = T0 - 20 * MIN;
  const parked = [eventBatch(PRIMARY, press + 300, [{ t: press, type: "start" }]), fix(press + SEC, garage.lat, garage.lon, 10)];
  const vague = fix(press + 5 * MIN, north(1.8), garage.lon, 800);
  const clear = fix(press + 6 * MIN, north(4), garage.lon, 500);
  const repress = [eventBatch(PRIMARY, press + 7 * MIN + 300, [{ t: press + 7 * MIN, type: "stop" }]), eventBatch(PRIMARY, press + 8 * MIN + 300, [{ t: press + 8 * MIN, type: "start" }]), fix(press + 8 * MIN + SEC, garage.lat, garage.lon, 10)];

  const a = rig(mergeBatches(parked, [vague], repress));
  assert.equal(pub(a, press + 5.5 * MIN).start, press);
  assert.equal(a.engine.diag().startKind, "provisional", "1.8 km away give or take 800 m is not 'left the garage'");
  assert.equal(pub(a, press + 9 * MIN).start, press + 8 * MIN, "so a later press in the garage still moves the start");

  const b = rig(mergeBatches(parked, [clear], repress));
  assert.equal(pub(b, press + 6.5 * MIN).start, press);
  assert.equal(b.engine.diag().startKind, "latched", "4 km away give or take 500 m is");
  const kept = pub(b, press + 9 * MIN);
  assert.equal(kept.start, press, "latched: the later presses change nothing");
  assert.ok(kept.pos && kmFrom(kept.pos, garage) < 0.1, "and a coarse fix never became the position");
});

test("pure pieces: interquartile mean, the published finish, place labels", () => {
  const { interquartileMean, publishEta, nearLabel } = ENGINE_INTERNALS;
  assert.equal(interquartileMean([]), 1);
  assert.equal(interquartileMean([5]), 5);
  assert.equal(interquartileMean([4, 1, 3, 2]), 2.5);
  assert.equal(interquartileMean([1, 2, 3, 4, 5]), 3);
  assert.equal(interquartileMean([6, 5, 4, 3, 2, 1]), 3.5);
  // Outliers at either end do not move it.
  assert.equal(interquartileMean([0.88, 1, 1, 1, 1, 1, 1, 1.15]), 1);

  // The published finish: whole minutes from the plan's own finish (here not a whole minute
  // on the clock, as the plan's is not: 2:00 AM plus 35:34:41), counted from the raw lead in
  // whole seconds, a half minute away from zero, the way the page says "N min ahead/behind".
  const planFinish = 1_800_000_000_000 + 41 * SEC;
  assert.equal(publishEta(planFinish, planFinish), planFinish, "on plan to the second: the plan's own finish");
  assert.equal(publishEta(planFinish, planFinish - 29 * SEC), planFinish, "29 s ahead is still the plan's minute");
  assert.equal(publishEta(planFinish, planFinish - 30 * SEC), planFinish - MIN, "30 s ahead is a minute");
  assert.equal(publishEta(planFinish, planFinish + 29 * SEC), planFinish);
  assert.equal(publishEta(planFinish, planFinish + 30 * SEC), planFinish + MIN, "and so is 30 s behind: away from zero");
  assert.equal(publishEta(planFinish, planFinish - 29_600), planFinish - MIN, "29.6 s is 30 whole seconds, as aheadS counts it");
  assert.equal(publishEta(planFinish, planFinish - 22 * MIN - 10 * SEC), planFinish - 22 * MIN);
  assert.equal(publishEta(planFinish, planFinish + 7 * MIN + 31 * SEC), planFinish + 8 * MIN);
  /** The page's clock-minute rounding (track.js toMinute) and its "N min ahead/behind" (minsRounded). */
  const toMinute = (ms: number): number => Math.round(ms / MIN) * MIN;
  for (let leadMs = -40 * MIN; leadMs <= 40 * MIN; leadMs += 997) {
    const eta = publishEta(planFinish, planFinish - leadMs);
    const k = (planFinish - eta) / MIN;
    assert.ok(Number.isInteger(k), `lead ${leadMs} ms: ${k} minutes`);
    assert.equal(k, pageMinutes(Math.round(leadMs / 1000)), `lead ${leadMs} ms`);
    // The two times the page shows, each rounded to the clock minute, are exactly k minutes apart.
    assert.equal((toMinute(planFinish) - toMinute(eta)) / MIN, k, `lead ${leadMs} ms, on the page`);
  }

  const [first, second] = plan.places;
  assert.equal(nearLabel(plan, first.mi + 1), `near ${first.name}`);
  assert.equal(nearLabel(plan, second.mi - 2.9), `near ${second.name}`);
  assert.equal(nearLabel(plan, second.mi - 10), `10 mi to ${second.name}`);
  assert.equal(nearLabel(plan, first.mi + 40), `40 mi past ${first.name}`);
  assert.equal(nearLabel({ ...plan, places: [] }, 100), null);
});

test("diag(now) keeps the silence clock running when nobody is polling the feed", () => {
  const sim = drive({ toMile: 30, stops: [], end: { tailS: 0 } });
  const r = rig(sim.batches);
  const at = Math.round(sim.timeAtMile(20));
  pub(r, at);
  const heard = sim.batches.filter((b) => b.rx <= at).pop()!.rx;
  assert.equal(r.engine.diag().liveSilentS, Math.round((at - heard) / 1000));
  // The phone goes quiet and no page is open. Without a clock, diag() cannot know time passed.
  assert.equal(r.engine.diag().liveSilentS, Math.round((at - heard) / 1000));
  const d = r.engine.diag(at + 7 * MIN);
  assert.equal(d.liveSilentS, Math.round((at + 7 * MIN - heard) / 1000));
  assert.ok((d.liveSilentS as number) >= 300, "long enough for the health check to alarm");
  assert.equal(d.start, T0);
  // Before the start, or once finished, there is nothing to be silent about.
  assert.equal(rig(sim.batches).engine.diag(T0 - HOUR).liveSilentS, null);
});

test("diag(now, { run: false }) neither folds nor reads the preview (the health check's call); diag(now) is as before", (t) => {
  // A whole 36-hour log, replayed at boot, then the first health check.
  const sim = drive({ fixEveryS: 4.25 });
  const now = Math.round(sim.arriveT - 5 * MIN);
  const boot = (): NumbersEngine => {
    const engine = createLiveEngine(plan);
    for (const b of sim.batches) engine.onBatch(b, { replay: true });
    engine.onConfig(config([PRIMARY]));
    return engine;
  };
  // Every full fold times itself with two calls of performance.now() (and nothing else in
  // the engine calls it), so the calls made during one diag() count its folds.
  const clock = t.mock.method(performance, "now");
  const folds = (call: () => void): number => {
    const before = clock.mock.callCount();
    call();
    return (clock.mock.callCount() - before) / 2;
  };
  const ms = (call: () => void): number => {
    const t0 = process.hrtime.bigint();
    call();
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  const health = boot();
  const full = boot();
  let h!: LiveEngineDiag;
  let d!: LiveEngineDiag;
  let healthMs = 0;
  let fullMs = 0;
  assert.equal(folds(() => (healthMs = ms(() => (h = health.diag(now, { run: false }))))), 1, "the public view only");
  assert.equal(folds(() => (fullMs = ms(() => (d = full.diag(now))))), 2, "the public view and the preview");
  assert.ok(!("run" in h), "no run in the answer");
  assert.deepEqual(d.run, { start: T0, finish: null, startKind: "latched" });
  const { run: _run, foldMs: _a, ...rest } = d;
  void _run;
  void _a;
  const { foldMs: _b, ...restH } = h;
  void _b;
  assert.deepEqual(restH, rest, "everything else is the same answer");
  // Later checks: nothing is folded again, and still nothing of the preview.
  assert.equal(folds(() => health.diag(now + 10 * SEC, { run: false })), 0);
  assert.equal(folds(() => full.diag(now + 10 * SEC)), 0);
  assert.ok(!("run" in health.diag(now + 20 * SEC, { run: false })));
  // Asked later without the option, it is diag() as it always was: the preview is folded then.
  assert.equal(folds(() => assert.deepEqual(health.diag(now + 30 * SEC).run, d.run)), 1);
  // The same through the engine-less fallback (no plan): run left out too.
  assert.ok(!("run" in createLiveEngine(null).diag(now, { run: false })));
  assert.equal(createLiveEngine(null).diag(now).run, null);
  t.diagnostic(`first health check after a boot with a 36-hour log (${sim.fixes.length} fixes): diag(now, { run: false }) ${healthMs.toFixed(0)} ms; diag(now) ${fullMs.toFixed(0)} ms`);
});

// ───────────────────────── 17. who drove which stretch ─────────────────────────

/** Legs at a glance: "Joe 0-471.2". */
function legText(f: Feed): string[] {
  return legsOf(f).map((l) => `${l.name} ${l.fromMi}-${l.toMi}`);
}

test("17a. one driver: one stretch, from mile 0 at the start to the car", () => {
  const sim = onPlan();
  const r = rig(sim.batches);
  const stop = sim.stops[0];
  for (const now of [T0 + 30 * SEC, sim.timeAtMile(100), stop.t0 + 5 * MIN, sim.timeAtMile(1500), sim.arriveT - MIN]) {
    const f = pub(r, now);
    assert.ok(f.mi);
    assert.deepEqual(legsOf(f), [{ name: "Joe", fromMi: 0, toMi: f.mi.done, since: T0 }], `at +${((now - T0) / HOUR).toFixed(2)} h`);
    assert.deepEqual(f.driver, { name: "Joe", since: T0 });
    assertExtrasSound(f, now, "one driver");
  }
  // Finished: the one stretch is the whole route.
  const done = pub(r, sim.arriveT + MIN);
  assert.equal(done.state, "finished");
  assert.deepEqual(legsOf(done), [{ name: "Joe", fromMi: 0, toMi: central.miles, since: T0 }]);

  // Nobody named on any phone: the stretch is the unknown driver's, and the feed names no driver.
  const anon = drive({ toMile: 30, stops: [], driver: null });
  const g = pub(rig(anon.batches), anon.timeAtMile(20));
  assert.ok(g.mi);
  assert.deepEqual(legsOf(g), [{ name: "Driver", fromMi: 0, toMi: g.mi.done, since: T0 }]);
  assert.equal(g.driver, null);
});

test("17b. three drivers changing at the planned stops: each stretch begins where the car stood when the name was tapped", () => {
  const sim = drive({
    toMile: STOP2.mi + 60,
    changes: [
      { mi: STOP1.mi, afterS: 90, name: "Ann" },
      { mi: STOP2.mi, afterS: 90, name: "Bob" },
    ],
  });
  assert.equal(sim.stops.length, 2, "both planned stops are taken");
  const [toAnn, toBob] = sim.changes;
  assert.ok(toAnn.t > sim.stops[0].t0 && toAnn.t < sim.stops[0].t1 && toBob.t > sim.stops[1].t0 && toBob.t < sim.stops[1].t1, "each name is tapped during its stop");
  const r = rig(sim.batches);

  const driving = pub(r, sim.stops[0].t0 - MIN);
  assert.deepEqual(legText(driving), [`Joe 0-${driving.mi?.done}`]);
  // Pulled up, the name not yet tapped: still the one stretch.
  const pulledUp = pub(r, toAnn.t - 10 * SEC);
  assert.deepEqual(legText(pulledUp), [`Joe 0-${pulledUp.mi?.done}`]);
  assert.deepEqual(pulledUp.driver, { name: "Joe", since: T0 });

  // Tapped: the new stretch begins here and now, with no miles in it yet.
  const tapped = pub(r, toAnn.t + 5 * SEC);
  const x1 = tapped.mi?.done as number;
  within(x1, STOP1.mi, 0.2, "the car is standing at the first planned stop");
  assert.deepEqual(legsOf(tapped), [
    { name: "Joe", fromMi: 0, toMi: x1, since: T0 },
    { name: "Ann", fromMi: x1, toMi: x1, since: toAnn.t },
  ]);
  assert.deepEqual(tapped.driver, { name: "Ann", since: toAnn.t });

  // On the road again: the boundary stays where it was, the second stretch grows.
  const second = pub(r, sim.timeAtMile(STOP1.mi + 200));
  assert.deepEqual(legsOf(second), [
    { name: "Joe", fromMi: 0, toMi: x1, since: T0 },
    { name: "Ann", fromMi: x1, toMi: second.mi?.done, since: toAnn.t },
  ]);
  within(second.mi?.done ?? 0, STOP1.mi + 200, 0.5, "200 miles on");

  const third = pub(r, sim.arriveT - MIN);
  const [a, b, c] = legsOf(third);
  assert.equal(legsOf(third).length, 3);
  within(b.toMi, STOP2.mi, 0.2, "the second change is at the second planned stop");
  assert.deepEqual([a, b, c], [
    { name: "Joe", fromMi: 0, toMi: x1, since: T0 },
    { name: "Ann", fromMi: x1, toMi: b.toMi, since: toAnn.t },
    { name: "Bob", fromMi: b.toMi, toMi: third.mi?.done, since: toBob.t },
  ]);
  assert.deepEqual(third.driver, { name: "Bob", since: toBob.t });
  const walk = rig(sim.batches);
  for (let now = T0 + MIN; now < sim.arriveT; now += 7 * MIN) assertExtrasSound(pub(walk, now), now, `+${((now - T0) / HOUR).toFixed(2)} h`);

  // The "driver" event alone carries a change (the message's own driver field lost on the
  // way), and so does the message's driver field alone (the event lost).
  const eventsOnly = rig(sim.batches.map((x) => ({ ...x, driver: x.driver && x.driver.name === "Joe" ? x.driver : null })));
  assert.deepEqual(legsOf(pub(eventsOnly, sim.arriveT - MIN)), [a, b, c]);
  const fieldOnly = rig(sim.batches.map((x) => ({ ...x, ev: x.ev.filter((e) => e.type !== "driver") })));
  assert.deepEqual(legsOf(pub(fieldOnly, sim.arriveT - MIN)), [a, b, c]);
});

test("17c. a change corrected within half a mile leaves no stretch behind; one that stands for longer does", () => {
  // On the move: the wrong name for twelve seconds (a quarter of a mile), then the right one again.
  const base = drive({ toMile: 140, stops: [] });
  const tapT = Math.round(base.timeAtMile(100));
  const moving = drive({ toMile: 140, stops: [], changes: [{ t: tapT, name: "Ann" }, { t: tapT + 12 * SEC, name: "Joe" }] });
  assert.ok(base.mileAt(tapT + 12 * SEC) - 100 < 0.35, "under half a mile, however the tenths fall");
  const r = rig(moving.batches);
  const wrong = pub(r, tapT + 6 * SEC);
  assert.deepEqual(wrong.driver, { name: "Ann", since: tapT }, "while it stands, the tapped name is the driver");
  assert.deepEqual(legsOf(wrong).map((l) => l.name), ["Joe", "Ann"]);
  within(legsOf(wrong)[1].fromMi, 100, 0.2, "from where the car was");
  const put = pub(r, tapT + 20 * SEC);
  assert.deepEqual(legsOf(put), [{ name: "Joe", fromMi: 0, toMi: put.mi?.done, since: T0 }], "corrected: one stretch again, since the start");
  assert.deepEqual(put.driver, { name: "Joe", since: T0 }, "and the driver is Joe since the start, not since the correction");
  assert.deepEqual(legsOf(pub(r, moving.arriveT - MIN)).length, 1);

  // At a stop: the wrong name, then the right one ten seconds later, the car not having moved.
  const stopAt = 60;
  const atStop = drive({
    toMile: 100,
    stops: [{ mi: stopAt, durS: 420 }],
    changes: [{ mi: stopAt, afterS: 60, name: "Bob" }, { mi: stopAt, afterS: 70, name: "Ann" }],
  });
  const [bob, ann] = atStop.changes;
  const s = rig(atStop.batches);
  assert.deepEqual(legsOf(pub(s, bob.t + 5 * SEC)).map((l) => l.name), ["Joe", "Bob"]);
  const after = pub(s, ann.t + 5 * SEC);
  const x = after.mi?.done as number;
  within(x, stopAt, 0.2, "standing at the stop");
  assert.deepEqual(legsOf(after), [
    { name: "Joe", fromMi: 0, toMi: x, since: T0 },
    // The stretch began when the wheel changed hands, at the first tap.
    { name: "Ann", fromMi: x, toMi: x, since: bob.t },
  ]);
  assert.deepEqual(after.driver, { name: "Ann", since: bob.t });
  const later = pub(s, atStop.arriveT - MIN);
  assert.deepEqual(legText(later), [`Joe 0-${x}`, `Ann ${x}-${later.mi?.done}`], "Bob never drove a mile and has no stretch");

  // On the move again, the wrong name put right with a third one: that stretch begins where
  // and when the wrong one did, a quarter of a mile before the second tap.
  const third = drive({ toMile: 140, stops: [], changes: [{ t: tapT, name: "Ann" }, { t: tapT + 12 * SEC, name: "Bob" }] });
  const t3 = rig(third.batches);
  const begun = legsOf(pub(t3, tapT + 6 * SEC))[1];
  assert.equal(begun.name, "Ann");
  const righted = pub(t3, tapT + 40 * SEC);
  assert.ok((righted.mi?.done ?? 0) - begun.fromMi > 0.45, "the car has moved on since the first tap");
  assert.deepEqual(legsOf(righted), [
    { name: "Joe", fromMi: 0, toMi: begun.fromMi, since: T0 },
    { name: "Bob", fromMi: begun.fromMi, toMi: righted.mi?.done, since: tapT },
  ]);

  // Not corrected for a mile: that is a stint, short as it is.
  const real = drive({ toMile: 140, stops: [], changes: [{ mi: 100, name: "Ann" }, { mi: 101, name: "Joe" }] });
  const kept = pub(rig(real.batches), real.arriveT - MIN);
  assert.deepEqual(legsOf(kept).map((l) => l.name), ["Joe", "Ann", "Joe"]);
  within(legsOf(kept)[1].toMi - legsOf(kept)[1].fromMi, 1, 0.31, "a mile long");
  assert.deepEqual(kept.driver, { name: "Joe", since: real.changes[1].t });
  assertExtrasSound(kept, real.arriveT - MIN, "a one-mile stint");
});

test("17d. a change while stopped: the new stretch begins at the stop, whatever the parked phone reports", () => {
  // Seven minutes at mile 50, GPS wandering under the canopy; the name is tapped two and a half minutes in.
  const sim = drive({ toMile: 90, stops: [{ mi: 50, durS: 420 }], jitter: { everyS: 40, meters: 20 }, changes: [{ mi: 50, afterS: 150, name: "Ann" }] });
  const stop = sim.stops[0];
  const tap = sim.changes[0].t;
  assert.ok(sim.fixes.filter((p) => p[0] > stop.t0 && p[0] < stop.t1).length >= 8, "the parked phone keeps sending fixes");
  const r = rig(sim.batches);
  const before = pub(r, tap - 5 * SEC);
  assert.equal(before.state, "stopped");
  const x = before.mi?.done as number;
  within(x, 50, 0.2, "standing at mile 50");
  assert.deepEqual(legText(before), [`Joe 0-${x}`]);
  for (let now = tap + 5 * SEC; now < stop.t1; now += 20 * SEC) {
    const f = pub(r, now);
    assert.equal(f.state, "stopped");
    assert.deepEqual(legsOf(f), [
      { name: "Joe", fromMi: 0, toMi: x, since: T0 },
      { name: "Ann", fromMi: x, toMi: x, since: tap },
    ]);
    assert.deepEqual(f.driver, { name: "Ann", since: tap });
    // A change of driver is not a change of state: the stop is still timed from pulling up.
    assert.equal(f.stateSince, before.stateSince);
  }
  const away = pub(r, sim.arriveT - MIN);
  assert.deepEqual(legText(away), [`Joe 0-${x}`, `Ann ${x}-${away.mi?.done}`]);
});

test("17e. more than 24 changes: the oldest stretches become one, under the first driver's name", () => {
  // A new name every five miles, thirty times over.
  const others = ["Ann", "Bob", "Cal"];
  const changes = Array.from({ length: 30 }, (_, i) => ({ mi: 10 + 5 * i, name: others[i % 3] }));
  const sim = drive({ toMile: 175, stops: [], changes });
  const r = rig(sim.batches);
  // Up to 23 changes every stretch is there.
  const at23 = pub(r, sim.changes[22].t + 30 * SEC);
  assert.equal(legsOf(at23).length, 24);
  assert.deepEqual(legsOf(at23).map((l) => l.name), ["Joe", ...Array.from({ length: 23 }, (_, i) => others[i % 3])]);
  within(legsOf(at23)[1].fromMi, 10, 0.2, "the first change at mile 10");
  // One more, and the two oldest are one: Joe's, now reaching to mile 15.
  const at24 = pub(r, sim.changes[23].t + 30 * SEC);
  assert.equal(legsOf(at24).length, 24);
  assert.equal(legsOf(at24)[0].name, "Joe");
  assert.equal(legsOf(at24)[0].toMi, legsOf(at23)[2].fromMi, "the first stretch has swallowed the second");
  assert.deepEqual(legsOf(at24).slice(1, 22), legsOf(at23).slice(2, 23), "the rest are as they were");
  assert.deepEqual(legsOf(at24).slice(22).map((l) => l.name), [others[22 % 3], others[23 % 3]], "with the newest added");
  const end = pub(r, sim.arriveT - MIN);
  const legs = legsOf(end);
  assert.equal(legs.length, 24, "never more than 24");
  assert.deepEqual([legs[0].name, legs[0].fromMi, legs[0].since], ["Joe", 0, T0], "the oldest block keeps the first driver's name and start");
  within(legs[0].toMi, 10 + 5 * 7, 0.2, "it holds the first eight stretches");
  assert.deepEqual(legs.slice(1).map((l) => l.name), Array.from({ length: 23 }, (_, i) => others[(i + 7) % 3]), "the newest 23 are untouched");
  assert.deepEqual(end.driver, { name: others[29 % 3], since: sim.changes[29].t });
  assertExtrasSound(end, sim.arriveT - MIN, "30 changes");

  // When the block's new neighbour has the first driver's name, the two are one stretch.
  const sim2 = drive({ toMile: 175, stops: [], changes: Array.from({ length: 30 }, (_, i) => ({ mi: 10 + 5 * i, name: i % 2 === 0 ? "Ann" : "Joe" })) });
  const end2 = pub(rig(sim2.batches), sim2.arriveT - MIN);
  const legs2 = legsOf(end2);
  assert.equal(legs2.length, 23);
  assert.deepEqual(legs2.map((l) => l.name), Array.from({ length: 23 }, (_, i) => (i % 2 === 0 ? "Joe" : "Ann")));
  within(legs2[0].toMi, 10 + 5 * 8, 0.2, "Joe's block runs on through his own next stretch");
  assertExtrasSound(end2, sim2.arriveT - MIN, "30 changes, two names");
});

test("17f. a forced driver name goes on the last stretch, so the route bar and the driver agree", () => {
  const sim = drive({ toMile: STOP1.mi + 120, changes: [{ mi: STOP1.mi, afterS: 90, name: "Ann" }, { mi: STOP1.mi + 60, name: "Bob" }] });
  const now = Math.round(sim.arriveT - MIN);
  const plain = pub(rig(sim.batches), now);
  const [joe, ann, bob] = legsOf(plain);
  assert.deepEqual([joe.name, ann.name, bob.name], ["Joe", "Ann", "Bob"]);

  const forced = pub(rig(sim.batches, [PRIMARY], { driver: "Alex" }), now);
  assert.deepEqual(legsOf(forced), [joe, ann, { ...bob, name: "Alex" }], "only the last stretch is renamed");
  assert.deepEqual(forced.driver, { name: "Alex", since: bob.since });

  // Forced to the name of the stretch before: they are one stretch, as for any two neighbours.
  const merged = pub(rig(sim.batches, [PRIMARY], { driver: "Ann" }), now);
  assert.deepEqual(legsOf(merged), [joe, { ...ann, toMi: bob.toMi }]);
  assert.deepEqual(merged.driver, { name: "Ann", since: ann.since });

  // It follows the last stretch as stretches are added, and goes when the override does.
  const r = rig(sim.batches, [PRIMARY], { driver: "Alex" });
  assert.deepEqual(legsOf(pub(r, sim.changes[0].t - MIN)).map((l) => l.name), ["Alex"]);
  assert.deepEqual(legsOf(pub(r, sim.changes[1].t - MIN)).map((l) => l.name), ["Joe", "Alex"]);
  assert.deepEqual(legsOf(pub(r, now)).map((l) => l.name), ["Joe", "Ann", "Alex"]);
  r.engine.onConfig(config([PRIMARY]));
  assert.deepEqual(legsOf(pub(r, now + SEC)).map((l) => l.name), ["Joe", "Ann", "Bob"]);
  assert.equal(r.engine.diag().folds, 1, "none of which needs a refold");

  // No phone has named anyone: the forced name is all there is.
  const anon = drive({ toMile: 30, stops: [], driver: null });
  const f = pub(rig(anon.batches, [PRIMARY], { driver: "Alex" }), anon.timeAtMile(20));
  assert.deepEqual(legsOf(f), [{ name: "Alex", fromMi: 0, toMi: f.mi?.done, since: T0 }]);
  assert.deepEqual(f.driver, { name: "Alex", since: T0 });
});

test("17g. shuffled and duplicated arrival gives identical legs", () => {
  // Two phones, each with its own roster and its own taps; a stop, a mis-tap, a dead zone
  // (the changes made in it arrive late, with the backlog) and a gap the spare fills.
  const common = { toMile: 230, stops: [{ mi: 60, durS: 400 }] };
  const primary = drive({
    ...common,
    deadZones: [{ fromMile: 150, toMile: 190 }],
    changes: [{ mi: 60, afterS: 100, name: "Bob" }, { mi: 60, afterS: 110, name: "Ann" }, { mi: 170, name: "Cal" }, { mi: 200, name: "Joe" }],
  });
  const spare = drive({
    ...common,
    dev: SPARE,
    driver: "Dee",
    pressT: T0 + 15 * SEC,
    offsetM: { north: 30, east: 0 },
    outages: [{ fromT: T0 + 20 * MIN, toT: T0 + 40 * MIN }],
    changes: [{ mi: 30, name: "Eve" }, { mi: 120, name: "Dee" }],
  });
  const inOrder = mergeBatches(primary.batches, spare.batches);
  const now = Math.round(primary.arriveT + 3 * MIN);
  const a = rig(inOrder, [PRIMARY, SPARE]);
  a.player.rest();
  const fa = a.engine.feed(now, { preview: false });
  const x = legsOf(fa)[1].fromMi;
  assert.deepEqual(
    legsOf(fa).map((l) => [l.name, l.since]),
    [["Joe", T0], ["Ann", primary.changes[0].t], ["Cal", primary.changes[2].t], ["Joe", primary.changes[3].t]],
    "the primary's taps, the mis-tap gone"
  );
  within(x, 60, 0.2, "the first change at the stop");
  within(legsOf(fa)[2].fromMi, 170, 0.3, "the change made in the dead zone is placed where the car was then");
  for (const seed of [2, 9, 77]) {
    const b = rig(duplicateBatches(shuffleBatches(inOrder, seed), seed + 50, 0.3), [PRIMARY, SPARE]);
    b.player.rest();
    const fb = b.engine.feed(now, { preview: false });
    assert.deepEqual(fb.legs, fa.legs, `legs, seed ${seed}`);
    assert.deepEqual(fb.driver, fa.driver, `driver, seed ${seed}`);
    assert.deepEqual(fb, fa, `the whole feed, seed ${seed}`);
    // And at an earlier moment, in the dead zone, from the same data.
    const mid = Math.round(primary.timeAtMile(180));
    assert.deepEqual(b.engine.feed(mid, { preview: true }), a.engine.feed(mid, { preview: true }), `as of mile 180, seed ${seed}`);
  }

  // Two names for one and the same instant (one phone cannot do it, but nothing in the data
  // forbids it): the answer does not depend on which was handed over first.
  const solo = drive({ toMile: 140, stops: [] });
  const tie = Math.round(solo.timeAtMile(100));
  const xan = eventBatch(PRIMARY, tie + 300, [{ t: tie, type: "driver", name: "Xan" }]);
  const yul = eventBatch(PRIMARY, tie + 310, [{ t: tie, type: "driver", name: "Yul" }]);
  const end = Math.round(solo.arriveT - MIN);
  const tied = [[xan, yul], [yul, xan]].map((pair, i) => {
    const e = rig(i === 0 ? [...pair, ...solo.batches] : [...solo.batches, ...pair]);
    e.player.rest();
    return e.engine.feed(end, { preview: false });
  });
  assert.deepEqual(tied[0], tied[1]);
  assert.equal(legsOf(tied[0]).length, 2, "one change of driver, whoever it is");
  within(legsOf(tied[0])[1].fromMi, 100, 0.2, "at mile 100");
  assertExtrasSound(tied[0], end, "two names for one instant");
});

test("17h. a publication delay holds a change of driver back until the delayed map has reached it", () => {
  const base = drive({ toMile: 140, stops: [] });
  const tap = Math.round(base.timeAtMile(60));
  const sim = drive({ toMile: 140, stops: [], changes: [{ t: tap, name: "Ann" }] });
  const delayS = 600;
  const delayed = rig(sim.batches, [PRIMARY], { delayS });
  const undelayed = rig(sim.batches);
  for (const now of [tap - MIN, tap + 30 * SEC, tap + 5 * MIN, tap + delayS * SEC - SEC, tap + delayS * SEC, tap + delayS * SEC + 5 * MIN]) {
    const f = pub(delayed, now);
    const then = now - delayS * SEC;
    const changed = then >= tap;
    assert.deepEqual(legsOf(f).map((l) => l.name), changed ? ["Joe", "Ann"] : ["Joe"], `legs at tap ${(now - tap) / SEC} s`);
    assert.deepEqual(f.driver, changed ? { name: "Ann", since: tap } : { name: "Joe", since: T0 });
    assertExtrasSound(f, then, `tap ${(now - tap) / SEC} s`);
    // The same as an undelayed page showed ten minutes earlier.
    undelayed.player.to(now);
    const g = undelayed.engine.feed(then, { preview: false });
    assert.deepEqual([f.legs, f.driver, f.stateSince, f.local], [g.legs, g.driver, g.stateSince, g.local]);
    // The preview is not delayed.
    assert.equal(delayed.engine.feed(now, { preview: true }).driver?.name, now >= tap ? "Ann" : "Joe");
  }
});

test("17i. no legs before the start, while hidden or paused, or when off", () => {
  const sim = drive({ toMile: 60, stops: [], changes: [{ mi: 20, name: "Ann" }] });
  const r = rig(sim.batches);
  const noLegs = (f: Feed, state: string): void => {
    assert.equal(f.state, state);
    assert.ok(!("legs" in f), `legs in a ${state} feed`);
    assert.ok(!("local" in f) || f.local === null, `local in a ${state} feed`);
    assert.equal(f.stateSince, null);
    assert.equal(f.driver, null);
    assertExtrasSound(f, f.now, state);
  };
  noLegs(pub(r, T0 - 10 * MIN), "pre");
  const now = Math.round(sim.timeAtMile(40));
  assert.equal(legsOf(pub(r, now)).length, 2);
  r.engine.onConfig(config([PRIMARY], { hidden: true }));
  noLegs(pub(r, now + SEC), "paused");
  assert.equal(legsOf(preview(r, now + SEC)).length, 2, "the preview ignores 'hidden'");
  r.engine.onConfig(config([PRIMARY, SPARE], {}, { sharingOff: [PRIMARY] }));
  noLegs(pub(r, now + 2 * SEC), "paused");
  r.engine.onConfig(config([]));
  noLegs(pub(r, now + 3 * SEC), "overdue");
  // A rehearsal far from the garage: nothing public, the preview has it.
  const far = drive({ departT: T0 - HOUR, fromMile: 1000, toMile: 1030, stops: [], changes: [{ mi: 1010, name: "Ann" }] });
  const q = rig(far.batches);
  noLegs(pub(q, far.arriveT - MIN), "pre");
  assert.deepEqual(legsOf(preview(q, far.arriveT - MIN)).map((l) => l.name), ["Joe", "Ann"]);
  // No settings at all, and no plan at all.
  noLegs(createLiveEngine(plan).feed(now, { preview: false }), "off");
  noLegs(createLiveEngine(null).feed(now, { preview: false }), "off");
});

test("17j. legs keep their rules across a switch of route and on a run that began on the road", () => {
  // Northern, with a change eight miles out (where the engine may still be reading the car
  // on the plan route) and two long after it has switched.
  const north = drive({ route: "northern", toMile: 220, stops: [], changes: [{ mi: 8, name: "Ann" }, { mi: 90, name: "Bob" }, { mi: 150, name: "Cal" }] });
  const r = rig(north.batches);
  const tapped = pub(r, north.changes[0].t + SEC);
  // The stretch begins at the miles the page showed then, on the route it was reading the
  // car on then (on the plan route that is as far as the car had got along that road).
  const shown = tapped.mi?.done as number;
  assert.ok(shown >= 0.5 && shown < 8.5, `${shown} miles done at Northern's mile 8`);
  assert.deepEqual(legText(tapped), [`Joe 0-${shown}`, `Ann ${shown}-${shown}`]);
  const ids = new Set<string>([tapped.route?.id ?? "-"]);
  for (let now = north.changes[0].t + MIN; now < north.arriveT; now += 2 * MIN) {
    const f = pub(r, now);
    ids.add(f.route?.id ?? "-");
    assertExtrasSound(f, now, `northern at +${((now - T0) / MIN).toFixed(0)} min`);
    assert.equal(legsOf(f)[1].fromMi, shown, "the first boundary stays where it was put");
  }
  assert.deepEqual([...ids].sort(), ["central", "northern"].sort(), "the route did switch on the way");
  const end = pub(r, north.arriveT - MIN);
  assert.deepEqual(legsOf(end).map((l) => l.name), ["Joe", "Ann", "Bob", "Cal"]);
  within(legsOf(end)[2].fromMi, 90, 0.5, "after the switch, on the route being driven");
  within(legsOf(end)[3].fromMi, 150, 0.5, "likewise");

  // A late Start press at mile 8: the run's miles begin there, and so does what follows the first stretch.
  const base = drive({ toMile: 60, stops: [] });
  const late = drive({ toMile: 60, stops: [], pressT: Math.round(base.timeAtMile(8)), changes: [{ mi: 30, name: "Ann" }] });
  const g = pub(rig(late.batches), late.arriveT - MIN);
  assert.deepEqual(legsOf(g).map((l) => [l.name, l.fromMi]), [["Joe", 0], ["Ann", legsOf(g)[1].fromMi]]);
  within(legsOf(g)[1].fromMi, 30, 0.3, "the change at mile 30");
  assertExtrasSound(g, late.arriveT - MIN, "late press");
});

// ───────────────────────── 18. whose driver, and as of when ─────────────────────────

test("18a. two phones with different drivers: the primary's word stands, whichever phone reports last or supplies the position", () => {
  const base = drive({ toMile: 110, stops: [{ mi: 50, durS: 400 }] });
  const gapT = Math.round(base.timeAtMile(30) / 5000) * 5000;
  const gap = { fromT: gapT + 1, toT: gapT + 3 * MIN };
  const primary = drive({ toMile: 110, stops: [{ mi: 50, durS: 400 }], outages: [gap], changes: [{ mi: 50, afterS: 120, name: "Ann" }] });
  // The spare has its own roster: Bob, then Cal from mile 80. It reports throughout.
  const spare = drive({ toMile: 110, stops: [{ mi: 50, durS: 400 }], dev: SPARE, driver: "Bob", pressT: T0 + 15 * SEC, offsetM: { north: 30, east: 0 }, changes: [{ mi: 80, name: "Cal" }] });
  const all = mergeBatches(primary.batches, spare.batches);
  const tap = primary.changes[0].t;
  const r = rig(all, [PRIMARY, SPARE]);
  let fromSpare = 0;
  for (let now = T0 + 20 * SEC; now < primary.arriveT; now += 20 * SEC) {
    const f = pub(r, now);
    const at = `+${((now - T0) / MIN).toFixed(1)} min`;
    if (positionFrom(f, spare)) fromSpare++;
    // (The tap takes a moment to reach the server.)
    if (Math.abs(now - tap) > 2 * SEC) assert.equal(f.driver?.name, now > tap ? "Ann" : "Joe", `driver at ${at}`);
    assert.ok(legsOf(f).every((l) => l.name === "Joe" || l.name === "Ann"), `legs at ${at}: ${legText(f).join(", ")}`);
    assertExtrasSound(f, now, at);
  }
  assert.ok(fromSpare >= 4, `the spare supplied the position ${fromSpare} times in the primary's gap`);

  // What has arrived a minute before the end, in the order it came.
  const end = Math.round(primary.arriveT - MIN);
  const upTo = (b: StoredBatch): boolean => b.rx <= end;
  const inOrder = rig(all.filter(upTo), [PRIMARY, SPARE]);
  inOrder.player.rest();
  const want = inOrder.engine.feed(end, { preview: false });
  assert.deepEqual(legsOf(want).map((l) => [l.name, l.since]), [["Joe", T0], ["Ann", tap]]);
  within(legsOf(want)[1].fromMi, 50, 0.2, "the change at the stop");
  assert.deepEqual(want.driver, { name: "Ann", since: tap });
  assert.equal(want.state, "live");

  // The same answer whichever phone's messages are handed over last.
  const orders: [string, StoredBatch[]][] = [
    ["the spare's last", [...primary.batches.filter(upTo), ...spare.batches.filter(upTo)]],
    ["the primary's last", [...spare.batches.filter(upTo), ...primary.batches.filter(upTo)]],
    ["shuffled", shuffleBatches(all.filter(upTo), 11)],
  ];
  for (const [what, order] of orders) {
    const e = rig(order, [PRIMARY, SPARE]);
    e.player.rest();
    assert.deepEqual(sansEpoch(e.engine.feed(end, { preview: false })), sansEpoch(want), what);
  }

  // Swap the phones' places and it is the other one's word.
  const swapped = rig(all, [SPARE, PRIMARY]);
  const other = pub(swapped, end);
  assert.deepEqual(legsOf(other).map((l) => l.name), ["Bob", "Cal"]);
  assert.equal(other.driver?.name, "Cal");

  // The primary falls silent for good at mile 60, its last word being Ann. The spare
  // carries the position from there, and its own change at mile 80 is still not the car's:
  // the primary's word stands until the operator makes the spare the primary.
  const died = Math.round(base.timeAtMile(60));
  const orphan = rig(mergeBatches(primary.batches.filter((b) => b.rx < died), spare.batches), [PRIMARY, SPARE]);
  const carried = pub(orphan, end);
  assert.ok(positionFrom(carried, spare), "the spare supplies the position");
  assert.deepEqual(legsOf(carried).map((l) => l.name), ["Joe", "Ann"]);
  assert.equal(carried.driver?.name, "Ann");
  orphan.engine.onConfig(config([PRIMARY, SPARE], {}, { primary: SPARE }));
  const handed = pub(orphan, end + SEC);
  assert.deepEqual(legsOf(handed).map((l) => l.name), ["Bob", "Cal"]);
  assert.equal(handed.driver?.name, "Cal");
});

test("18b. a spare alone, and a primary that names nobody: the phone supplying the position speaks, until the primary does", () => {
  const spare = drive({ toMile: 110, stops: [], dev: SPARE, driver: "Bob", offsetM: { north: 30, east: 0 }, changes: [{ mi: 80, name: "Cal" }] });
  // The primary is approved but never sends a thing.
  const alone = rig(spare.batches, [PRIMARY, SPARE]);
  const early = pub(alone, spare.timeAtMile(40));
  assert.deepEqual(early.driver, { name: "Bob", since: T0 });
  assert.deepEqual(legText(early), [`Bob 0-${early.mi?.done}`]);
  const late = pub(alone, spare.arriveT - MIN);
  assert.deepEqual(late.driver, { name: "Cal", since: spare.changes[0].t });
  assert.deepEqual(legsOf(late).map((l) => l.name), ["Bob", "Cal"]);
  within(legsOf(late)[1].fromMi, 80, 0.3, "the spare's change at mile 80");

  // The primary reports its position but has no driver picked, except from mile 60 on;
  // its GPS is out for three minutes at mile 30, when the spare fills in.
  const base = drive({ toMile: 110, stops: [] });
  const gapT = Math.round(base.timeAtMile(30) / 5000) * 5000;
  const named = Math.round(base.timeAtMile(60));
  const primary = drive({ toMile: 110, stops: [], driver: null, outages: [{ fromT: gapT + 1, toT: gapT + 3 * MIN }], changes: [{ t: named, name: "Ann" }] });
  const r = rig(mergeBatches(primary.batches, spare.batches), [PRIMARY, SPARE]);
  const own = pub(r, gapT - MIN);
  assert.ok(positionFrom(own, primary));
  assert.equal(own.driver, null, "the primary supplies the position and has named nobody");
  assert.deepEqual(legsOf(own).map((l) => l.name), ["Driver"]);
  const filled = pub(r, gapT + 2 * MIN);
  assert.ok(positionFrom(filled, spare));
  assert.deepEqual(filled.driver, { name: "Bob", since: T0 }, "the spare supplies the position: its driver");
  assert.equal(pub(r, gapT + 4 * MIN).driver, null, "and back");
  // From the moment the primary names a driver it is the primary's word, wherever the position comes from.
  const after = pub(r, named + MIN);
  assert.equal(after.driver?.name, "Ann");
  assert.deepEqual(legsOf(after).map((l) => l.name), ["Driver", "Ann"]);
  within(legsOf(after)[1].fromMi, 60, 0.3, "named at mile 60");
  assert.deepEqual(legsOf(pub(r, spare.arriveT - MIN)).map((l) => l.name), ["Driver", "Ann"], "the spare's change at mile 80 is not the car's");
});

test("18c. a delayed feed during a stop with a driver change shows the new name when its map shows the stop, not before", () => {
  // Seven minutes at mile 50; the name is tapped two and a half minutes in. The page runs ten minutes behind.
  const sim = drive({ toMile: 90, stops: [{ mi: 50, durS: 420 }], changes: [{ mi: 50, afterS: 150, name: "Ann" }] });
  const stop = sim.stops[0];
  const tap = sim.changes[0].t;
  const delayS = 600;
  const r = rig(sim.batches, [PRIMARY], { delayS });
  // Thirty seconds after the tap the delayed page still shows the car on the road, miles short of the stop.
  const soon = pub(r, tap + 30 * SEC);
  assert.equal(soon.state, "live");
  assert.ok(soon.mi && soon.mi.done < 50 - 5, `the delayed map is at mile ${soon.mi?.done}`);
  assert.deepEqual(soon.driver, { name: "Joe", since: T0 }, "so it must not say the driver has changed");
  assert.deepEqual(legText(soon), [`Joe 0-${soon.mi.done}`]);
  // Nothing in the feed is newer than now - delay.
  const limit = tap + 30 * SEC - delayS * SEC;
  assert.ok(soon.pos && soon.pos.t <= limit && (soon.heard as number) <= limit && (soon.driver?.since as number) <= limit);
  assertExtrasSound(soon, limit, "30 s after the tap");
  // The delayed map reaches the stop: stopped, Joe still.
  const stopped = pub(r, tap + delayS * SEC - 10 * SEC);
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.driver?.name, "Joe");
  assert.ok(stopped.stateSince !== null && stopped.stateSince !== undefined && Math.abs(stopped.stateSince - stop.t0) <= 10 * SEC);
  // And then the moment of the tap.
  const shown = pub(r, tap + delayS * SEC + SEC);
  assert.equal(shown.state, "stopped");
  assert.deepEqual(shown.driver, { name: "Ann", since: tap });
  assert.deepEqual(legsOf(shown).map((l) => l.name), ["Joe", "Ann"]);
  assert.equal(shown.stateSince, stopped.stateSince, "the stop did not start over");
  assertExtrasSound(shown, tap + SEC, "at the tap");
});

test("18d. a name tapped after the finish changes nothing: a finished run shows its driver and legs as of the finish", () => {
  const fromMile = central.miles - 45;
  // Ann drives in; Joe took over fifteen miles out. Stop is pressed at the door. Two minutes
  // later someone taps Ann (who drove earlier), and a minute after that Zed (who never drove).
  const make = (taps: boolean): SimDrive => {
    const base = arrival({ driver: "Ann", changes: [{ mi: fromMile + 30, name: "Joe" }], end: { stopPressAfterS: 20, tailS: 900 } });
    if (!taps) return base;
    return arrival({
      driver: "Ann",
      changes: [{ mi: fromMile + 30, name: "Joe" }, { t: base.arriveT + 2 * MIN, name: "Ann" }, { t: base.arriveT + 3 * MIN, name: "Zed" }],
      end: { stopPressAfterS: 20, tailS: 900 },
    });
  };
  const quiet = make(false);
  const sim = make(true);
  const [, tapAnn, tapZed] = sim.changes;
  assert.ok(sim.batches.some((b) => b.rx > tapAnn.t && b.rx < tapZed.t && b.driver?.name === "Ann"), "the phone does report the tap after the finish");
  assert.ok(sim.batches.some((b) => b.rx > tapZed.t && b.driver?.name === "Zed"));

  const r = rig(sim.batches, [PRIMARY], { start: ARRIVAL_START });
  const done = pub(r, sim.arriveT + MIN);
  assert.equal(done.state, "finished");
  const finish = done.finish as number;
  const legs = legsOf(done);
  assert.deepEqual(legs.map((l) => l.name), ["Driver", "Ann", "Joe"], "nobody was named for the miles before the phone's run began");
  assert.equal(legs[2].toMi, central.miles, "the last stretch ends at the hotel");
  assert.deepEqual(done.driver, { name: "Joe", since: sim.changes[0].t });
  for (const now of [tapAnn.t + 30 * SEC, tapZed.t + 30 * SEC, sim.endT, sim.endT + 6 * HOUR]) {
    const f = pub(r, now);
    assertFrozen(f, finish, "after the taps");
    assert.deepEqual(f.driver, done.driver, `the driver ${(now - finish) / MIN} min after the finish`);
    assert.deepEqual(f.legs, done.legs);
    assert.deepEqual(preview(r, now).driver, done.driver, "the preview too");
    assertExtrasSound(f, now, "finished");
  }
  // Exactly the feed of a run on which nobody touched the phone afterwards (bar the time it was last heard).
  const calm = pub(rig(quiet.batches, [PRIMARY], { start: ARRIVAL_START }), sim.endT);
  assert.deepEqual({ ...pub(r, sim.endT), heard: 0 }, { ...calm, heard: 0 });
  // The same data in any order.
  const shuffled = rig(shuffleBatches(sim.batches, 5), [PRIMARY], { start: ARRIVAL_START });
  shuffled.player.rest();
  assert.deepEqual(shuffled.engine.feed(sim.endT, { preview: false }), pub(r, sim.endT));
});

test("18e. a name a phone last sent before the run began (left on it by a rehearsal) is not this run's", () => {
  // Say the primary is tried out on a test drive outside the public window, with Rex at the
  // wheel, and is then put away with that name still on it.
  const rehearsal = drive({ driver: "Rex", departT: T0 - 44 * HOUR, fromMile: 1000, toMile: 1010, stops: [], end: { tailS: 60 } });
  assert.ok(rehearsal.endT < T0 - ENGINE_TUNING.WINDOW_BEFORE_MS, "the rehearsal is over before the public window opens");
  const thatDay = preview(rig(rehearsal.batches), Math.round(rehearsal.timeAtMile(1005)));
  assert.deepEqual(thatDay.driver, { name: "Rex", since: rehearsal.departT }, "Rex was that drive's driver, as its preview showed");
  const noRex = (f: Feed, where: string): void => {
    assert.ok(f.mi, `${where}: a run`);
    assert.ok(!JSON.stringify([f.driver, f.legs]).includes("Rex"), `${where}: driver ${JSON.stringify(f.driver)}, legs ${legText(f).join(", ")}`);
  };

  // 1. During the run the primary is silent and the spare carries it: Sam, then Zed from
  // mile 40 and Yan from mile 80. (The case the second phone is there for.)
  const spare = drive({ toMile: 110, stops: [], dev: SPARE, driver: "Sam", changes: [{ mi: 40, name: "Zed" }, { mi: 80, name: "Yan" }] });
  const [toZed, toYan] = spare.changes;
  const all = mergeBatches(rehearsal.batches, spare.batches);
  const silent = rig(all, [PRIMARY, SPARE]);
  const first = pub(silent, T0 + 20 * SEC);
  assert.deepEqual(first.driver, { name: "Sam", since: T0 }, "from the first moment of the run");
  for (let now = T0 + MIN; now < spare.arriveT - MIN; now += 3 * MIN) {
    const f = pub(silent, now);
    noRex(f, `+${(now - T0) / MIN} min`);
    // (A tap takes a moment to reach the server.)
    if (Math.abs(now - toZed.t) > 2 * SEC && Math.abs(now - toYan.t) > 2 * SEC) {
      assert.equal(f.driver?.name, now < toZed.t ? "Sam" : now < toYan.t ? "Zed" : "Yan", `driver at +${(now - T0) / MIN} min`);
    }
    assertExtrasSound(f, now, `the spare's run at +${(now - T0) / MIN} min`);
  }
  const end = Math.round(spare.arriveT - MIN);
  const whole = pub(silent, end);
  assert.deepEqual(legsOf(whole).map((l) => [l.name, l.since]), [["Sam", T0], ["Zed", toZed.t], ["Yan", toYan.t]]);
  within(legsOf(whole)[1].fromMi, 40, 0.3, "Zed from mile 40");
  within(legsOf(whole)[2].fromMi, 80, 0.3, "Yan from mile 80");
  // In any order of arrival, and on a page that runs ten minutes behind (from its first moment too).
  for (const seed of [3, 21]) {
    const e = rig(duplicateBatches(shuffleBatches(all.filter((b) => b.rx <= end), seed), seed + 9, 0.3), [PRIMARY, SPARE]);
    e.player.rest();
    assert.deepEqual(sansEpoch(e.engine.feed(end, { preview: false })), sansEpoch(whole), `shuffled, seed ${seed}`);
  }
  // At every moment of the run too, not only the last: with everything delivered at once, in
  // any order, a page two hours behind sees at each look what in-order delivery gives.
  const lag = { delayS: 2 * 3600 };
  const sorted = rig(all.filter((b) => b.rx <= end), [PRIMARY, SPARE], lag);
  sorted.player.rest();
  for (const seed of [3, 21]) {
    const e = rig(duplicateBatches(shuffleBatches(all.filter((b) => b.rx <= end), seed), seed + 9, 0.3), [PRIMARY, SPARE], lag);
    e.player.rest();
    for (let then = T0 + 30 * SEC; then <= end; then += 2 * MIN) {
      const now = then + 2 * HOUR;
      const want = sorted.engine.feed(now, { preview: false });
      assert.deepEqual(sansEpoch(e.engine.feed(now, { preview: false })), sansEpoch(want), `shuffled, seed ${seed}, as of +${(then - T0) / MIN} min`);
      noRex(want, `as of +${(then - T0) / MIN} min`);
    }
  }
  const delayed = rig(all, [PRIMARY, SPARE], { delayS: 600 });
  assert.deepEqual(pub(delayed, T0 + 600 * SEC + 5 * SEC).driver, { name: "Sam", since: T0 });
  const behind = pub(delayed, end + 600 * SEC);
  assert.deepEqual(legsOf(behind).map((l) => [l.name, l.fromMi, l.since]), legsOf(whole).map((l) => [l.name, l.fromMi, l.since]));
  assert.deepEqual(behind.driver, whole.driver);

  // 2. The primary reports its position during the run with no driver picked: nobody is named.
  const unnamed = drive({ toMile: 110, stops: [], driver: null });
  const at60 = Math.round(unnamed.timeAtMile(60));
  const nobody = pub(rig(mergeBatches(rehearsal.batches, unnamed.batches)), at60);
  assert.equal(nobody.driver, null);
  assert.deepEqual(legText(nobody), [`Driver 0-${nobody.mi?.done}`]);
  // Nor with a second phone riding along: the primary supplies the position, and it has named nobody (18b).
  const riding = drive({ toMile: 110, stops: [], dev: SPARE, driver: "Sam", pressT: T0 + 15 * SEC, offsetM: { north: 30, east: 0 } });
  const both = pub(rig(mergeBatches(rehearsal.batches, unnamed.batches, riding.batches), [PRIMARY, SPARE]), at60);
  assert.ok(positionFrom(both, unnamed));
  assert.equal(both.driver, null);
  noRex(both, "two phones, the primary naming nobody");

  // 3. A driver picked on the primary only at mile 60: from then on it is the primary's word,
  // and the miles before are nobody's. Rex does not come back as the driver they began with.
  const picked = drive({ toMile: 110, stops: [], driver: null, changes: [{ t: at60, name: "Ann" }] });
  const late = pub(rig(mergeBatches(rehearsal.batches, picked.batches)), Math.round(picked.arriveT - MIN));
  assert.deepEqual(legsOf(late).map((l) => l.name), ["Driver", "Ann"]);
  within(legsOf(late)[1].fromMi, 60, 0.3, "picked at mile 60");
  assert.deepEqual(late.driver, { name: "Ann", since: at60 });

  // 4. The same name during the run is this run's: the phone says it again once the run has begun.
  const again = drive({ toMile: 30, stops: [], driver: "Rex" });
  assert.deepEqual(pub(rig(mergeBatches(rehearsal.batches, again.batches)), Math.round(again.timeAtMile(20))).driver, { name: "Rex", since: T0 });

  // 5. So it is, too, when the silent primary wakes up mid-run with Rex still on it (a
  // heartbeat: no run, no fix). From that message on the primary has named a driver during
  // the run and its word stands, which is the rule; before it, nothing changes.
  const wake = (t: number): StoredBatch => ({ rx: t + 400, dev: PRIMARY, sentAt: t, share: true, run: null, driver: { name: "Rex", since: rehearsal.departT }, ev: [], pts: [] });
  const wokeAt = Math.round(spare.timeAtMile(60));
  const woken = rig(mergeBatches(all, [wake(wokeAt)]), [PRIMARY, SPARE]);
  assert.deepEqual(pub(woken, wokeAt - SEC).driver, { name: "Zed", since: toZed.t });
  assert.deepEqual(pub(woken, wokeAt + SEC).driver, { name: "Rex", since: T0 });
  // When it was said is when the phone sent it (on its own clock, like its fixes), not when
  // the server got it: the same message held up five minutes, on a page ten minutes behind,
  // counts from the moment it was sent.
  const slow = rig(mergeBatches(all, [{ ...wake(wokeAt), rx: wokeAt + 5 * MIN }]), [PRIMARY, SPARE], { delayS: 600 });
  assert.deepEqual(pub(slow, wokeAt + 600 * SEC - SEC).driver, { name: "Zed", since: toZed.t });
  assert.deepEqual(pub(slow, wokeAt + 600 * SEC + SEC).driver, { name: "Rex", since: T0 });

  // 6. Waking only after the finish changes nothing: a finished run shows its drivers as of the finish.
  const inn = arrival({ dev: SPARE, driver: "Sam", end: { stopPressAfterS: 20, tailS: 900 } });
  const wokeLate = wake(Math.round(inn.arriveT + 5 * MIN));
  assert.ok(wokeLate.rx < inn.endT, "the primary's message arrives before the last look");
  const home = rig(mergeBatches(rehearsal.batches, inn.batches, [wokeLate]), [PRIMARY, SPARE], { start: ARRIVAL_START });
  const done = pub(home, inn.arriveT + MIN);
  assert.equal(done.state, "finished");
  assert.deepEqual(legsOf(done).map((l) => l.name), ["Driver", "Sam"]);
  const after = pub(home, inn.endT);
  assert.deepEqual([after.legs, after.driver], [done.legs, done.driver]);

  // 7. Of two names from before the start, the driver is the one the phone still says once
  // the run has begun, not a later-dated one it has dropped. (With no run under way the app
  // names a driver with the start of the leg they last drove: tapped back to Ann, it says
  // "Ann, since" a time before Bob's.)
  const says = (t: number, name: string, since: number): StoredBatch => ({ rx: t + 400, dev: PRIMARY, sentAt: t, share: true, run: null, driver: { name, since }, ev: [], pts: [] });
  const annSince = T0 - 50 * MIN;
  const earlier = [says(annSince, "Ann", annSince), says(T0 - 30 * MIN, "Bob", T0 - 30 * MIN), says(T0 - 10 * MIN, "Ann", annSince)];
  const day = drive({ toMile: 30, stops: [] }).batches.map((b) => ({ ...b, driver: { name: "Ann", since: annSince } }));
  const back = pub(rig(mergeBatches(earlier, day)), T0 + 10 * MIN);
  assert.deepEqual(back.driver, { name: "Ann", since: T0 });
  assert.deepEqual(legText(back), [`Ann 0-${back.mi?.done}`]);

  // 8. Nor does a driver event that reaches the server late: one queued on the primary since
  // the rehearsal (a phone not approved yet has nothing acknowledged, so the first message
  // after approval carries its whole queue). An event is a record of then, not of who the
  // phone holds now; here the message itself names nobody, and Ann is picked at mile 60.
  const t30 = Math.round(picked.timeAtMile(30));
  const queued: StoredBatch = { rx: t30 + 400, dev: PRIMARY, sentAt: t30, share: true, run: { id: T0, active: true }, driver: null, ev: [{ t: rehearsal.departT, type: "driver", name: "Rex" }], pts: [] };
  const flushed = rig(mergeBatches(picked.batches, [queued]));
  for (const mi of [40, 100]) noRex(pub(flushed, Math.round(picked.timeAtMile(mi))), `the queue sent at mile 30, read at mile ${mi}`);
  assert.deepEqual(legsOf(pub(flushed, Math.round(picked.arriveT - MIN))).map((l) => l.name), ["Driver", "Ann"]);
});

test("18f. no signal in the garage at the Start press: a page running behind names the opening driver from the start", () => {
  // The press and the first minutes' fixes wait in the phone's queue until it has signal,
  // three minutes after the press; the first message out names Joe since the press.
  const sim = drive({ toMile: 40, stops: [], offline: [{ fromT: T0 - 5 * MIN, toT: T0 + 3 * MIN }] });
  const first = sim.batches[0];
  assert.ok(first.sentAt >= T0 + 3 * MIN, "nothing is sent before then");
  assert.deepEqual(first.driver, { name: "Joe", since: T0 });
  assert.ok(first.ev.some((e) => e.type === "start" && e.t === T0), "the press rides in that message");
  for (const delayS of [600, 0]) {
    const r = rig(sim.batches, [PRIMARY], { delayS });
    for (const m of [10 * SEC, MIN, 2 * MIN, 2 * MIN + 59 * SEC, 3 * MIN + SEC, 6 * MIN]) {
      const then = T0 + m;
      const now = then + delayS * SEC;
      const f = pub(r, now);
      const at = `delay ${delayS} s, the map at +${m / SEC} s`;
      if (now < first.rx) {
        // With no delay there is nothing to show until the queue arrives.
        assert.equal(f.start, null, at);
        continue;
      }
      assert.equal(f.start, T0, at);
      // (Otherwise a page ten minutes behind would read "Driver" until its map reached +3:00.)
      assert.deepEqual(f.driver, { name: "Joe", since: T0 }, at);
      assert.deepEqual(legsOf(f).map((l) => [l.name, l.since]), [["Joe", T0]], at);
      assertExtrasSound(f, then, at);
    }
  }
  // The other way: a name dated well before the start is still only this run's once a
  // message sent during the run, by the moment the page shows, names it (18e). Here the
  // phone holds a name picked half an hour before the press.
  const older = sim.batches.map((b) => (b.driver ? { ...b, driver: { name: "Ann", since: T0 - 30 * MIN } } : b));
  const r2 = rig(older, [PRIMARY], { delayS: 600 });
  assert.equal(pub(r2, T0 + 600 * SEC + MIN).driver, null, "not yet said, as of the map's moment");
  assert.deepEqual(legsOf(pub(r2, T0 + 600 * SEC + MIN)).map((l) => l.name), ["Driver"]);
  assert.deepEqual(pub(r2, T0 + 600 * SEC + 4 * MIN).driver, { name: "Ann", since: T0 }, "once the map has reached the message");
  // Undelayed, the same data reads the same, as soon as it is there.
  assert.deepEqual(pub(rig(older), T0 + 4 * MIN).driver, { name: "Ann", since: T0 });
});

// ───────────────────────── 19. the time at the car, and how long it has stood ─────────────────────────

test("19a. local: the wall clock and daylight at the car, whenever there is a position", () => {
  const sim = onPlan();
  const r = rig(sim.batches);
  const before = pub(r, T0 - 10 * MIN);
  assert.equal(before.pos, null);
  assert.ok(!("local" in before), "no position, no local");
  const zones: string[] = [];
  let flips = 0;
  let lastDay: boolean | null = null;
  for (let now = T0 + MIN; now < sim.arriveT; now += 10 * MIN) {
    const f = pub(r, now);
    assert.ok(f.pos && f.local, `a position and a local at +${((now - T0) / HOUR).toFixed(1)} h`);
    assert.deepEqual(f.local, localAt(f.pos.lat, f.pos.lon, now), "exactly what liveLocal says for that place and moment, unrounded");
    if (zones[zones.length - 1] !== f.local.abbr) zones.push(f.local.abbr);
    if (lastDay !== null && lastDay !== f.local.daylight) flips++;
    lastDay = f.local.daylight;
    // The next sunrise or sunset is ahead of the moment shown.
    assert.ok(f.local.nextSun !== null && f.local.nextSun > now);
  }
  assert.deepEqual(zones, ["ET", "CT", "MT", "PT"], "the four zones in driving order");
  assert.ok(flips >= 2, `a drive of a day and a half sees the sun rise and set (${flips} changes)`);
  // Finished: the time at the hotel, at the moment shown (not frozen at the finish). Fifteen
  // hours apart there is a sunrise or a sunset in between, so the two cannot read the same.
  const atHotelLocal = [sim.arriveT + 20 * MIN, sim.arriveT + 15 * HOUR + 20 * MIN].map((now) => {
    const f = pub(r, now);
    assert.equal(f.state, "finished");
    assert.deepEqual(f.local, localAt(plan.finish.lat, plan.finish.lon, now));
    assert.equal(f.local?.abbr, "PT");
    return f.local;
  });
  assert.notDeepEqual(atHotelLocal[0], atHotelLocal[1], "the hotel's clock moves on after the finish");

  // Standing in the garage with no usable fix: the position is the garage pin, and the time is the garage's.
  const garage = rig([oneFix(PRIMARY, T0 - 2 * SEC, plan.start.lat, plan.start.lon, 0, 10), eventBatch(PRIMARY, T0 + 300, [{ t: T0, type: "start" }])]);
  const parked = pub(garage, T0 + MIN);
  assert.deepEqual(parked.pos, atGarage(T0));
  assert.deepEqual(parked.local, localAt(parked.pos.lat, parked.pos.lon, T0 + MIN));
  assert.equal(parked.local?.abbr, "ET");
  // A start set by hand with no fix since: no position, so no local.
  const blind = pub(rig([], [PRIMARY], { start: T0 }), T0 + MIN);
  assert.equal(blind.start, T0);
  assert.equal(blind.pos, null);
  assert.ok(!("local" in blind));
  // Delayed: the place and the moment are the delayed ones. Five minutes after the first
  // sunrise of the drive, a page running fifteen minutes behind is still in the dark.
  let sunrise = 0;
  let dark = false;
  const scan = rig(sim.batches);
  for (let now = T0 + MIN; now < sim.arriveT && sunrise === 0; now += MIN) {
    const day = pub(scan, now).local?.daylight === true;
    if (day && dark) sunrise = now;
    dark = !day;
  }
  assert.ok(sunrise > 0, "the sun rises on the car at some point");
  const delayed = rig(sim.batches, [PRIMARY], { delayS: 900 });
  const at = sunrise + 5 * MIN;
  assert.equal(pub(rig(sim.batches), at).local?.daylight, true, "an undelayed page has daylight");
  const d = pub(delayed, at);
  assert.ok(d.pos && d.pos.t <= at - 900 * SEC);
  assert.deepEqual(d.local, localAt(d.pos.lat, d.pos.lon, at - 900 * SEC));
  assert.equal(d.local?.daylight, false, "the delayed one does not, yet");
  assert.ok(d.local?.nextSun !== null && d.local?.nextSun !== undefined && d.local.nextSun > at - 900 * SEC && d.local.nextSun <= at, "its next sunrise is the one the car has, in truth, just seen");
});

test("19b. stateSince: when the car came to rest, or was last heard; null otherwise", () => {
  // A twelve-minute stop with the parked phone sending a fix every 40 s.
  const sim = drive({ toMile: 90, stops: [{ mi: 50, durS: 720 }], jitter: { everyS: 40, meters: 20 } });
  const stop = sim.stops[0];
  const r = rig(sim.batches);
  const rolling = pub(r, stop.t0 - MIN);
  assert.equal(rolling.state, "live");
  assert.equal(rolling.stateSince, null);
  assert.equal(pub(r, stop.t0 + 100 * SEC).stateSince, null, "not 'stopped' yet: no time to show");
  const seen = new Set<number>();
  const fixTimes = new Set<number>();
  for (let now = stop.t0 + 125 * SEC; now < stop.t1 - 5 * SEC; now += 15 * SEC) {
    const f = pub(r, now);
    assert.equal(f.state, "stopped");
    assert.ok(typeof f.stateSince === "number");
    seen.add(f.stateSince);
    if (f.pos) fixTimes.add(f.pos.t);
  }
  assert.ok(fixTimes.size >= 10, `the parked phone delivered ${fixTimes.size} fixes while the page said 'stopped'`);
  assert.equal(seen.size, 1, "and the stop was timed from one moment throughout");
  const since = [...seen][0];
  assert.ok(since <= stop.t0 + 5 * SEC && since >= stop.t0 - 15 * SEC, `the car came to rest at ${(since - stop.t0) / SEC} s from the stop's start`);
  assert.equal(pub(r, stop.t1 + MIN).stateSince, null, "on the road again");

  // Lost: a GPS pause with heartbeats. The clock runs from the last fix, whatever is heard since.
  const base = drive({ toMile: 90, stops: [] });
  const pauseT = Math.round(base.timeAtMile(40));
  const paused = drive({ toMile: 90, stops: [], gpsPauses: [{ fromT: pauseT, toT: pauseT + 6 * MIN }] });
  const q = rig(paused.batches);
  assert.equal(pub(q, pauseT + 60 * SEC).stateSince, null);
  const lostAt: number[] = [];
  const heardAt = new Set<number>();
  for (let now = pauseT + 100 * SEC; now < pauseT + 6 * MIN; now += 30 * SEC) {
    const f = pub(q, now);
    assert.equal(f.state, "lost");
    assert.equal(f.stateSince, f.pos?.t, "last heard = the last fix on the map");
    lostAt.push(f.stateSince as number);
    heardAt.add(f.heard as number);
  }
  assert.equal(new Set(lostAt).size, 1);
  assert.ok(lostAt[0] < pauseT && lostAt[0] > pauseT - 10 * SEC);
  assert.ok(heardAt.size >= 4, "heartbeats kept arriving all the while");
  assert.equal(pub(q, pauseT + 6 * MIN + 30 * SEC).stateSince, null, "found again");
  // Lost while creeping along at 10 mph (too fast to be "stopped", slow enough for a string
  // of fixes to sit in one 150 m circle): still from the last fix, not from the first of that string.
  const crawlBase = drive({ toMile: 60, stops: [], crawls: [{ mi: 30, durS: 900, mph: 10 }] });
  const quietT = Math.round(crawlBase.crawls[0].t0 + 5 * MIN);
  const creeping = drive({ toMile: 60, stops: [], crawls: [{ mi: 30, durS: 900, mph: 10 }], gpsPauses: [{ fromT: quietT, toT: quietT + 5 * MIN }] });
  const c = rig(creeping.batches);
  const lastFix = creeping.fixes.filter((p) => p[0] < quietT).pop()!;
  assert.ok((lastFix[3] as number) > ENGINE_TUNING.SLOW_MPS, "the last fix is not a slow one");
  const gone = pub(c, quietT + 3 * MIN);
  assert.equal(gone.state, "lost");
  assert.equal(gone.stateSince, lastFix[0]);
  assert.equal(gone.pos?.t, lastFix[0]);

  // Standing in the garage with no fix of its own: stopped since the start.
  const garage = rig([oneFix(PRIMARY, T0 - 2 * SEC, plan.start.lat, plan.start.lon, 0, 10), eventBatch(PRIMARY, T0 + 300, [{ t: T0, type: "start" }])]);
  assert.equal(pub(garage, T0 + MIN).stateSince, null);
  const waiting = pub(garage, T0 + 4 * MIN);
  assert.equal(waiting.state, "stopped");
  assert.equal(waiting.stateSince, T0);
  // A start set by hand and nothing since: lost since the start.
  const blind = pub(rig([], [PRIMARY], { start: T0 }), T0 + 5 * MIN);
  assert.equal(blind.state, "lost");
  assert.equal(blind.stateSince, T0);

  // Finished, and before the start: none.
  const whole = rig(onPlan().batches);
  assert.equal(pub(whole, onPlan().arriveT + MIN).stateSince, null);
  assert.equal(pub(whole, T0 - HOUR).stateSince, null);

  // Delayed: as of the delayed moment.
  const delayed = rig(sim.batches, [PRIMARY], { delayS: 300 });
  const d = pub(delayed, stop.t0 + 300 * SEC + 200 * SEC);
  assert.equal(d.state, "stopped");
  assert.equal(d.stateSince, since);
});

test("19c. asOf: the moment the feed is as of, from which a page running behind counts how long the car has stood", () => {
  // A twelve-minute stop. The page's clock ticks from feed.now, which is the real clock.
  const sim = drive({ toMile: 90, stops: [{ mi: 50, durS: 720 }] });
  const stop = sim.stops[0];
  for (const delayS of [0, 120, 600]) {
    const r = rig(sim.batches, [PRIMARY], { delayS });
    const sameData = rig(sim.batches);
    let polls = 0;
    for (let now = Math.round(stop.t0) + (delayS + 125) * SEC; now < stop.t1 + (delayS - 5) * SEC; now += 20 * SEC) {
      const f = pub(r, now);
      const then = now - delayS * SEC;
      assert.equal(f.state, "stopped", `a page ${delayS} s behind`);
      assert.equal(f.now, now, "the page's clock is the real one");
      assert.equal(f.asOf, then, "and the feed says which moment it shows");
      const since = f.stateSince as number;
      // How long the car on the map has stood, counted from asOf: the time since it pulled
      // up, give or take the seconds it took to come to rest.
      const stood = then - since;
      within(stood, then - stop.t0, 15 * SEC, `stood, on a page ${delayS} s behind`);
      // Counted from the page's own clock the figure is long by the whole delay.
      assert.equal(f.now - since - stood, delayS * SEC);
      // And it is what a page with no delay showed at that moment.
      sameData.player.to(now);
      const g = sameData.engine.feed(then, { preview: false });
      assert.deepEqual([g.now, g.asOf, g.stateSince], [then, then, since]);
      polls++;
    }
    assert.ok(polls >= 25, `${polls} looks while stopped`);
  }

  // Lost: the same sum says how long the car on the map has been silent.
  const base = drive({ toMile: 90, stops: [] });
  const pauseT = Math.round(base.timeAtMile(40));
  const paused = drive({ toMile: 90, stops: [], gpsPauses: [{ fromT: pauseT, toT: pauseT + 6 * MIN }] });
  const gone = pub(rig(paused.batches, [PRIMARY], { delayS: 600 }), pauseT + 600 * SEC + 3 * MIN);
  assert.equal(gone.state, "lost");
  assert.equal(gone.asOf, pauseT + 3 * MIN);
  within((gone.asOf as number) - (gone.stateSince as number), 3 * MIN, 10 * SEC, "silent for three minutes on a map ten minutes behind");

  // Every feed with a view behind it says its moment: before the start, finished, and the
  // previews, which are not delayed (the one that follows the newest fix is as of that fix).
  const whole = rig(onPlan().batches, [PRIMARY], { delayS: 300 });
  const pre = pub(whole, T0 - HOUR);
  assert.deepEqual([pre.state, pre.asOf], ["pre", T0 - HOUR - 300 * SEC]);
  const mid = Math.round(onPlan().timeAtMile(100));
  assert.equal(preview(whole, mid).asOf, mid);
  const latest = whole.engine.feed(mid + 7 * MIN, { preview: true, asOfLatest: true });
  assert.ok(latest.pos && latest.now <= mid && latest.now === latest.pos.t, "its clock is the newest fix");
  assert.equal(latest.asOf, latest.now);
  const after = Math.round(onPlan().arriveT + 20 * MIN);
  const done = pub(whole, after);
  assert.deepEqual([done.state, done.asOf], ["finished", after - 300 * SEC]);

  // No view behind it, no moment: paused, no settings, no plan.
  const hidden = pub(rig(drive({ toMile: 30, stops: [] }).batches, [PRIMARY], { hidden: true }), T0 + 10 * MIN);
  for (const f of [hidden, createLiveEngine(plan).feed(T0, { preview: false }), createLiveEngine(null).feed(T0, { preview: false })]) {
    assert.ok(f.state === "paused" || f.state === "off", f.state);
    assert.ok(!("asOf" in f), `asOf in a feed that is ${f.state}`);
  }
});

// ───────────────────────── 20. the operator's readout during a rehearsal ─────────────────────────

test("20. diag().run: the run as a preview shows it, outside the public window and while hidden", () => {
  // Nothing at all: no run.
  const empty = createLiveEngine(plan);
  assert.equal(empty.diag(T0).run, null, "no settings");
  empty.onConfig(config([PRIMARY]));
  assert.equal(empty.diag(T0).run, null, "no data");
  assert.equal(createLiveEngine(null).diag(T0).run, null, "no plan");

  // A test drive long before the public window opens, far from the garage: Start pressed, 30 miles, no Stop.
  const departT = T0 - 46 * HOUR;
  const sim = drive({ departT, fromMile: 1000, toMile: 1030, stops: [] });
  const r = rig(sim.batches);
  const now = Math.round(departT + 15 * MIN);
  r.player.to(now);
  const d = r.engine.diag(now);
  assert.deepEqual([d.start, d.finish, d.startKind, d.startEstimated, d.finishBy, d.liveSilentS], [null, null, null, false, null, null], "the public view has no run: the fields about it say so, as before");
  assert.deepEqual(d.run, { start: departT, finish: null, startKind: "latched" }, "the data has one, begun at the Start press");
  assert.equal(d.error, null);
  // It is the preview's run, and asking for it does not need a preview to have been opened.
  const p = r.engine.feed(now, { preview: true });
  assert.deepEqual([p.start, p.finish, p.state], [departT, null, "live"]);
  assert.equal(r.engine.feed(now, { preview: false }).start, null);
  // Without a clock it is as of the last time the engine was told.
  assert.deepEqual(r.engine.diag().run, d.run);
  // Hidden, too.
  r.engine.onConfig(config([PRIMARY], { hidden: true }));
  assert.deepEqual(r.engine.diag(now + SEC).run, d.run);
  r.engine.onConfig(config([PRIMARY]));
  // A second outing later the same day, with no Start press on record: it begins at its first fix, an estimate.
  const again = drive({ departT: departT + 5 * HOUR, fromMile: 400, toMile: 420, stops: [], pressT: null });
  const reset = eventBatch(PRIMARY, departT + 4 * HOUR + 300, [{ t: departT + 4 * HOUR, type: "reset" }]);
  const r2 = rig(mergeBatches(sim.batches, [reset], again.batches));
  r2.player.to(departT + 4.5 * HOUR);
  assert.deepEqual(r2.engine.diag(departT + 4.5 * HOUR).run, { start: departT, finish: null, startKind: "latched" }, "after a Reset the last run is what there is, until a fix arrives");
  r2.player.rest();
  assert.deepEqual(r2.engine.diag(again.arriveT).run, { start: again.fixes[0][0], finish: null, startKind: "estimated" });
  assert.equal(r2.engine.diag().start, null);

  // A rehearsal of the arrival: the finish shows too.
  const arrive = drive({ departT: T0 - 40 * HOUR, fromMile: central.miles - 30, stops: [] });
  const r3 = rig(arrive.batches);
  r3.player.rest();
  const d3 = r3.engine.diag(arrive.arriveT + MIN);
  assert.equal(d3.run?.start, T0 - 40 * HOUR);
  assert.ok(d3.run?.finish !== null && d3.run?.finish !== undefined && Math.abs(d3.run.finish - arrive.arriveT) < MIN, "finished at the hotel");
  assert.deepEqual([d3.start, d3.finish], [null, null]);

  // During the run, in the window: the public fields and the run agree on the start.
  const real = drive({ toMile: 30, stops: [] });
  const r4 = rig(real.batches);
  const at = Math.round(real.timeAtMile(20));
  r4.player.to(at);
  const d4 = r4.engine.diag(at);
  assert.deepEqual([d4.start, d4.finish, d4.startKind], [T0, null, "latched"]);
  assert.deepEqual(d4.run, { start: T0, finish: null, startKind: "latched" });
  // With a publication delay the page lags; the operator's fields do not, and nor does the
  // run.
  const r5 = rig(real.batches, [PRIMARY], { delayS: 600 });
  r5.player.to(T0 + 5 * MIN);
  const d5 = r5.engine.diag(T0 + 5 * MIN);
  assert.deepEqual([d5.start, d5.finish, d5.startKind], [T0, null, "latched"]);
  assert.equal(pub(r5, T0 + 5 * MIN).start, null, "while the page still shows the countdown");
  assert.deepEqual(d5.run, { start: T0, finish: null, startKind: "latched" });
  // A phone that is not approved is nobody's run.
  r4.engine.onConfig(config([]));
  assert.equal(r4.engine.diag(at + SEC).run, null);
});

// ───────────────────────── 21. the result after the finish ─────────────────────────

/** Feed.result's drivers. */
function driversResult(f: Feed): NonNullable<Feed["result"]>["drivers"] {
  assert.ok(f.result, `the feed has no result (state ${f.state})`);
  return f.result.drivers;
}

/** The drive's batches with the phone's speed changed where `edit` says (a GPS spike, a fast stretch). */
function withSpeeds(sim: SimDrive, edit: (t: number, mps: number | null) => number | null): StoredBatch[] {
  return sim.batches.map((b) => ({ ...b, pts: b.pts.map((p): WirePoint => [p[0], p[1], p[2], edit(p[0], p[3]), p[4], p[5], p[6]]) }));
}

test("21. after the finish: each driver's moving time and average without the stops, and the top speeds as ranks only", () => {
  const sim = drive({
    changes: [
      { mi: STOP1.mi, afterS: 90, name: "Ann" },
      { mi: STOP2.mi, afterS: 90, name: "Bob" },
    ],
  });
  const r = rig(sim.batches);
  const before = pub(r, sim.arriveT - MIN);
  assert.notEqual(before.state, "finished");
  assert.ok(!("result" in before), "no result before the finish");

  const done = pub(r, sim.arriveT + 10 * MIN);
  assert.equal(done.state, "finished");
  const fin = done.finish as number;
  const drivers = driversResult(done);
  assert.deepEqual(drivers.map((d) => d.name), ["Joe", "Ann", "Bob"]);
  for (const d of drivers) assert.deepEqual(Object.keys(d).sort(), ["avgMph", "movingS", "name", "topRank"], "nothing of the speeds themselves");

  // Moving time: the run less the stops the car made, each as the engine saw it (within a few fixes).
  const runS = (fin - (done.start as number)) / 1000;
  const stops = sim.stops.filter((s) => s.t0 < fin);
  const stoppedS = stops.reduce((a, s) => a + (Math.min(s.t1, fin) - s.t0) / 1000, 0);
  const movingS = drivers.reduce((a, d) => a + d.movingS, 0);
  within(movingS, runS - stoppedS, 30 * stops.length, "moving time is the run less its stops");

  // Each average is the driver's miles over their moving time; together they are faster than
  // the overall average, which counts the stops.
  const miles = new Map<string, number>();
  for (const l of legsOf(done)) miles.set(l.name, (miles.get(l.name) ?? 0) + l.toMi - l.fromMi);
  for (const d of drivers) {
    assert.ok(d.avgMph !== null, `${d.name} has an average`);
    within(d.avgMph, (miles.get(d.name) as number) / (d.movingS / 3600), 0.06, `${d.name}'s average`);
  }
  const avg = done.speed.avg as number;
  assert.ok(central.miles / (movingS / 3600) > avg, `the moving average is above the overall ${avg}`);
  // Ranks from 1 (on the plan's clock two stretches can top out at the same speed, and share one).
  for (const d of drivers) assert.ok(d.topRank !== null && d.topRank >= 1 && d.topRank <= 3, `${d.name} ranks ${d.topRank}`);
  assert.ok(drivers.some((d) => d.topRank === 1));

  // A minute in the middle of the last-ranked driver's first stretch, where the car is moving.
  const last = drivers.reduce((a, d) => ((d.topRank as number) > (a.topRank as number) ? d : a));
  assert.ok((last.topRank as number) > 1);
  const legs = legsOf(done);
  const k = legs.findIndex((l) => l.name === last.name);
  const at = sim.timeAtMile((legs[k].fromMi + legs[k].toMi) / 2);
  const ranks = (batches: StoredBatch[]): (number | null)[] => driversResult(pub(rig(batches), sim.arriveT + 10 * MIN)).map((d) => d.topRank);

  // One wild reading there (220 mph, a GPS spike) changes nothing ...
  assert.deepEqual(ranks(withSpeeds(sim, (t, v) => (t >= at && t < at + 5 * SEC ? 98 : v))), drivers.map((d) => d.topRank));
  // ... but three minutes at 134 mph do: they are that driver's fastest stretch, and put the driver first.
  const fast = ranks(withSpeeds(sim, (t, v) => (t >= at && t < at + 3 * MIN ? 60 : v)));
  assert.deepEqual(fast.map((x, i) => (i === drivers.indexOf(last) ? x === 1 : (x as number) > 1)), drivers.map(() => true), `ranks ${fast.join(", ")}`);

  // A driver's name forced by the operator is in the result too; hidden, there is none.
  assert.deepEqual(driversResult(pub(rig(sim.batches, [PRIMARY], { driver: "Zed" }), sim.arriveT + 10 * MIN)).map((d) => d.name), ["Joe", "Ann", "Zed"]);
  const hidden = pub(rig(sim.batches, [PRIMARY], { hidden: true }), sim.arriveT + 10 * MIN);
  assert.equal(hidden.state, "paused");
  assert.ok(!("result" in hidden), "nothing while hidden");
});

// ───────────────────────── the fold itself ─────────────────────────

interface Scenario {
  name: string;
  batches: StoredBatch[];
  devs: string[];
  o?: Partial<LiveOverrides>;
  from: number;
  to: number;
}

function scenarios(): Scenario[] {
  const list: Scenario[] = [];
  {
    const sim = drive({ toMile: 30, stops: [{ mi: 12, durS: 400 }], pressT: T0 - 4 * MIN });
    const repress = [eventBatch(PRIMARY, T0 - 10 * SEC + 300, [{ t: T0 - 10 * SEC, type: "stop" }]), eventBatch(PRIMARY, T0 - 5 * SEC + 300, [{ t: T0 - 5 * SEC, type: "start" }])];
    list.push({ name: "pressed twice in the garage", batches: mergeBatches(sim.batches, repress), devs: [PRIMARY], from: T0 - 5 * MIN, to: sim.arriveT + 5 * MIN });
  }
  {
    const sim = drive({ toMile: 30, stops: [], gpsFromMile: 1.3 });
    list.push({ name: "dead GPS in the garage", batches: sim.batches, devs: [PRIMARY], from: T0 - MIN, to: sim.arriveT + MIN });
  }
  {
    const sim = drive({ toMile: 30, stops: [], gpsFromMile: 0.4 });
    list.push({ name: "first fix late but inside the zone", batches: sim.batches, devs: [PRIMARY], from: T0 - MIN, to: sim.arriveT + MIN });
  }
  const endings: [string, SimOptions["end"], number][] = [
    ["finish by standing still", {}, central.miles - 0.5],
    ["finish by leaving", { driveAway: { afterS: 60, km: 8, bearingDeg: 60 } }, central.miles - 0.5],
    ["finish by the Stop press", { stopPressAfterS: 20 }, central.miles - 1],
    ["finish at the door, then away", { driveAway: { afterS: 100, km: 8, bearingDeg: 60 } }, central.miles],
  ];
  for (const [name, end, toMile] of endings) {
    const sim = drive({ departT: T0 + 34 * HOUR, fromMile: central.miles - 30, toMile, stops: [], end });
    list.push({ name, batches: sim.batches, devs: [PRIMARY], o: { start: T0 + 10 * MIN }, from: sim.departT - MIN, to: sim.endT });
  }
  {
    const a = drive({ toMile: 60, stops: [{ mi: 20, durS: 300 }], outages: [{ fromT: T0 + 15 * MIN, toT: T0 + 19 * MIN }], offline: [{ fromT: T0 + 30 * MIN, toT: T0 + 36 * MIN }] });
    const b = drive({ toMile: 60, stops: [{ mi: 20, durS: 300 }], dev: SPARE, driver: "Bob", pressT: T0 + 20 * SEC, offsetM: { north: 30, east: 0 }, offline: [{ fromT: T0 + 8 * MIN, toT: T0 + 12 * MIN }] });
    list.push({ name: "two phones with gaps", batches: mergeBatches(a.batches, b.batches), devs: [PRIMARY, SPARE], from: T0 - MIN, to: a.arriveT + 5 * MIN });
  }
  {
    const sim = drive({
      toMile: 150,
      stops: [{ mi: 40, durS: 200 }, { mi: 70, durS: 500 }],
      crawls: [{ mi: 100, durS: 900, mph: 2 }],
      deadZones: [{ fromMile: 50, toMile: 65 }, { fromMile: 110, toMile: 140 }],
      gpsPauses: [{ fromT: T0 + 20 * MIN, toT: T0 + 24 * MIN }],
    });
    const span = { batches: sim.batches, devs: [PRIMARY], from: T0 - MIN, to: sim.arriveT + 5 * MIN };
    list.push({ name: "stops, a crawl, dead zones, a GPS pause", ...span });
    list.push({ name: "the same, paced", ...span, o: { etaMode: "paced" } });
    list.push({ name: "the same, delayed 90 s", ...span, o: { delayS: 90 } });
  }
  {
    const sim = drive({ route: "northern", toMile: 40, stops: [] });
    list.push({ name: "onto another route", batches: sim.batches, devs: [PRIMARY], from: T0 - MIN, to: sim.arriveT + 5 * MIN });
  }
  {
    // A test press on the way to the garage, Stop there, then the real start (7h).
    const press = T0 - 55 * MIN;
    const back = approach(press + 5 * SEC, 5, { northM: wanderSouth });
    const stopT = back.arriveT + 2 * MIN;
    const real = drive({ toMile: 40, stops: [] });
    const events = [eventBatch(PRIMARY, press + 300, [{ t: press, type: "start" }]), eventBatch(PRIMARY, stopT + 300, [{ t: stopT, type: "stop" }])];
    list.push({ name: "a test press before the start", batches: mergeBatches(events, back.batches, real.batches), devs: [PRIMARY], from: press - MIN, to: real.arriveT + MIN });
  }
  {
    // A late press, pressed again inside the fallback's reach and again past it (7i).
    const base = drive({ toMile: 60, stops: [] });
    const late = drive({ toMile: 60, stops: [], pressT: Math.round(base.timeAtMile(8)) });
    const again = (t: number): StoredBatch[] => [eventBatch(PRIMARY, t + 300, [{ t, type: "stop" }]), eventBatch(PRIMARY, t + 10 * SEC + 300, [{ t: t + 10 * SEC, type: "start" }])];
    const batches = mergeBatches(late.batches, again(Math.round(base.timeAtMile(20))), again(Math.round(base.timeAtMile(45))));
    list.push({ name: "an estimated start, pressed again", batches, devs: [PRIMARY], from: T0, to: late.arriveT + MIN });
  }
  {
    // Start pressed while parked, one fix stamped before the press, away six minutes later (7k).
    const out = drive({ departT: T0 + 365 * SEC, pressT: null, toMile: 20, stops: [] });
    const batches = mergeBatches([oneFix(PRIMARY, T0 - 2 * SEC, plan.start.lat, plan.start.lon, 0, 10)], [eventBatch(PRIMARY, T0 + 300, [{ t: T0, type: "start" }])], out.batches);
    list.push({ name: "pressed while parked", batches, devs: [PRIMARY], from: T0 - MIN, to: out.arriveT + MIN });
  }
  {
    // The primary has no GPS; the spare carries the run; the primary is pressed again later (7l).
    const spare = drive({ toMile: 40, stops: [], dev: SPARE, driver: "Bob", pressT: T0 - 90 * SEC, offsetM: { north: 4, east: 0 } });
    const tLate = Math.round(spare.timeAtMile(25));
    const presses = [
      eventBatch(PRIMARY, T0 + 300, [{ t: T0, type: "start" }]),
      eventBatch(PRIMARY, tLate + 300, [{ t: tLate, type: "stop" }]),
      eventBatch(PRIMARY, tLate + 20 * SEC + 300, [{ t: tLate + 20 * SEC, type: "start" }]),
    ];
    list.push({ name: "a primary with no GPS", batches: mergeBatches(presses, spare.batches), devs: [PRIMARY, SPARE], from: T0 - 2 * MIN, to: spare.arriveT + MIN });
  }
  {
    // A phone at the hotel fills the gaps in the car's own fixes (8f).
    const base = drive({ toMile: 40, stops: [] });
    const gapT = Math.round(base.timeAtMile(14) / 5000) * 5000;
    const car = drive({ toMile: 40, stops: [], pressT: T0 - 3 * MIN, gpsPauses: [{ fromT: gapT + 1, toT: gapT + 90 * SEC }] });
    list.push({ name: "a phone at the hotel", batches: mergeBatches(car.batches, atHotel(T0 - 2 * MIN, base.arriveT)), devs: [PRIMARY, SPARE], from: T0 - 4 * MIN, to: base.arriveT + MIN });
  }
  {
    // The plan driven on another route's road round a city.
    const way = wayRound(100, 300);
    if (way) {
      const sim = drive({ fromMile: way.fromMi - 15, toMile: way.toMi + 15, stops: [], via: [{ route: "southern", fromMile: way.fromMi, toMile: way.toMi }] });
      list.push({ name: "a way round on another route's road", batches: sim.batches, devs: [PRIMARY], o: { start: T0 - 2 * HOUR }, from: sim.departT - MIN, to: sim.arriveT + MIN });
    }
  }
  {
    // Drivers changing: at a stop with a mis-tap, in a dead zone (heard of late), on the move;
    // and on the spare, whose word does not count.
    const stops = [{ mi: 30, durS: 400 }];
    const a = drive({
      toMile: 120,
      stops,
      deadZones: [{ fromMile: 60, toMile: 90 }],
      changes: [{ mi: 30, afterS: 100, name: "Bob" }, { mi: 30, afterS: 110, name: "Ann" }, { mi: 75, name: "Cal" }, { mi: 100, name: "Joe" }],
    });
    const b = drive({ toMile: 120, stops, dev: SPARE, driver: "Dee", pressT: T0 + 20 * SEC, offsetM: { north: 30, east: 0 }, changes: [{ mi: 50, name: "Eve" }] });
    const span = { batches: mergeBatches(a.batches, b.batches), devs: [PRIMARY, SPARE], from: T0 - MIN, to: a.arriveT + 5 * MIN };
    list.push({ name: "drivers changing", ...span });
    list.push({ name: "drivers changing, delayed 5 min", ...span, o: { delayS: 300 } });
    list.push({ name: "drivers changing, a name forced", ...span, o: { driver: "Alex" } });
  }
  {
    // The arrival, with a name tapped after the finish.
    const base = drive({ departT: T0 + 34 * HOUR, fromMile: central.miles - 30, stops: [], end: { stopPressAfterS: 20 } });
    const sim = drive({
      departT: T0 + 34 * HOUR,
      fromMile: central.miles - 30,
      stops: [],
      end: { stopPressAfterS: 20 },
      changes: [{ mi: central.miles - 10, name: "Ann" }, { t: base.arriveT + 3 * MIN, name: "Joe" }, { t: base.arriveT + 6 * MIN, name: "Zed" }],
    });
    list.push({ name: "a name tapped after the finish", batches: sim.batches, devs: [PRIMARY], o: { start: T0 + 10 * MIN }, from: sim.departT - MIN, to: sim.endT });
  }
  return list;
}

test("the answer does not depend on when, or how often, the feed is asked for", () => {
  let checks = 0;
  for (const sc of scenarios()) {
    for (const [stepMs, isPreview] of [[7 * SEC, false], [61 * SEC, false], [13 * SEC, true]] as const) {
      const opts = { preview: isPreview };
      const polled = rig(sc.batches, sc.devs, sc.o);
      let nextCheck = sc.from + 5 * MIN;
      for (let now = sc.from; now <= sc.to; now += stepMs) {
        polled.player.to(now);
        polled.engine.feed(now, opts);
        if (now < nextCheck) continue;
        nextCheck = now + 7 * MIN;
        // Six seconds on (past any refold hold-off), against an engine that folds the same data once.
        const at = now + 6 * SEC;
        const a = polled.engine.feed(at, opts);
        const once = rig([], sc.devs, sc.o);
        for (const b of sc.batches) if (b.rx <= now) once.engine.onBatch(b, { replay: true });
        const b = once.engine.feed(at, opts);
        const where = `${sc.name}, every ${stepMs / SEC} s${isPreview ? " (preview)" : ""}, +${((at - T0) / MIN).toFixed(1)} min`;
        assert.deepEqual(sansEpoch(a), sansEpoch(b), where);
        assertExtrasSound(a, isPreview ? at : at - (sc.o?.delayS ?? 0) * SEC, where);
        assert.deepEqual(polled.engine.path(0, at, opts).pts, once.engine.path(0, at, opts).pts, `path: ${where}`);
        const da = polled.engine.diag();
        const db = once.engine.diag();
        assert.deepEqual([da.start, da.finish, da.startKind, da.finishBy, da.liveSilentS, da.run], [db.start, db.finish, db.startKind, db.finishBy, db.liveSilentS, db.run], `diag: ${where}`);
        assert.equal(da.error, null);
        checks++;
      }
    }
  }
  assert.ok(checks > 150, `${checks} comparisons`);
});

// ───────────────────────── random data ─────────────────────────

const FUZZ_DEVS = ["fuzz-device-aaaaaaaa", "fuzz-device-bbbbbbbb", "fuzz-device-cccccccc"];

/**
 * One random world: up to three phones wandering along a route (near the garage, the hotel
 * or anywhere), with gaps, repeats, wild fixes, coarse fixes, missing speeds, presses at
 * random and uploads that arrive up to fifteen minutes late. Each phone has its own idea of
 * who is driving: a few names tapped at random moments (now and then dozens), some reported
 * as events, all of them on the messages that follow. (`taps` is a generator of its own, so
 * the worlds are the ones `rand` alone would make, with the drivers laid over them.)
 */
function randomBatches(rand: () => number, taps: () => number): { batches: StoredBatch[]; startAt: number } {
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rand() * a.length)];
  const flavour = pick(["garage", "route", "hotel", "mixed", "mixed"] as const);
  const route = pick(plan.routes);
  const ix = buildRouteIndex(route);
  const startAt = T0 + Math.floor((rand() * 8 - 4) * HOUR);
  const batches: StoredBatch[] = [];
  for (const dev of FUZZ_DEVS) {
    if (rand() < 0.2) continue; // this phone never reports
    let t = startAt + Math.floor(rand() * 10 * MIN);
    let mile = flavour === "hotel" ? route.miles - 20 - rand() * 60 : flavour === "garage" || rand() < 0.5 ? 0 : rand() * 2800;
    let off = 0;
    const fixes: [number, number, number, number | null, number | null, number | null, number][] = [];
    const events: IngestEvent[] = [];
    if (rand() < 0.8) events.push({ t: t - Math.floor(rand() * 5 * SEC), type: "start" });
    const count = 150 + Math.floor(rand() * 400);
    for (let i = 0; i < count; i++) {
      const step = rand();
      t += step < 0.75 ? 5 * SEC : step < 0.9 ? SEC + Math.floor(rand() * MIN) : step < 0.97 ? 2 * MIN + Math.floor(rand() * 10 * MIN) : 0;
      const move = rand();
      if (move < 0.6) mile += rand() < 0.1 ? 0 : (25 + rand() * 20) / 240;
      else if (move < 0.7) mile += rand() * 3;
      else if (move < 0.72) mile += rand() * 80;
      else if (move < 0.74) mile -= rand() * 2;
      if (rand() < 0.03) off = (rand() - 0.5) * 0.2; // up to seven miles off the route
      if (rand() < 0.05) off = 0;
      const p = pointAtMile(ix, Math.max(0, Math.min(route.miles, mile)));
      let lat = p.lat + off + (rand() - 0.5) * 0.0004;
      let lon = p.lon + (rand() - 0.5) * 0.0004;
      if (rand() < 0.01) {
        lat += rand() * 2 - 1; // a wild fix
        lon += rand() * 2 - 1;
      }
      const acc = rand() < 0.08 ? 150 + rand() * 2000 : rand() < 0.05 ? null : 5 + rand() * 30;
      const spd = rand() < 0.1 ? null : rand() < 0.15 ? rand() * 2 : 5 + rand() * 35;
      fixes.push([t, Math.round(lat * 1e6) / 1e6, Math.round(lon * 1e6) / 1e6, spd, acc, rand() < 0.2 ? null : rand() * 360, 0]);
      if (rand() < 0.012) events.push({ t: t + Math.floor(rand() * 3 * SEC), type: pick(["start", "stop", "reset", "stop"] as const) });
    }
    // Names tapped on this phone between its first fix and its last.
    const names = ["Ann", "Bob", "Cal", dev.slice(-3)];
    const first = fixes[0][0];
    const tapCount = taps() < 0.25 ? 40 + Math.floor(taps() * 80) : Math.floor(taps() * 7);
    const tapped: { t: number; name: string; told: boolean }[] = [];
    for (let j = 0; j < tapCount; j++) tapped.push({ t: first + Math.floor(taps() * Math.max(1, t - first)), name: names[Math.floor(taps() * names.length)], told: false });
    tapped.sort((a, b) => a.t - b.t);
    let i = 0;
    let ei = 0;
    while (i < fixes.length || ei < events.length) {
      const size = 1 + Math.floor(rand() * 12);
      const seen = new Set<number>();
      const pts = fixes.slice(i, i + size).filter((p) => (seen.has(p[0]) ? false : (seen.add(p[0]), true)));
      i += size;
      const lastT = pts.length > 0 ? pts[pts.length - 1][0] : (events[ei]?.t ?? t);
      const ev: IngestEvent[] = [];
      while (ei < events.length && (events[ei].t <= lastT || i >= fixes.length)) ev.push(events[ei++]);
      const late = rand() < 0.08 ? Math.floor(rand() * 15 * MIN) : 0;
      const head = { dev, share: true, run: { id: startAt, active: true } };
      const named = rand() < 0.9;
      // Whoever was tapped last by the time this message was built; most taps also go as an event.
      let who: StoredBatch["driver"] = { name: dev.slice(-3), since: startAt };
      for (const tap of tapped) {
        if (tap.t > lastT) break;
        who = { name: tap.name, since: tap.t };
        if (tap.told) continue;
        tap.told = true;
        if (taps() < 0.8) ev.push({ t: tap.t, type: "driver", name: tap.name });
      }
      batches.push({ ...head, rx: lastT + 400 + late, sentAt: lastT, driver: named ? who : null, st: { fg: true, q: 0, bg: "always", awake: true, lastFixT: lastT }, ev, pts });
      if (rand() < 0.1) batches.push({ ...head, rx: lastT + 400 + late + 15 * SEC, sentAt: lastT + 15 * SEC, driver: null, ev: [], pts: [] });
    }
  }
  return { batches: batches.sort((a, b) => a.rx - b.rx), startAt };
}

function randomConfig(rand: () => number, startAt: number): Config {
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rand() * a.length)];
  const approved = FUZZ_DEVS.filter(() => rand() < 0.8);
  const o: LiveOverrides = { ...OVERRIDES };
  if (rand() < 0.1) o.hidden = true;
  if (rand() < 0.3) o.liveFrom = startAt - Math.floor(rand() * 2 * HOUR);
  if (rand() < 0.1) o.liveUntil = startAt + Math.floor(rand() * 2 * HOUR);
  if (rand() < 0.25) o.start = startAt + Math.floor(rand() * 30 * MIN);
  if (rand() < 0.1) o.finish = startAt + Math.floor(rand() * 90 * MIN);
  if (rand() < 0.1) o.noAutoFinishBefore = startAt + Math.floor(rand() * HOUR);
  if (rand() < 0.3) o.delayS = pick([15, 60, 300]);
  if (rand() < 0.4) o.etaMode = "paced";
  if (rand() < 0.2) o.showSpeed = false;
  if (rand() < 0.2) o.driver = "Admin";
  return { approved, primary: rand() < 0.7 ? (approved[0] ?? null) : pick([...approved, null]), sharingOff: FUZZ_DEVS.filter(() => rand() < 0.07), overrides: o };
}

test("random data, settings and request times: never an error or a NaN, and always what one clean fold gives", (t) => {
  const views = [{ preview: false }, { preview: true }, { preview: true, asOfLatest: true }];
  const started = new Set<string>();
  let compared = 0;
  let feeds = 0;
  let withLegs = 0;
  let severalLegs = 0;
  let mostLegs = 0;
  let standing = 0;
  let finishes = 0;
  for (let seed = 1; seed <= 24; seed++) {
    const rand = lcg(seed * 7919);
    const { batches, startAt } = randomBatches(rand, lcg(seed * 104729 + 17));
    if (batches.length === 0) continue;
    const from = batches[0].rx - MIN;
    const to = batches[batches.length - 1].rx + 20 * MIN;
    const engine = createLiveEngine(plan);
    let cfg = randomConfig(rand, startAt);
    // The settings the engine has been given (sometimes the data is there before any).
    let told: Config | null = null;
    if (rand() < 0.7) engine.onConfig((told = cfg));
    let next = 0;
    for (let now = from; now <= to; now += 2 * SEC + Math.floor(rand() * 40 * SEC)) {
      while (next < batches.length && batches[next].rx <= now) {
        engine.onBatch(batches[next], { replay: false });
        if (rand() < 0.5) engine.pubState(batches[next].dev, now);
        next++;
      }
      if (rand() < 0.03) engine.onConfig((told = cfg = randomConfig(rand, startAt)));
      const opts = views[rand() < 0.6 ? 0 : rand() < 0.6 ? 1 : 2];
      const f = engine.feed(now, opts);
      assertFinite(f, `seed ${seed} feed`);
      if (f.time) assert.equal(f.time.elapsedPct + f.time.toGoPct, 100, `seed ${seed}`);
      // The published finish is a whole number of minutes from the plan's own, and in plan
      // mode exactly the minutes the page says the car is ahead by.
      if (f.time && f.state !== "finished") {
        assert.ok(f.start !== null, `seed ${seed}: times without a start`);
        const k = (planFinishOf(f) - f.time.eta) / MIN;
        assert.ok(Number.isInteger(k), `seed ${seed}: the finish is ${k} minutes from the plan's (${f.state}, ${f.time.mode})`);
        if (f.time.mode === "plan") assert.equal(k, pageMinutes(f.time.aheadS), `seed ${seed}: ${k} minutes against aheadS ${f.time.aheadS}`);
        finishes++;
      }
      // Legs in order and ending at the car, local with pos, stateSince only while stopped or
      // lost, and none of it newer than the moment the feed is as of.
      assertExtrasSound(f, opts.preview ? f.now : now - (told?.overrides.delayS ?? 0) * SEC, `seed ${seed} at +${((now - from) / MIN).toFixed(1)} min ${JSON.stringify(opts)}`);
      feeds++;
      if (f.legs) {
        withLegs++;
        if (f.legs.length > 1) severalLegs++;
        mostLegs = Math.max(mostLegs, f.legs.length);
      }
      if (typeof f.stateSince === "number") standing++;
      if (rand() < 0.2) assertFinite(engine.path(Math.floor(rand() * 50), now, opts), `seed ${seed} path`);
      const d = engine.diag(rand() < 0.1 ? now : undefined);
      assert.equal(d.error, null, `seed ${seed}`);
      assertFinite(d, `seed ${seed} diag`);
    }
    engine.onConfig(cfg);
    const clean = createLiveEngine(plan);
    for (const b of batches) clean.onBatch(b, { replay: true });
    clean.onConfig(cfg);
    const at = to + 6 * SEC;
    for (const opts of views) {
      engine.feed(to, opts);
      const a = engine.feed(at, opts);
      assert.deepEqual(sansEpoch(a), sansEpoch(clean.feed(at, opts)), `seed ${seed} ${JSON.stringify(opts)}`);
      assert.deepEqual(engine.path(0, at, opts).pts, clean.path(0, at, opts).pts, `seed ${seed} path ${JSON.stringify(opts)}`);
      compared++;
    }
    const d = engine.diag();
    assert.equal(d.errors, 0);
    assert.deepEqual(d.run, clean.diag().run, `seed ${seed}: the run as a preview shows it`);
    if (d.start !== null) started.add(`${d.startKind}${d.finishBy ? `, finished by ${d.finishBy}` : ""}`);
  }
  assert.ok(compared >= 60);
  assert.ok(started.size >= 3, `the random worlds reached ${started.size} kinds of run`);
  // The driver rules were really exercised: many feeds with several stretches, some at the limit.
  assert.ok(withLegs > 1000 && severalLegs > 300, `${withLegs} feeds with legs, ${severalLegs} with more than one`);
  assert.equal(mostLegs, ENGINE_TUNING.LEGS_MAX, `some world should tap more names than the feed carries (most legs seen: ${mostLegs})`);
  assert.ok(standing > 100, `${standing} feeds stopped or lost`);
  assert.ok(finishes > 1000, `${finishes} feeds with a projected finish`);
  t.diagnostic(
    `${compared} comparisons; public runs seen: ${[...started].sort().join("; ")}; ${feeds} feeds checked, ${withLegs} with legs (${severalLegs} with several, at most ${mostLegs}), ${standing} stopped or lost, ${finishes} with a projected finish`
  );
});

test("in doubt the current speed is not shown: no config yet, a config without the switch, the bare engine, the stub", async () => {
  const { createStubEngine } = await import("./liveEngineStub.js");
  const t = T0 + 2 * HOUR;
  const batches = drive().batches;
  const shown = (e: LiveEngine, preview = false): boolean => e.feed(t, { preview }).speed.show;
  // Fixes replayed and nobody configured: the feed is blank, and says nothing of the speed.
  const unconfigured = createLiveEngine(plan);
  for (const b of batches) unconfigured.onBatch(b, { replay: true });
  assert.equal(shown(unconfigured), false);
  assert.equal(unconfigured.feed(t, { preview: false }).speed.now, null);
  // A config whose switch is missing, or is not a boolean: not shown, the run itself as ever.
  for (const showSpeed of [undefined, "true", 1, null]) {
    const e = createLiveEngine(plan);
    for (const b of batches) e.onBatch(b, { replay: true });
    e.onConfig({ ...config([PRIMARY]), overrides: { ...OVERRIDES, showSpeed } as unknown as LiveOverrides });
    const f = e.feed(t, { preview: false });
    assert.deepEqual([f.state, f.speed.show, f.speed.now], ["live", false, null], String(showSpeed));
  }
  // Switched on, it is shown.
  const on = rig(batches);
  assert.equal(pub(on, t).speed.show, true);
  assert.equal(typeof pub(on, t).speed.now, "number");
  // The bare engine, before and after a config, and the stub.
  const bare = createLiveEngine(null);
  assert.deepEqual([shown(bare), shown(bare, true)], [false, false]);
  bare.onConfig({ ...config([PRIMARY]), overrides: { ...OVERRIDES, showSpeed: undefined } as unknown as LiveOverrides });
  assert.equal(shown(bare), false);
  const stub = createStubEngine(plan);
  assert.equal(shown(stub), false);
  stub.onConfig(config([PRIMARY]));
  assert.equal(shown(stub), true);
});
