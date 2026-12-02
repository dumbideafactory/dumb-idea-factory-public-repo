/**
 * The two operator tools (scripts/track-preflight.mjs, scripts/track-watch.mjs): every rule
 * on fixtures, just below and just above its threshold; every command they print, typed into
 * the real command line; the watcher's network logic with stubs; and both programs against a
 * tracker of their own, with every request they send written down (they must never write to a
 * server).
 *
 * The alarm programs (osascript, say) are replaced by stubs throughout: no test shows,
 * speaks or sends anything.
 */
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { ENGINE_TUNING } from "./liveEngine.js";
import { mountTrack } from "./liveHttp.js";
import { loadTrackPlan, planFromEnv } from "./livePlan.js";
import { pageIdOf, planBodies, REVEAL_ALL, REVEAL_DEFAULTS } from "./livePublic.js";
import { DEFAULT_CADENCE } from "./liveStore.js";
import { SHOW_ALL } from "./testing/showAll.js";

// Plain .mjs files without types, so they are imported by address and are `any` here.
const at = (p: string): string => new URL(`../scripts/${p}`, import.meta.url).href;
const rules = await import(at("lib/track-rules.mjs"));
const preflight = await import(at("track-preflight.mjs"));
const watcher = await import(at("track-watch.mjs"));
const servers = await import(at("lib/track-server.mjs"));

const S = 1000;
const MIN = 60 * S;
const H = 60 * MIN;
const DEPART = Date.UTC(2026, 10, 26, 6, 30, 0);
const A = { id: "device-A-00000000001", code: "AAAAAA" };
const B = { id: "device-B-00000000002", code: "BBBBBB" };

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "track-tools-"));
  dirs.push(d);
  return d;
}

// ───────────────────────────── fixtures ─────────────────────────────

const phone = (who: { id: string; code: string }, now: number, more: object = {}): any => ({
  ...who,
  approved: true,
  primary: who === A,
  firstSeen: now - 24 * H,
  lastSeen: now - 10 * S,
  share: true,
  app: "1.3.4",
  run: null,
  driver: "Joe",
  st: { fg: true, q: 0, bg: "always", awake: true, lastFixT: null },
  points: 0,
  lastFixT: null,
  maxGapS: 0,
  ...more,
});

const PLAN = { rev: "rev-1", depart: DEPART, route: "central", totalS: 130352 };
/** The two ends of the fixtures' plan: made-up doors. */
const PLAN_START = { name: "East Door", lat: 40.7, lon: -74.0 };
const PLAN_END = { name: "West Door", lat: 33.8, lon: -118.4 };
/** The departure as TRACK_DEPART and the --expect file write it. */
const departText = (t: number): string => new Date(t).toISOString().replace(/\.000Z$/, "Z");

function status(now: number, more: object = {}): any {
  return {
    ok: true,
    now,
    enabled: true,
    hidden: false,
    carHiddenBy: [],
    liveFrom: DEPART - 3 * H,
    liveUntil: DEPART + 72 * H,
    start: null,
    finish: null,
    startKind: null,
    startEstimated: false,
    finishBy: null,
    run: null,
    devices: [phone(A, now), phone(B, now)],
    store: { dir: "/x", points: 0, bytes: 0, lastAppend: null, lastError: null, replayMs: 1, foldMs: 1 },
    plan: { ...PLAN, file: "rev-1", sample: false, from: "shipped", settings: [], stops: 5, miles: 2817 },
    serverVersion: "1.0.7",
    planLoaded: true,
    reveal: { departure: false, stops: "after-start", stopDetail: "name", speed: false },
    overrides: {
      hidden: false, liveFrom: null, liveUntil: null, start: null, finish: null, noAutoFinishBefore: null,
      driver: null, showSpeed: true, delayS: 0, etaMode: "paced", note: null,
    },
    cfg: { sampleS: 5, flushS: 10, hbS: 30 },
    previewEpoch: 0,
    proc: { uptimeS: (now - DEPART) / S + 360_000, node: "v24.16.0", rssMb: 200, heapMb: 80, heapLimitMb: 1000, diskFreeMb: 900, diskTotalMb: 1000, rejections: 0 },
    health: { ok: true, bootFailed: false, badLines: 0, lastErrorAt: null, engineError: null, liveSilentS: null },
    sinceBoot: { ingest: 5, points: 0, futurePoints: 0, badFields: 0, rejected: 0, storeFailed: 0, publicShed: 0 },
    ...more,
  };
}

function feed(now: number, more: object = {}): any {
  return {
    v: 1, page: "p1", now, asOf: now, pollSec: 10, state: "pre", plan: { ...PLAN, tag: "tag-1" }, start: null, finish: null, pos: null,
    heard: null, route: null, mi: null, speed: { avg: null, now: null, plan: 79, show: true }, time: null, driver: null,
    next: null, near: null, path: { epoch: 0, n: 0, tail: [] }, note: null, ...more,
  };
}
const live = (now: number, more: object = {}): any =>
  feed(now, {
    state: "live", start: DEPART, heard: now - 5 * S, route: { id: "central", totalMi: 2817, offRoute: false, dim: [] },
    time: { eta: DEPART + 36 * H }, driver: { name: "Joe", since: now - H }, mi: { done: 100, left: 2717 }, near: "near X", ...more,
  });

const EXPECT = {
  devices: ["AAAAAA", B.id], primary: "aaaaaa", serverVersion: "1.0.7", planRev: "rev-1",
  showSpeed: true, delayS: 0, etaMode: "paced", node: "24", memLimitMb: 512, app: "1.3.4", planHours: [34, 40],
};

// The two doors of the served plan, as [lon, lat] line points.
const GARAGE = [PLAN_START.lon, PLAN_START.lat];
const HOTEL = [PLAN_END.lon, PLAN_END.lat];
/** A line point so many miles north of another (69.09 miles to a degree of latitude). */
const northOf = ([lon, lat]: number[], mi: number): number[] => [lon, lat + mi / 69.09];
const route = (id: string, stops: number): any => ({ id, line: [GARAGE, HOTEL], stops: Array.from({ length: stops }, (_, i) => ({ mi: i })) });
const servedPlan = (): any => ({
  v: 1, rev: "rev-1", sample: false, depart: null, planRoute: "central", hidden: false, start: { ...PLAN_START }, finish: { ...PLAN_END },
  routes: [route("central", 5), route("northern", 5), route("southern", 6)], tag: "tag-1",
});

/** Every fix that any test below was given (see "every command that is printed"). */
const printed = new Set<string>();
const noted = (findings: any[]): any[] => {
  for (const f of findings) if (f.fix) printed.add(f.fix);
  return findings;
};

/** Everything right for `phase`, at a time that fits it. `change` then spoils one thing. */
function pre(phase: string, change: (i: any) => void = () => {}): any[] {
  const now = phase === "start" ? DEPART - 5 * MIN : phase === "window" ? DEPART - 2 * H : DEPART - 14 * H;
  const i: any = {
    phase, now, expect: { ...EXPECT }, flags: "", confirm: true,
    reach: ["/api/health", "/track/health"].flatMap((path) => [1, 2, 3].map(() => ({ path, status: 200, ms: 120, body: { ok: true }, error: null }))),
    feed: feed(now), feedError: null, servedPlan: servedPlan(), servedPlanError: null, servedPlanSame: true, localPlan: { ok: true, plan: { rev: "rev-1" } },
    status: status(now), statusError: null,
    files: { pageId: "p1", list: [{ name: "index.html", same: true, error: null }] },
    git: { head: "a".repeat(40), originMain: "a".repeat(40), dirty: [], error: null },
  };
  if (phase === "rehearsal") {
    Object.assign(i.status, { liveFrom: now - MIN, liveUntil: now + 6 * H });
    Object.assign(i.status.overrides, { liveFrom: now - MIN, liveUntil: now + 6 * H, note: "Test in progress. This is not the real run." });
  }
  change(i);
  return noted(rules.preflightRules(i));
}
const noGo = (f: any[]): string[] => f.filter((x) => x.level === "NO-GO").map((x) => x.text);
const warns = (f: any[]): string[] => f.filter((x) => x.level === "WARN").map((x) => x.text);

// ───────────────────────────── preflight rules ─────────────────────────────

describe("preflight rules", () => {
  for (const phase of rules.PHASES) {
    test(`everything right is GO (${phase})`, () => {
      const f = pre(phase);
      assert.deepEqual(noGo(f), []);
      assert.deepEqual(warns(f).filter((t) => !/^after the rehearsal/.test(t)), []);
      assert.deepEqual(rules.preflightVerdict(f), { word: "GO", code: 0 });
      for (const x of f) assert.equal(typeof x.text, "string");
    });
  }

  // [name, phase, what is spoiled, the reason that must appear (and be the only one)]
  const bad: [string, string, (i: any) => void, RegExp][] = [
    ["health 503", "deployed", (i) => Object.assign(i.reach[1], { status: 503, body: { ok: false, problems: ["store"] } }), /\/track\/health answered|\/api\/health answered/],
    ["health slow", "deployed", (i) => (i.reach[0].ms = 3000), /took 3000 ms/],
    ["one probe got no answer", "deployed", (i) => Object.assign(i.reach[3], { status: null, error: "ECONNRESET" }), /answered 200, ECONNRESET|ECONNRESET/],
    ["not enabled", "deployed", (i) => (i.reach[4].body = { ok: true, enabled: false }), /enabled: false/],
    ["HEAD is not origin/main", "deployed", (i) => (i.git.head = "b".repeat(40)), /is not origin\/main/],
    ["server/ dirty", "deployed", (i) => (i.git.dirty = [" M server/src/x.ts"]), /uncommitted/],
    ["server version", "deployed", (i) => (i.status.serverVersion = "1.0.6"), /runs 1\.0\.6/],
    ["page file differs", "deployed", (i) => (i.files.list[0].same = false), /differ from this checkout: index\.html/],
    ["page id", "deployed", (i) => (i.feed.page = "p0"), /names page p0/],
    ["the sample plan, on the last day", "clean", (i) => (i.status.plan.sample = true), /^the server runs the sample plan: no departure is set \(TRACK_DEPART\)$/],
    ["this computer's settings give another plan", "deployed", (i) => { delete i.expect.planRev; i.localPlan.plan.rev = "rev-2"; }, /this computer's settings give rev-2/],
    // Only the file it names: a body unlike this computer's is the case "plan content" below.
    ["plan.json of another plan file", "deployed", (i) => (i.servedPlan = { ...i.servedPlan, rev: "rev-0" }), /^plan\.json names the plan file rev-0, the server runs rev-1$/],
    ["plan rev not the expected one", "deployed", (i) => (i.expect.planRev = "rev-9"), /expected rev-9/],
    ["plan content", "deployed", (i) => (i.servedPlanSame = false), /^plan\.json is not what this computer's settings make of the same plan/],
    ["plan.json and the feed name two bodies", "deployed", (i) => (i.feed.plan.tag = "tag-0"), /^plan\.json is the body tag-1, the feed names tag-0 \(read twice\)$/],
    ["departure", "deployed", (i) => (i.expect.depart = departText(DEPART + MIN)), /^the plan departs .*, expected /],
    ["plan route", "deployed", (i) => (i.expect.planRoute = "southern"), /^the plan route is central, expected southern$/],
    ["plan time just under the shortest expected", "deployed", (i) => (i.status.plan.totalS = 34 * 3600 - 1), /^the plan time is 33 h 59 min 59 s, expected 34 h to 40 h$/],
    ["plan time just over the longest expected", "deployed", (i) => (i.status.plan.totalS = 40 * 3600 + 60), /^the plan time is 40 h 1 min, expected 34 h to 40 h$/],
    ["stops: one short of those expected", "deployed", (i) => (i.expect.stops = 6), /^the plan route has 5 stops, expected 6$/],
    ["what the page shows, against the expected", "deployed", (i) => Object.assign(i.expect, { showDeparture: true, showStops: "always", stopDetail: "exact" }), /^TRACK_(SHOW_DEPARTURE|SHOW_STOPS|STOP_DETAIL) is (false|after-start|name) on the server, expected/],
    ["no routes", "deployed", (i) => (i.servedPlan.routes = []), /^the served plan has no routes$/],
    ["the plan route is not among them", "deployed", (i) => i.servedPlan.routes.shift(), /^the plan route, central, is not among the served routes \(northern, southern\)$/],
    ["line starts away from the plan's start", "deployed", (i) => (i.servedPlan.routes[1].line = [northOf(GARAGE, 0.32), HOTEL]), /northern line's start is 0\.3 mi from the start/],
    ["line ends away from the plan's finish", "deployed", (i) => (i.servedPlan.routes[0].line = [GARAGE, northOf(HOTEL, 0.37)]), /central line's end is 0\.4 mi from the finish/],
    ["empty line", "deployed", (i) => (i.servedPlan.routes[0].line = []), /not at/],
    ["disabled", "deployed", (i) => (i.status.enabled = false), /switched off/],
    ["hidden", "deployed", (i) => (i.status.hidden = true), /hidden by the operator/],
    ["car hides", "deployed", (i) => (i.status.carHiddenBy = [B.id]), /off on BBBBBB \(spare\)/],
    ["forced start", "deployed", (i) => (i.status.overrides.start = DEPART), /start is forced/],
    ["forced finish", "deployed", (i) => (i.status.overrides.finish = DEPART), /finish is forced/],
    ["unfinish", "deployed", (i) => (i.status.overrides.noAutoFinishBefore = DEPART), /unfinish/],
    ["forced driver", "deployed", (i) => (i.status.overrides.driver = "Joe"), /driver is forced/],
    ["banner", "clean", (i) => (i.status.overrides.note = "hello"), /banner is left over/],
    ["window set by hand", "clean", (i) => (i.status.overrides.liveFrom = DEPART - 3 * H), /set by hand/],
    ["window not the default", "clean", (i) => (i.status.liveUntil -= 1), /public window is/],
    ["rehearsal: window closed", "rehearsal", (i) => (i.status.liveUntil = i.now), /not open for the test/],
    ["rehearsal: no banner", "rehearsal", (i) => (i.status.overrides.note = null), /no test banner/],
    ["rehearsal: banner not a test", "rehearsal", (i) => (i.status.overrides.note = "Go!"), /does not say it is a test/],
    ["speed", "deployed", (i) => (i.expect.showSpeed = false), /showSpeed is true, wanted false/],
    ["delay", "deployed", (i) => (i.status.overrides.delayS = 60), /delayS is 60/],
    ["estimate", "deployed", (i) => (i.status.overrides.etaMode = "plan"), /etaMode is plan/],
    ["cadence: the server's default", "deployed", (i) => (i.status.cfg.hbS = 60), /^phone cadence hbS is 60, wanted 30$/],
    ["cadence: the expected one", "deployed", (i) => (i.expect.cadence = { hbS: 60 }), /^phone cadence hbS is 30, wanted 60$/],
    ["page paused", "deployed", (i) => (i.feed.state = "paused"), /public page is "paused"/],
    ["page not pre", "deployed", (i) => (i.feed.state = "live"), /says "live" before/],
    ["public start", "window", (i) => (i.status.start = DEPART - H), /has a public start/],
    ["feed start", "window", (i) => (i.feed.start = DEPART - H), /page has a start/],
    ["public finish", "window", (i) => (i.status.finish = DEPART - H), /has a finish/],
    ["points on the last day", "clean", (i) => (i.status.store.points = 1), /1 fixes are stored/],
    ["run at the start", "start", (i) => (i.status.run = { start: DEPART - H, finish: null }), /drive is on record/],
    ["no phone", "deployed", (i) => { delete i.expect.devices; i.status.devices = []; }, /^0 phones are approved, wanted at least 1$/],
    ["an expected phone is missing", "deployed", (i) => (i.status.devices[1].approved = false), /expected phone device-B.* not approved/],
    ["a phone too many", "deployed", (i) => i.status.devices.push(phone({ id: "x".repeat(16), code: "CCCCCC" }, i.now)), /CCCCCC is approved but not expected/],
    ["no primary", "deployed", (i) => (i.status.devices[0].primary = false), /0 phones are primary/],
    ["wrong primary", "deployed", (i) => (i.expect.primary = "BBBBBB"), /primary is AAAAAA/],
    ["share off", "deployed", (i) => (i.status.devices[0].share = false), /"Share live" is off/],
    ["old app, against the expected", "deployed", (i) => (i.status.devices[1].app = "1.3.3"), /app 1\.3\.3, wanted 1\.3\.4/],
    ["the phones run different versions", "deployed", (i) => { delete i.expect.app; i.status.devices[1].app = "1.3.3"; }, /^the phones run different versions of the app: AAAAAA 1\.3\.4, BBBBBB 1\.3\.3$/],
    ["a rehearsal in the real run's window", "rehearsal", (i) => { i.now = i.status.now = i.feed.now = DEPART - 3 * H; Object.assign(i.status, { liveFrom: i.now - MIN, liveUntil: i.now + 6 * H }); Object.assign(i.status.overrides, { liveFrom: i.now - MIN, liveUntil: i.now + 6 * H }); }, /^the public window of the real run is open: this is no rehearsal$/],
    ["location while in use", "deployed", (i) => (i.status.devices[1].st.bg = "wheninuse"), /"wheninuse"/],
    ["a phone that says nothing of its location", "deployed", (i) => delete i.status.devices[1].st, /not reported/],
    ["run active", "start", (i) => (i.status.devices[0].run = { id: 1, active: true }), /already started/],
    ["silent 90 s at the window", "window", (i) => (i.status.devices[0].lastSeen = i.now - 90 * S), /last heard/],
    ["health not ok", "deployed", (i) => (i.status.health.ok = false), /own health/],
    ["bad lines", "deployed", (i) => (i.status.health.badLines = 1), /1 stored lines/],
    ["engine error", "deployed", (i) => (i.status.health.engineError = "boom"), /engine error: boom/],
    ["store error", "deployed", (i) => (i.status.store.lastError = "EIO"), /store error: EIO/],
    ...["storeFailed", "rejected", "futurePoints", "badFields"].map((k): [string, string, (i: any) => void, RegExp] => [k, "deployed", (i) => (i.status.sinceBoot[k] = 1), new RegExp(`${k} is 1`)]),
    ["node", "deployed", (i) => (i.status.proc.node = "v22.1.0"), /Node v22/],
    ["memory at 60%", "deployed", (i) => (i.status.proc.rssMb = 0.6 * 512), /memory/],
    ["disk at 500 MB", "deployed", (i) => (i.status.proc.diskFreeMb = 500), /500 MB of disk/],
    ["uptime at 10 min", "deployed", (i) => (i.status.proc.uptimeS = 600), /started 10 min ago/],
    ["rejection", "deployed", (i) => (i.status.proc.rejections = 1), /1 unhandled/],
  ];
  for (const [name, phase, spoil, reason] of bad) {
    test(`NO-GO: ${name}`, () => {
      const f = pre(phase, spoil);
      assert.ok(noGo(f).length > 0, "a NO-GO");
      for (const t of noGo(f)) assert.match(t, reason);
      assert.equal(rules.preflightVerdict(f).code, 1);
      for (const x of f) if (x.level === "NO-GO") assert.ok(x.fix, `a fix for: ${x.text}`);
    });
  }

  const fine: [string, string, (i: any) => void][] = [
    ["health just under 3 s", "deployed", (i) => (i.reach[0].ms = 2999)],
    ["plan time exactly the shortest expected", "deployed", (i) => (i.status.plan.totalS = 34 * 3600)],
    ["plan time exactly the longest expected", "deployed", (i) => (i.status.plan.totalS = 40 * 3600)],
    ["one plan time expected, written as hours and minutes", "deployed", (i) => { i.expect.planHours = "36:12"; i.status.plan.totalS = 36 * 3600 + 12 * 60; }],
    ["stops exactly as expected", "deployed", (i) => (i.expect.stops = 5)],
    ["the expected departure, route and page", "deployed", (i) => Object.assign(i.expect, { depart: departText(DEPART), planRoute: "central", showDeparture: false, showStops: "after-start", stopDetail: "name" })],
    ["the served plan with no stops (they come with the run)", "deployed", (i) => i.servedPlan.routes.forEach((r: any) => (r.stops = []))],
    ["one route only", "deployed", (i) => (i.servedPlan.routes.length = 1)],
    ["the sample plan, after the deploy", "deployed", (i) => (i.status.plan.sample = true)],
    ["a rehearsal on the sample plan, whenever its departure was", "rehearsal", (i) => { i.status.plan.sample = true; i.status.plan.depart = DEPART - 300 * 24 * H; }],
    ["this computer's settings give another plan, the expected revision is the server's", "deployed", (i) => (i.localPlan.plan.rev = "rev-2")],
    ["this computer's settings cannot be used, the expected revision is the server's", "deployed", (i) => (i.localPlan = { ok: false, problems: ['TRACK_DEPART: "x" is not a time with its zone.'] })],
    ["no app version expected, every phone on the same one", "deployed", (i) => delete i.expect.app],
    ["silent 89 s at the start", "start", (i) => (i.status.devices[0].lastSeen = i.now - 89 * S)],
    ["silent for hours tonight", "deployed", (i) => (i.status.devices[0].lastSeen = i.now - 9 * H)],
    ["points tonight", "deployed", (i) => (i.status.store.points = 500)],
    ["memory just under 60%", "deployed", (i) => (i.status.proc.rssMb = 0.6 * 512 - 1)],
    ["disk just over 500 MB", "deployed", (i) => (i.status.proc.diskFreeMb = 501)],
    ["uptime just over 10 min", "deployed", (i) => (i.status.proc.uptimeS = 601)],
    ["no process numbers (1.0.6)", "deployed", (i) => delete i.status.proc],
    ["no --expect", "deployed", (i) => (i.expect = {})],
    ["a pending phone", "deployed", (i) => i.status.devices.push(phone({ id: "x".repeat(16), code: "CCCCCC" }, i.now, { approved: false }))],
    ["no driver", "deployed", (i) => (i.status.devices[0].driver = null)],
    ["manual list not confirmed", "deployed", (i) => (i.confirm = false)],
  ];
  for (const [name, phase, spoil] of fine) {
    test(`GO: ${name}`, () => {
      const f = pre(phase, spoil);
      assert.deepEqual(noGo(f), []);
      assert.equal(rules.preflightVerdict(f).code, 0);
    });
  }

  test("what needs --expect is said to be not checked", () => {
    const t = warns(pre("deployed", (i) => (i.expect = {})));
    for (const re of [/server version not checked/, /plan revision not checked/, /showSpeed not checked/, /delayS not checked/, /etaMode not checked/, /Node version not checked/, /memory not checked/, /which phones are approved is not checked/, /app version not checked/]) {
      assert.ok(t.some((x) => re.test(x)), String(re));
    }
  });

  test("warnings: a pending phone, no driver, the list not read", () => {
    const t = warns(pre("deployed", (i) => {
      i.confirm = false;
      i.status.devices[0].driver = null;
      i.status.devices.push(phone({ id: "x".repeat(16), code: "CCCCCC" }, i.now, { approved: false }));
    }));
    assert.equal(t.length, 3);
  });

  const unknown: [string, (i: any) => void][] = [
    ["no answer at all", (i) => i.reach.forEach((p: any) => Object.assign(p, { status: null, error: "ENOTFOUND" }))],
    ["no status", (i) => Object.assign(i, { status: null, statusError: "TRACK_ADMIN_KEY is not set" })],
    ["a status of another shape", (i) => (i.status = { ok: true })],
    ["no feed", (i) => Object.assign(i, { feed: null, feedError: "HTTP 503" })],
    ["no served plan", (i) => Object.assign(i, { servedPlan: null })],
    ["this computer's settings cannot be used and no revision is expected", (i) => { delete i.expect.planRev; i.localPlan = { ok: false, problems: ["TRACK_STOPS: x"] }; }],
    ["no local plan at all, and no revision expected", (i) => { delete i.expect.planRev; i.localPlan = null; }],
    ["the server and this computer make one plan, and plan.json could not be compared", (i) => (i.servedPlanSame = null)],
    ["no git", (i) => (i.git = { error: "not a git repository" })],
    ["a page file could not be fetched", (i) => (i.files.list[0].same = null)],
    ["no page files at all", (i) => (i.files.list = [])],
  ];
  for (const [name, spoil] of unknown) {
    test(`could not tell: ${name}`, () => assert.deepEqual(rules.preflightVerdict(pre("deployed", spoil)), { word: "COULD NOT TELL", code: 2 }));
  }

  test("no status, and a page that keeps the departure to itself: what the page shows cannot be judged, and is said so", () => {
    const f = pre("deployed", (i) => {
      Object.assign(i, { status: null, statusError: "HTTP 401" });
      Object.assign(i.feed, { state: "live", plan: { ...i.feed.plan, depart: null } });
    });
    assert.ok(f.some((x) => x.unknown && x.text === 'the public page says "live", and when the run leaves is not known here'), JSON.stringify(f));
    // The departure in the --expect file is the one to go by then.
    const known = pre("deployed", (i) => {
      Object.assign(i, { status: null, statusError: "HTTP 401" });
      Object.assign(i.feed, { state: "live", plan: { ...i.feed.plan, depart: null } });
      i.expect.depart = departText(DEPART);
    });
    assert.ok(noGo(known).includes('the public page says "live" before the departure'), JSON.stringify(noGo(known)));
  });

  test("something known to be wrong outweighs something unknown", () => {
    const f = pre("deployed", (i) => { i.git = { error: "x" }; i.status.hidden = true; });
    assert.equal(rules.preflightVerdict(f).code, 1);
  });

  test("the fixes are for the server that was checked", () => {
    const f = pre("deployed", (i) => { i.flags = "--local"; i.status.hidden = true; });
    assert.ok(f.some((x) => x.fix === "node server/scripts/track-admin.mjs show --local"));
  });

  test("a reset is printed as the command wants it on 1.0.7, and a change that it would hold back is not", () => {
    const fix = (f: any[], re: RegExp): string => f.find((x) => re.test(x.text)).fix;
    const reset = "node server/scripts/track-admin.mjs reset force=true confirm=ARCHIVE   (only if this is a left-over test drive)";
    const early = (i: any): any => Object.assign(i.status, { start: DEPART - H, finish: DEPART - H + MIN });
    // Inside the public window it may be the real run, a few minutes early: the word that archives it is not printed.
    const careful = "has the car just started? Then leave it. Only if this is a left-over test drive: node server/scripts/track-admin.mjs reset force=true";
    assert.equal(fix(pre("window", early), /has a public start/), careful);
    assert.equal(fix(pre("window", early), /has a finish/), careful);
    const opens = (by: number) => fix(pre("window", (i) => { i.now = i.status.now = i.feed.now = DEPART - 3 * H + by; early(i); }), /has a public start/);
    assert.equal(opens(-1000), reset);
    assert.equal(opens(0), careful);
    assert.equal(fix(pre("clean", (i) => (i.status.store.points = 1)), /1 fixes are stored/), reset);
    assert.equal(fix(pre("clean", (i) => (i.status.overrides.noAutoFinishBefore = DEPART)), /unfinish/), reset);
    assert.equal(fix(pre("rehearsal"), /after the rehearsal/), "node server/scripts/track-admin.mjs reset force=true confirm=ARCHIVE   then   node server/scripts/track-admin.mjs set liveFrom=null liveUntil=null note=null");
    for (const key of ["start", "finish"]) {
      const forced = (more: (i: any) => void) => fix(pre("window", (i) => { i.status.overrides[key] = DEPART - H; more(i); }), new RegExp(`a ${key} is forced`));
      assert.equal(forced(() => {}), `node server/scripts/track-admin.mjs set ${key}=null`);
      assert.equal(forced(early), careful, "with a run on the public page, which the reset takes away with it");
    }
  });

  test("no reset is suggested once the departure has passed", () => {
    const f = pre("start", (i) => {
      i.now = i.status.now = i.feed.now = DEPART + H;
      i.feed = live(i.now);
      Object.assign(i.status, { start: DEPART, run: { start: DEPART, finish: null } });
      i.status.store.points = 400;
    });
    assert.ok(!f.some((x) => /reset/.test(x.fix ?? "")));
  });

  test("--expect: a misspelt key or a wrong kind of value is refused", () => {
    assert.deepEqual(rules.expectProblems(EXPECT), []);
    assert.deepEqual(rules.expectProblems({}), []);
    assert.equal(rules.expectProblems({ server: "1.0.7" }).length, 1);
    assert.equal(rules.expectProblems({ delayS: "0", etaMode: "fast" }).length, 2);
    assert.equal(rules.expectProblems([]).length, 1);
    // The run's own keys: each of the right kind, and each refused as another.
    const good = {
      depart: "2030-05-01T01:30:00-04:00", planRoute: "northern", planHours: [34, "40:30"], stops: 0, app: "2.0.0",
      cadence: { hbS: 60 }, showDeparture: true, showStops: "never", stopDetail: "exact", shiftH: 7.5, longestStopMin: 45,
    };
    assert.deepEqual(rules.expectProblems(good), []);
    for (const planHours of [36.5, "36:30"]) assert.deepEqual(rules.expectProblems({ planHours }), [], String(planHours));
    const bad = {
      depart: "2030-05-01 01:30", planRoute: "Western Route", planHours: [40, 34], stops: 2.5, app: "", cadence: { everyS: 5 },
      showDeparture: "yes", showStops: "sometimes", stopDetail: "all", shiftH: 0, longestStopMin: -1,
    };
    assert.deepEqual(rules.expectProblems(bad), Object.keys(bad).map((k) => `"${k}" has the wrong kind of value`));
    for (const depart of ["2030-02-30T01:30:00-05:00", "2030-05-01T24:00:00-04:00", "2100-01-01T00:00:00Z"]) assert.equal(rules.departFrom(depart), null, depart);
    assert.equal(rules.departFrom("2030-05-01T01:30:00-04:00"), Date.UTC(2030, 4, 1, 5, 30));
  });

  test("the plan file in the repository passes the plan checks, as a new server publishes it", () => {
    const plan: any = loadTrackPlan();
    const body = JSON.parse(planBodies(plan, REVEAL_DEFAULTS, { fileRev: plan.rev, sample: false }).quiet.text);
    const f = pre("deployed", (i) => {
      i.localPlan = { ok: true, plan };
      i.expect.planRev = plan.rev;
      i.servedPlan = body;
      i.feed.plan.tag = body.tag;
      i.status.plan = { rev: plan.rev, depart: plan.depart, route: plan.planRoute, totalS: plan.totalS, file: plan.rev, sample: false, stops: 5 };
      // The default window, around the departure the file has.
      Object.assign(i.status, { liveFrom: plan.depart - 3 * H, liveUntil: plan.depart + 72 * H });
    });
    assert.deepEqual(noGo(f), []);
    assert.ok(f.some((x) => x.level === "OK" && /^3 routes from the start to the finish, the plan route \(central\) among them$/.test(x.text)));
  });

  test("the server's TRACK_ settings: its plan against this computer's, and plan.json against what they make", () => {
    // The server's own code on both sides, as track-preflight.mjs uses it.
    const made = (env: Record<string, string>, reveal = REVEAL_DEFAULTS): any => {
      const r: any = planFromEnv(env);
      assert.ok(r.ok, JSON.stringify(r.problems));
      return { ...r, bodies: planBodies(r.plan, reveal, { fileRev: r.fileRev, sample: r.sample }) };
    };
    const check = (server: any, here: any, expected = false): any[] =>
      pre("deployed", (i) => {
        i.localPlan = here;
        i.servedPlan = JSON.parse(server.bodies.quiet.text);
        i.feed.plan.tag = i.servedPlan.tag;
        i.servedPlanSame = [here.bodies.quiet.text, here.bodies.open.text].includes(server.bodies.quiet.text);
        i.status.plan = { rev: server.plan.rev, depart: server.plan.depart, route: server.plan.planRoute, totalS: server.plan.totalS, file: server.fileRev, sample: server.sample, stops: 5 };
        Object.assign(i.status, { liveFrom: server.plan.depart - 3 * H, liveUntil: server.plan.depart + 72 * H });
        if (expected) i.expect.planRev = server.plan.rev;
        else delete i.expect.planRev;
      });
    const settings = { TRACK_PLAN_HOURS: "36:30" };
    const server = made(settings);
    // A plan time of its own gives the plan its own revision, the file's and "~" and 12 hex
    // digits (what the rules take apart); plan.json still names the file.
    assert.notEqual(server.plan.rev, server.fileRev);
    assert.equal(server.plan.rev.replace(/~[0-9a-f]{12}$/, ""), server.fileRev);
    assert.equal(JSON.parse(server.bodies.quiet.text).rev, server.fileRev);

    assert.deepEqual(noGo(check(server, made(settings))), [], "the same settings here");
    // None here, as when they live only at the host: told once, and the fix is the settings, or
    // the revision in the --expect file; with that one there, the revision alone is compared.
    const f = check(server, made({}));
    assert.deepEqual(noGo(f), [`the server's plan is ${server.plan.rev}, this computer's settings give ${server.fileRev}`]);
    assert.match(f.find((x) => x.level === "NO-GO").fix, /^put the server's TRACK_ settings in server\/\.env on this computer, or its plan revision in the --expect file as "planRev"/);
    const pinned = check(server, made({}), true);
    assert.deepEqual(noGo(pinned), []);
    assert.ok(pinned.some((x) => x.level === "OK" && x.text === "this computer's settings give another plan; compared with the expected revision only"));
    // The same plan, its stops shown exactly on the server: plan.json is told, by its content.
    const exact = made(settings, { ...REVEAL_DEFAULTS, stops: "always", stopDetail: "exact" });
    assert.deepEqual(noGo(check(exact, made(settings))), ["plan.json is not what this computer's settings make of the same plan: are the page's TRACK_SHOW_ settings the same here?"]);
  });
});

describe("the run is the server's: no run is built into the tools", () => {
  test("the public window and the phones' cadence are the server's own", () => {
    assert.equal(rules.WINDOW_BEFORE_MS, ENGINE_TUNING.WINDOW_BEFORE_MS);
    assert.equal(rules.WINDOW_AFTER_MS, ENGINE_TUNING.WINDOW_AFTER_MS);
    assert.deepEqual(rules.DEFAULT_CADENCE, DEFAULT_CADENCE);
    assert.equal(rules.RUN, undefined);
  });

  test("the phase by the time to the departure: over a day deployed, over 3 h clean, over 15 min window, else start; never rehearsal", () => {
    const cases: [number, string][] = [
      [24 * H + S, "deployed"],
      [24 * H, "clean"],
      [3 * H + S, "clean"],
      [3 * H, "window"],
      [15 * MIN + S, "window"],
      [15 * MIN, "start"],
      [-H, "start"],
    ];
    for (const [left, phase] of cases) assert.equal(rules.phaseFor(DEPART, DEPART - left), phase, String(left));
    assert.deepEqual(rules.PHASES, ["deployed", "rehearsal", "clean", "window", "start"]);
  });

  test("clean, run more than a day early: said, and run it again on the day", () => {
    const early = pre("clean", (i) => { i.now = i.status.now = i.feed.now = DEPART - 24 * H - S; });
    assert.ok(warns(early).includes("more than a day to go (24 h): run it again on the day"), warns(early).join(" | "));
    assert.ok(!warns(pre("clean", (i) => { i.now = i.status.now = i.feed.now = DEPART - 24 * H; })).some((t) => /more than a day/.test(t)));
  });

  test("the departure as the tools go by it: the server's, else the page's while shown, else the expected one", () => {
    const expected = { depart: departText(DEPART + H) };
    assert.equal(rules.departureOf(status(T), feed(T, { plan: { ...PLAN, depart: DEPART + MIN } }), expected), DEPART);
    assert.equal(rules.departureOf(null, feed(T, { plan: { ...PLAN, depart: DEPART + MIN } }), expected), DEPART + MIN);
    assert.equal(rules.departureOf(null, feed(T, { plan: { ...PLAN, depart: null } }), expected), DEPART + H);
    assert.equal(rules.departureOf(null, null, {}), null);
  });
});

describe("a rehearsal against a deployed server (replayRule)", () => {
  const BASE = "https://tracker.example.test";
  const DEV = "replay-track-device-01";
  /** A drive of 30 minutes, ending `at`, a minute either side, and its Start. */
  const span = (at: number) => ({ from: at - 31 * MIN, until: at + MIN, start: at - 30 * MIN });
  /** Everything right for a rehearsal long before the run, with its window closed then. */
  const base = (more: object = {}): any => {
    const now = DEPART - 48 * H;
    return { base: BASE, status: status(now), span: span(now), plan: "rev-1", confirm: "tracker.example.test", dev: DEV, args: ["--base", BASE, "--minutes", "30"], ...more };
  };
  const why = (input: any): string => {
    const r = rules.replayRule(input);
    assert.equal(r.ok, false, JSON.stringify(r));
    return r.why;
  };

  test("this computer: always, and nothing asked", () => {
    for (const host of ["http://localhost:8787", "http://127.0.0.1:9", "https://[::1]:8443"]) {
      assert.deepEqual(rules.replayRule({ base: host, status: null, log: true, dev: DEV }), { ok: true, mode: "local", after: [] }, host);
    }
  });

  test("a deployed server, in order: https, no stored log, its status read, no run, no other phone on a run", () => {
    assert.match(why(base({ base: "http://tracker.example.test" })), /over https only/);
    assert.match(why(base({ log: true })), /^a stored log is never sent to a deployed server/);
    assert.equal(why(base({ status: null, statusError: "TRACK_ADMIN_KEY is not set (looked in the environment and in server/.env)" })), "cannot check that this is safe: TRACK_ADMIN_KEY is not set (looked in the environment and in server/.env)");
    assert.equal(why(base({ status: { ok: false } })), "cannot check that this is safe: the operator status is not in the expected shape");
    const now = DEPART - 48 * H;
    assert.match(why(base({ status: status(now, { start: now - H }) })), /^a run is on the public page there \(started .*\): a made-up drive would be taken for it$/);
    const busy = status(now, { devices: [phone(A, now, { run: { id: 1, active: true } }), phone(B, now)] });
    assert.equal(why(base({ status: busy })), "phone AAAAAA has a run going there: nothing is sent while a real phone may be on the road");
    // The made-up phone's own run is no other phone's.
    const own = status(now, { devices: [phone({ id: DEV, code: "REPLAY" }, now, { run: { id: 1, active: true } }), phone(B, now)] });
    assert.equal(rules.replayRule(base({ status: own })).ok, true);
  });

  test("not close to the real run: over 6 hours before the departure, or after its window; the sample plan's departure is nobody's", () => {
    const at = (end: number, more: object = {}) => rules.replayRule(base({ span: { from: end - 31 * MIN, until: end }, status: status(end, more) }));
    assert.equal(at(DEPART - 6 * H).ok, true);
    assert.match(at(DEPART - 6 * H + S).why, /^too close to the real run \(it leaves .*\): the clean-up has to be done before its public window opens$/);
    assert.match(at(DEPART + 72 * H + 30 * MIN).why, /^too close to the real run/, "a drive that began before the window closed");
    assert.equal(at(DEPART + 72 * H + 32 * MIN).ok, true, "after the run's window");
    // Just before the window opens: too close to a run of the team's own, and nothing to a sample.
    assert.match(at(DEPART - 3 * H - 2 * MIN).why, /^too close to the real run/);
    assert.equal(at(DEPART - 3 * H - 2 * MIN, { plan: { ...status(T).plan, sample: true } }).ok, true);
  });

  test("on the plan the server runs", () => {
    assert.equal(why(base({ plan: "rev-2" })), "this computer's settings give plan rev-2, the server runs rev-1");
  });

  test("the window: closed for the whole drive, or opened by hand under a test banner; never the real run's", () => {
    const now = DEPART - 48 * H;
    const closed = rules.replayRule(base());
    assert.deepEqual(closed, {
      ok: true,
      mode: "closed",
      after: [`node server/scripts/track-admin.mjs reset force=true confirm=ARCHIVE --base ${BASE}`, `node server/scripts/track-admin.mjs unapprove ${DEV} --base ${BASE}`],
    });
    const open = (overrides: object) => status(now, { liveFrom: now - H, liveUntil: now + 5 * H, overrides: { ...status(now).overrides, ...overrides } });
    assert.equal(why(base({ status: open({}) })), "the public window of the real run is open: a made-up drive would be the run");
    assert.equal(
      why(base({ status: open({ liveFrom: now - H, liveUntil: now + 5 * H }) })),
      `the public window is open, and no banner says this is a test. Put one up first:  node server/scripts/track-admin.mjs set note="Test in progress. This is not the real run." --base ${BASE}`
    );
    const test = rules.replayRule(base({ status: open({ liveFrom: now - H, liveUntil: now + 5 * H, note: "Test in progress. This is not the real run." }) }));
    assert.deepEqual([test.ok, test.mode, test.after.at(-1)], [true, "test", `node server/scripts/track-admin.mjs set liveFrom=null liveUntil=null note=null --base ${BASE}`]);
  });

  test("under a test banner the page shows the drive only from a Start inside the window: one opened after the Start is refused, with what to do", () => {
    const now = DEPART - 48 * H;
    const banner = "Test in progress. This is not the real run.";
    const opened = (from: number): any =>
      status(now, { liveFrom: from, liveUntil: now + 6 * H, overrides: { ...status(now).overrides, liveFrom: from, liveUntil: now + 6 * H, note: banner } });
    // A drive sent at once ends now and started half an hour ago; the window was opened a minute ago.
    const late = why(base({ status: opened(now - MIN) }));
    assert.match(late, /^the drive's Start \(.+\) falls outside the public window opened by hand \(.+ to .+\), so the page would not show the drive\. /);
    assert.ok(late.endsWith(`Open the window from the Start:  node server/scripts/track-admin.mjs set liveFrom=2026-11-23T22:00:00-08:00 liveUntil=+6h --base ${BASE}   or send the drive as it happens, with --realtime`), late);
    // The minute it names takes the Start in: just inside, the drive is shown under the banner.
    assert.deepEqual([rules.replayRule(base({ status: opened(now - 30 * MIN) })).mode], ["test"]);
    assert.match(why(base({ status: opened(now - 30 * MIN + 1) })), /^the drive's Start/);
    // Driven as it happens already: that is not offered again.
    assert.ok(!why(base({ status: opened(now - MIN), args: ["--base", BASE, "--realtime"] })).includes("--realtime"));
  });

  test("read again during the drive, its own run on the public page goes on; any other run stops it", () => {
    const now = DEPART - 48 * H;
    const start = span(now).start;
    const mine = phone({ id: DEV, code: "REPLAY" }, now, { run: { id: start, active: true } });
    const opened = { liveFrom: now - H, liveUntil: now + 5 * H, overrides: { ...status(now).overrides, liveFrom: now - H, liveUntil: now + 5 * H, note: "Test in progress. This is not the real run." } };
    const again = (more: object): any => rules.replayRule(base({ status: status(now, { ...opened, ...more }) }));
    const own = again({ start, devices: [mine, phone(B, now)] });
    assert.deepEqual([own.ok, own.mode], [true, "test"]);
    const taken = /^a run is on the public page there \(started .+\): a made-up drive would be taken for it$/;
    assert.match(again({ start: start + S, devices: [mine] }).why, taken, "a run that began at another moment");
    assert.match(again({ start, devices: [{ ...mine, run: { id: start - H, active: false } }] }).why, taken, "the made-up phone is on another run");
    assert.match(again({ start, devices: [phone(B, now, { run: { id: start, active: false } })] }).why, taken, "another phone's run");
  });

  test("the word: the host name of the server, typed after --confirm; without it, the command to type", () => {
    const none = rules.replayRule(base({ confirm: null }));
    assert.deepEqual([none.ok, none.mode], [false, "closed"]);
    assert.equal(none.why, "this sends a made-up drive to tracker.example.test: say so with --confirm tracker.example.test");
    assert.equal(none.type, `node server/scripts/replay-track.mjs --base ${BASE} --minutes 30 --confirm tracker.example.test`);
    const wrong = rules.replayRule(base({ confirm: "tracker.example.org", args: ["--base", BASE, "--confirm", "tracker.example.org"] }));
    assert.equal(wrong.why, "--confirm tracker.example.org is not tracker.example.test, the server it would go to");
    assert.equal(wrong.type, `node server/scripts/replay-track.mjs --base ${BASE} --confirm tracker.example.test`, "the wrong word is not typed again");
  });
});

// ───────────────────────────── watch rules ─────────────────────────────

const T = DEPART + 10 * H;
const okFeed = (body: any, ms = 100): any => ({ ok: true, ms, status: 200, error: null, body });
const badFeed = (error = "HTTP 502"): any => ({ ok: false, ms: 100, status: 502, error, body: null });

/**
 * A watcher that is fed one look after another, from what it remembers (nothing: just started).
 * Its first look reads plan.json, as track-watch.mjs does: the served plan, with its finish.
 */
function watch(expect: object = {}, memory: any = rules.newWatchMemory(expect)) {
  let mem = memory;
  return {
    mem: () => mem,
    step(now: number, input: any): any[] {
      const plan = mem.planTag === null ? { plan: servedPlan() } : {};
      const r = rules.watchStep(mem, { control: null, expect, feed: okFeed(live(now)), ...plan, ...input, now });
      mem = r.mem;
      return noted(r.findings);
    },
  };
}
const level = (f: any[], key: string): string | undefined => f.find((x) => x.key === key)?.level;
const run = (now: number, more: object = {}): any => status(now, { start: DEPART, startKind: "latched", ...more });

/** Every 20 s from t0 for `ms`, and the findings of the last look. */
function over(w: ReturnType<typeof watch>, t0: number, ms: number, input: (now: number) => any): any[] {
  let f: any[] = [];
  for (let t = t0; t <= t0 + ms; t += 20 * S) f = w.step(t, input(t));
  return f;
}

describe("watch rules: the feed", () => {
  test("nothing wrong, nothing said", () => {
    const w = watch(EXPECT);
    assert.deepEqual(over(w, T, 10 * MIN, (now) => ({ status: run(now), health: { status: 200, body: { ok: true } } })), []);
  });

  test("unreachable with the control fine: warned at 60 s, alerted at 120 s, gone when it answers", () => {
    const w = watch();
    const down = { feed: badFeed(), control: true };
    w.step(T, down);
    assert.equal(level(w.step(T + 59 * S, down), "down"), undefined);
    assert.equal(level(w.step(T + 60 * S, down), "down"), "WARN");
    assert.equal(level(w.step(T + 119 * S, down), "down"), "WARN");
    assert.equal(level(w.step(T + 120 * S, down), "down"), "ALERT");
    assert.equal(level(w.step(T + 140 * S, {}), "down"), undefined);
  });

  test("a server that takes connections and never answers: the time counts from the first such request", () => {
    const w = watch();
    const hung = { feed: { ...badFeed("no answer in 15 s"), status: null, ms: 15_000 }, control: true };
    for (const [s, want] of [[15, undefined], [35, undefined], [55, undefined], [74, "WARN"], [114, "WARN"], [134, "ALERT"]] as const) {
      assert.equal(level(w.step(T + s * S, hung), "down"), want, `${s} s`);
    }
  });

  test("no internet here is never reported as the server", () => {
    const w = watch();
    const f = over(w, T, 10 * MIN, () => ({ feed: badFeed("ENOTFOUND"), control: false }));
    assert.equal(level(f, "down"), undefined);
    assert.equal(level(f, "net"), "WARN");
    // Back on the internet, with the server really down: its clock starts now.
    assert.equal(level(w.step(T + 10 * MIN + 20 * S, { feed: badFeed(), control: true }), "down"), undefined);
    assert.equal(level(w.step(T + 11 * MIN + 20 * S, { feed: badFeed(), control: true }), "down"), "WARN");
  });

  test("a server that was down does not read as recovered when the internet here goes as well", () => {
    const w = watch();
    over(w, T, 2 * MIN, () => ({ feed: badFeed(), control: true }));
    const f = w.step(T + 2 * MIN + 20 * S, { feed: badFeed(), control: false });
    assert.equal(level(f, "down"), "ALERT");
    assert.equal(level(w.step(T + 2 * MIN + 40 * S, { feed: badFeed(), control: true }), "down"), "ALERT");
  });

  test("what the feed last showed stands while it cannot be read", () => {
    const w = watch();
    w.step(T, { feed: okFeed(live(T, { state: "stopped", stateSince: T - 50 * MIN })) });
    assert.equal(level(w.step(T + 20 * S, { feed: badFeed(), control: true }), "stopped"), "ALERT");
  });

  for (const [name, state, why, fix, more] of [
    ["paused by a phone", "paused", /BBBBBB \(spare\)/, /^switch Share live on/, { carHiddenBy: [B.id] }],
    ["paused by the operator", "paused", /hidden by the operator/, /track-admin\.mjs show$/, { hidden: true }],
    ["off", "off", /switched off/, /track-admin\.mjs enable$/, { enabled: false }],
    ["off although enabled", "off", /does not say why/, /^the server's log, at your host; node server\/scripts\/track-admin\.mjs status$/, {}],
  ] as [string, string, RegExp, RegExp, object][]) {
    test(`${name}: alerted at 40 s, and named`, () => {
      const w = watch();
      const blank = (now: number): any => ({ feed: okFeed(feed(now, { state })) });
      w.step(T, { ...blank(T), status: run(T, more) });
      assert.equal(level(w.step(T + 39 * S, blank(T + 39 * S)), "blank"), undefined);
      const f = w.step(T + 40 * S, blank(T + 40 * S));
      assert.equal(level(f, "blank"), "ALERT");
      assert.match(f.find((x) => x.key === "blank").text, why);
      assert.match(f.find((x) => x.key === "blank").fix, fix);
      assert.equal(level(f, "vanished"), undefined, "a blank page is not a vanished start");
    });
  }

  for (const state of ["pre", "overdue"]) {
    test(`a run that goes back to ${state}: alerted at the second poll`, () => {
      const w = watch();
      w.step(T, {});
      const back = (now: number): any => ({ feed: okFeed(feed(now, { state })) });
      assert.equal(level(w.step(T + 20 * S, back(T + 20 * S)), "vanished"), undefined);
      assert.equal(level(w.step(T + 40 * S, back(T + 40 * S)), "vanished"), "ALERT");
      assert.equal(level(w.step(T + 60 * S, {}), "vanished"), undefined, "cleared when it is back");
      // A reset on purpose is let go in the end.
      const f = over(w, T + 80 * S, 31 * MIN, back);
      assert.equal(level(f, "vanished"), undefined);
    });
  }

  test("a vanished run: the car is asked before a start is set by hand", () => {
    const w = watch();
    w.step(T, {});
    const back = (now: number): any => ({ feed: okFeed(feed(now)) });
    const f = over(w, T + 20 * S, MIN, back).find((x) => x.key === "vanished");
    assert.match(f.fix, /^call the car: was Stop pressed.*ONLY if the car is already on the road: node server\/scripts\/track-admin\.mjs set start=2026-11-26T06:30:00\.000Z$/);
  });

  for (const [name, gap] of [
    ["an outage", { feed: badFeed(), control: true }],
    ["a pause", null],
  ] as [string, any][]) {
    test(`a run that vanished during ${name} of over 30 min is still told`, () => {
      const w = watch();
      w.step(T, {});
      const back = (now: number): any => ({ feed: okFeed(feed(now, { state: "overdue" })) });
      over(w, T + 20 * S, 35 * MIN, (now) => gap ?? { feed: okFeed(feed(now, { state: "paused" })) });
      const t1 = T + 36 * MIN;
      assert.equal(level(w.step(t1, back(t1)), "vanished"), undefined);
      assert.equal(level(w.step(t1 + 20 * S, back(t1 + 20 * S)), "vanished"), "ALERT");
      assert.equal(level(over(w, t1 + 40 * S, 29 * MIN, back), "vanished"), "ALERT", "for 30 min from when it was missed");
      assert.equal(level(over(w, t1 + 30 * MIN, 2 * MIN, back), "vanished"), undefined);
    });
  }

  test("a start that changes without vanishing is told once", () => {
    const w = watch();
    w.step(T, {});
    const later = (now: number): any => ({ feed: okFeed(live(now, { start: DEPART + 2 * H })) });
    const f = w.step(T + 20 * S, later(T + 20 * S));
    assert.deepEqual(f.map((x: any) => [x.key, x.level, x.once]), [["start-moved", "WARN", true]]);
    assert.deepEqual(w.step(T + 40 * S, later(T + 40 * S)), []);
  });

  test("lost with a report now and then: one warning, no all clear in between, one alert", () => {
    const w = watch();
    let said = {};
    const heardEvery = 3 * MIN;
    const messages: string[] = [];
    for (let t = 0; t <= 24 * MIN; t += 20 * S) {
      const now = T + t;
      const f = w.step(now, { feed: okFeed(live(now, { state: "lost", stateSince: T, heard: T + Math.floor(t / heardEvery) * heardEvery })) });
      const r = rules.announce(said, f, now);
      said = r.said;
      messages.push(...r.messages.map((m: any) => m.level));
    }
    assert.deepEqual(messages, ["WARN", "ALERT"]);
  });

  test("before any start nothing has vanished", () => {
    assert.equal(level(over(watch(), DEPART - H, 5 * MIN, (now) => ({ feed: okFeed(feed(now)) })), "vanished"), undefined);
  });

  // [key, feed at the moment, expected level]
  const cases: [string, string, (n: number) => any, string | undefined, object?][] = [
    ["lost, silent, under 8 min", "lost", (n) => live(n, { state: "lost", heard: n - 121 * S, stateSince: n - 8 * MIN + S }), undefined],
    ["lost, silent, 8 min", "lost", (n) => live(n, { state: "lost", heard: n - 121 * S, stateSince: n - 8 * MIN }), "WARN"],
    ["lost, silent, under 15 min", "lost", (n) => live(n, { state: "lost", heard: n - 121 * S, stateSince: n - 15 * MIN + S }), "WARN"],
    ["lost, silent, 15 min", "lost", (n) => live(n, { state: "lost", heard: n - 121 * S, stateSince: n - 15 * MIN }), "ALERT"],
    ["lost, reporting, under 10 min", "lost", (n) => live(n, { state: "lost", heard: n - 120 * S, stateSince: n - 10 * MIN + S }), undefined],
    ["lost, reporting, 10 min", "lost", (n) => live(n, { state: "lost", heard: n - 120 * S, stateSince: n - 10 * MIN }), "WARN"],
    ["lost, reporting, under 25 min", "lost", (n) => live(n, { state: "lost", heard: n - 120 * S, stateSince: n - 25 * MIN + S }), "WARN"],
    ["lost, reporting, 25 min", "lost", (n) => live(n, { state: "lost", heard: n - 120 * S, stateSince: n - 25 * MIN }), "ALERT"],
    ["lost, never heard", "lost", (n) => live(n, { state: "lost", heard: null, stateSince: n - 8 * MIN }), "WARN"],
    ["stopped, under 25 min", "stopped", (n) => live(n, { state: "stopped", stateSince: n - 25 * MIN + S }), undefined],
    ["stopped, 25 min", "stopped", (n) => live(n, { state: "stopped", stateSince: n - 25 * MIN }), "WARN"],
    ["stopped, under 45 min", "stopped", (n) => live(n, { state: "stopped", stateSince: n - 45 * MIN + S }), "WARN"],
    ["stopped, 45 min", "stopped", (n) => live(n, { state: "stopped", stateSince: n - 45 * MIN }), "ALERT"],
    ["counts from the moment shown, not from now", "stopped", (n) => live(n, { state: "stopped", asOf: n - 5 * MIN, stateSince: n - 25 * MIN }), undefined],
    // 80% of the plan's own time, which the feed always carries.
    ["finished under 80% of the plan time", "early-finish", (n) => live(n, { state: "finished", finish: DEPART + 0.8 * PLAN.totalS * S - S }), "ALERT"],
    ["finished at 80% of the plan time", "early-finish", (n) => live(n, { state: "finished", finish: DEPART + 0.8 * PLAN.totalS * S }), undefined],
    ["off route", "off-route", (n) => live(n, { route: { id: "central", offRoute: true, dim: [] } }), "WARN"],
    ["on route", "off-route", (n) => live(n), undefined],
    // Only with the shift in the --expect file: one team's long stint is another's whole plan.
    ["same driver 7 h", "driver", (n) => live(n, { driver: { name: "Joe", since: n - 7 * H } }), undefined, { shiftH: 7 }],
    ["same driver over 7 h", "driver", (n) => live(n, { driver: { name: "Joe", since: n - 7 * H - S } }), "WARN", { shiftH: 7 }],
    ["same driver for 20 h, no shift expected", "driver", (n) => live(n, { driver: { name: "Joe", since: n - 20 * H } }), undefined],
    ["stopped under 45 min, a stop of 40 planned", "stopped", (n) => live(n, { state: "stopped", stateSince: n - 45 * MIN + S }), undefined, { longestStopMin: 40 }],
    ["stopped 45 min, a stop of 40 planned", "stopped", (n) => live(n, { state: "stopped", stateSince: n - 45 * MIN }), "WARN", { longestStopMin: 40 }],
    ["stopped under 65 min, a stop of 40 planned", "stopped", (n) => live(n, { state: "stopped", stateSince: n - 65 * MIN + S }), "WARN", { longestStopMin: 40 }],
    ["stopped 65 min, a stop of 40 planned", "stopped", (n) => live(n, { state: "stopped", stateSince: n - 65 * MIN }), "ALERT", { longestStopMin: 40 }],
    ["banner", "banner", (n) => live(n, { note: "Test" }), "WARN"],
  ];
  for (const [name, key, make, want, expect] of cases) {
    test(name, () => assert.equal(level(watch(expect).step(T, { feed: okFeed(make(T)) }), key), want));
  }

  test("overdue: warned at 10 min, alerted at 30; told by the status, or by the page while it shows the departure", () => {
    // The page keeps the departure to itself and says "pre"; the operator status knows it.
    const quiet = (n: number): any => ({ feed: okFeed(feed(n, { plan: { ...PLAN, depart: null, tag: "tag-1" } })), status: status(n) });
    const shown = (n: number): any => ({ feed: okFeed(feed(n, { state: "overdue" })) });
    for (const input of [quiet, shown]) {
      for (const [ms, want] of [[10 * MIN - S, undefined], [10 * MIN, "WARN"], [30 * MIN - S, "WARN"], [30 * MIN, "ALERT"]] as const) {
        const n = DEPART + ms;
        assert.equal(level(watch().step(n, input(n)), "overdue"), want, `${input === quiet ? "status" : "feed"} ${ms}`);
      }
    }
    // Not known anywhere (no key here, and a quiet page): nothing is said.
    const n = DEPART + H;
    assert.equal(level(watch().step(n, { feed: okFeed(feed(n, { plan: { ...PLAN, depart: null, tag: "tag-1" } })) }), "overdue"), undefined);
    // The sample plan's departure is nobody's.
    assert.equal(level(watch().step(n, { ...quiet(n), status: status(n, { plan: { ...status(n).plan, sample: true } }) }), "overdue"), undefined);
  });

  test("a slow feed: over 5 s", () => {
    assert.equal(level(watch().step(T, { feed: okFeed(live(T), 5000) }), "slow"), undefined);
    assert.equal(level(watch().step(T, { feed: okFeed(live(T), 5001) }), "slow"), "WARN");
  });

  test("the finish estimate: a jump over 30 min is told, a drift is not", () => {
    const eta = (now: number, e: number): any => ({ feed: okFeed(live(now, { time: { eta: e } })) });
    for (const [by, want] of [[30 * MIN, undefined], [30 * MIN + S, "WARN"], [-30 * MIN - S, "WARN"]] as const) {
      const w = watch();
      w.step(T, eta(T, DEPART + 36 * H));
      assert.equal(level(w.step(T + 20 * S, eta(T + 20 * S, DEPART + 36 * H + by)), "eta"), want, String(by));
    }
    // 40 min later within half an hour, in small steps: a drift, however long it lasts.
    assert.equal(level(over(watch(), T, 30 * MIN, (now) => eta(now, DEPART + 36 * H + ((now - T) * 4) / 3)), "eta"), undefined);
    // An hour later over two hours: no five minutes of it are a jump.
    assert.equal(level(over(watch(), T, 2 * H, (now) => eta(now, DEPART + 36 * H + (now - T) / 2)), "eta"), undefined);
  });

  test("a changed page id, plan or banner is told once, with the field", () => {
    // The feed names the plan file; the plan's own revision is in the operator's status only.
    for (const [name, more] of [["page id", { page: "p2" }], ["plan file", { plan: { ...PLAN, rev: "rev-2" } }], ["note", { note: "x" }], ["showSpeed", { speed: { show: false } }]] as const) {
      const w = watch();
      w.step(T, {});
      const f = w.step(T + 20 * S, { feed: okFeed(live(T + 20 * S, more)) }).filter((x: any) => x.once);
      assert.equal(f.length, 1, name);
      assert.equal(f[0].level, "ALERT");
      assert.ok(f[0].text.startsWith(`${name} changed`), f[0].text);
      assert.equal(w.step(T + 40 * S, { feed: okFeed(live(T + 40 * S, more)) }).filter((x: any) => x.once).length, 0);
    }
  });

  test("a server version or plan other than the expected one is told at the first look", () => {
    const w = watch({ serverVersion: "1.0.8", planRev: "rev-2" });
    const f = w.step(T, { status: run(T) }).filter((x: any) => x.once);
    assert.deepEqual(f.map((x: any) => x.key).sort(), ["fact:plan rev", "fact:server version"]);
  });

  test("a plan changed by settings: the feed's plan file and the status's revision are not told as changes, a real change is", () => {
    // Settings give the plan a revision of its own, which only the operator's status carries;
    // the feed names the plan file. null: the page does not show the departure.
    const plan = { ...PLAN, rev: "rev-1~0123456789ab", file: "rev-1" };
    for (const depart of [DEPART, null]) {
      const w = watch({ planRev: plan.rev });
      const look = (now: number, status: any, feedPlan: any): any[] =>
        w.step(now, { status: run(now, { plan: status }), feed: okFeed(live(now, { plan: feedPlan })) }).filter((x: any) => x.once);
      const told: any[] = [];
      for (let t = T; t <= T + 2 * MIN; t += 20 * S) told.push(...look(t, plan, { ...PLAN, depart }));
      assert.deepEqual(told, [], `departure ${depart}`);
      // Other settings, then another plan file: each change told once, whichever source has it.
      const moved = { ...plan, rev: "rev-1~fedcba987654", depart: DEPART + H };
      const shown = depart === null ? null : DEPART + H;
      const keys = (f: any[]): string[] => f.map((x: any) => x.key).sort();
      assert.deepEqual(keys(look(T + 3 * MIN, moved, { ...PLAN, depart: shown })), ["fact:plan departure", "fact:plan rev"], `departure ${depart}`);
      assert.deepEqual(keys(look(T + 4 * MIN, { ...moved, rev: "rev-2", file: "rev-2" }, { ...PLAN, rev: "rev-2", depart: shown })), ["fact:plan file", "fact:plan rev"]);
      assert.deepEqual(look(T + 5 * MIN, { ...moved, rev: "rev-2", file: "rev-2" }, { ...PLAN, rev: "rev-2", depart: shown }), []);
    }
  });

  test("the watcher's own sleep is told, and its clocks start over", () => {
    const w = watch();
    w.step(T, { feed: badFeed(), control: true });
    const f = w.step(T + H, { feed: badFeed(), control: true });
    assert.ok(f.some((x) => x.key === "gap" && x.once));
    assert.equal(level(f, "down"), undefined);
    assert.ok(!watch().step(T, {}).some((x) => x.key === "gap"));

    for (const [key, input] of [
      ["net", () => ({ feed: badFeed(), control: false })],
      ["blank", (now: number) => ({ feed: okFeed(feed(now, { state: "paused" })) })],
      ["status", () => ({ statusError: "HTTP 401" })],
    ] as [string, (now: number) => any][]) {
      const s = watch();
      s.step(T, input(T));
      assert.equal(level(s.step(T + H, input(T + H)), key), undefined, `${key}: not timed while asleep`);
      assert.ok(level(over(s, T + H + 20 * S, 3 * MIN, input), key), `${key}: timed again afterwards`);
    }
    const v = watch();
    v.step(T, {});
    const back = (now: number): any => ({ feed: okFeed(feed(now)) });
    v.step(T + 20 * S, back(T + 20 * S));
    assert.equal(level(v.step(T + H, back(T + H)), "vanished"), undefined, "vanished: one look is not two");
    assert.equal(level(v.step(T + H + 20 * S, back(T + H + 20 * S)), "vanished"), "ALERT");
  });

  test("a phone's flat stretch is not timed while the watcher sleeps", () => {
    const w = watch();
    const input = (now: number, points: number): any => ({
      feed: okFeed(live(now)),
      status: run(now, { devices: [phone(A, now, { points }), phone(B, now, { points: 50 })] }),
    });
    w.step(T, input(T, 100));
    const f = w.step(T + H, input(T + H, 200));
    assert.equal(level(f, "flat:BBBBBB"), undefined);
  });
});

describe("watch rules: the operator status", () => {
  const one = (more: object, now = T): any[] => watch().step(now, { feed: okFeed(live(now)), status: run(now, more) });
  const phones = (a: object, b: object = {}, now = T): object => ({ devices: [phone(A, now, a), phone(B, now, b)] });

  const cases: [string, string, object, string | undefined][] = [
    ["location not always", "bg:BBBBBB", phones({}, { st: { bg: "wheninuse", q: 0 } }), "ALERT"],
    ["location always", "bg:BBBBBB", phones({}), undefined],
    ["silent under 10 min", "silent:BBBBBB", phones({}, { lastSeen: T - 10 * MIN + S }), undefined],
    ["silent 10 min", "silent:BBBBBB", phones({}, { lastSeen: T - 10 * MIN }), "WARN"],
    ["silent under 20 min", "silent:AAAAAA", phones({ lastSeen: T - 20 * MIN + S }), "WARN"],
    ["silent 20 min", "silent:AAAAAA", phones({ lastSeen: T - 20 * MIN }), "ALERT"],
    ["both silent is not one of them", "silent:AAAAAA", phones({ lastSeen: T - 20 * MIN }, { lastSeen: T - 2 * MIN }), undefined],
    ["silent after the finish", "silent:AAAAAA", { ...phones({ lastSeen: T - 20 * MIN }), finish: T }, undefined],
    ["queue 1,500", "queue:AAAAAA", phones({ st: { bg: "always", q: 1500 } }), undefined],
    ["queue over 1,500", "queue:AAAAAA", phones({ st: { bg: "always", q: 1501 } }), "ALERT"],
    ["memory under 75%", "rss", { proc: { uptimeS: 1, rssMb: 383 } }, undefined],
    ["heap under 80%", "heap", { proc: { uptimeS: 1, heapMb: 799, heapLimitMb: 1000 } }, undefined],
    ["heap 80%", "heap", { proc: { uptimeS: 1, heapMb: 800, heapLimitMb: 1000 } }, "WARN"],
    ["heap under 90%", "heap", { proc: { uptimeS: 1, heapMb: 899, heapLimitMb: 1000 } }, "WARN"],
    ["heap 90%", "heap", { proc: { uptimeS: 1, heapMb: 900, heapLimitMb: 1000 } }, "ALERT"],
    ["disk 500 MB", "disk", { proc: { uptimeS: 1, diskFreeMb: 500 } }, undefined],
    ["disk under 500 MB", "disk", { proc: { uptimeS: 1, diskFreeMb: 499 } }, "WARN"],
    ["disk 200 MB", "disk", { proc: { uptimeS: 1, diskFreeMb: 200 } }, "WARN"],
    ["disk under 200 MB", "disk", { proc: { uptimeS: 1, diskFreeMb: 199 } }, "ALERT"],
    ["disk not known", "disk", { proc: { uptimeS: 1, diskFreeMb: null } }, undefined],
    ["start estimated", "start-kind", { startEstimated: true, startKind: "estimated" }, "WARN"],
    ["start not locked, under 45 min", "start-kind", { start: T - 45 * MIN + S, startKind: "provisional" }, undefined],
    ["start not locked, 45 min", "start-kind", { start: T - 45 * MIN, startKind: "provisional" }, "WARN"],
    ["window closes in over 4 h", "window", { liveUntil: T + 4 * H + S }, undefined],
    ["window closes in 4 h", "window", { liveUntil: T + 4 * H }, "ALERT"],
    ["window has closed", "window", { liveUntil: T - H }, "ALERT"],
    ["window closed under 12 h ago", "window", { liveUntil: T - 12 * H + S }, "ALERT"],
    ["window closed 12 h ago: an old one", "window", { liveFrom: T - 20 * H, liveUntil: T - 12 * H }, undefined],
    ["window not open yet", "window", { liveFrom: T + H, liveUntil: T + 2 * H }, undefined],
    ["window closes, finished", "window", { liveUntil: T + H, finish: T }, undefined],
  ];
  for (const [name, key, more, want] of cases) test(name, () => assert.equal(level(one(more), key), want));

  test("memory, with the instance's size in --expect", () => {
    for (const [rssMb, want] of [[749, undefined], [750, "WARN"], [899, "WARN"], [900, "ALERT"]] as const) {
      const w = watch({ memLimitMb: 1000 });
      assert.equal(level(w.step(T, { status: run(T, { proc: { uptimeS: 1, rssMb } }) }), "rss"), want, String(rssMb));
    }
  });

  test("a time that was changed is said as a time, so that a wrong one is heard", () => {
    const w = watch();
    const over = (more: object): any => run(T, { overrides: { ...run(T).overrides, ...more } });
    w.step(T, { status: over({}) });
    const said = (more: object, now: number): string => w.step(now, { status: over(more) }).find((f) => f.key.startsWith("fact:"))?.text;
    assert.equal(said({ start: DEPART }, T + 20 * S), "start changed from automatic to Thu, Nov 26, 1:30:00 AM EST");
    assert.match(said({ start: null }, T + 40 * S), /^start changed from Thu, Nov 26, 1:30:00 AM EST to automatic$/);
    assert.match(said({ note: "x" }, T + 60 * S), /^note changed from null to "x"$/);
  });

  test("unhandled errors in the server are told as they rise, and a restart starts the count again", () => {
    const w = watch();
    const told = (rejections: number, now: number): string | undefined =>
      w.step(now, { status: run(now, { proc: { uptimeS: 1, rejections, lastRejection: "Error: boom" } }) }).find((f) => f.key === "rejections")?.text;
    assert.equal(told(3, T), undefined, "from before the watch");
    assert.equal(told(3, T + 60 * S), undefined);
    assert.equal(told(4, T + 120 * S), "1 unhandled error in the server: Error: boom");
    assert.equal(told(4, T + 180 * S), undefined);
    assert.equal(told(2, T + 240 * S), "2 unhandled errors in the server: Error: boom", "counted from nothing after a restart");
  });

  test("the archive has the whole path, however many points the server hands out at a time", async () => {
    const all = Array.from({ length: 6329 }, (_, i) => [i, i, 0]);
    const asked: number[] = [];
    const io = (bump = -1) => ({ getJson: async (url: string) => {
      const from = Number(new URL(url).searchParams.get("from"));
      asked.push(from);
      return { ok: true, body: { epoch: asked.length - 1 >= bump && bump >= 0 ? 2 : 1, from, pts: all.slice(from, from + 5000) } };
    } });
    assert.deepEqual(await watcher.wholePath("http://x", io()), { epoch: 1, from: 0, pts: all });
    assert.deepEqual(asked, [0, 5000, 6329]);
    asked.length = 0;
    assert.deepEqual(await watcher.wholePath("http://x", io(1)), { epoch: 2, from: 0, pts: all }, "another path in the middle: from the start");
    assert.deepEqual(asked, [0, 5000, 0, 5000, 6329], "what came before it is dropped");
    assert.equal(await watcher.wholePath("http://x", { getJson: async () => ({ ok: false, error: "x" }) }), null);
    assert.deepEqual(await watcher.wholePath("http://x", { getJson: async () => ({ ok: true, body: { epoch: 0, from: 0, pts: [] } }) }), { epoch: 0, from: 0, pts: [] });
  });

  test("a phone that is silent before the public window opens is not missed", () => {
    const n = DEPART - 4 * H;
    const f = watch().step(n, { feed: okFeed(feed(n)), status: status(n, phones({ lastSeen: n - H }, {}, n)) });
    assert.equal(level(f, "silent:AAAAAA"), undefined);
  });

  test("an unknown phone while an approved one has been silent for 3 min", () => {
    const stranger = phone({ id: "x".repeat(16), code: "CCCCCC" }, T, { approved: false });
    for (const [silent, want] of [[3 * MIN - S, undefined], [3 * MIN, "ALERT"]] as const) {
      const f = one({ devices: [phone(A, T, { lastSeen: T - silent }), phone(B, T), stranger] });
      assert.equal(level(f, "stranger:CCCCCC"), want, String(silent));
    }
    const gone = { ...stranger, lastSeen: T - 3 * MIN };
    assert.equal(level(one({ devices: [phone(A, T, { lastSeen: T - 10 * MIN }), gone] }), "stranger:CCCCCC"), undefined);
  });

  test("points flat on one phone while the other works: 10 and 20 min, and only while the car is live", () => {
    for (const state of ["live", "stopped"]) {
      const w = watch();
      let points = 100;
      const input = (now: number): any => ({
        feed: okFeed(live(now, { state, stateSince: now })),
        status: run(now, phones({ points: (points += 4) }, { points: 50 }, now)),
      });
      const flat = (f: any[]): string | undefined => level(f, "flat:BBBBBB");
      assert.equal(flat(over(w, T, 10 * MIN - 20 * S, input)), undefined);
      assert.equal(flat(w.step(T + 10 * MIN, input(T + 10 * MIN))), state === "live" ? "WARN" : undefined);
      const under20 = over(w, T + 10 * MIN + 20 * S, 9 * MIN + 20 * S, input);
      assert.equal(flat(under20), state === "live" ? "WARN" : undefined);
      assert.equal(flat(w.step(T + 20 * MIN, input(T + 20 * MIN))), state === "live" ? "ALERT" : undefined);
      assert.equal(level(under20, "flat:AAAAAA"), undefined);
    }
  });

  for (const [name, hasRun, text, fix] of [
    ["with a run going", { id: 1, active: true }, /the other one works$/, /location Always$/],
    ["where Start was never pressed", null, /no run is going on it/, /press Start on that phone$/],
    ["where Stop was pressed", { id: 1, active: false }, /no run is going on it/, /press Start on that phone$/],
  ] as [string, any, RegExp, RegExp][]) {
    test(`points flat on a phone ${name}: what to do`, () => {
      let points = 100;
      const f = over(watch(), T, 10 * MIN, (now) => ({ status: run(now, phones({ points: (points += 4) }, { points: 50, run: hasRun }, now)) }));
      const flat = f.find((x) => x.key === "flat:BBBBBB");
      assert.match(flat.text, text);
      assert.match(flat.fix, fix);
    });
  }

  test("queue over 300 and rising for 10 min", () => {
    const rising = (q0: number, per: number, ms: number): string | undefined => {
      const w = watch();
      let f: any[] = [];
      for (let t = 0; t <= ms; t += MIN) f = w.step(T + t, { status: run(T + t, phones({ st: { bg: "always", q: q0 + per * (t / MIN) } }, {}, T + t)) });
      return level(f, "queue:AAAAAA");
    };
    assert.equal(rising(301, 10, 9 * MIN), undefined, "not for ten minutes yet");
    assert.equal(rising(301, 10, 10 * MIN), "WARN");
    assert.equal(rising(200, 10, 10 * MIN), undefined, "300 is not over 300");
    assert.equal(rising(201, 10, 10 * MIN), "WARN");
    assert.equal(rising(400, 0, 10 * MIN), undefined, "not rising");
    assert.equal(rising(900, -10, 10 * MIN), undefined, "falling");
  });

  for (const [key, want] of [["storeFailed", "ALERT"], ["rejected", "ALERT"], ["futurePoints", "WARN"]] as const) {
    test(`${key} rising`, () => {
      const w = watch();
      const s = (now: number, n: number): any => ({ status: run(now, { sinceBoot: { ...status(now).sinceBoot, [key]: n } }) });
      assert.equal(level(w.step(T, s(T, 3)), key), undefined, "what was there before this watcher");
      assert.equal(level(w.step(T + MIN, s(T + MIN, 3)), key), undefined);
      assert.equal(level(w.step(T + 2 * MIN, s(T + 2 * MIN, 4)), key), want);
      const later = over(w, T + 2 * MIN + 20 * S, 5 * MIN, (now) => s(now, 4));
      assert.equal(level(later, key), undefined, "cleared when it has not risen for 5 min");
      assert.equal(level(w.step(T + 8 * MIN, s(T + 8 * MIN, 1)), key), want, "after a restart it counts from nothing");
    });
  }

  test("a new engine error", () => {
    const w = watch();
    const s = (now: number, engineError: string | null): any => ({ status: run(now, { health: { ok: true, engineError } }) });
    assert.equal(level(w.step(T, s(T, null)), "engine"), undefined);
    assert.equal(level(w.step(T + MIN, s(T + MIN, "boom")), "engine"), "ALERT");
    assert.equal(level(over(w, T + MIN + 20 * S, 5 * MIN, (now) => s(now, "boom")), "engine"), undefined);
  });

  test("an engine that keeps failing with the same error is no all clear", () => {
    const w = watch();
    const s = (now: number, health: any): any => ({ status: run(now, { health: { ok: false, engineError: "boom" } }), health });
    const sick = { status: 503, body: { ok: false, problems: ["engine"] } };
    const well = { status: 200, body: { ok: true } };
    w.step(T, s(T, well));
    assert.equal(level(over(w, T + 20 * S, 20 * MIN, (now) => s(now, sick)), "engine"), "ALERT");
    const t1 = T + 21 * MIN;
    assert.equal(level(w.step(t1, s(t1, { status: null, body: null, error: "no answer" })), "engine"), "ALERT", "no answer says nothing of the engine");
    assert.equal(level(w.step(t1 + 20 * S, s(t1 + 20 * S, well)), "engine"), undefined);
  });

  test("page requests turned away: over 100 in 5 min", () => {
    for (const [n, want] of [[100, undefined], [101, "WARN"]] as const) {
      const w = watch();
      const s = (now: number, publicShed: number): any => ({ status: run(now, { sinceBoot: { ...status(now).sinceBoot, publicShed } }) });
      w.step(T, s(T, 1000));
      w.step(T + MIN, s(T + MIN, 1050));
      assert.equal(level(w.step(T + 2 * MIN, s(T + 2 * MIN, 1000 + n)), "shed"), want);
      assert.equal(level(over(w, T + 2 * MIN + 20 * S, 6 * MIN, (now) => s(now, 1000 + n)), "shed"), undefined);
    }
  });

  test("restarts: told once, and alerted at two within 30 min", () => {
    const up = (now: number, uptimeS: number): any => ({ status: run(now, { proc: { uptimeS } }) });
    const w = watch();
    w.step(T, up(T, 9000));
    assert.deepEqual(w.step(T + MIN, up(T + MIN, 9060)).map((x: any) => x.key), []);
    const first = w.step(T + 2 * MIN, up(T + 2 * MIN, 20));
    assert.ok(first.some((x) => x.key === "restart" && x.once && x.level === "WARN"));
    assert.equal(level(first, "restarts"), undefined);
    // Up longer than at the last look, and still a restart.
    const second = w.step(T + 3 * MIN, up(T + 3 * MIN, 30));
    assert.equal(level(second, "restarts"), "ALERT");

    const w2 = watch();
    w2.step(T, up(T, 9000));
    w2.step(T + 2 * MIN, up(T + 2 * MIN, 20));
    over(w2, T + 2 * MIN + 20 * S, 30 * MIN, (now) => up(now, 20 + (now - T - 2 * MIN) / S));
    assert.equal(level(w2.step(T + 33 * MIN, up(T + 33 * MIN, 5)), "restarts"), undefined, "31 min apart");
  });

  test("a server that does not report its uptime: its upload count falling is a restart", () => {
    const w = watch();
    const s = (now: number, ingest: number): any => ({ status: run(now, { proc: undefined, sinceBoot: { ingest } }) });
    w.step(T, s(T, 500));
    assert.ok(!w.step(T + MIN, s(T + MIN, 510)).some((x) => x.key === "restart"));
    assert.ok(w.step(T + 2 * MIN, s(T + 2 * MIN, 3)).some((x) => x.key === "restart"));
  });

  for (const [name, more] of [
    ["server version", { serverVersion: "1.0.8" }],
    ["enabled", { enabled: false }],
    ["window until", { liveUntil: DEPART + 71 * H }],
    ["cadence hbS", { cfg: { sampleS: 5, flushS: 10, hbS: 60 } }],
    ["approved phones", { devices: [phone(A, T)] }],
    ["primary phone", { devices: [phone(A, T, { primary: false }), phone(B, T, { primary: true })] }],
    ["preview links", { previewEpoch: 1 }],
    ...(["hidden", "start", "finish", "noAutoFinishBefore", "driver", "delayS", "etaMode"] as const).map((k) => [k, { overrides: { ...status(T).overrides, [k]: "other" } }] as const),
  ] as [string, object][]) {
    test(`a changed setting is told at once: ${name}`, () => {
      const w = watch();
      w.step(T, { status: run(T) });
      const f = w.step(T + MIN, { status: run(T + MIN, more) }).filter((x: any) => x.once);
      assert.deepEqual(f.map((x: any) => [x.key, x.level]), [[`fact:${name}`, "ALERT"]]);
    });
  }

  test("an unfinish that the status only names once it is used", () => {
    const w = watch();
    const { noAutoFinishBefore: _, ...o } = status(T).overrides;
    w.step(T, { status: run(T, { overrides: o }) });
    const f = w.step(T + MIN, { status: run(T + MIN, { overrides: { ...o, noAutoFinishBefore: T } }) });
    assert.ok(f.some((x) => x.key === "fact:noAutoFinishBefore"));
  });

  test("health 503 for store or engine, twice; silence alone is not this", () => {
    const h = (problems: string[]): any => ({ health: { status: 503, body: { ok: false, problems } } });
    const w = watch();
    assert.equal(level(w.step(T, h(["store"])), "health"), undefined);
    assert.equal(level(w.step(T + 20 * S, {}), "health"), undefined);
    assert.equal(level(w.step(T + MIN, h(["engine", "silent"])), "health"), "ALERT");
    assert.equal(level(w.step(T + 80 * S, {}), "health"), "ALERT", "stands between two health polls");
    assert.equal(level(w.step(T + 2 * MIN, { health: { status: 200, body: { ok: true } } }), "health"), undefined);
    const quiet = watch();
    quiet.step(T, h(["silent"]));
    assert.equal(level(quiet.step(T + MIN, h(["silent"])), "health"), undefined);
  });

  test("health 503 because the tracker is not configured (its plan or page settings), twice: an alert", () => {
    const h = { health: { status: 503, body: { ok: false, problems: ["plan"] } } };
    const w = watch();
    assert.equal(level(w.step(T, h), "health"), undefined);
    const f = w.step(T + MIN, h);
    assert.equal(level(f, "health"), "ALERT");
    assert.match(f.find((x: any) => x.key === "health").text, /the server's health check says: plan$/);
  });

  test("preflight: a health check that says the tracker is not configured is a NO-GO that names it", () => {
    const f = pre("deployed", (i) => {
      for (const p of i.reach.filter((x: any) => x.path === "/track/health")) Object.assign(p, { status: 503, body: { ok: false, problems: ["plan"] } });
    });
    assert.ok(noGo(f).some((t) => /^\/track\/health answered 503, 503, 503 \(plan\), wanted 200 every time$/.test(t)), noGo(f).join(" | "));
  });

  test("the status cannot be read: warned after 3 min, and it clears", () => {
    const w = watch();
    w.step(T, { statusError: "HTTP 401" });
    assert.equal(level(w.step(T + 2 * MIN, { statusError: "HTTP 401" }), "status"), undefined);
    assert.equal(level(w.step(T + 3 * MIN, { statusError: "HTTP 401" }), "status"), "WARN");
    assert.equal(level(w.step(T + 3 * MIN + 20 * S, {}), "status"), "WARN", "stands between two status polls");
    assert.equal(level(w.step(T + 4 * MIN, { status: run(T + 4 * MIN) }), "status"), undefined);
  });

  test("page files: gone twice, or changed, in one line however many", () => {
    const w = watch();
    const file = (sha: string | null): any => ({ files: ["track.js", "track.css"].map((name) => ({ name, sha, error: sha ? null : "HTTP 404" })) });
    assert.deepEqual(w.step(T, file("a")), []);
    assert.equal(level(w.step(T + 20 * S, file(null)), "files"), undefined);
    const gone = w.step(T + 40 * S, file(null));
    assert.deepEqual(gone.map((x: any) => [x.level, x.text]), [["ALERT", "page files cannot be fetched (HTTP 404): track.js, track.css"]]);
    assert.deepEqual(w.step(T + MIN, file("a")), []);
    const f = w.step(T + 2 * MIN, file("b"));
    assert.deepEqual(f.map((x: any) => [x.key, x.level, x.once, x.text]), [["files-changed", "ALERT", true, "page files have changed: track.js, track.css"]]);
    assert.deepEqual(w.step(T + 3 * MIN, file("b")), []);
  });

  test("the memory handed in is not changed", () => {
    const mem = rules.newWatchMemory();
    const copy = structuredClone(mem);
    rules.watchStep(mem, { now: T, feed: okFeed(live(T)), control: null, status: run(T) });
    assert.deepEqual(mem, copy);
  });

  test("the hourly line", () => {
    const w = watch();
    const f = w.step(T, { status: run(T), feed: okFeed(live(T, { note: "Test" })) });
    const line = rules.stateLine(w.mem(), f);
    assert.match(line, /page "live"; 100 mi done.*AAAAAA 10 s ago.*server 1\.0\.7.*OPEN: a banner/);
    assert.match(rules.stateLine(rules.newWatchMemory(), []), /not been read yet; public only; nothing open/);
  });
});

describe("watch rules: the end of the drive", () => {
  const FINISH = "node server/scripts/track-admin.mjs set finish=<the time the car stopped at the hotel> force=true";
  const EXTEND = "node server/scripts/track-admin.mjs set liveUntil=+24h";
  /** Friday, 10:43 AM at the hotel. */
  const ARRIVED = DEPART + 36 * H + 13 * MIN;
  /** So many miles east of the hotel. */
  const out = (mi: number): object => ({ lat: PLAN_END.lat, lon: PLAN_END.lon + mi / 57.42 });
  /** The page with `left` miles to go, and a position of just now. */
  const toGo = (now: number, left: number, more: object = {}): any =>
    live(now, { mi: { done: 2817 - left, left }, pos: { ...out(left), hdg: null, t: now }, time: { eta: now + left * MIN }, ...more });
  /** The same with the last position at `t`, and nothing since. */
  const lostAt = (now: number, left: number, t: number, more: object = {}): any =>
    toGo(now, left, { state: "lost", stateSince: t, heard: t, pos: { ...out(left), hdg: null, t }, time: { eta: t + left * MIN }, ...more });
  const page = (body: any): any => ({ feed: okFeed(body) });
  const found = (f: any[], key: string): any => f.find((x) => x.key === key);
  /** What the watcher remembers, written down and read back. */
  const readBack = (w: ReturnType<typeof watch>) => watch({}, JSON.parse(JSON.stringify(w.mem())));
  /** Every 20 s from t0 for `ms`: the keys of everything that was found. */
  const keys = (w: ReturnType<typeof watch>, t0: number, ms: number, input: (now: number) => any): string[] => {
    const all = new Set<string>();
    for (let t = t0; t <= t0 + ms; t += 20 * S) for (const x of w.step(t, input(t))) all.add(x.key);
    return [...all];
  };

  describe("arrival: the car looks arrived, and there is no finish", () => {
    for (const [left, ms, want] of [
      [0, 10 * MIN, "ALERT"],
      [1.5, 10 * MIN, "ALERT"],
      [1.6, 10 * MIN, undefined],
      [1.6, 30 * MIN, "ALERT"],
      [5, 30 * MIN, "ALERT"],
      [5.1, 3 * H, undefined],
    ] as const) {
      test(`${left} mi to go for ${ms / MIN} min: ${want ?? "nothing"}`, () => {
        const w = watch();
        assert.deepEqual(keys(w, ARRIVED, ms - 20 * S, (now) => page(toGo(now, left))).filter((k) => k === "arrival"), []);
        assert.equal(level(w.step(ARRIVED + ms, page(toGo(ARRIVED + ms, left))), "arrival"), want);
      });
    }

    test("what is said, and what to do about it", () => {
      const f = found(over(watch(), ARRIVED, 12 * MIN, (now) => page(toGo(now, 0.4))), "arrival");
      assert.equal(f.text, "the car looks arrived but no finish is recorded (0.4 mi to go for 12 min): ask the crew");
      assert.equal(f.fix, `ask the crew when the car stopped at the hotel, then: ${FINISH}   (written like 2026-11-27T10:43:00-08:00, which is Pacific time)`);
    });

    test("in summer the minute is written with that day's offset", () => {
      // Saturday 3 July 2027, 10:43 AM at the hotel: Pacific daylight time, seven hours behind UTC.
      const july = Date.UTC(2027, 6, 3, 17, 43, 0);
      const f = found(over(watch(), july, 12 * MIN, (now) => page(toGo(now, 0.4))), "arrival");
      assert.equal(f.fix, `ask the crew when the car stopped at the hotel, then: ${FINISH}   (written like 2027-07-03T10:43:00-07:00, which is Pacific time)`);
    });

    // [what, how long ago the projected finish was, miles to go, heard so long ago, expected]
    const late: [string, number, number, number | null, string | undefined][] = [
      ["passed under 20 min ago, silent", 20 * MIN - S, 100, H, undefined],
      ["passed 20 min ago, silent", 20 * MIN, 100, H, "ALERT"],
      ["passed 20 min ago, silent under 5 min", 20 * MIN, 100, 5 * MIN - S, undefined],
      ["passed 20 min ago, silent for 5 min", 20 * MIN, 100, 5 * MIN, "ALERT"],
      ["passed 20 min ago, never heard", 20 * MIN, 100, null, "ALERT"],
      ["passed 20 min ago, reporting, 30 miles out", 20 * MIN, 30, 5 * S, "ALERT"],
      ["passed 20 min ago, reporting, further out", 20 * MIN, 30.1, 5 * S, undefined],
      ["still to come, silent for hours", -MIN, 100, 3 * H, undefined],
    ];
    for (const [name, ago, left, heard, want] of late) {
      test(`the projected finish ${name}: ${want ?? "nothing"}`, () => {
        const more = { time: { eta: ARRIVED - ago }, heard: heard === null ? null : ARRIVED - heard };
        assert.equal(level(watch().step(ARRIVED, page(lostAt(ARRIVED, left, ARRIVED - 2 * H, more))), "arrival"), want);
      });
    }

    test("once told of a silent car, a report alone is no all clear: a new position is, or a finish", () => {
      const silent = (now: number, heard: number): any => page(lostAt(now, 40, ARRIVED - 90 * MIN, { heard }));
      for (const over of [toGo(ARRIVED + 60 * S, 25), toGo(ARRIVED + 60 * S, 0, { state: "finished", finish: ARRIVED })]) {
        const w = watch();
        assert.equal(level(w.step(ARRIVED, silent(ARRIVED, ARRIVED - 90 * MIN)), "arrival"), "ALERT");
        assert.equal(level(w.step(ARRIVED + 20 * S, silent(ARRIVED + 20 * S, ARRIVED + 15 * S)), "arrival"), "ALERT");
        assert.equal(level(w.step(ARRIVED + 60 * S, page(over)), "arrival"), undefined);
      }
    });

    for (const [name, body] of [
      ["before the start", (n) => feed(n)],
      ["overdue", (n) => feed(n, { state: "overdue" })],
      ["hidden", (n) => feed(n, { state: "paused" })],
      ["switched off", (n) => feed(n, { state: "off" })],
      ["finished", (n) => toGo(n, 0, { state: "finished", finish: ARRIVED })],
    ] as [string, (n: number) => any][]) {
      test(`never: ${name}`, () => {
        const w = watch();
        // Not even when it was about to be told.
        over(w, ARRIVED, 9 * MIN, (now) => page(toGo(now, 0.4)));
        assert.ok(!keys(w, ARRIVED + 9 * MIN + 20 * S, 3 * H, (now) => page(body(now))).includes("arrival"));
      });
    }

    test("never when the finish is recorded and the page, which runs late, does not show it yet", () => {
      const w = watch();
      const body = (now: number): any => toGo(now, 0.4, { asOf: now - 10 * MIN, pos: { ...out(0.4), t: now - 10 * MIN } });
      assert.ok(!keys(w, ARRIVED, 30 * MIN, (now) => ({ ...page(body(now)), status: run(now, { finish: ARRIVED, finishBy: "near" }) })).includes("arrival"));
      // But an old status says nothing about now.
      assert.equal(level(over(w, ARRIVED + 30 * MIN + 20 * S, 3 * MIN, (now) => page(body(now))), "arrival"), "ALERT");
    });

    test("hidden on the last mile: nothing is said meanwhile, and at once when the page is back without a finish", () => {
      const w = watch();
      over(w, ARRIVED, 2 * MIN, (now) => page(toGo(now, 1.2)));
      const t1 = ARRIVED + 2 * MIN + 20 * S;
      assert.ok(!keys(w, t1, 10 * MIN, (now) => ({ ...page(feed(now, { state: "paused" })), status: run(now, { hidden: true }) })).includes("arrival"));
      const back = t1 + 10 * MIN + 20 * S;
      assert.equal(level(w.step(back, page(toGo(back, 0.2))), "arrival"), "ALERT");
      // With a finish there is nothing to say.
      assert.equal(level(w.step(back + 20 * S, page(toGo(back + 20 * S, 0, { state: "finished", finish: ARRIVED }))), "arrival"), undefined);
    });

    /** Miles to go so long before the door: 70 mph, then the last 5 miles in `city`, the last 1.5 of them in `street`. */
    const approach = (city: number, street: number) => (before: number): number => {
      const left = before <= street ? (1.5 * before) / street : before <= city ? 1.5 + (3.5 * (before - street)) / (city - street) : 5 + (70 * (before - city)) / H;
      return Math.round(left * 10) / 10;
    };

    for (const [city, street] of [[8.4, 2.5], [15, 5], [20, 6], [20, 9.5], [29, 9.5]]) {
      test(`a normal arrival, 20 s by 20 s: the last 5 miles in ${city} min, the last 1.5 in ${street}`, () => {
        const miles = approach(city * MIN, street * MIN);
        // The finish is recorded within 200 m of the hotel.
        const input = (now: number): any => {
          const left = miles(ARRIVED - now);
          const done = left <= 0.1;
          const status = run(now, { finish: done ? ARRIVED : null, finishBy: done ? "near" : null, run: { start: DEPART, finish: done ? ARRIVED : null } });
          const body = done ? toGo(now, 0, { state: "finished", finish: ARRIVED }) : toGo(now, left);
          return { ...page(body), ...((now / S) % 60 === 0 ? { status } : {}) };
        };
        assert.deepEqual(keys(watch(), ARRIVED - 80 * MIN, 140 * MIN, input), []);
      });
    }

    test("a finish that is recorded only five minutes after the car came to stand: nothing", () => {
      const miles = approach(18 * MIN, 5 * MIN);
      const input = (now: number): any => {
        const still = ARRIVED - 90 * S; // it parks half a mile out, and stands
        const left = miles(ARRIVED - Math.min(now, still));
        if (now >= still + 5 * MIN) return page(toGo(now, 0, { state: "finished", finish: still }));
        return page(now < still ? toGo(now, left) : toGo(now, left, { state: now - still < 2 * MIN ? "live" : "stopped", stateSince: still, pos: { ...out(left), t: still } }));
      };
      assert.deepEqual(keys(watch(), ARRIVED - H, 2 * H, input), []);
    });

    test("a finish that is missed at the end of a normal arrival: told after 10 min, again every 15, and over with the finish", () => {
      const miles = approach(15 * MIN, 5 * MIN);
      const parked = ARRIVED - MIN; // 0.3 mi out, the last fix at speed: no rule of the server's finishes it
      const set = ARRIVED + 52 * MIN;
      const w = watch();
      let said = {};
      const told: [string, number][] = [];
      for (let t = ARRIVED - 30 * MIN; t <= set + 5 * MIN; t += 20 * S) {
        const body = t < parked ? toGo(t, miles(ARRIVED - t)) : t < set ? lostAt(t, 0.3, parked, { heard: t }) : toGo(t, 0, { state: "finished", finish: ARRIVED });
        const r = rules.announce(said, w.step(t, page(body)).filter((x: any) => x.key === "arrival"), t);
        said = r.said;
        for (const m of r.messages) told.push([m.level, (t - (ARRIVED - 5 * MIN)) / MIN]);
      }
      // (Counted from the last mile and a half, at the first look that shows it.)
      assert.deepEqual(told, [["ALERT", 10], ["ALERT", 25], ["ALERT", 40], ["ALERT", 55], ["CLEAR", 57]]);
    });

    test("started again: what a saved memory timed goes on", () => {
      for (const [left, ms] of [[1.4, 10 * MIN], [4.8, 30 * MIN]] as const) {
        const w = watch();
        over(w, ARRIVED, ms / 2, (now) => page(toGo(now, left)));
        const again = readBack(w);
        assert.equal(level(over(again, ARRIVED + ms / 2 + 20 * S, ms / 2 - 40 * S, (now) => page(toGo(now, left))), "arrival"), undefined);
        assert.equal(level(again.step(ARRIVED + ms, page(toGo(ARRIVED + ms, left))), "arrival"), "ALERT");
      }
    });

    test("started again from nothing: a parked car is told at the first look, a moving one is timed anew", () => {
      assert.equal(level(watch().step(ARRIVED, page(lostAt(ARRIVED, 0.4, ARRIVED - 10 * MIN, { time: { eta: ARRIVED } }))), "arrival"), "ALERT");
      assert.equal(level(watch().step(ARRIVED, page(lostAt(ARRIVED, 0.4, ARRIVED - 10 * MIN + S, { time: { eta: ARRIVED } }))), "arrival"), undefined);
      const w = watch();
      assert.equal(level(over(w, ARRIVED, 10 * MIN - 20 * S, (now) => page(toGo(now, 0.4))), "arrival"), undefined);
      assert.equal(level(w.step(ARRIVED + 10 * MIN, page(toGo(ARRIVED + 10 * MIN, 0.4))), "arrival"), "ALERT");
    });

    test("the watcher's own sleep does not start it over", () => {
      const w = watch();
      w.step(ARRIVED, page(toGo(ARRIVED, 0.4)));
      assert.equal(level(w.step(ARRIVED + H, page(toGo(ARRIVED + H, 0.4))), "arrival"), "ALERT");
    });

    test("a page that is blank because Share live went off with the finish missing: the finish first", () => {
      const w = watch();
      over(w, ARRIVED, MIN, (now) => page(toGo(now, 0.4)));
      const off = (now: number): any => ({ ...page(feed(now, { state: "paused" })), status: run(now, { carHiddenBy: [A.id] }) });
      const f = found(over(w, ARRIVED + 80 * S, MIN, off), "blank");
      assert.match(f.fix, /^first the finish, if the car has arrived: ask the crew/);
      assert.ok(f.fix.includes(FINISH) && /then switch Share live on/.test(f.fix));
      // With the finish recorded, or a car that has not been near the hotel, as ever.
      for (const [left, more] of [[0.4, { finish: ARRIVED }], [900, {}]] as [number, object][]) {
        const v = watch();
        over(v, ARRIVED, MIN, (now) => page(toGo(now, left)));
        const blank = (now: number): any => ({ ...page(feed(now, { state: "paused" })), status: run(now, { carHiddenBy: [A.id], ...more }) });
        assert.match(found(over(v, ARRIVED + 80 * S, MIN, blank), "blank").fix, /^switch Share live on/);
      }
    });
  });

  describe("the public window closes on a run without a finish", () => {
    /** The finding, with the window closing in three hours unless `more` says otherwise. */
    const win = (w: ReturnType<typeof watch>, now: number, body: any, more: object = {}): any =>
      found(w.step(now, { ...page(body), status: run(now, { liveUntil: now + 3 * H, ...more }) }), "window");
    const finishOnly = (f: any): void => {
      assert.equal(f.level, "ALERT");
      assert.match(f.text, /near the hotel: do NOT extend it$/);
      assert.match(f.fix, /^do NOT extend the window.*: ask the crew when the car stopped at the hotel, then: /);
      assert.ok(f.fix.includes(FINISH), f.fix);
      assert.ok(!f.fix.includes("liveUntil"), f.fix);
    };
    const extendOnly = (f: any): void => assert.deepEqual([f.level, f.fix], ["ALERT", EXTEND]);
    const asksFirst = (f: any): void => {
      assert.match(f.fix, /^call the car\. If it has been at the hotel, do NOT extend the window: ask the crew.* {3}Only if it is still on the road may the window be made longer$/);
      assert.ok(f.fix.includes(FINISH) && !f.fix.includes("liveUntil"), f.fix);
    };

    test("plainly on the road: the window is extended", () => {
      for (const body of [toGo(T, 1800), toGo(T, 31), toGo(T, 1800, { state: "stopped", stateSince: T - 10 * MIN }), lostAt(T, 1800, T - 5 * H)]) extendOnly(win(watch(), T, body));
      extendOnly(win(watch(), T, toGo(T, 1800), { liveUntil: T - H }));
      assert.match(win(watch(), T, toGo(T, 1800), { liveUntil: T - H }).text, /^the public window has closed and the run is not finished$/);
    });

    // [what shows that the car has been near the hotel, in the feed, in the status]
    const evidence: [string, any, object][] = [
      ["5 mi to go", toGo(ARRIVED, 5), {}],
      ["within 10 km of the hotel", toGo(ARRIVED, 8, { pos: { ...out(6.1), t: ARRIVED } }), {}],
      ["a finish on the page", toGo(ARRIVED, 0, { state: "finished", finish: ARRIVED - MIN, mi: null, pos: null }), {}],
      ["a finish in the preview, after the window closed", lostAt(ARRIVED, 60, ARRIVED - 2 * H), { run: { start: DEPART, finish: ARRIVED - MIN }, liveUntil: ARRIVED - 2 * H }],
    ];
    for (const [name, body, more] of evidence) {
      test(`${name}: the finish is asked for, and the window left alone`, () => finishOnly(win(watch(), ARRIVED, body, more)));
    }

    for (const [name, body, more] of evidence) {
      test(`${name}: still known when the car has driven on, and from a saved memory`, () => {
        const w = watch();
        w.step(ARRIVED, { ...page(body), status: run(ARRIVED, more) });
        // As if it were on the road again, on another route: 900 miles out, and moving.
        const t1 = ARRIVED + 20 * S;
        const drivenOn = (now: number): any => toGo(now, 900);
        finishOnly(win(w, t1, drivenOn(t1)));
        finishOnly(win(readBack(w), t1 + MIN, drivenOn(t1 + MIN)));
        finishOnly(win(w, t1 + 20 * H, drivenOn(t1 + 20 * H), { liveUntil: t1 + 19 * H }));
      });
    }

    test("a finish in the status that was taken back again", () => {
      const w = watch();
      w.step(ARRIVED, { ...page(lostAt(ARRIVED, 60, ARRIVED - H)), status: run(ARRIVED, { finish: ARRIVED - MIN, finishBy: "admin" }) });
      finishOnly(win(w, ARRIVED + MIN, lostAt(ARRIVED + MIN, 60, ARRIVED - H)));
    });

    test("just outside, and a preview's finish from before the run: not near the hotel", () => {
      asksFirst(win(watch(), ARRIVED, toGo(ARRIVED, 8, { pos: { ...out(6.3), t: ARRIVED } })));
      extendOnly(win(watch(), T, toGo(T, 1800), { run: { start: DEPART - 10 * H, finish: DEPART - 9 * H } }));
    });

    test("another run's finish says nothing about this one", () => {
      const w = watch();
      const t0 = DEPART - 12 * H;
      w.step(t0, { ...page(toGo(t0, 0, { state: "finished", start: t0 - H, finish: t0 })), status: run(t0, { start: t0 - H, finish: t0, finishBy: "admin" }) });
      extendOnly(win(w, T, toGo(T, 1800)));
    });

    test("started again from nothing: the miles to go still tell, wherever the car is by now", () => {
      const home = { lat: PLAN_START.lat, lon: PLAN_START.lon };
      finishOnly(win(watch(), ARRIVED + 40 * H, toGo(ARRIVED + 40 * H, 1.4, { pos: { ...home, t: ARRIVED + 40 * H } })));
      // And where they do not, nothing is published on a guess.
      asksFirst(win(watch(), ARRIVED + 40 * H, toGo(ARRIVED + 40 * H, 8, { pos: { ...home, t: ARRIVED + 40 * H } })));
    });

    test("cannot tell where the car is: it is called first", () => {
      // (Silent since 800 miles out: eight hours are time enough to have driven them, seven are not.)
      for (const body of [lostAt(T, 800, T - 8 * H), toGo(T, 800, { pos: null }), toGo(T, 30), feed(T, { state: "paused" })]) asksFirst(win(watch(), T, body));
      extendOnly(win(watch(), T, lostAt(T, 800, T - 7 * H)));
    });

    test("the finish is recorded: nothing is said of the window", () => {
      assert.equal(win(watch(), ARRIVED, toGo(ARRIVED, 0, { state: "finished", finish: ARRIVED }), { finish: ARRIVED }), undefined);
    });

    test("a rehearsal's window is put back, never made longer: that would hide the real run", () => {
      const t0 = DEPART - 11 * H;
      for (const body of [toGo(t0, 2800, { start: t0 - 2 * H }), feed(t0)]) {
        const f = win(watch(), t0, body, { start: body.start, liveFrom: t0 - 3 * H });
        assert.match(f.text, /the real run is still to come$/);
        assert.equal(f.fix, "after the rehearsal, always: node server/scripts/track-admin.mjs reset force=true confirm=ARCHIVE   then   node server/scripts/track-admin.mjs set liveFrom=null liveUntil=null note=null");
      }
      // From the default window's opening on a run on the page may be the real one: no reset.
      const t1 = DEPART - 20 * MIN;
      for (const body of [toGo(t1, 2800, { start: t1 - H }), feed(t1)]) {
        assert.equal(win(watch(), t1, body, { start: body.start }).fix, "back to the default window: node server/scripts/track-admin.mjs set liveFrom=null liveUntil=null note=null");
      }
    });

    test("no run on the page: back to the default window, and no more than that without a word from the car", () => {
      const none = (now: number): any => feed(now, { state: "overdue" });
      assert.equal(win(watch(), T, none(T), { start: null }).fix, "back to the default window: node server/scripts/track-admin.mjs set liveFrom=null liveUntil=null note=null");
      const t1 = DEPART + 70 * H;
      const f = win(watch(), t1, none(t1), { start: null, liveUntil: DEPART + 72 * H });
      assert.equal(f.fix, "nothing to do, unless the run is still to come or the car is on the road: call it");
      // A reset after the drive leaves no run to finish either.
      const w = watch();
      w.step(ARRIVED, page(toGo(ARRIVED, 0.4)));
      assert.ok(!win(w, t1, none(t1), { start: null, liveUntil: DEPART + 72 * H }).fix.includes("finish="));
    });
  });

  describe("an automatic finish that may be minutes off", () => {
    const finished = (now: number, by: string | null, at = ARRIVED): any => ({
      ...page(toGo(now, 0, { state: "finished", finish: at })),
      status: run(now, { finish: at, finishBy: by }),
    });
    const told = (f: any[]): any[] => f.filter((x) => x.key === "finish-by");

    for (const [by, how] of [["left", "came to the hotel and drove off again"], ["still", "parked by the hotel"], ["stop", "Stop pressed by the hotel"]]) {
      test(`${by}: told once, with the time at the hotel, and not again by a watcher that has told it`, () => {
        const w = watch();
        const f = told(w.step(ARRIVED + 5 * MIN, finished(ARRIVED + 5 * MIN, by, ARRIVED + 8 * S)));
        assert.deepEqual(f.map((x) => [x.level, x.once]), [["WARN", true]]);
        assert.equal(f[0].text, `finish recorded by "${by}" (${how}) at Fri, Nov 27, 10:43:08 AM PST: compare with the minute the crew noted; correct with set finish=<time>`);
        assert.match(f[0].fix, /: node server\/scripts\/track-admin\.mjs set finish=<time> force=true {3}\(written like 2026-11-27T10:43:00-08:00, which is Pacific time\)$/);
        const t1 = ARRIVED + 6 * MIN;
        assert.deepEqual(told(w.step(t1, finished(t1, by, ARRIVED + 8 * S))), []);
        assert.deepEqual(told(readBack(w).step(t1, finished(t1, by, ARRIVED + 8 * S))), [], "a saved memory");
        assert.deepEqual(told(w.step(t1 + MIN, finished(t1 + MIN, by, ARRIVED + 68 * S))), [], "late fixes have moved it by a minute");
        assert.equal(told(w.step(t1 + 2 * MIN, finished(t1 + 2 * MIN, by, ARRIVED - 5 * MIN))).length, 1, "another time, another finish");
        assert.equal(told(watch().step(t1 + 3 * MIN, finished(t1 + 3 * MIN, by))).length, 1, "a watcher that was not there for it");
      });
    }

    // The same finish on a summer day: the clocks at the hotel are on daylight time.
    for (const [by, how] of [["left", "came to the hotel and drove off again"], ["still", "parked by the hotel"], ["stop", "Stop pressed by the hotel"]]) {
      test(`${by} in July: the time at the hotel is daylight time, and written with that day's offset`, () => {
        const july = Date.UTC(2027, 6, 3, 17, 43, 0);
        const f = told(watch().step(july + 5 * MIN, finished(july + 5 * MIN, by, july + 8 * S)));
        assert.deepEqual(f.map((x) => [x.level, x.once]), [["WARN", true]]);
        assert.equal(f[0].text, `finish recorded by "${by}" (${how}) at Sat, Jul 3, 10:43:08 AM PDT: compare with the minute the crew noted; correct with set finish=<time>`);
        assert.match(f[0].fix, /: node server\/scripts\/track-admin\.mjs set finish=<time> force=true {3}\(written like 2027-07-03T10:43:00-07:00, which is Pacific time\)$/);
      });
    }

    for (const by of ["near", "admin", null]) {
      test(`${by}: nothing to compare`, () => {
        const w = watch();
        over(w, ARRIVED - 10 * MIN, 10 * MIN - 20 * S, (now) => page(toGo(now, 2)));
        assert.deepEqual(told(w.step(ARRIVED + MIN, finished(ARRIVED + MIN, by))), []);
      });
    }

    test("a fix at the door after a long silence is no arrival seen: the phones may only have been switched on again", () => {
      for (const [gap, want] of [[5 * MIN, 0], [5 * MIN + S, 1], [72 * MIN, 1]] as const) {
        const w = watch();
        over(w, ARRIVED - MIN, MIN, (now) => page(lostAt(now, 40, ARRIVED - gap)));
        const f = told(w.step(ARRIVED + 20 * S, finished(ARRIVED + 20 * S, "near")));
        assert.equal(f.length, want, String(gap));
        if (gap === 72 * MIN) assert.match(f[0].text, /^finish recorded by "near" \(a fix at the hotel, the first in 72 min\)/);
      }
      // A page that was hidden for the last miles says as little of the arrival ...
      const w = watch();
      w.step(ARRIVED - 20 * MIN, page(toGo(ARRIVED - 20 * MIN, 12)));
      over(w, ARRIVED - 20 * MIN + 20 * S, 20 * MIN - 20 * S, (now) => page(feed(now, { state: "paused" })));
      assert.equal(told(w.step(ARRIVED + 20 * S, finished(ARRIVED + 20 * S, "near"))).length, 1);
      // ... but this watcher's own sleep is no silence, nor is a page that runs ten minutes late.
      for (const body of [toGo(ARRIVED - H, 60), toGo(ARRIVED, 8, { asOf: ARRIVED - 10 * MIN, pos: { ...out(8), t: ARRIVED - 10 * MIN } })]) {
        const v = watch();
        v.step(body.now, page(body));
        assert.deepEqual(told(v.step(ARRIVED + 20 * S, finished(ARRIVED + 20 * S, "near"))), []);
      }
    });
  });

  test("the start's advice: the server's own start is locked, another one is sent with a yes", () => {
    for (const more of [{ startEstimated: true, startKind: "estimated" }, { start: T - 45 * MIN, startKind: "provisional" }]) {
      const f = found(watch().step(T, { status: run(T, more) }), "start-kind");
      assert.equal(f.fix, "ask the car. If that is right: node server/scripts/track-admin.mjs lock-start   If not: node server/scripts/track-admin.mjs set start=<time> force=true");
    }
  });

  test("a finish far too early: the car is asked, and the unfinish goes through", () => {
    const f = found(watch().step(T, page(live(T, { state: "finished", finish: T - MIN }))), "early-finish");
    assert.equal(f.fix, "call the car: is it still on the road? Then: node server/scripts/track-admin.mjs set unfinish=true force=true");
  });

  test("the fixes are for the server that is watched", () => {
    const flags = "--base http://127.0.0.1:9";
    const f = watch().step(ARRIVED, { ...page(lostAt(ARRIVED, 0.4, ARRIVED - H, { note: "x" })), status: run(ARRIVED, { liveUntil: ARRIVED + H }), flags });
    for (const key of ["arrival", "window", "banner"]) assert.match(found(f, key).fix, /track-admin\.mjs set [^(]* --base http:\/\/127\.0\.0\.1:9( |$)/, key);
  });
});

describe("what is announced", () => {
  const f = (key: string, level: string): any => ({ key, level, text: `${key} is wrong`, fix: "do this" });
  const levels = (r: any): string[] => r.messages.map((m: any) => m.level);

  test("once, again when worse, all clear when gone", () => {
    let r = rules.announce({}, [f("down", "WARN")], T);
    assert.deepEqual(levels(r), ["WARN"]);
    r = rules.announce(r.said, [f("down", "WARN")], T + 20 * S);
    assert.deepEqual(levels(r), []);
    r = rules.announce(r.said, [f("down", "ALERT")], T + 40 * S);
    assert.deepEqual(levels(r), ["ALERT"]);
    r = rules.announce(r.said, [], T + 60 * S);
    assert.deepEqual(levels(r), ["CLEAR"]);
    assert.match(r.messages[0].text, /^all clear, this is over: down is wrong/);
    assert.equal(r.messages[0].was, "ALERT");
    assert.deepEqual(levels(rules.announce(r.said, [], T + 80 * S)), []);
  });

  test("an alert is repeated every 15 min while it lasts, a warning is not", () => {
    for (const [lv, want] of [["ALERT", ["ALERT"]], ["WARN", []]] as const) {
      let r = rules.announce({}, [f("x", lv)], T);
      r = rules.announce(r.said, [f("x", lv)], T + 15 * MIN - S);
      assert.deepEqual(levels(r), []);
      r = rules.announce(r.said, [f("x", lv)], T + 15 * MIN);
      assert.deepEqual(levels(r), want);
      if (lv === "ALERT") assert.equal(r.messages[0].repeat, true);
    }
  });

  test("a level that goes up and down is told at its worst once, and then every 15 min", () => {
    let r = rules.announce({}, [f("lost", "WARN")], T);
    const said: string[] = levels(r);
    for (let i = 1; i <= 40; i++) {
      r = rules.announce(r.said, [f("lost", i % 2 ? "ALERT" : "WARN")], T + i * 20 * S);
      said.push(...levels(r));
    }
    assert.deepEqual(said, ["WARN", "ALERT"]);
    r = rules.announce(r.said, [f("lost", "ALERT")], T + 16 * MIN);
    assert.deepEqual(r.messages.map((m: any) => [m.level, m.repeat]), [["ALERT", true]]);
  });

  test("something that happened is told once and never cleared", () => {
    const r = rules.announce({}, [{ ...f("restart", "WARN"), once: true }], T);
    assert.deepEqual(levels(r), ["WARN"]);
    assert.deepEqual(levels(rules.announce(r.said, [], T + 20 * S)), []);
  });
});

// ───────────────────────────── the watcher's network and alarm, with stubs ─────────────────────────────

describe("the watcher's network logic", () => {
  const io = (feedReply: any, control: boolean) => {
    const asked: string[] = [];
    return {
      asked,
      getJson: async (url: string) => (asked.push(url), feedReply),
      controlAnswers: async (url: string) => (asked.push(url), control),
    };
  };
  const good = { ok: true, status: 200, ms: 50, error: null, body: feed(T) };

  test("the control address is asked only after a failure", async () => {
    const a = io(good, true);
    assert.deepEqual(await watcher.pollFeed("http://s", "http://control", a), { feed: good, control: null });
    assert.deepEqual(a.asked, ["http://s/track/feed.json"]);
    const b = io({ ok: false, status: null, ms: 15000, error: "ETIMEDOUT", body: null }, false);
    const r = await watcher.pollFeed("http://s", "http://control", b);
    assert.deepEqual([r.feed.ok, r.control], [false, false]);
    assert.deepEqual(b.asked, ["http://s/track/feed.json", "http://control"]);
  });

  test("a 200 that is not the feed counts as a failure", async () => {
    for (const body of [{}, { v: 1 }, { ok: true }]) {
      const r = await watcher.pollFeed("http://s", "http://control", io({ ...good, body }, true));
      assert.deepEqual([r.feed.ok, r.control, r.feed.error], [false, true, "the answer is not the feed"]);
    }
  });

  /** One look with everything stubbed, and what was asked. */
  const looked = async (more: object, feedIs: any = good, wait = 0) => {
    const asked: string[] = [];
    const slowly = async (what: string, r: any) => (asked.push(what), await new Promise((done) => setTimeout(done, wait)), r);
    const stubs = {
      pollFeed: async () => ({ feed: feedIs, control: feedIs.ok ? null : true }),
      getJson: () => slowly("health", { status: 200, body: { ok: true } }),
      readStatus: () => slowly("status", { status: status(T), error: null, noKey: false }),
      pollFiles: () => slowly("files", []),
    };
    const r = await watcher.look({ base: "http://s", control: "http://c", names: ["track.js"], n: 1, blankSince: null, filesDue: false, ...more }, stubs);
    return { ...r, asked: asked.sort() };
  };

  test("what is asked when", async () => {
    assert.deepEqual((await looked({ n: 0 })).asked, ["files", "health", "status"]);
    assert.deepEqual((await looked({ n: 1 })).asked, []);
    assert.deepEqual((await looked({ n: 3 })).asked, ["health", "status"]);
    assert.deepEqual((await looked({ n: 30 })).asked, ["files", "health", "status"]);
    assert.deepEqual((await looked({ n: 1, filesDue: true })).asked, ["files"], "a file that could not be had is asked for again");
    for (const state of ["paused", "off"]) {
      const blank = { ...good, body: feed(T, { state }) };
      const r = await looked({ n: 1 }, blank);
      assert.deepEqual(r.asked, ["status"], `just gone ${state}: the status is asked at once`);
      assert.ok(r.input.status);
      assert.deepEqual((await looked({ n: 1, blankSince: T }, blank)).asked, [], "and not again at every poll");
    }
  });

  test("while the feed fails nothing else is asked", async () => {
    const r = await looked({ n: 0, filesDue: true }, { ok: false, status: null, ms: 15_000, error: "no answer in 15 s", body: null });
    assert.deepEqual(r.asked, []);
    assert.deepEqual([r.input.feed.ok, r.input.control, r.noKey], [false, true, null]);
  });

  test("the time of a look is the feed's, and the rest is read side by side", async () => {
    const t0 = Date.now();
    const r = await looked({ n: 0 }, good, 400);
    assert.ok(r.input.now - t0 < 300, "not after the slow answers");
    assert.ok(Date.now() - t0 < 1000, "three answers of 400 ms each");
  });

  test("page files are fetched together, and the licence texts are left out", async () => {
    const names: string[] = watcher.watchedNames();
    for (const name of ["index.html", "track.js", "track.css", "vendor/maplibre-gl.js"]) assert.ok(names.includes(name), name);
    assert.ok(!names.some((name) => name.endsWith(".txt")));
    const t0 = Date.now();
    const hung = async () => (await new Promise((done) => setTimeout(done, 300)), { ok: false, error: "no answer" });
    const files = await watcher.pollFiles("http://s", names, hung);
    assert.equal(files.length, names.length);
    assert.ok(Date.now() - t0 < 1000);
  });

  test("a server that never answers costs a poll the feed's own timeout and nothing more", async () => {
    const requests: string[] = [];
    const server = createServer((req) => void requests.push(`${req.method} ${req.url}`));
    server.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const quick = { getJson: (url: string) => preflight.getJson(url, 300), controlAnswers: async () => true };
      const never = async () => assert.fail("asked while the feed fails");
      const stubs = { pollFeed: (b: string, c: string) => watcher.pollFeed(b, c, quick), getJson: never, readStatus: never, pollFiles: never };
      const t0 = Date.now();
      const r = await watcher.look({ base, control: "http://c", names: ["track.js"], n: 0, blankSince: null, filesDue: true }, stubs);
      assert.ok(Date.now() - t0 < 2000);
      assert.deepEqual([r.input.feed.ok, r.input.feed.error, r.input.control], [false, "no answer in 0.3 s", true]);
      assert.deepEqual(requests, ["GET /track/feed.json"]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("the control address is the operator's own: a 200 there is internet, anything else is not", async () => {
    const reply = (status: number, text: string) => async () => ({ ok: status === 200, status, bytes: Buffer.from(text) });
    assert.equal(await watcher.controlAnswers("https://ours.example.test/up", reply(200, "anything")), true);
    assert.equal(await watcher.controlAnswers("https://ours.example.test/up", reply(302, "")), false);
    assert.equal(await watcher.controlAnswers("https://ours.example.test/up", async () => ({ ok: false, status: null, bytes: null })), false);
  });

  test("the control address: --control, else TRACK_WATCH_CONTROL in the environment, else in server/.env; there is no default", () => {
    const file = join(tempDir(), ".env");
    writeFileSync(file, "TRACK_WATCH_CONTROL=https://file.example.test/up\n");
    const none = join(tempDir(), ".env");
    assert.equal(watcher.controlAddress({ "--control": "https://flag.example.test/up" }, { TRACK_WATCH_CONTROL: "https://env.example.test/up" }, file), "https://flag.example.test/up");
    assert.equal(watcher.controlAddress({}, { TRACK_WATCH_CONTROL: "https://env.example.test/up" }, file), "https://env.example.test/up");
    assert.equal(watcher.controlAddress({}, {}, file), "https://file.example.test/up");
    assert.equal(watcher.controlAddress({}, { TRACK_WATCH_CONTROL: "" }, file), null, "an empty one in the environment keeps the file out");
    assert.equal(watcher.controlAddress({}, {}, none), null, "nothing named: none");
    assert.throws(() => watcher.controlAddress({ "--control": "ours.example.test" }, {}, none), /must be an http or https URL/);
  });

  test("with no control address the feed alone is asked, and a failure is told as one that cannot be placed", async () => {
    const b = io({ ok: false, status: 502, ms: 100, error: "HTTP 502", body: null }, true);
    const r = await watcher.pollFeed("http://s", null, b);
    assert.deepEqual([r.feed.ok, r.control, b.asked], [false, "none", ["http://s/track/feed.json"]]);
    const w = watch();
    const down = { feed: badFeed(), control: "none" };
    w.step(T, down);
    assert.equal(level(w.step(T + 59 * S, down), "down"), undefined);
    const f = w.step(T + 60 * S, down);
    assert.equal(level(f, "down"), "WARN");
    assert.match(f.find((x: any) => x.key === "down").text, /^the feed cannot be read: HTTP 502, for 60 s\. Whether the server or this computer's connection is the cause cannot be told here \(no control address\)$/);
    assert.equal(level(w.step(T + 120 * S, down), "down"), "ALERT");
    assert.equal(level(w.step(T + 140 * S, {}), "down"), undefined);
  });

  test("plan.json is read at the first look and when the feed names another plan body, not at every poll", async () => {
    const asked: string[] = [];
    const stubs = {
      pollFeed: async () => ({ feed: good, control: null }),
      getJson: async (url: string) => (asked.push(url.replace("http://s", "")), url.endsWith("plan.json") ? { ok: true, body: servedPlan() } : { status: 200, body: { ok: true } }),
      readStatus: async () => ({ status: status(T), error: null, noKey: false }),
      pollFiles: async () => [],
    };
    const at = (mem: any) => watcher.look({ base: "http://s", control: null, names: [], n: 1, blankSince: null, filesDue: false, mem }, stubs);
    let mem = rules.newWatchMemory();
    const first = await at(mem);
    assert.deepEqual([asked, first.input.plan.finish], [["/track/plan.json"], PLAN_END]);
    mem = rules.watchStep(mem, { ...first.input, expect: {} }).mem;
    assert.deepEqual([mem.planTag, mem.finish], ["tag-1", { lat: PLAN_END.lat, lon: PLAN_END.lon }]);
    asked.length = 0;
    await at(mem);
    assert.deepEqual(asked, [], "the same body: not asked again");
    good.body.plan.tag = "tag-2";
    try {
      await at(mem);
      assert.deepEqual(asked, ["/track/plan.json"], "another body: asked again");
    } finally {
      good.body.plan.tag = "tag-1";
    }
    // A hidden body has no finish: the one known stays.
    const hidden = rules.watchStep(mem, { now: T, feed: good, control: null, expect: {}, plan: { v: 1, hidden: true, finish: null, tag: "tag-h" } }).mem;
    assert.deepEqual([hidden.planTag, hidden.finish], ["tag-h", mem.finish]);
  });

  test("near the finish counts only where plan.json has told where it is: else the miles to go alone", () => {
    const ARRIVED = DEPART + 36 * H + 13 * MIN;
    // Eight miles to go on the route, six miles from the finish as the crow flies, a finish missed.
    const body = live(ARRIVED, { mi: { done: 2809, left: 8 }, pos: { lat: PLAN_END.lat, lon: PLAN_END.lon + 6.1 / 57.42, hdg: null, t: ARRIVED }, time: { eta: ARRIVED } });
    const window = (w: any): any => w.step(ARRIVED, { feed: okFeed(body), status: run(ARRIVED, { liveUntil: ARRIVED + 3 * H }) }).find((x: any) => x.key === "window");
    assert.match(window(watch()).text, /near the hotel: do NOT extend it$/);
    const blind = rules.newWatchMemory();
    blind.planTag = "tag-h"; // plan.json was read, and hidden: no finish known
    assert.doesNotMatch(window(watch({}, blind)).text, /near the hotel/);
  });
});

describe("the alarm", () => {
  const fake = () => {
    const did: string[] = [];
    const posted: any[] = [];
    const ok = { code: 0, out: "", err: "" };
    return {
      did,
      posted,
      io: {
        showOnScreen: async (title: string) => (did.push(`show ${title}`), ok),
        speak: async () => (did.push("speak"), ok),
        sendText: async (n: string) => (did.push(`text ${n}`), ok),
        ring: () => void did.push("ring"),
        postHook: async (url: string, body: any) => (did.push("hook"), posted.push({ url, body }), { ok: true, status: 204, error: null }),
      },
    };
  };
  const home = process.env.HOME;
  const inHome = async (job: (dir: string) => Promise<void>): Promise<void> => {
    const dir = tempDir();
    process.env.HOME = dir;
    try {
      await job(dir);
    } finally {
      process.env.HOME = home;
    }
  };

  test("a warning is shown, an alert is spoken too; no text without the tried-out number", async () => {
    await inHome(async (dir) => {
      const { did, io } = fake();
      const alarm = watcher.makeAlarm({ number: "+13125550123", io, log: () => {} });
      alarm.raise({ level: "WARN", text: "x" });
      alarm.raise({ level: "ALERT", text: "x" });
      alarm.raise({ level: "CLEAR", text: "x", was: "ALERT" });
      await alarm.raise({ level: "CLEAR", text: "x", was: "WARN" });
      assert.deepEqual(did, ["show Tracker warning", "ring", "show Tracker ALERT", "speak", "ring", "show Tracker: all clear", "speak", "show Tracker: all clear"]);
      writeFileSync(join(dir, ".track-watch-text-ok"), "+12025550100\n");
      await alarm.raise({ level: "ALERT", text: "x" });
      assert.ok(!did.some((d) => d.startsWith("text")), "another number was tried out");
      writeFileSync(join(dir, ".track-watch-text-ok"), "+13125550123\n");
      await watcher.makeAlarm({ number: null, io, log: () => {} }).raise({ level: "ALERT", text: "x" });
      assert.ok(!did.some((d) => d.startsWith("text")), "no --text-to");
      did.length = 0;
      await alarm.raise({ level: "ALERT", text: "x" });
      await alarm.raise({ level: "ALERT", text: "x", repeat: true });
      await alarm.raise({ level: "WARN", text: "x" });
      assert.deepEqual(did.filter((d) => d.startsWith("text")), ["text +13125550123"], "one text per alert, none for a repeat or a warning");
    });
  });

  test("a failing alarm is reported and does not stop the next one", async () => {
    const said: string[] = [];
    const io = {
      showOnScreen: async () => ({ code: 1, out: "", err: "not allowed\n" }),
      speak: async () => {
        throw new Error("no speaker");
      },
      sendText: async () => ({ code: 0, out: "", err: "" }),
      ring: () => {},
      postHook: async () => ({ ok: true, status: 200, error: null }),
    };
    const alarm = watcher.makeAlarm({ io, log: (l: string) => said.push(l) });
    await alarm.raise({ level: "ALERT", text: "x" });
    await alarm.raise({ level: "WARN", text: "x" });
    assert.deepEqual(said, ["notification failed: not allowed", "alarm failed: no speaker", "notification failed: not allowed"]);
  });

  test("--test-alert: the file is written only after two yeses from somebody at the keyboard", async () => {
    const number = "+13125550123";
    for (const [answers, texts, written] of [[["no"], 0, false], [["yes", "no"], 1, false], [["yes", "yes"], 1, true]] as const) {
      await inHome(async (dir) => {
        const { did, io } = fake();
        const queue = [...answers];
        await watcher.testAlert({ number, ask: async () => queue.shift(), io, print: () => {} });
        assert.equal(did.filter((d) => d === `text ${number}`).length, texts);
        assert.equal(existsSync(join(dir, ".track-watch-text-ok")), written);
        assert.equal(watcher.textAllowed(number), written);
      });
    }
    await inHome(async (dir) => {
      const { did, io } = fake();
      await assert.rejects(watcher.testAlert({ number, ask: null, io, print: () => {} }), /by hand/);
      await watcher.testAlert({ number: null, ask: null, io, print: () => {} });
      assert.ok(!did.some((d) => d.startsWith("text")));
      assert.ok(!existsSync(join(dir, ".track-watch-text-ok")));
    });
  });

  test("numbers", () => {
    assert.equal(watcher.cleanNumber("+1 (312) 555-0123"), "+13125550123");
    for (const bad of ["", "911", "joe@example.com", '+1312555 0123"; do', "--help"]) assert.equal(watcher.cleanNumber(bad), null, bad);
  });

  test("a program that is not on this computer: said once, then not tried again; the console and the bell go on", async () => {
    const said: string[] = [];
    const tried: string[] = [];
    const missing = { code: 1, out: "", err: "spawn osascript ENOENT", missing: true };
    const io = {
      showOnScreen: async () => (tried.push("show"), missing),
      speak: async () => (tried.push("speak"), { ...missing, err: "spawn say ENOENT" }),
      sendText: async () => (tried.push("text"), missing),
      ring: () => void tried.push("ring"),
      postHook: async () => ({ ok: true, status: 200, error: null }),
    };
    const alarm = watcher.makeAlarm({ io, log: (l: string) => said.push(l) });
    for (let i = 0; i < 3; i++) await alarm.raise({ level: "ALERT", text: "x" });
    assert.deepEqual(said, [
      "no desktop notification on this computer: alerts are shown here and ring the bell",
      "no speech on this computer: alerts are shown here and ring the bell",
    ]);
    assert.deepEqual(tried, ["ring", "show", "speak", "ring", "ring"]);
  });

  test("the bell: for an alert and the all clear of one, not for a warning; never with --no-bell; only on a terminal", async () => {
    const { did, io } = fake();
    const alarm = watcher.makeAlarm({ io, log: () => {} });
    for (const m of [{ level: "WARN", text: "x" }, { level: "ALERT", text: "x" }, { level: "CLEAR", text: "x", was: "WARN" }, { level: "CLEAR", text: "x", was: "ALERT" }]) await alarm.raise(m);
    assert.equal(did.filter((d) => d === "ring").length, 2);
    const quiet = fake();
    await watcher.makeAlarm({ io: quiet.io, bell: false, log: () => {} }).raise({ level: "ALERT", text: "x" });
    assert.ok(!quiet.did.includes("ring"));
    const written: string[] = [];
    watcher.bellOn({ isTTY: true, write: (t: string) => written.push(t) })();
    watcher.bellOn({ isTTY: false, write: (t: string) => written.push(t) })();
    assert.deepEqual(written, ["\x07"]);
  });

  test("the hook: each loud message that is not a repeat, as the chat hooks read it", async () => {
    const { did, posted, io } = fake();
    const hook = { url: "https://hooks.example.test/T000/B000/secret", base: "https://tracker.example.test" };
    const alarm = watcher.makeAlarm({ io, hook, log: () => {} });
    const at = Date.UTC(2030, 4, 1, 5, 30);
    await alarm.raise({ level: "ALERT", text: "the server is not answering", fix: "the server's log, at your host" }, at);
    await alarm.raise({ level: "ALERT", text: "still: the server is not answering", repeat: true }, at);
    await alarm.raise({ level: "WARN", text: "a banner is on the page" }, at);
    await alarm.raise({ level: "CLEAR", text: "all clear, this is over: the server is not answering", was: "ALERT" }, at);
    assert.equal(did.filter((d) => d === "hook").length, 2);
    assert.deepEqual(posted[0], {
      url: hook.url,
      body: {
        text: "Tracker ALERT: the server is not answering",
        content: "Tracker ALERT: the server is not answering",
        level: "ALERT",
        fix: "the server's log, at your host",
        base: hook.base,
        at: "2030-05-01T05:30:00.000Z",
      },
    });
    assert.equal(posted[1].body.text, "Tracker: all clear: all clear, this is over: the server is not answering");
  });

  test("a hook that fails is said with its status and never its address; the watch goes on", async () => {
    const said: string[] = [];
    const { did, io } = fake();
    const failing = { ...io, postHook: async () => ({ ok: false, status: 500, error: "HTTP 500" }) };
    const alarm = watcher.makeAlarm({ io: failing, hook: { url: "https://hooks.example.test/secret-path", base: "https://t.example.test" }, log: (l: string) => said.push(l) });
    await alarm.raise({ level: "ALERT", text: "x" });
    await alarm.raise({ level: "ALERT", text: "y" });
    assert.deepEqual(said, ["alert hook failed: HTTP 500 (the watch goes on)", "alert hook failed: HTTP 500 (the watch goes on)"]);
    assert.equal(did.filter((d) => d === "speak").length, 2);
    // The real one: nothing listens there, and the error names no address.
    const r = await watcher.postHook("http://127.0.0.1:9/secret-path", { text: "x" }, 2000);
    assert.deepEqual([r.ok, r.status], [false, null]);
    assert.doesNotMatch(String(r.error), /secret-path|127\.0\.0\.1/);
  });

  test("TRACK_ALERT_HOOK: https, or http to this computer; from the environment, else server/.env", () => {
    const file = join(tempDir(), ".env");
    writeFileSync(file, "TRACK_ALERT_HOOK=https://hooks.example.test/from-file\n");
    const none = join(tempDir(), ".env");
    assert.equal(watcher.alertHook({ TRACK_ALERT_HOOK: "https://hooks.example.test/x" }, file), "https://hooks.example.test/x");
    assert.equal(watcher.alertHook({ TRACK_ALERT_HOOK: "http://127.0.0.1:8080/hook" }, none), "http://127.0.0.1:8080/hook");
    assert.equal(watcher.alertHook({}, file), "https://hooks.example.test/from-file");
    assert.equal(watcher.alertHook({}, none), null);
    for (const bad of ["http://hooks.example.test/x", "hooks.example.test/x"]) assert.throws(() => watcher.alertHook({ TRACK_ALERT_HOOK: bad }, none), /must be an https address \(or http to this computer\)/, bad);
  });

  test("--test-alert with a hook: posted, and whether it was taken", async () => {
    const { posted, io } = fake();
    const lines: string[] = [];
    const hook = { url: "https://hooks.example.test/x", base: null };
    assert.equal(await watcher.testAlert({ number: null, ask: null, hook, io, print: (l: string) => lines.push(l) }), 0);
    assert.deepEqual([posted.length, posted[0].body.text], [1, "Tracker ALERT: This is a test."]);
    assert.deepEqual(lines, ["bell: rung (heard only in a terminal)", "notification: sent", "speech: sent", "hook: taken (HTTP 204)"]);
    const refused = { ...io, postHook: async () => ({ ok: false, status: 404, error: "HTTP 404" }) };
    lines.length = 0;
    assert.equal(await watcher.testAlert({ number: null, ask: null, hook, io: refused, print: (l: string) => lines.push(l) }), 1);
    assert.equal(lines.at(-1), "hook: NOT taken, HTTP 404");
  });
});

// ───────────────────────────── phones without the app ─────────────────────────────

/**
 * A phone that reports with OwnTracks or Traccar Client (the server's liveBridge.ts), as the
 * status lists it: its `app` names that app, it has no health report (`st`) and no run, and its
 * last position is as old as it was last heard, 10 s.
 */
function plainPhone(who: { id: string; code: string }, now: number, app: "owntracks" | "traccar", more: object = {}): any {
  const { st: _, ...d } = phone(who, now, { app, run: null, lastFixT: now - 10 * S, ...more });
  return d;
}

/** Everything right for `phase` with two such phones, OwnTracks the primary: the start and the driver are set by hand. */
function prePlain(phase: string, change: (i: any) => void = () => {}): any[] {
  return pre(phase, (i) => {
    i.status.devices = [plainPhone(A, i.now, "owntracks"), plainPhone(B, i.now, "traccar")];
    // A test car is started as it leaves, inside the window opened for it; the run at its departure.
    i.status.overrides.start = phase === "rehearsal" ? i.now + 30 * MIN : DEPART;
    i.status.overrides.driver = "Joe";
    change(i);
  });
}

describe("preflight: phones without the app (OwnTracks, Traccar Client)", () => {
  const NO_START = "the primary phone is OwnTracks, which has no Start button, and no start is set by hand: the page would go live as soon as that phone is seen at the start";

  for (const phase of rules.PHASES) {
    test(`everything right is GO with the start and the driver set by hand (${phase})`, () => {
      const f = prePlain(phase);
      assert.deepEqual(noGo(f), []);
      assert.deepEqual(warns(f).filter((t) => !/^after the rehearsal/.test(t)), []);
      assert.deepEqual(rules.preflightVerdict(f), { word: "GO", code: 0 });
      const ok = f.filter((x) => x.level === "OK").map((x) => x.text);
      assert.ok(ok.includes("phone AAAAAA (primary): OwnTracks, heard 10 s ago, last position 10 s ago"), ok.join(" | "));
      assert.ok(ok.includes("phone BBBBBB (spare): Traccar Client, heard 10 s ago, last position 10 s ago"), ok.join(" | "));
      assert.ok(ok.some((t) => /^settings are (all at their defaults|right for a rehearsal), but for the start \(.+\) and the driver \(Joe\), set by hand: the primary phone runs OwnTracks$/.test(t)), ok.join(" | "));
    });
  }

  test("no start set by hand: NO-GO from the window phase on, a warning before it; a test car is started as it leaves", () => {
    const none = (phase: string, more: (i: any) => void = () => {}): any[] => prePlain(phase, (i) => { i.status.overrides.start = null; more(i); });
    for (const phase of ["window", "start"]) {
      const f = none(phase);
      assert.deepEqual(noGo(f), [NO_START], phase);
      assert.equal(f.find((x) => x.text === NO_START).fix, "node server/scripts/track-admin.mjs set start=2026-11-26T06:30:00.000Z");
    }
    for (const phase of ["deployed", "clean"]) {
      const f = none(phase);
      assert.deepEqual([noGo(f), warns(f)], [[], [NO_START]], phase);
      assert.equal(f.find((x) => x.text === NO_START).fix, "node server/scripts/track-admin.mjs set start=2026-11-26T06:30:00.000Z");
    }
    // The real departure set for a rehearsal would hide the test drive.
    const rehearsal = none("rehearsal");
    assert.deepEqual(noGo(rehearsal), []);
    assert.equal(rehearsal.find((x) => x.text === NO_START)?.fix, "as the test car leaves, press Start now on the operator page");
    // The sample plan has no run to go live, and past the departure a run on the page is live already.
    assert.ok(!none("deployed", (i) => (i.status.plan.sample = true)).some((x) => x.text === NO_START));
    const gone = (start: number | null) =>
      none("start", (i) => {
        i.now = i.status.now = i.feed.now = DEPART + 30 * MIN;
        i.feed = live(i.now);
        i.status.start = start;
      });
    assert.ok(!gone(DEPART).some((x) => x.text === NO_START));
    assert.ok(noGo(gone(null)).includes(NO_START), "no run yet: it may still go live early");
    // The departure set now would put the car on the page at once, wherever it is.
    assert.equal(gone(null).find((x) => x.text === NO_START).fix, "as the car leaves, press Start now on the operator page");
    // With the project's app on the primary phone, nothing of this: it has its Start button.
    assert.ok(!none("window", (i) => (i.status.devices[0] = phone(A, i.now))).some((x) => x.text === NO_START));
  });

  test("a start set by hand before the public window, or already past with no run, is left over: NO-GO before the departure", () => {
    const opens = rules.when(DEPART - 3 * H);
    const toDepart = "node server/scripts/track-admin.mjs set start=2026-11-26T06:30:00.000Z";
    // Yesterday's, left over from a rehearsal, on the last day: the page would go live three hours early.
    const yesterday = DEPART - 30 * H;
    const clean = prePlain("clean", (i) => (i.status.overrides.start = yesterday));
    const told = `the start is set by hand for ${rules.when(yesterday)}, before the public window: the page would go live when the window opens, at ${opens}, with that start`;
    assert.deepEqual(noGo(clean), [told]);
    assert.equal(clean.find((x) => x.text === told).fix, toDepart);
    assert.ok(!clean.some((x) => x.level === "OK" && /^settings are/.test(x.text)), "the settings are not all right");
    // An hour before the window opens, still to come.
    const hourEarly = DEPART - 4 * H;
    const deployed = prePlain("deployed", (i) => (i.status.overrides.start = hourEarly));
    assert.deepEqual(noGo(deployed), [`the start is set by hand for ${rules.when(hourEarly)}, before the public window: the page would go live when the window opens, at ${opens}, with that start`]);
    assert.equal(deployed.find((x) => x.level === "NO-GO").fix, toDepart);
    // The window is open and the page shows the run with it: said beside the run on the page.
    const shown = prePlain("window", (i) => {
      i.status.overrides.start = i.status.start = yesterday;
      i.feed = live(i.now, { start: yesterday });
    });
    const onPage = `the start is set by hand for ${rules.when(yesterday)}, before the public window: the page shows the run with that start`;
    assert.ok(noGo(shown).includes(onPage), noGo(shown).join(" | "));
    assert.equal(shown.find((x) => x.text === onPage).fix, toDepart);
    // Inside the window and already past, with no run on the page.
    const past = DEPART - 150 * MIN;
    const noRun = prePlain("window", (i) => (i.status.overrides.start = past));
    assert.deepEqual(noGo(noRun), [`the start is set by hand for ${rules.when(past)}, already past: the page would go live with that start`]);
    // A rehearsal's window is open: the test car is started as it leaves.
    const rehearsal = prePlain("rehearsal", (i) => (i.status.overrides.start = i.now - 3 * H));
    assert.equal(noGo(rehearsal).length, 1, noGo(rehearsal).join(" | "));
    assert.equal(
      rehearsal.find((x) => x.level === "NO-GO").fix,
      "node server/scripts/track-admin.mjs set start=null   then, as the test car leaves, press Start now on the operator page"
    );
    // Inside the window and still to come is what is wanted; and so is a start the car has had.
    assert.deepEqual(noGo(prePlain("window", (i) => (i.status.overrides.start = DEPART - 30 * MIN))), []);
    const started = prePlain("start", (i) => {
      i.now = i.status.now = DEPART + 30 * MIN;
      i.feed = live(i.now);
      i.status.devices = [plainPhone(A, i.now, "owntracks"), plainPhone(B, i.now, "traccar")];
      i.status.overrides.start = i.status.start = DEPART;
    });
    assert.deepEqual(noGo(started), []);
    // The sample plan shows no run.
    const sample = prePlain("deployed", (i) => {
      i.status.plan.sample = true;
      i.status.overrides.start = yesterday;
    });
    assert.deepEqual(noGo(sample), []);
  });

  test("a start set by hand after the public window closes would never be shown: the real departure set for a rehearsal", () => {
    const f = prePlain("rehearsal", (i) => (i.status.overrides.start = DEPART));
    assert.equal(noGo(f).length, 1, noGo(f).join(" | "));
    assert.match(noGo(f)[0], /^the start is set by hand for .+, after the public window closes at .+: the page would not show the run$/);
    assert.equal(f.find((x) => x.level === "NO-GO").fix, "node server/scripts/track-admin.mjs set start=null");
  });

  test("judged by how recent its last position is: heard is not enough; 91 s without one is NO-GO at the window and the start", () => {
    for (const phase of ["window", "start"]) {
      const late = prePlain(phase, (i) => (i.status.devices[1].lastFixT = i.now - 91 * S));
      assert.deepEqual(noGo(late), ["phone BBBBBB (spare): heard 10 s ago, but no position for 1 min, wanted one within 90 s"], phase);
      assert.equal(late.find((x) => x.level === "NO-GO").fix, "open Traccar Client on that phone: is it reporting?");
      assert.deepEqual(noGo(prePlain(phase, (i) => (i.status.devices[1].lastFixT = i.now - 89 * S))), [], phase);
      // Heard, and never a position: the wrong mode, or encryption on.
      const never = prePlain(phase, (i) => (i.status.devices[0].lastFixT = null));
      assert.deepEqual(noGo(never), ["phone AAAAAA (primary): heard 10 s ago, but no position yet, wanted one within 90 s"], phase);
      assert.equal(never.find((x) => x.level === "NO-GO").fix, "open OwnTracks on that phone: is it reporting?");
      // Not heard at all: said once, as for a phone with the app.
      const gone = prePlain(phase, (i) => Object.assign(i.status.devices[0], { lastSeen: i.now - 5 * MIN, lastFixT: i.now - 5 * MIN }));
      assert.deepEqual(noGo(gone), ["phone AAAAAA (primary): last heard 5 min ago, wanted under 90 s"], phase);
    }
    // A rehearsal is warned; before the window nobody asks.
    const rehearsal = prePlain("rehearsal", (i) => (i.status.devices[1].lastFixT = i.now - 2 * MIN));
    assert.deepEqual([noGo(rehearsal), warns(rehearsal).filter((t) => !/^after the rehearsal/.test(t))], [[], ["phone BBBBBB (spare): heard 10 s ago, but no position for 2 min"]]);
    const tonight = prePlain("deployed", (i) => Object.assign(i.status.devices[1], { lastSeen: i.now - 9 * H, lastFixT: null }));
    assert.deepEqual([noGo(tonight), warns(tonight)], [[], []]);
  });

  test("what only the app reports is not asked of it: its version, the location permission, a run on the phone", () => {
    // Beside the expected version of the app, with no health report, and a run it cannot have.
    assert.deepEqual(noGo(prePlain("start", (i) => (i.status.devices[1].run = { id: 1, active: true }))), []);
    // A phone with the app and one with OwnTracks do not run two versions of the app.
    const mixed = pre("deployed", (i) => {
      delete i.expect.app;
      i.status.devices[1] = plainPhone(B, i.now, "owntracks");
    });
    assert.deepEqual(noGo(mixed), []);
    assert.deepEqual(warns(mixed), ["app version not checked (1.3.4)"]);
    // With no phone that has the app there is no version to check.
    assert.ok(!warns(prePlain("deployed", (i) => delete i.expect.app)).some((t) => /app version/.test(t)));
  });

  test("with the project's app on the primary phone its rules stay as they were, and a start or a driver set by hand is the fault it was", () => {
    const mixed = (change: (i: any) => void = () => {}): any[] =>
      pre("window", (i) => {
        i.status.devices[1] = plainPhone(B, i.now, "traccar");
        change(i);
      });
    assert.deepEqual(noGo(mixed()), []);
    assert.match(noGo(mixed((i) => (i.status.devices[0].st.bg = "wheninuse"))).join(" | "), /^phone AAAAAA \(primary\): location permission is "wheninuse", wanted "always"$/);
    assert.deepEqual(noGo(mixed((i) => (i.status.devices[0].app = "1.3.3"))), ["phone AAAAAA (primary): app 1.3.3, wanted 1.3.4"]);
    assert.deepEqual(noGo(mixed((i) => (i.status.overrides.start = DEPART))), [`a start is forced: ${rules.when(DEPART)}`]);
    assert.deepEqual(noGo(mixed((i) => (i.status.overrides.driver = "Joe"))), ["the driver is forced: Joe"]);
    assert.deepEqual(warns(mixed((i) => (i.status.devices[0].driver = null))), ["no driver is picked on the primary phone AAAAAA"]);
  });

  test("no driver set while such a phone is the primary: a warning, put right on the operator page", () => {
    const f = prePlain("deployed", (i) => (i.status.overrides.driver = null));
    assert.deepEqual(warns(f), ["no driver is set, and the primary phone cannot name one"]);
    assert.equal(f.find((x) => x.level === "WARN").fix, "the operator page: Set driver");
  });

  test("positions stored before the departure are a warning: these apps report all the time, and none of it is shown before the start", () => {
    const stored = (i: any): void => {
      Object.assign(i.status.devices[0], { points: 300 });
      Object.assign(i.status.devices[1], { points: 200 });
      i.status.store.points = 500;
      i.status.run = { start: DEPART - 20 * H, finish: null, startKind: "estimated" };
    };
    for (const phase of ["deployed", "clean", "window", "start"]) {
      const f = prePlain(phase, stored);
      assert.deepEqual(noGo(f), [], phase);
      assert.deepEqual(
        warns(f),
        [
          "500 positions are stored: OwnTracks and Traccar Client report all the time; none is shown before the start",
          `a drive is on record, started ${rules.when(DEPART - 20 * H)}, from what OwnTracks and Traccar Client sent; none of it is shown before the start`,
        ],
        phase
      );
    }
    // Beside a phone with the app, what that phone stored is what it was: a drive left over from a test.
    const mixed = pre("clean", (i) => {
      i.status.devices[1] = plainPhone(B, i.now, "owntracks", { points: 200 });
      i.status.devices[0].points = 7;
      i.status.store.points = 207;
    });
    assert.deepEqual(noGo(mixed), ["7 fixes are stored"]);
    assert.deepEqual(warns(mixed), ["200 positions are stored: OwnTracks reports all the time; none is shown before the start"]);
  });

  test("a phone waiting for approval is named with its app: it shows no code", () => {
    const f = prePlain("deployed", (i) => i.status.devices.push(plainPhone({ id: "x".repeat(16), code: "CCCCCC" }, i.now, "owntracks", { approved: false, primary: false })));
    assert.deepEqual(warns(f), ["phone CCCCCC (OwnTracks) is waiting for approval"]);
  });

  test("past the departure with no run: Start now on the operator page as well", () => {
    const late = (devices: (now: number) => any[]) =>
      pre("start", (i) => {
        i.now = i.status.now = i.feed.now = DEPART + 5 * MIN;
        i.feed.state = "overdue";
        i.status.devices = devices(i.now);
      }).find((x) => x.text === "the departure time has passed and no run has started").fix;
    assert.equal(late((now) => [plainPhone(A, now, "owntracks"), plainPhone(B, now, "traccar")]), "press Start in the app, or Start now on the operator page");
    assert.equal(late((now) => [phone(A, now), plainPhone(B, now, "traccar")]), "press Start in the app");
  });

  test("the manual list has a line for such a phone", () => {
    assert.ok(rules.MANUAL_LIST.includes("A phone with OwnTracks or Traccar Client: on a charger, the app's tracking on, battery saving off for the app"));
    // Each kind of phone with its own settings: iPhone terms only for an iPhone.
    for (const line of [
      "Every phone: location Always (on Android, Allow all the time) and precise, date and time automatic, mobile data allowed for the app",
      "Every iPhone: Low Power Mode off, Background App Refresh on for the app",
      "Every Android phone: the app's battery use Unrestricted, the app on no list of sleeping apps, Data Saver off",
    ]) assert.ok(rules.MANUAL_LIST.includes(line), line);
    for (const line of rules.MANUAL_LIST) if (/Low Power Mode|Background App Refresh/i.test(line)) assert.match(line, /^Every iPhone:/, line);
  });
});

describe("watch: phones without the app (OwnTracks, Traccar Client)", () => {
  const plainRun = (now: number, more: object = {}): any => run(now, { devices: [plainPhone(A, now, "owntracks"), plainPhone(B, now, "traccar")], ...more });

  test("no new position: it has stopped reporting positions, and the car is asked about its app and its power", () => {
    let points = 100;
    const f = over(watch(), T, 10 * MIN, (now) => ({ status: run(now, { devices: [phone(A, now, { points: (points += 4) }), plainPhone(B, now, "traccar", { points: 50 })] }) }));
    const flat = f.find((x) => x.key === "flat:BBBBBB");
    assert.deepEqual([flat.level, flat.text], ["WARN", "phone BBBBBB (spare) has sent no new position for 10 min; it has stopped reporting positions"]);
    assert.equal(flat.fix, "call the car: is Traccar Client still tracking, and the phone on power?");
  });

  test("silent: the fix names its app", () => {
    const f = watch().step(T, { status: run(T, { devices: [phone(A, T), plainPhone(B, T, "owntracks", { lastSeen: T - 10 * MIN })] }) });
    const silent = f.find((x) => x.key === "silent:BBBBBB");
    assert.deepEqual([silent.level, silent.fix], ["WARN", "call the car: open OwnTracks on that phone, check power and signal"]);
  });

  test("no health report is expected of it: no location or queue finding, and the hourly line tells no queue", () => {
    const w = watch();
    const f = w.step(T, { status: plainRun(T) });
    assert.deepEqual(f.filter((x) => /^(bg|queue):/.test(x.key)), []);
    const line = rules.stateLine(w.mem(), f);
    assert.match(line, /; AAAAAA 10 s ago, 0 pts; BBBBBB 10 s ago, 0 pts; server 1\.0\.7;/);
    assert.doesNotMatch(line, /queued/);
    // A phone with the app still tells its queue.
    const app = watch();
    const seen = app.step(T, { status: run(T) });
    assert.match(rules.stateLine(app.mem(), seen), /; AAAAAA 10 s ago, 0 pts, 0 queued; BBBBBB/);
  });

  test("an unknown phone with such an app while an approved one is silent: a name in the app, or the key, may have been changed", () => {
    const stranger = plainPhone({ id: "x".repeat(16), code: "CCCCCC" }, T, "owntracks", { approved: false, primary: false });
    const f = watch().step(T, { status: run(T, { devices: [plainPhone(A, T, "owntracks", { lastSeen: T - 3 * MIN }), phone(B, T), stranger] }) });
    const told = f.find((x) => x.key === "stranger:CCCCCC");
    assert.equal(told.text, "unknown OwnTracks phone CCCCCC is reporting while AAAAAA (primary) is silent: its name in OwnTracks, or the upload key, may have been changed");
    assert.equal(told.fix, `if the car confirms the name in its id: node server/scripts/track-admin.mjs approve ${"x".repeat(16)}`);
  });

  test("a late start and a long shift: the operator page is asked about as well", () => {
    const n = DEPART + 10 * MIN;
    const overdue = (devices: any[]): string =>
      watch()
        .step(n, { feed: okFeed(feed(n, { state: "overdue" })), status: status(n, { devices }) })
        .find((x) => x.key === "overdue").fix;
    assert.equal(overdue([plainPhone(A, n, "owntracks")]), "call the car: has Start been pressed, or set on the operator page? Else: node server/scripts/track-admin.mjs set start=<time>");
    assert.equal(overdue([phone(A, n)]), "call the car: has Start been pressed? Else: node server/scripts/track-admin.mjs set start=<time>");
    const shift = (s: any): string =>
      watch({ shiftH: 1 })
        .step(T, { status: s, feed: okFeed(live(T, { driver: { name: "Joe", since: T - 2 * H } })) })
        .find((x) => x.key === "driver").fix;
    assert.equal(shift(plainRun(T)), "was the driver change pressed in the app, or set on the operator page?");
    assert.equal(shift(run(T)), "was the driver change pressed in the app?");
  });
});

// ───────────────────────────── both programs, end to end ─────────────────────────────

const ADMIN_KEY = "test-only-admin-key-0123456789abcdef";
const SCRIPTS = fileURLToPath(new URL("../scripts/", import.meta.url));

/** A tracker of its own on a free port, and every request it gets. `env`: settings on top of the helper's own. */
async function tracker(more: { plan?: any; env?: Record<string, string> } = {}) {
  const dir = tempDir();
  const requests: string[] = [];
  const replace: { feed: string | null } = { feed: null };
  const app = express();
  app.use((req, res, next) => {
    let body = "";
    if (req.method === "POST") {
      // Read without using it up: the tracker's own parser gets the stream after this.
      const push = req.push.bind(req);
      req.push = (chunk: any, enc?: any) => {
        if (chunk) body += String(chunk);
        else requests.push(`POST ${req.url} ${body}`);
        return push(chunk, enc);
      };
    } else requests.push(`${req.method} ${req.url}`);
    if (replace.feed !== null && req.url === "/track/feed.json") return void res.type("json").send(replace.feed);
    next();
  });
  app.get("/api/health", (_req, res) => void res.json({ ok: true }));
  // The page settings as the page was before the settings existed (testing/showAll.ts).
  mountTrack(app, { plan: more.plan, env: { DATA_DIR: dir, TRACK_ADMIN_KEY: ADMIN_KEY, NODE_ENV: "test", ...SHOW_ALL, ...more.env } });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { dir, requests, replace, base, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

/** Run a tool with stubs for osascript and say, in a home directory of its own. */
async function tool(script: string, args: string[], key = ADMIN_KEY): Promise<{ code: number; out: string; err: string; alarms: string }> {
  return runTool(join(SCRIPTS, script), args, { TRACK_ADMIN_KEY: key });
}

/** Run the tool in `file` the same way, with exactly this environment besides HOME and PATH. */
async function runTool(file: string, args: string[], more: Record<string, string>): Promise<{ code: number; out: string; err: string; alarms: string }> {
  const home = tempDir();
  const bin = join(home, "bin");
  mkdirSync(bin);
  const record = join(home, "alarms.txt");
  writeFileSync(record, "");
  for (const name of ["osascript", "say"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $@" >> "${record}"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const env = { HOME: home, PATH: `${bin}:${process.env.PATH}`, ...more };
  return new Promise((done) => {
    execFile(process.execPath, [file, ...args], { env, timeout: 60_000 }, (e: any, out, err) => {
      done({ code: e ? (typeof e.code === "number" ? e.code : -1) : 0, out, err, alarms: readFileSync(record, "utf8") });
    });
  });
}

/** The admin commands in a fix, as they stand there to be copied: two spaces or more part them from what is around them. */
function commandsIn(fix: string): string[] {
  const start = "node server/scripts/track-admin.mjs ";
  return fix.split(/ {2,}/).flatMap((part) => (part.includes(start) ? [part.slice(part.indexOf(start))] : []));
}

/** Type a printed command into a shell, with `time` and `id` where it leaves them open. It only ever reaches `base`. */
async function typed(command: string, base: string, time: number, id = A.id): Promise<{ code: number; out: string; err: string }> {
  const here = command
    .replace("node server/scripts/track-admin.mjs", `'${process.execPath}' '${join(SCRIPTS, "track-admin.mjs")}'`)
    .replace("<full id>", id)
    .replace(/<[^<>]*time[^<>]*>/, new Date(time).toISOString());
  const env = { HOME: tempDir(), PATH: process.env.PATH, TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_BASE: base };
  return new Promise((done) => {
    execFile("/bin/sh", ["-c", here], { env, timeout: 60_000 }, (e: any, out, err) => done({ code: e ? (typeof e.code === "number" ? e.code : -1) : 0, out, err }));
  });
}

/** Every command that the rules may print, and what it sends: a window's times as how far from now, by the minute. */
const CREW = Date.UTC(2026, 10, 27, 18, 43);
const set = (more: object): object => ({ action: "set", ...more });
const COMMANDS: Record<string, object> = {
  "approve ID": { action: "approve", id: A.id },
  enable: { action: "enable" },
  "forget ID": { action: "forget", id: A.id },
  "lock-start": { action: "lockStart" },
  plan: { action: "plan" },
  "primary ID": { action: "primary", id: A.id },
  "reset force=true": { action: "reset", force: true },
  "reset force=true confirm=ARCHIVE": { action: "reset", force: true },
  "set delayS=0": set({ delayS: 0 }),
  "set driver=null": set({ driver: null }),
  "set etaMode=paced": set({ etaMode: "paced" }),
  "set finish=<the time the car stopped at the hotel> force=true": set({ finish: CREW, force: true }),
  "set finish=<time> force=true": set({ finish: CREW, force: true }),
  "set finish=null": set({ finish: null }),
  'set liveFrom=now liveUntil=+6h note="Test in progress. This is not the real run."': set({ liveFrom: 0, liveUntil: 6 * H, note: "Test in progress. This is not the real run." }),
  "set liveFrom=null liveUntil=null note=null": set({ liveFrom: null, liveUntil: null, note: null }),
  "set liveUntil=+24h": set({ liveUntil: 24 * H }),
  "set note=null": set({ note: null }),
  "set sampleS=5 flushS=10 hbS=30": set({ cfg: { sampleS: 5, flushS: 10, hbS: 30 } }),
  "set sampleS=5 flushS=10 hbS=60": set({ cfg: { sampleS: 5, flushS: 10, hbS: 60 } }),
  "set showSpeed=false": set({ showSpeed: false }),
  "set start=2026-11-26T06:30:00.000Z": set({ start: DEPART }),
  "set start=<time>": set({ start: CREW }),
  "set start=<time> force=true": set({ start: CREW, force: true }),
  "set start=null": set({ start: null }),
  "set unfinish=true force=true": set({ unfinish: true, force: true }),
  show: { action: "show" },
  status: { action: "status" },
  "unapprove ID": { action: "unapprove", id: A.id },
};

describe("every command that is printed", () => {
  test("can be copied: each stands apart from the words around it, and is one that is tried out below", () => {
    for (const fix of printed) {
      const commands = commandsIn(fix);
      assert.equal(commands.length, (fix.match(/track-admin\.mjs/g) ?? []).length, fix);
      for (const c of commands) {
        const words = c.replace("node server/scripts/track-admin.mjs ", "").replace(/ --(base \S+|local)$/, "");
        assert.ok(COMMANDS[words.replace(/(<full id>|device-[AB]-\d+|x{16})/, "ID")], words);
      }
    }
  });

  test("is taken by the command line, and sends what its line says", async () => {
    const sent: any[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        sent.push(JSON.parse(body));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(status(Date.now())));
      });
    });
    server.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      for (const [words, wanted] of Object.entries(COMMANDS)) {
        sent.length = 0;
        const now = Date.now();
        const r = await typed(`node server/scripts/track-admin.mjs ${words.replace("ID", "<full id>")}`, base, CREW);
        assert.equal(r.code, 0, `${words}: ${r.err}`);
        for (const k of ["liveFrom", "liveUntil"]) if (typeof sent[0]?.[k] === "number") sent[0][k] = Math.round((sent[0][k] - now) / MIN) * MIN;
        assert.deepEqual(sent, [wanted], words);
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

test("a server before 1.0.7 is named when it does not know a word", async () => {
  let error = "";
  const server = createServer((_req, res) => {
    res.statusCode = 400;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: false, error }));
  });
  server.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    error = "unknown setting: force";
    const forced = await typed("node server/scripts/track-admin.mjs set finish=null force=true", base, CREW);
    assert.equal(forced.code, 1);
    assert.match(forced.err, /older than 1\.0\.7, which asks nothing: repeat the command without force=true/);
    error = "unknown action";
    assert.match((await typed("node server/scripts/track-admin.mjs lock-start", base, CREW)).err, /lock-start came with 1\.0\.7: use set start=<time>/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("a server from before the action plan is named as such, and the plan line of status is pointed to", async () => {
  const server = createServer((_req, res) => {
    res.statusCode = 400;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: false, error: "unknown action" }));
  });
  server.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const plan = await typed("node server/scripts/track-admin.mjs plan", base, CREW);
    assert.equal(plan.code, 1);
    assert.match(plan.err, /\nthis server is older than this command: it runs the plan file as it is \(see the plan line of status\)\n$/);
    assert.doesNotMatch(plan.err, /lock-start/);
    // Every other action it does not know still gets the general word.
    assert.match((await typed("node server/scripts/track-admin.mjs lock-start", base, CREW)).err, /lock-start came with 1\.0\.7/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

describe("which server the tools talk to: there is no default", () => {
  const NOBODY = "http://127.0.0.1:9"; // nothing listens there

  /**
   * A copy of the tools in a folder of its own, so that the server/.env they read is the one
   * written here (none when `envFile` is null), whatever this checkout holds. The page folder
   * is there but empty, so preflight and watch find no page files to compare.
   */
  function copyOfTools(envFile: string | null = null): string {
    const root = tempDir();
    mkdirSync(join(root, "scripts", "lib"), { recursive: true });
    mkdirSync(join(root, "public", "track"), { recursive: true });
    for (const file of ["track-admin.mjs", "track-preflight.mjs", "track-watch.mjs", "lib/track-rules.mjs", "lib/track-server.mjs", "lib/server-code.mjs"]) {
      copyFileSync(join(SCRIPTS, file), join(root, "scripts", file));
    }
    // The server's own code that the tools load as it is (scripts/lib/server-code.mjs).
    mkdirSync(join(root, "src"));
    for (const file of ["livePublic.ts", "livePlan.ts"]) copyFileSync(fileURLToPath(new URL(`./${file}`, import.meta.url)), join(root, "src", file));
    if (envFile !== null) writeFileSync(join(root, ".env"), envFile);
    return join(root, "scripts");
  }

  test("the rule: --base or --local, never both, else TRACK_BASE in the environment, else TRACK_BASE in server/.env", () => {
    const file = join(tempDir(), ".env");
    writeFileSync(file, '# the tracker\nTRACK_ADMIN_KEY=k\nexport TRACK_BASE="https://file.example.test/"   # ours\n');
    const env = { TRACK_BASE: " https://env.example.test// " };
    const choose = (opts: object, e: object = env, f: string = file): any => servers.chooseServer(opts, e, f);
    assert.deepEqual(choose({ base: "https://flag.example.test/" }), { base: "https://flag.example.test", from: "--base" });
    assert.deepEqual(choose({ local: true }), { base: "http://localhost:8787", from: "--local" });
    // Two servers named: neither wins, the tool is stopped.
    assert.throws(() => choose({ base: "https://flag.example.test/", local: true }), (e: any) => e instanceof servers.UsageError && e.message === servers.TWO_SERVERS);
    assert.deepEqual(choose({}), { base: "https://env.example.test", from: "TRACK_BASE in the environment" });
    assert.deepEqual(choose({}, { TRACK_BASE: "  " }), { base: "https://file.example.test", from: "TRACK_BASE in server/.env" }, "an empty one names nothing");
    assert.equal(choose({}, {}, join(tempDir(), ".env")), null, "no file");
    writeFileSync(file, "TRACK_BASE=\n");
    assert.equal(choose({}, {}), null, "an empty one in the file names nothing either");
    assert.equal(servers.serverLine(choose({})), "Server: https://env.example.test (from TRACK_BASE in the environment)");
    assert.match(servers.NO_SERVER, /--base <url>.*--local.*TRACK_BASE in the environment or in server\/\.env/);
  });

  test("server/.env is read as the server reads it: where a setting is there twice, the last one counts", async () => {
    const file = join(tempDir(), ".env");
    writeFileSync(file, '# two of them\nTRACK_BASE=https://first.example.test\nTRACK_DEPART=2030-05-01T01:30:00-04:00\nexport TRACK_BASE="https://second.example.test"  # the one in force\nTRACK_DEPART=\n');
    assert.equal(servers.envFileValue("TRACK_BASE", file), "https://second.example.test");
    // A later empty one empties it, as it does for the server.
    assert.equal(servers.envFileValue("TRACK_DEPART", file), "");
    assert.deepEqual(servers.runSettingsHere({}, file), {});
    // As dotenv, which the server loads its .env with, has it.
    const { parse } = await import("dotenv");
    const parsed = parse(readFileSync(file, "utf8"));
    assert.deepEqual([parsed.TRACK_BASE, parsed.TRACK_DEPART], ["https://second.example.test", ""]);
  });

  test("a fix that preflight or watch prints names the server that was checked, however it was named", () => {
    const saved = process.env.TRACK_BASE;
    try {
      assert.equal(preflight.serverOf({ "--local": true }).flags, "--local");
      assert.equal(preflight.serverOf({ "--base": "http://localhost:8787/" }).flags, "--local");
      assert.equal(preflight.serverOf({ "--base": "https://tracker.example.org/" }).flags, "--base https://tracker.example.org");
      // From TRACK_BASE as well: a fix copied into another shell must still go to this server.
      process.env.TRACK_BASE = "https://tracker.example.org";
      assert.deepEqual(preflight.serverOf({}), { base: "https://tracker.example.org", from: "TRACK_BASE in the environment", flags: "--base https://tracker.example.org" });
      assert.throws(() => preflight.serverOf({ "--base": "tracker" }), /^Error: --base must be a URL/);
    } finally {
      if (saved === undefined) delete process.env.TRACK_BASE;
      else process.env.TRACK_BASE = saved;
    }
  });

  test("with no server named, each tool stops with exit code 2 and says the three ways; --help needs none", async () => {
    const dir = copyOfTools();
    const admin = await runTool(join(dir, "track-admin.mjs"), ["status"], { TRACK_ADMIN_KEY: ADMIN_KEY });
    assert.deepEqual([admin.code, admin.out, admin.err], [2, "", `${servers.NO_SERVER}\n`]);
    for (const [script, args] of [["track-preflight.mjs", ["--phase", "deployed"]], ["track-watch.mjs", ["--polls", "1"]]] as const) {
      const r = await runTool(join(dir, script), [...args], { TRACK_ADMIN_KEY: ADMIN_KEY });
      assert.deepEqual([r.code, r.out, r.err, r.alarms], [2, "", `${servers.NO_SERVER} (try --help)\n`, ""], script);
    }
    for (const script of ["track-admin.mjs", "track-preflight.mjs", "track-watch.mjs"]) {
      const help = await runTool(join(dir, script), ["--help"], {});
      assert.deepEqual([help.code, help.err], [0, ""], script);
      assert.match(help.out, /TRACK_BASE/, script);
      assert.doesNotMatch(help.out, /--base[^\n]*\(default/, script);
    }
  });

  test("--base and --local together: each tool stops with exit code 2, in either order, and sends nothing", async () => {
    const t = await tracker();
    try {
      const dir = copyOfTools();
      for (const pair of [["--base", t.base, "--local"], ["--local", "--base", t.base]]) {
        // A printed fix with --local added to try it here: it must not reach the --base server.
        const admin = await runTool(join(dir, "track-admin.mjs"), ["set", "finish=now", "force=true", ...pair], { TRACK_ADMIN_KEY: ADMIN_KEY });
        assert.deepEqual([admin.code, admin.out, admin.err], [2, "", `${servers.TWO_SERVERS}\n`], pair.join(" "));
        for (const [script, args] of [["track-preflight.mjs", ["--phase", "deployed"]], ["track-watch.mjs", ["--polls", "1"]]] as const) {
          const r = await runTool(join(dir, script), [...args, ...pair], { TRACK_ADMIN_KEY: ADMIN_KEY });
          assert.deepEqual([r.code, r.out, r.err, r.alarms], [2, "", `${servers.TWO_SERVERS} (try --help)\n`, ""], `${script} ${pair.join(" ")}`);
        }
      }
      assert.deepEqual(t.requests, []);
    } finally {
      await t.close();
    }
  });

  test("TRACK_BASE in the environment names the server, and the command says so before it acts", async () => {
    const t = await tracker();
    try {
      const r = await runTool(join(copyOfTools(), "track-admin.mjs"), ["status", "--json"], { TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_BASE: `${t.base}/` });
      assert.equal(r.code, 0, r.err);
      assert.equal(r.err, `Server: ${t.base} (from TRACK_BASE in the environment)\n`);
      assert.equal(JSON.parse(r.out).ok, true);
      assert.deepEqual(t.requests, ['POST /api/track/admin {"action":"status"}']);
    } finally {
      await t.close();
    }
  });

  test("TRACK_BASE in server/.env names it when the environment does not, for track-admin and for the preflight", async () => {
    const t = await tracker();
    try {
      const dir = copyOfTools(`# the tracker these tools talk to\nexport TRACK_BASE="${t.base}"   # ours\n`);
      const admin = await runTool(join(dir, "track-admin.mjs"), ["status", "--json"], { TRACK_ADMIN_KEY: ADMIN_KEY });
      assert.equal(admin.code, 0, admin.err);
      assert.equal(admin.err, `Server: ${t.base} (from TRACK_BASE in server/.env)\n`);
      assert.deepEqual(t.requests, ['POST /api/track/admin {"action":"status"}']);

      // The preflight names it the same way and checks that server. The status, which it reads
      // through track-admin, is refused here (a wrong key): the refusal comes back without
      // track-admin's own line about the server.
      t.requests.length = 0;
      const pre = await runTool(join(dir, "track-preflight.mjs"), ["--phase", "deployed"], { TRACK_ADMIN_KEY: "wrong-key-0123456789-0123456789-01" });
      assert.equal(pre.err, `Server: ${t.base} (from TRACK_BASE in server/.env)\n`);
      assert.ok(pre.out.includes(`   (deployed, ${t.base})\n`), pre.out);
      assert.match(pre.out, /the operator status could not be read: HTTP 401: unauthorized the key was refused/);
      assert.ok(!pre.out.includes("Server:"), pre.out);
      for (const asked of ["GET /api/health", "GET /track/health", "GET /track/feed.json", 'POST /api/track/admin {"action":"status"}']) {
        assert.ok(t.requests.includes(asked), `${asked} in ${t.requests.join(", ")}`);
      }
    } finally {
      await t.close();
    }
  });

  test("--base wins over TRACK_BASE, in the environment and in server/.env", async () => {
    const t = await tracker();
    try {
      const dir = copyOfTools(`TRACK_BASE=${NOBODY}\n`);
      const r = await runTool(join(dir, "track-admin.mjs"), ["status", "--json", "--base", t.base], { TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_BASE: NOBODY });
      assert.equal(r.code, 0, r.err);
      assert.equal(r.err, `Server: ${t.base} (from --base)\n`);
      assert.deepEqual(t.requests, ['POST /api/track/admin {"action":"status"}']);

      const args = ["--base", t.base, "--control", `${t.base}/api/health`, "--poll-s", "0.2", "--polls", "1"];
      const w = await runTool(join(dir, "track-watch.mjs"), args, { TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_BASE: NOBODY });
      assert.equal(w.code, 0, w.out + w.err);
      assert.ok(w.err.startsWith(`Server: ${t.base} (from --base)\n`), w.err);
      assert.ok(w.out.startsWith(`Watching ${t.base}\n`), w.out);
      assert.ok(t.requests.includes("GET /track/feed.json"), t.requests.join(", "));
    } finally {
      await t.close();
    }
  });
});

describe("end to end", () => {
  test("the recomputed page id and plan are what a running tracker answers", async () => {
    const t = await tracker();
    try {
      // plan.json byte for byte the body before a run, under the tracker's settings: the page's
      // four as it was before they existed (testing/showAll.ts), and no plan settings, so the
      // plan that ships, which is the sample plan (no departure of its own is set).
      const plan = JSON.parse(readFileSync(new URL("../data/track-plan.json", import.meta.url), "utf8"));
      const { quiet } = planBodies(plan, REVEAL_ALL, { fileRev: plan.rev, sample: true });
      assert.equal(await (await fetch(`${t.base}/track/plan.json`)).text(), quiet.text);
      // The page id from the page's files alone, and the feed names the body's tag.
      const f: any = await (await fetch(`${t.base}/track/feed.json`)).json();
      assert.equal(pageIdOf(preflight.localPageFiles()), f.page);
      assert.equal(f.plan.tag, quiet.tag);
    } finally {
      await t.close();
    }
  });

  test("track-preflight: reads everything, writes nothing, and says why it is NO-GO", async () => {
    const t = await tracker();
    try {
      const before = readdirSync(t.dir, { recursive: true }).sort();
      const r = await tool("track-preflight.mjs", ["--phase", "deployed", "--base", t.base, "--all"]);
      assert.equal(r.code, 1, r.out + r.err);
      assert.match(r.out, /^NO-GO {3}\(deployed, /);
      assert.match(r.out, /0 phones are approved, wanted at least 1/);
      assert.match(r.out, /page files are served byte for byte/);
      assert.match(r.out, /OK +page id [0-9a-f]{12}/);
      assert.match(r.out, /3 routes from the start to the finish, the plan route \(central\) among them/);
      // A tracker on the sample plan, right after its deploy: said, and no reason to stop.
      assert.match(r.out, /WARN +the server runs the sample plan: no departure is set \(TRACK_DEPART\)\n +-> set TRACK_DEPART on the server/);
      assert.match(r.out, /Manual list\n {2}\[ \] /);
      assert.ok(!r.out.includes(ADMIN_KEY) && !r.err.includes(ADMIN_KEY));
      const posts = t.requests.filter((x) => !x.startsWith("GET "));
      assert.deepEqual(posts, ['POST /api/track/admin {"action":"status"}']);
      assert.deepEqual(readdirSync(t.dir, { recursive: true }).sort(), before);

      const misspelt = join(tempDir(), "expect.json");
      writeFileSync(misspelt, '{"server":"1"}');
      assert.equal((await tool("track-preflight.mjs", ["--phase", "deployed", "--base", t.base, "--expect", misspelt])).code, 2);
      assert.equal((await tool("track-preflight.mjs", ["--phase", "someday", "--base", t.base])).code, 2);
      // Without --phase the server's own departure picks it; the sample plan's is nobody's.
      const chosen = await tool("track-preflight.mjs", ["--base", t.base]);
      assert.match(chosen.out, /^NO-GO {3}\(deployed, chosen: the server runs the sample plan, http:\/\/127\.0\.0\.1:\d+\)\n/);
    } finally {
      await t.close();
    }
  });

  test("track-preflight: without --phase the time to the server's departure picks the phase, and the first line says so", async () => {
    // A plan of the team's own that leaves in two hours: the window phase.
    const depart = Math.floor((Date.now() + 2 * H) / MIN) * MIN;
    const t = await tracker({ plan: { ...loadTrackPlan(), depart } });
    try {
      const r = await tool("track-preflight.mjs", ["--base", t.base]);
      assert.match(r.out, /^NO-GO {3}\(window, chosen by the time to the departure, \w{3}, \w{3} \d+, [\d:]+ [AP]M E[SD]T, http:/);
    } finally {
      await t.close();
    }
    // No key here and a page that keeps the departure to itself: the phase has to be named.
    const quiet = await tracker({ plan: { ...loadTrackPlan(), depart }, env: { TRACK_SHOW_DEPARTURE: "false" } });
    try {
      const blind = await tool("track-preflight.mjs", ["--base", quiet.base], "wrong-key-0123456789-0123456789-01");
      assert.equal(blind.code, 2, blind.out + blind.err);
      assert.match(blind.err, /name the phase with --phase: when the run leaves is not known here/);
    } finally {
      await quiet.close();
    }
  });

  test("track-preflight: nobody there is 'could not tell'", async () => {
    const t = await tracker();
    await t.close();
    const r = await tool("track-preflight.mjs", ["--phase", "deployed", "--base", t.base]);
    assert.match(r.out, /cannot be reached: ECONNREFUSED/);
    assert.match(r.out, /UNKNOWN the operator status could not be read/);
  });

  test("track-watch: polls, logs, archives, raises the alarm, writes nothing", async () => {
    const t = await tracker();
    const out = tempDir();
    try {
      // A page that says the run has ended far too early.
      const body: any = await (await fetch(`${t.base}/track/feed.json`)).json();
      t.requests.length = 0;
      t.replace.feed = JSON.stringify({ ...body, state: "finished", start: DEPART, finish: DEPART + H });
      const log = join(out, "watch.ndjson");
      const args = ["--base", t.base, "--control", `${t.base}/api/health`, "--poll-s", "0.2", "--polls", "4", "--log", log, "--archive", join(out, "archive")];
      const r = await tool("track-watch.mjs", args);
      assert.equal(r.code, 0, r.out + r.err);
      assert.match(r.out, /ALERT +the run shows finished after only 60 min/);
      assert.match(r.out, /page "finished"/);
      assert.match(r.alarms, /osascript .*Tracker ALERT the run shows finished/);
      assert.match(r.alarms, /say Tracker\. the run shows finished/);
      assert.ok(!/Messages/.test(r.alarms));
      assert.ok(!r.err.includes("\x07"), "no bell where there is no terminal");
      const lines = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.ok(lines.filter((l) => l.kind === "poll").length >= 3);
      assert.ok(lines.some((l) => l.kind === "say" && l.level === "ALERT"));
      assert.ok(lines.some((l) => l.kind === "poll" && l.status === "ok" && l.health === 200));
      assert.deepEqual(readdirSync(join(out, "archive")).map((n) => n.replace(/^.*Z-/, "")).sort(), ["feed.json", "path.json"]);
      const posts = t.requests.filter((x) => !x.startsWith("GET "));
      assert.ok(posts.length >= 1);
      assert.deepEqual([...new Set(posts)], ['POST /api/track/admin {"action":"status"}']);
      assert.ok(!t.requests.includes("GET /api/health"), "the control address is left alone while the feed answers");
      // Where the plan ends, once: the body does not change while it watches.
      assert.equal(t.requests.filter((x) => x === "GET /track/plan.json").length, 1, t.requests.join(", "));
    } finally {
      await t.close();
    }
  });

  test("a finish that was missed: told at the first look, ended by the command that is printed; the other commands do what they say", async () => {
    // The plan's own drive, 36 hours long, ended an hour ago 600 m from the hotel: its last fix was at speed.
    const real: any = loadTrackPlan();
    const depart = Math.floor((Date.now() - 37 * H) / MIN) * MIN;
    const t = await tracker({ plan: { ...real, depart } });
    try {
      const post = async (path: string, body: object): Promise<any> => {
        const headers = { "content-type": "application/json", "x-track-admin": ADMIN_KEY };
        const r = await fetch(`${t.base}/api/track/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
        assert.equal(r.status, 200, `${path} ${JSON.stringify(body).slice(0, 80)}`);
        return r.json();
      };
      const admin = (action: string, more: object = {}): Promise<any> => post("admin", { action, ...more });
      const upload = (pts: any[], ev: any[] = []): Promise<any> =>
        post("ingest", { v: 1, dev: A.id, app: "1.3.4", sentAt: Date.now(), share: true, run: { id: depart, active: true }, driver: { name: "Joe", since: depart }, ev, pts, head: null });
      const page = async (): Promise<any> => (await fetch(`${t.base}/track/feed.json?${Math.random()}`)).json();
      const main = real.routes.find((r: any) => r.id === real.planRoute);
      const fixAt = (mile: number, at: number, mps: number): any[] => {
        let i = 1;
        while (i < main.mi.length - 1 && main.mi[i] < mile) i++;
        const f = Math.min(1, Math.max(0, (mile - main.mi[i - 1]) / (main.mi[i] - main.mi[i - 1] || 1)));
        const [a, b] = [main.line[i - 1], main.line[i]];
        return [at, a[1] + (b[1] - a[1]) * f, a[0] + (b[0] - a[0]) * f, mps, 6, null, 0];
      };
      await upload([]);
      await admin("approve", { id: A.id });
      const drive = Array.from({ length: 2161 }, (_, i) => fixAt(((main.miles - 0.4) * i) / 2160, depart + i * MIN, i === 0 ? 0 : i === 2160 ? 8 : 35));
      for (let i = 0; i < drive.length; i += 300) await upload(drive.slice(i, i + 300), i === 0 ? [{ t: depart, type: "start" }] : []);
      await admin("set", { liveUntil: Date.now() + 3 * H });
      assert.deepEqual(await page().then((f) => [f.state, f.start, f.finish, f.mi.left]), ["lost", depart, null, 0.4]);

      // What a watcher says that has only just been started, and the commands it prints.
      const look = async (): Promise<{ out: string; commands: string[] }> => {
        const r = await tool("track-watch.mjs", ["--base", t.base, "--control", `${t.base}/api/health`, "--poll-s", "0.2", "--polls", "1"]);
        assert.equal(r.code, 0, r.out + r.err);
        return { out: r.out, commands: r.out.split("\n").flatMap(commandsIn) };
      };
      const first = await look();
      assert.match(first.out, /ALERT +the car looks arrived but no finish is recorded \(0\.4 mi to go for 6\d min\): ask the crew/);
      assert.match(first.out, /ALERT +the public window closes in (3 h|2 h 5\d min) and the run is not finished, but the car has been near the hotel: do NOT extend it/);
      assert.ok(!first.commands.some((c) => c.includes("liveUntil")), "the window is left alone");
      const ends = first.commands.filter((c) => c.includes("set finish="));
      assert.deepEqual([...new Set(ends)], [`node server/scripts/track-admin.mjs set finish=<the time the car stopped at the hotel> force=true --base ${t.base}`]);

      // The crew stopped two minutes after the last fix. Without the yes the server asks first.
      const stopped = depart + 36 * H + 2 * MIN;
      const asked = await typed(ends[0].replace(" force=true", ""), t.base, stopped);
      assert.equal(asked.code, 1);
      assert.match(asked.err, /NOT DONE/);
      assert.equal((await page()).finish, null);
      const done = await typed(ends[0], t.base, stopped);
      assert.equal(done.code, 0, done.err);
      assert.deepEqual(await page().then((f) => [f.state, f.start, f.finish]), ["finished", depart, stopped]);
      const after = await look();
      assert.ok(!/looks arrived|public window|finish recorded/.test(after.out), after.out);

      /** A command as the rules print it with no server words: TRACK_BASE, which `typed` sets, names the server. */
      const type = async (words: string, time = stopped): Promise<void> => {
        assert.ok(COMMANDS[words], words);
        const r = await typed(`node server/scripts/track-admin.mjs ${words}`, t.base, time);
        assert.equal(r.code, 0, `${words}: ${r.err}`);
      };
      await type("set unfinish=true force=true");
      assert.deepEqual(await page().then((f) => [f.state, f.finish]), ["lost", null]);

      // Stop is pressed near the hotel: a finish by that press, which the crew's minute then corrects.
      const pressed = Date.now();
      await upload([fixAt(main.miles - 0.4, pressed, 8)], [{ t: pressed, type: "stop" }]);
      assert.equal((await admin("status")).finishBy, "stop");
      const corrected = await look();
      assert.match(corrected.out, /WARN +finish recorded by "stop" \(Stop pressed by the hotel\) at \w+, \w+ \d+, [\d:]+ [AP]M P[SD]T: compare with the minute the crew noted/);
      const correct = corrected.commands.find((c) => c.includes("set finish="));
      assert.equal(correct, `node server/scripts/track-admin.mjs set finish=<time> force=true --base ${t.base}`);
      assert.equal((await typed(String(correct), t.base, stopped)).code, 0);
      assert.deepEqual(await page().then((f) => [f.state, f.finish]), ["finished", stopped]);

      // The start, the window, and the reset.
      await type("lock-start");
      assert.equal((await admin("status")).overrides.start, depart);
      await type("set start=<time> force=true", depart + 5 * MIN);
      assert.equal((await page()).start, depart + 5 * MIN);
      await type("set liveUntil=+24h");
      assert.ok(Math.abs((await admin("status")).liveUntil - Date.now() - 24 * H) < MIN);
      await type("set liveFrom=null liveUntil=null note=null");
      assert.deepEqual(await admin("status").then((x) => [x.liveFrom, x.liveUntil]), [depart - 3 * H, depart + 72 * H]);
      await type("reset force=true confirm=ARCHIVE");
      assert.deepEqual(await page().then((f) => [f.state, f.start, f.finish]), ["overdue", null, null]);
      assert.ok(readdirSync(join(t.dir, "track")).some((n) => /^fixes-.*\.ndjson$/.test(n)), "set aside, not thrown away");
    } finally {
      await t.close();
    }
  });

  test("track-watch: a wrong key leaves it watching the public page", async () => {
    const t = await tracker();
    try {
      const r = await tool("track-watch.mjs", ["--base", t.base, "--poll-s", "0.2", "--polls", "1"], "wrong-key-0123456789-0123456789-01");
      assert.equal(r.code, 0);
      assert.match(r.out, /public only/);
      // No control address named: said once, at the start, and nobody else's server is asked.
      assert.match(r.out, /^Watching .*\nno control address \(--control or TRACK_WATCH_CONTROL\): when the feed fails, this watcher cannot tell whether the server or this computer's connection is the cause\n/);
    } finally {
      await t.close();
    }
  });

  test("track-watch: --text-to alone sends nothing, and the test text needs a terminal", async () => {
    const t = await tracker();
    try {
      t.replace.feed = JSON.stringify({ ...feed(Date.now()), state: "finished", start: DEPART, finish: DEPART + H });
      const r = await tool("track-watch.mjs", ["--base", t.base, "--poll-s", "0.2", "--polls", "1", "--text-to", "+13125550123"]);
      assert.match(r.out, /NO text messages: run --test-alert first/);
      assert.ok(!/Messages|3125550123/.test(r.alarms));
      const test = await tool("track-watch.mjs", ["--test-alert", "--text-to", "+13125550123"]);
      assert.equal(test.code, 2);
      // For want of a terminal, not of a server: the test alert asks none.
      assert.match(test.err, /has to be run by hand, in a terminal/);
      assert.ok(!/Messages|3125550123/.test(test.alarms));
    } finally {
      await t.close();
    }
  });
});

// ───────────────────────────── the command line's clock ─────────────────────────────

describe("track-admin.mjs: Eastern time by the date", () => {
  // A printed time is read as one of the year it is now in New York ("this year"), so the dates
  // here are of the year the test runs in.
  const year = Number(new Date().toLocaleString("en-US", { timeZone: "America/New_York", year: "numeric" }));
  const cases = [
    ["July", Date.UTC(year, 6, 3, 14, 43), "EDT", "-04:00", `${year}-07-03T10:43:00`],
    ["January", Date.UTC(year, 0, 15, 15, 43), "EST", "-05:00", `${year}-01-15T10:43:00`],
  ] as const;
  for (const [month, t, zone, offset, wall] of cases) {
    test(`a ${month} time: printed as ${zone}, written ${offset}, and read back from what status prints`, async () => {
      // A plan that leaves that day, so that a window that day lies within its 30 days.
      const s = await tracker({ plan: { ...loadTrackPlan(), depart: t } });
      try {
        const weekday = new Date(t).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short" });
        const day = new Date(t).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
        const printed = `${weekday}, ${day}, 10:43:00 AM ${zone}`;
        const first = await tool("track-admin.mjs", ["set", `liveFrom=${wall}${offset}`, "--base", s.base]);
        assert.equal(first.code, 0, first.err);
        assert.match(first.err, new RegExp(`^liveFrom = ${weekday}, ${day}, ${year}, 10:43:00 AM ${zone} {2}\\(${wall}${offset}\\)$`, "m"));
        const status = await tool("track-admin.mjs", ["status", "--base", s.base]);
        const shown = /public window (.+?) {2}to/.exec(status.out)?.[1];
        assert.equal(shown, printed);
        // What status printed, typed back in, is the same moment.
        const again = await tool("track-admin.mjs", ["set", `liveFrom=${shown}`, "--base", s.base]);
        assert.equal(again.code, 0, again.err);
        assert.match(again.err, new RegExp(`\\(${wall}${offset}\\)$`, "m"));
        const json = await tool("track-admin.mjs", ["status", "--json", "--base", s.base]);
        assert.equal(JSON.parse(json.out).liveFrom, t);
      } finally {
        await s.close();
      }
    });
  }
});

// ───────────────────────────── phones without the app, on the command line ─────────────────────────────

describe("track-admin.mjs and track-preflight.mjs: phones without the app", () => {
  const UPLOAD = "track-tools-upload-key-0123456789abcdef";

  test("status names such a phone's app, says whether these apps can report, and what came in by their doors", async () => {
    // A plan that leaves in ten days: the public window is shut, so a phone not yet approved is taken (200).
    const t = await tracker({ plan: { ...loadTrackPlan(), depart: Date.now() + 240 * H }, env: { TRACK_INGEST_KEY: UPLOAD } });
    try {
      const empty = await tool("track-admin.mjs", ["status", "--base", t.base]);
      assert.equal(empty.code, 0, empty.err);
      assert.ok(empty.out.includes('\n  none yet: turn on "Share live" in the app, or start OwnTracks or Traccar Client\n'), empty.out);
      // One OwnTracks location, signed in with the upload key.
      const r = await fetch(`${t.base}/api/track/owntracks`, {
        method: "POST",
        headers: { authorization: `Basic ${Buffer.from(`van:${UPLOAD}`).toString("base64")}`, "x-limit-d": "phone", "content-type": "application/json" },
        body: JSON.stringify({ _type: "location", lat: 40.7, lon: -74.0, tst: Math.round(Date.now() / 1000), acc: 8, tid: "VA" }),
      });
      assert.deepEqual([r.status, await r.text()], [200, "[]"]);
      const s = await tool("track-admin.mjs", ["status", "--base", t.base]);
      assert.equal(s.code, 0, s.err);
      const lines = s.out.split("\n");
      const told = [
        lines.find((l) => /^ {6}id ot-van-phone-[0-9a-f]{32} {3}first seen .+ {3}OwnTracks$/.test(l)),
        lines.find((l) => l === "      phone: OwnTracks: positions only (no health report, no Start button, no Share live switch)"),
        lines.find((l) => l === "  other apps    OwnTracks and Traccar Client can report"),
        lines.find((l) => /^ {2}OwnTracks: 1 request, 1 position, 1 from a phone not approved, the last (just now|\d+ s ago)$/.test(l)),
        lines.find((l) => l === "  Traccar Client: nothing yet"),
      ];
      assert.ok(told.every((l) => l !== undefined), s.out);
      // Other readouts are searched for these words (a hide, a drive on record): none of these lines has them.
      for (const l of told) assert.doesNotMatch(String(l), /HIDDEN|on record/);
    } finally {
      await t.close();
    }
    // Without an upload key the doors are shut, and that is said; nothing is told of what they received.
    const off = await tracker();
    try {
      const s = await tool("track-admin.mjs", ["status", "--base", off.base]);
      assert.ok(s.out.includes("\n  other apps    off: no upload key (TRACK_INGEST_KEY)\n"), s.out);
      assert.doesNotMatch(s.out, /\n {2}(OwnTracks|Traccar Client): /);
    } finally {
      await off.close();
    }
  });

  test("the preflight's help says which code to expect for such a phone", async () => {
    const help = await tool("track-preflight.mjs", ["--help"]);
    assert.equal(help.code, 0, help.err);
    assert.match(help.out, /for OwnTracks and\s+Traccar Client, the code on the operator page/);
  });
});
