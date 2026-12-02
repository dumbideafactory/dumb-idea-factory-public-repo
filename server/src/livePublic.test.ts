/**
 * What the tracker publishes (livePublic.ts).
 *
 * The list: under each of the 24 combinations of the four settings, a tracker (mountTrack, the
 * frozen test plan, the real engine) is read at fixed moments of one simulated drive, without
 * and with a preview link, and every field of every answer must be in PUBLIC_FIELDS; nothing in
 * the list may be stale; and what a setting withholds must not be there without a preview link.
 * Then the shapes on their own: the views of plan.json, the feed's field-by-field copy, the
 * settings as they are read, and the settings over HTTP as a run comes onto the page.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLiveEngine } from "./liveEngine.js";
import { blankFeed } from "./liveEngineStub.js";
import { simulateDrive } from "./liveEngineSim.js";
import { mountTrack, type TrackEngine } from "./liveHttp.js";
import { loadTrackPlan } from "./livePlan.js";
import {
  PLAN_VIEWS,
  PUBLIC_FIELDS,
  REVEAL_ALL,
  REVEAL_DEFAULTS,
  planBodies,
  publicFeed,
  publicPlan,
  revealFromEnv,
  type PlanView,
  type Reveal,
} from "./livePublic.js";
import { DEFAULT_OVERRIDES, createLiveStore } from "./liveStore.js";
import type { Feed, StoredBatch, TrackPlan } from "./liveTypes.js";

const ADMIN_KEY = "unit-test-admin-key-0123456789abcdef";
const A = "device-A-00000000001";
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

const loaded = loadTrackPlan({ file: new URL("./testing/track-plan.fixture.json", import.meta.url) });
if (!loaded) throw new Error("the frozen test plan does not load");
// With the two optional fields of a team's own plan (scripts/team-route.mjs), at the values the
// page takes without them, so that every field plan.json can carry is published here.
const PLAN: TrackPlan = {
  ...loaded,
  start: { ...loaded.start, label: "NYC", zone: "America/New_York" },
  finish: { ...loaded.finish, label: "LA", zone: "America/Los_Angeles" },
};
const T0 = PLAN.depart;
/** The car leaves twenty minutes late, so the planned departure passes with no run on the page. */
const DEPART = T0 + 20 * MIN;
/** The phone is off for forty minutes at speed: the page goes silent, and the health check alarms. */
const SILENT = T0 + 3 * HOUR;

const dirs: string[] = [];
const servers: HttpServer[] = [];
after(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "track-public-"));
  dirs.push(d);
  return d;
}

// ───────────────────────────── a tracker to read ─────────────────────────────

interface Reply {
  status: number;
  json: any;
  headers: Headers;
}

interface Site {
  at(ms: number): void;
  get(path: string, headers?: Record<string, string>): Promise<Reply>;
  admin(action: string, body?: Record<string, unknown>): Promise<Reply>;
  ingest(body: unknown): Promise<Reply>;
}

/** The four settings as a deployer writes them. */
function settingsOf(r: Reveal): Record<string, string> {
  return {
    TRACK_SHOW_DEPARTURE: String(r.departure),
    TRACK_SHOW_STOPS: r.stops,
    TRACK_STOP_DETAIL: r.stopDetail,
    TRACK_SHOW_SPEED: String(r.speed),
  };
}

async function site(o: { at: number; dataDir?: string; settings?: Record<string, string>; engine?: TrackEngine }): Promise<Site> {
  let t = o.at;
  const app = express();
  mountTrack(app, {
    env: { DATA_DIR: o.dataDir ?? tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY, NODE_ENV: "test", ...o.settings },
    now: () => t,
    engine: o.engine,
    plan: PLAN,
    publicDir: tempDir(),
  });
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, init?: RequestInit): Promise<Reply> => {
    const r = await fetch(base + path, init);
    const text = await r.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: r.status, json, headers: r.headers };
  };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> =>
    call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return {
    at(ms) {
      t = ms;
    },
    get: (path, headers) => call(path, { headers }),
    admin: (action, body = {}) => post("/api/track/admin", { action, ...body }, { "x-track-admin": ADMIN_KEY }),
    ingest: (body) => post("/api/track/ingest", body),
  };
}

/**
 * The files a server has after this drive, with the phone approved by a tracker that started
 * with the speed switch at `showSpeed` (TRACK_SHOW_SPEED).
 */
function filesOf(batches: StoredBatch[], showSpeed = true): string {
  const dataDir = tempDir();
  const at = batches[0].rx - HOUR;
  const store = createLiveStore({ dir: join(dataDir, "track"), now: () => at, showSpeed });
  const dropped = { pts: 0, future: 0, ev: 0, over: 0, fields: [] };
  store.accept({ dev: A, sentAt: at, share: true, run: null, driver: null, ev: [], pts: [], head: null, ack: null, ackEv: null, dropped }, at);
  assert.deepEqual(store.approve(A), { ok: true, saved: true });
  writeFileSync(join(dataDir, "track", "fixes.ndjson"), batches.map((b) => JSON.stringify(b) + "\n").join(""));
  return dataDir;
}

// ───────────────────────────── flattening an answer ─────────────────────────────

/** Every leaf of a body as a path (`feed.pos.lat`, `plan.routes[].stops[].mi`), and whether it ever had a value. */
function leaves(prefix: string, v: unknown, out: Map<string, boolean>): void {
  const note = (path: string, value: boolean): void => void out.set(path, (out.get(path) ?? false) || value);
  if (Array.isArray(v)) {
    if (v.length === 0) note(prefix, false);
    for (const x of v) leaves(`${prefix}[]`, x, out);
  } else if (typeof v === "object" && v !== null) {
    const keys = Object.keys(v);
    if (keys.length === 0) note(prefix, false);
    for (const k of keys) leaves(`${prefix}.${k}`, (v as Record<string, unknown>)[k], out);
  } else note(prefix, v !== null && v !== undefined);
}

const LISTED = new Set(PUBLIC_FIELDS.map((f) => f.path));

/** A path is listed, or it is empty and the stem of a listed one (a null `feed.pos`, an empty `legs`). */
function isListed(path: string, hadValue: boolean): boolean {
  if (LISTED.has(path)) return true;
  return !hadValue && [...LISTED].some((p) => p.startsWith(`${path}.`) || p.startsWith(`${path}[`));
}

/** What document an answer is, for its paths: an answer that is not a 200 is an error, health aside. */
function docOf(path: string, status: number): string {
  if (path.startsWith("/track/health")) return "health";
  if (status !== 200) return "error";
  return path.slice("/track/".length).split(".")[0];
}

// ───────────────────────────── the drive and its moments ─────────────────────────────

let DRIVE: StoredBatch[] = [];
/** Moments of the drive, in order, and whether a run is on the public page then. */
let MOMENTS: { name: string; at: number; run: boolean }[] = [];

before(() => {
  DRIVE = simulateDrive({
    plan: PLAN,
    dev: A,
    departT: DEPART,
    // Often enough for a speed held for a minute (eight readings in it): the drivers' top-speed
    // ranks after the finish.
    fixEveryS: 7,
    flushS: 300,
    hbS: 300,
    changes: [
      { name: "Sam", mi: 300 },
      { name: "Alex", mi: 1200 },
    ],
    outages: [{ fromT: SILENT, toT: SILENT + 40 * MIN }],
  }).batches;
  // Where the states fall, as the engine has them on this drive.
  const engine = createLiveEngine(PLAN);
  for (const b of DRIVE) engine.onBatch(b, { replay: true });
  engine.onConfig({ approved: [A], primary: A, sharingOff: [], overrides: { ...DEFAULT_OVERRIDES } });
  const first = (from: number, to: number, state: string): number => {
    for (let t = from; t <= to; t += MIN) if (engine.feed(t, { preview: false }).state === state) return t;
    throw new Error(`no "${state}" between ${new Date(from).toISOString()} and ${new Date(to).toISOString()}`);
  };
  const end = DRIVE[DRIVE.length - 1].rx + 10 * MIN;
  MOMENTS = [
    { name: "before the window", at: T0 - 4 * HOUR, run: false },
    { name: "pre", at: T0 - HOUR, run: false },
    { name: "past the departure", at: T0 + 10 * MIN, run: false },
    { name: "live", at: T0 + 2 * HOUR, run: true },
    // Five minutes into the silence, so the health check alarms as well.
    { name: "lost", at: Math.max(first(SILENT, SILENT + 30 * MIN, "lost"), SILENT + 6 * MIN), run: true },
    { name: "stopped", at: first(T0 + 5 * HOUR, T0 + 12 * HOUR, "stopped") + 3 * MIN, run: true },
    { name: "finished", at: first(end, end + HOUR, "finished"), run: true },
  ];
  const states = MOMENTS.map((m) => engine.feed(m.at, { preview: false }).state);
  assert.deepEqual(states, ["pre", "pre", "overdue", "live", "lost", "stopped", "finished"]);
});

/** The 24 combinations of the four settings. */
const COMBINATIONS: Reveal[] = [true, false].flatMap((departure) =>
  (["after-start", "always", "never"] as const).flatMap((stops) =>
    (["name", "exact"] as const).flatMap((stopDetail) => [true, false].map((speed) => ({ departure, stops, stopDetail, speed })))
  )
);

const DOCS = ["/track/feed.json", "/track/plan.json", "/track/path.json?from=0", "/track/health"];

interface Seen {
  /** Every path of the public answers, and whether it had a value. */
  pub: Map<string, boolean>;
  /** The same of the answers to a preview link. */
  preview: Map<string, boolean>;
  /** Paths with a value in a public answer while no run was on the page. */
  pubBeforeRun: Map<string, boolean>;
  /** Public feed states seen. */
  states: Set<string>;
}

/** One tracker under these settings, read at every moment of the drive, hidden, and switched off. */
async function readAll(reveal: Reveal): Promise<Seen> {
  const s = await site({ at: MOMENTS[0].at, dataDir: filesOf(DRIVE, reveal.speed), settings: settingsOf(reveal) });
  const seen: Seen = { pub: new Map(), preview: new Map(), pubBeforeRun: new Map(), states: new Set() };
  const pv = `pv=${encodeURIComponent((await s.admin("previewToken", { hours: 72 })).json.token)}`;
  const read = async (run: boolean): Promise<void> => {
    for (const path of DOCS) {
      const r = await s.get(path);
      leaves(docOf(path, r.status), r.json, seen.pub);
      if (!run) leaves(docOf(path, r.status), r.json, seen.pubBeforeRun);
      if (path === "/track/feed.json") seen.states.add(r.json.state);
      const p = await s.get(`${path}${path.includes("?") ? "&" : "?"}${pv}`);
      leaves(docOf(path, p.status), p.json, seen.preview);
    }
  };
  for (const m of MOMENTS) {
    s.at(m.at);
    await read(m.run);
    if (m.name === "live") {
      assert.equal((await s.admin("hide")).status, 200);
      await read(false);
      assert.equal((await s.admin("show")).status, 200);
      // The operator's banner, from here on.
      assert.equal((await s.admin("set", { note: "Fuel stop" })).status, 200);
    }
  }
  assert.equal((await s.admin("disable")).status, 200);
  await read(false);
  return seen;
}

describe("everything the tracker publishes is listed (PUBLIC_FIELDS)", () => {
  const all = new Map<string, Seen>();
  const union = new Map<string, boolean>();

  before(async () => {
    for (const reveal of COMBINATIONS) {
      const seen = await readAll(reveal);
      all.set(JSON.stringify(reveal), seen);
      for (const m of [seen.pub, seen.preview]) for (const [p, v] of m) union.set(p, (union.get(p) ?? false) || v);
    }
    // The body of an answer that is not a 200: an engine that fails.
    const broken = await site({
      at: T0,
      engine: {
        ...createLiveEngine(PLAN),
        feed() {
          throw new Error("feed bug");
        },
      } as TrackEngine,
    });
    const r = await broken.get("/track/feed.json");
    assert.equal(r.status, 503);
    leaves("error", r.json, union);
    // ... and the health check's, which then names the engine.
    const health = await broken.get("/track/health");
    assert.deepEqual([health.status, health.json], [503, { ok: false, problems: ["engine"] }]);
    leaves("health", health.json, union);
  });

  test("every field of every answer, in all 24 combinations of the settings, is in the list", () => {
    for (const [reveal, seen] of all) {
      for (const m of [seen.pub, seen.preview]) {
        for (const [path, hadValue] of m) {
          assert.ok(isListed(path, hadValue), `${path} is published but not listed in PUBLIC_FIELDS (src/livePublic.ts): say what it reveals and which setting withholds it (${reveal})`);
        }
      }
    }
  });

  test("nothing in the list is stale: every listed field was published", () => {
    const never = PUBLIC_FIELDS.map((f) => f.path).filter((p) => union.get(p) !== true);
    assert.deepEqual(never, []);
  });

  test("what a setting withholds is not there without a preview link, and is there with one", () => {
    for (const field of PUBLIC_FIELDS.filter((f) => f.hiddenUnder)) {
      const { reveal: when, beforeRun } = field.hiddenUnder!;
      let combos = 0;
      for (const [key, seen] of all) {
        const reveal: Reveal = JSON.parse(key);
        if (!Object.entries(when).every(([k, v]) => reveal[k as keyof Reveal] === v)) continue;
        combos++;
        const pub = beforeRun ? seen.pubBeforeRun : seen.pub;
        assert.notEqual(pub.get(field.path), true, `${field.path} is published under ${key}`);
        assert.equal(seen.preview.get(field.path), true, `a preview link sees ${field.path} under ${key}`);
      }
      assert.ok(combos > 0, field.path);
    }
  });

  test("a departure that is not shown is not given away by the state either", () => {
    for (const [key, seen] of all) {
      const reveal: Reveal = JSON.parse(key);
      assert.equal(seen.states.has("overdue"), reveal.departure, key);
    }
  });

  test("with the speed switched off from the start, no answer has the current speed, a preview's included", () => {
    for (const [key, seen] of all) {
      const reveal: Reveal = JSON.parse(key);
      for (const m of [seen.pub, seen.preview]) assert.equal(m.get("feed.speed.now") === true, reveal.speed, key);
    }
  });
});

// ───────────────────────────── the shapes on their own ─────────────────────────────

const META = { fileRev: PLAN.rev, sample: false };

describe("plan.json: the views", () => {
  /** plan.json as liveHttp.ts made it before the settings existed. */
  function before(plan: TrackPlan, hidden: boolean): Record<string, unknown> {
    const base = { v: 1, rev: plan.rev, depart: plan.depart, totalS: plan.totalS, planRoute: plan.planRoute };
    if (hidden) return { ...base, hidden: true, start: null, finish: null, routes: [], places: [] };
    const { attribution, licence, licenceUrl } = plan.source!;
    return {
      ...base,
      hidden: false,
      start: plan.start,
      finish: plan.finish,
      routes: plan.routes.map(({ id, name, color, miles, line, stops }) => ({ id, name, color, miles, line, stops })),
      places: plan.places.map(({ name, mi }) => ({ name, mi })),
      source: { attribution, licence, licenceUrl },
    };
  }

  test("with everything shown, the body is the one from before the settings, with the sample mark and the tag", () => {
    const bodies = planBodies(PLAN, REVEAL_ALL, META);
    for (const view of ["quiet", "open", "full"] as const) {
      const { tag, sample, ...rest } = JSON.parse(bodies[view].text);
      assert.deepEqual([sample, tag], [false, bodies[view].tag]);
      assert.deepEqual(rest, before(PLAN, false), view);
    }
    const { tag: _t, sample: _s, ...hidden } = JSON.parse(bodies.hidden.text);
    assert.deepEqual(hidden, before(PLAN, true));
    // That page is still there for a team that asks for it; one that asks for nothing gets a quiet one.
    assert.deepEqual(REVEAL_ALL, { departure: true, stops: "always", stopDetail: "exact", speed: true });
    assert.deepEqual(REVEAL_DEFAULTS, { departure: false, stops: "after-start", stopDetail: "name", speed: false });
    assert.deepEqual(revealFromEnv(settingsOf(REVEAL_ALL)), { ok: true, reveal: REVEAL_ALL });
  });

  test("the tag is the last key, the fingerprint of the body without it", () => {
    for (const view of PLAN_VIEWS) {
      const { text, tag } = planBodies(PLAN, REVEAL_ALL, META)[view];
      const body = JSON.parse(text);
      assert.equal(Object.keys(body).at(-1), "tag");
      assert.match(tag, /^[0-9a-f]{16}$/);
      assert.equal(text, JSON.stringify({ ...publicPlan(PLAN, view, REVEAL_ALL, META), tag }));
    }
  });

  test("the four views under each setting of the stops: none, by name and whole mile, or exactly", () => {
    const stopsOf = (r: Reveal, view: PlanView): unknown[] => publicPlan(PLAN, view, r, META).routes.flatMap((x) => x.stops);
    const exact = PLAN.routes.flatMap((r) => r.stops.map((s) => ({ mi: s.mi, dwellS: s.dwellS, name: s.name, lat: s.lat, lon: s.lon })));
    const named = PLAN.routes.flatMap((r) => r.stops.map((s) => ({ mi: Math.round(s.mi), name: s.name })));
    for (const stopDetail of ["name", "exact"] as const) {
      const shown = stopDetail === "name" ? named : exact;
      const r = (stops: Reveal["stops"]): Reveal => ({ ...REVEAL_ALL, stops, stopDetail });
      assert.deepEqual([stopsOf(r("after-start"), "quiet"), stopsOf(r("after-start"), "open")], [[], shown]);
      assert.deepEqual([stopsOf(r("always"), "quiet"), stopsOf(r("always"), "open")], [shown, shown]);
      assert.deepEqual([stopsOf(r("never"), "quiet"), stopsOf(r("never"), "open")], [[], []]);
      for (const stops of ["after-start", "always", "never"] as const) {
        assert.deepEqual(stopsOf(r(stops), "full"), exact, "a preview link sees every stop exactly");
        assert.deepEqual(publicPlan(PLAN, "hidden", r(stops), META).routes, []);
      }
    }
    // By name: no place, no length, whole miles.
    for (const s of stopsOf({ ...REVEAL_ALL, stopDetail: "name" }, "open") as Record<string, unknown>[]) {
      assert.deepEqual(Object.keys(s), ["mi", "name"]);
      assert.ok(Number.isInteger(s.mi));
    }
    // "always" and "never" make one body of the two.
    for (const stops of ["always", "never"] as const) {
      const b = planBodies(PLAN, { ...REVEAL_ALL, stops }, META);
      assert.equal(b.quiet.text, b.open.text);
    }
    assert.notEqual(planBodies(PLAN, { ...REVEAL_ALL, stops: "after-start" }, META).quiet.tag, planBodies(PLAN, { ...REVEAL_ALL, stops: "after-start" }, META).open.tag);
  });

  test("the departure: shown, withheld, never for a sample plan, always to a preview link", () => {
    for (const view of PLAN_VIEWS) {
      assert.equal(publicPlan(PLAN, view, REVEAL_ALL, META).depart, PLAN.depart, view);
      assert.equal(publicPlan(PLAN, view, { ...REVEAL_ALL, departure: false }, META).depart, view === "full" ? PLAN.depart : null, view);
      assert.equal(publicPlan(PLAN, view, REVEAL_ALL, { ...META, sample: true }).depart, view === "full" ? PLAN.depart : null, view);
      assert.equal(publicPlan(PLAN, view, REVEAL_ALL, { ...META, sample: true }).sample, true, view);
    }
    // The revision is the plan file's, as the caller says.
    assert.equal(publicPlan({ ...PLAN, rev: "what-the-settings-made" }, "open", REVEAL_ALL, META).rev, PLAN.rev);
  });

  test("an unlisted field does not get out: a stop, a place, an end or a source with more in it", () => {
    const more = { secret: 2 };
    const plan: TrackPlan = {
      ...PLAN,
      start: { ...PLAN.start, ...more },
      routes: PLAN.routes.map((r) => ({ ...r, stops: r.stops.map((s) => ({ ...s, ...more })), ...more })),
      places: PLAN.places.map((p) => ({ ...p, lat: 1, lon: 2 })),
      source: { ...PLAN.source!, ...more },
      ...more,
    } as TrackPlan;
    for (const view of PLAN_VIEWS) {
      const text = JSON.stringify(publicPlan(plan, view, REVEAL_ALL, META));
      assert.doesNotMatch(text, /secret|"lat":1,|"lon":2[,}]|router|geometry|generated|builtAt|"mi":\[/, view);
    }
  });
});

describe("feed.json: the copy", () => {
  /** A feed of the engine's, as it comes out of it. */
  const engineFeed = (state: Feed["state"] = "live"): Feed => ({
    ...blankFeed(PLAN, T0 + HOUR, state, { note: null, showSpeed: true, pathEpoch: 1 }),
    asOf: T0 + HOUR,
    next: { name: "Planned stop", mi: 472.06, inMi: 12.4 },
    stopsDone: 1,
  });

  test("an unlisted field does not get out, at the top or inside one", () => {
    const feed = { ...engineFeed(), extra: 1, pos: { lat: 1, lon: 2, hdg: null, t: 3, secret: 2 }, plan: { ...engineFeed().plan, builtAt: "x" } } as unknown as Feed;
    const out = publicFeed(feed, { preview: false }, REVEAL_ALL, { ...META, tag: "t" }) as unknown as Record<string, any>;
    assert.equal("extra" in out, false);
    assert.deepEqual(out.pos, { lat: 1, lon: 2, hdg: null, t: 3 });
    assert.deepEqual(Object.keys(out.plan), ["depart", "totalS", "route", "rev", "tag"]);
    // An object where a value belongs is not passed on either.
    const odd = publicFeed({ ...engineFeed(), note: { secret: 2 } } as unknown as Feed, { preview: false }, REVEAL_ALL, { ...META, tag: "t" });
    assert.equal(odd.note, null);
  });

  test("everything else comes out as it went in, in the engine's order", () => {
    const feed = engineFeed();
    const out = publicFeed(feed, { preview: false }, REVEAL_ALL, { ...META, tag: "t" });
    assert.deepEqual(Object.keys(out), Object.keys(feed));
    assert.deepEqual(out, { ...feed, plan: { ...feed.plan, tag: "t" } });
  });

  test("the settings: the departure and overdue, the next stop by name, never, and a preview link past them", () => {
    const tag = { ...META, tag: "t" };
    const quiet: Reveal = { departure: false, stops: "never", stopDetail: "name", speed: true };
    const overdue = engineFeed("overdue");
    const out = publicFeed(overdue, { preview: false }, quiet, tag);
    assert.deepEqual([out.state, out.plan.depart, out.next, "stopsDone" in out], ["pre", null, null, false]);
    const named = publicFeed(engineFeed(), { preview: false }, { ...quiet, stops: "always" }, tag);
    assert.deepEqual(named.next, { name: "Planned stop", mi: 472, inMi: 12 });
    const sample = publicFeed(overdue, { preview: false }, REVEAL_ALL, { ...tag, sample: true });
    assert.deepEqual([sample.state, sample.plan.depart], ["pre", null]);
    const preview = publicFeed(overdue, { preview: true }, quiet, tag);
    assert.deepEqual([preview.state, preview.plan.depart, preview.next, preview.stopsDone], ["overdue", T0, overdue.next, 1]);
    // The current speed goes out only while it is switched on, whatever the engine sends.
    const off = publicFeed({ ...engineFeed(), speed: { avg: 70, now: 71, plan: 79, show: false } }, { preview: true }, REVEAL_ALL, tag);
    assert.equal(off.speed.now, null);
  });
});

describe("the settings as they are read", () => {
  test("not set: the defaults; any case, spaces and one pair of quotes are taken", () => {
    assert.deepEqual(revealFromEnv({}), { ok: true, reveal: REVEAL_DEFAULTS });
    const r = revealFromEnv({ TRACK_SHOW_DEPARTURE: " FALSE ", TRACK_SHOW_STOPS: '"After-Start"', TRACK_STOP_DETAIL: "'name'", TRACK_SHOW_SPEED: "", TRACK_HOST: "x" });
    assert.deepEqual(r, { ok: true, reveal: { departure: false, stops: "after-start", stopDetail: "name", speed: REVEAL_DEFAULTS.speed } });
  });

  test("a value that cannot be used is a problem, each named with what is accepted, all together", () => {
    const r = revealFromEnv({ TRACK_SHOW_DEPARTURE: "yes", TRACK_SHOW_STOPS: "sometimes", TRACK_STOP_DETAIL: "exact", TRACK_SHOW_SPEED: "1" });
    assert.deepEqual(r, {
      ok: false,
      problems: [
        'TRACK_SHOW_DEPARTURE: "yes" is not one of true, false.',
        'TRACK_SHOW_STOPS: "sometimes" is not one of after-start, always, never.',
        'TRACK_SHOW_SPEED: "1" is not one of true, false.',
      ],
    });
    // A long value is quoted in part: a message stays one line.
    const long = revealFromEnv({ TRACK_SHOW_STOPS: "x".repeat(500) });
    assert.ok(!long.ok && long.problems[0].length < 140, JSON.stringify(long));
  });

  test("only the four are read: another variable that cannot be read does not matter", () => {
    const env = Object.defineProperty({ TRACK_SHOW_STOPS: "never" }, "TRACK_HOST", {
      get() {
        throw new Error("not to be read");
      },
      enumerable: true,
    });
    assert.deepEqual(revealFromEnv(env), { ok: true, reveal: { ...REVEAL_DEFAULTS, stops: "never" } });
  });
});

describe("the settings over HTTP", () => {
  /** A tracker on the whole drive, at `at`, under these settings. */
  async function onDrive(at: number, settings: Record<string, string>): Promise<Site> {
    return site({ at, dataDir: filesOf(DRIVE), settings });
  }

  test("after-start: the stops come with the run, under a new tag, and go with a hide", async () => {
    const s = await onDrive(T0 - HOUR, { TRACK_SHOW_STOPS: "after-start" });
    const before = await s.get("/track/plan.json");
    assert.deepEqual(before.json.routes.map((r: any) => r.stops.length), [0, 0, 0]);
    const tagBefore = (await s.get("/track/feed.json")).json.plan.tag;
    assert.equal(tagBefore, before.json.tag);
    const etag = before.headers.get("etag") ?? "";
    assert.equal((await s.get("/track/plan.json", { "If-None-Match": etag })).status, 304);

    s.at(T0 + 2 * HOUR); // the run is on the page
    const feed = (await s.get("/track/feed.json")).json;
    assert.equal(feed.state, "live");
    assert.notEqual(feed.plan.tag, tagBefore);
    const during = await s.get(`/track/plan.json?tag=${feed.plan.tag}`);
    assert.equal(during.json.tag, feed.plan.tag);
    assert.ok(during.json.routes[0].stops.length > 0);
    assert.notEqual(during.headers.get("etag"), etag);
    assert.equal(during.headers.get("cache-control"), "private, max-age=86400, immutable");
    // A browser that revalidates the copy from before the run gets the new body.
    const again = await s.get("/track/plan.json", { "If-None-Match": etag });
    assert.deepEqual([again.status, again.json.tag], [200, feed.plan.tag]);
    // The address of the earlier body now gets this one, and is not to be kept.
    const stale = await s.get(`/track/plan.json?tag=${tagBefore}`);
    assert.deepEqual([stale.json.tag, stale.headers.get("cache-control")], [feed.plan.tag, "private, no-cache"]);

    assert.equal((await s.admin("hide")).status, 200);
    const hidden = await s.get("/track/plan.json");
    const pausedFeed = (await s.get("/track/feed.json")).json;
    assert.deepEqual([hidden.json.hidden, hidden.json.routes, pausedFeed.state, pausedFeed.plan.tag], [true, [], "paused", hidden.json.tag]);
    assert.equal(hidden.headers.get("cache-control"), "no-store");
  });

  test("never: no stops, no next stop, no count of the stops done, while the plan clock still counts them", async () => {
    const at = T0 + 2 * HOUR;
    const never = await onDrive(at, { TRACK_SHOW_STOPS: "never" });
    const always = await onDrive(at, { TRACK_SHOW_STOPS: "always" });
    const [n, a] = [(await never.get("/track/feed.json")).json, (await always.get("/track/feed.json")).json];
    assert.deepEqual([n.next, "stopsDone" in n], [null, false]);
    assert.ok(a.next !== null && typeof a.stopsDone === "number");
    assert.equal(n.time.aheadS, a.time.aheadS, "the stops still count in the plan's clock");
    assert.equal(n.time.eta, a.time.eta);
    assert.deepEqual((await never.get("/track/plan.json")).json.routes.map((r: any) => r.stops), [[], [], []]);
  });

  test("a setting that cannot be used: the tracker is not configured, says so, and shows nothing", async () => {
    const app = express();
    const line = mountTrack(app, {
      env: { DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY, NODE_ENV: "test", TRACK_SHOW_STOPS: "sometimes" },
      plan: PLAN,
      publicDir: tempDir(),
    });
    assert.match(line, /^⚠ NOT CONFIGURED: TRACK_SHOW_STOPS: "sometimes" is not one of after-start, always, never\./);
    const server = app.listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const r = await fetch(`${base}/api/track/ingest`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.deepEqual([r.status, await r.json()], [503, { ok: false, error: "tracker not configured" }]);
    for (const path of ["/track/feed.json", "/track/plan.json", "/track/"]) assert.equal((await fetch(base + path)).status, 503, path);
  });
});

describe("the defaults over HTTP: a tracker that sets none of the four", () => {
  /** A tracker on the whole drive, at `at`, with none of the page settings. */
  async function quiet(at: number): Promise<Site> {
    return site({ at, dataDir: filesOf(DRIVE, false) });
  }
  const moment = (name: string): number => {
    const m = MOMENTS.find((x) => x.name === name);
    if (!m) throw new Error(`no moment "${name}"`);
    return m.at;
  };

  test("before the run: no departure, still pre past it, no stops, no current speed", async () => {
    const s = await quiet(moment("pre"));
    for (const name of ["pre", "past the departure"]) {
      s.at(moment(name));
      const feed = (await s.get("/track/feed.json")).json;
      assert.deepEqual([feed.state, feed.plan.depart, feed.start, feed.speed.show, feed.speed.now], ["pre", null, null, false, null], name);
      const plan = (await s.get("/track/plan.json")).json;
      assert.deepEqual([plan.depart, plan.sample, plan.routes.map((r: any) => r.stops.length)], [null, false, [0, 0, 0]], name);
      assert.equal(feed.plan.tag, plan.tag, name);
    }
  });

  test("the run comes onto the page: a new tag, the stops by name and whole mile, a new ETag; the departure stays withheld", async () => {
    const s = await quiet(moment("past the departure"));
    const before = await s.get("/track/plan.json");
    const etag = before.headers.get("etag") ?? "";
    assert.equal((await s.get("/track/plan.json", { "If-None-Match": etag })).status, 304);

    s.at(moment("live"));
    const feed = (await s.get("/track/feed.json")).json;
    assert.deepEqual([feed.state, feed.plan.depart, feed.speed.show, feed.speed.now], ["live", null, false, null]);
    assert.notEqual(feed.plan.tag, before.json.tag);
    // The next stop by name and whole mile.
    assert.deepEqual(Object.keys(feed.next), ["name", "mi", "inMi"]);
    assert.ok(Number.isInteger(feed.next.mi) && Number.isInteger(feed.next.inMi), JSON.stringify(feed.next));
    const during = await s.get(`/track/plan.json?tag=${feed.plan.tag}`);
    assert.equal(during.json.tag, feed.plan.tag);
    assert.equal(during.json.depart, null);
    for (const r of during.json.routes) {
      assert.ok(r.stops.length > 0, r.id);
      for (const stop of r.stops) {
        assert.deepEqual(Object.keys(stop), ["mi", "name"]);
        assert.ok(Number.isInteger(stop.mi));
      }
    }
    assert.notEqual(during.headers.get("etag"), etag);
    // A copy from before the run is not good for this body: 200 with the new one, never 304.
    const again = await s.get("/track/plan.json", { "If-None-Match": etag });
    assert.deepEqual([again.status, again.json.tag], [200, feed.plan.tag]);
  });

  test("after the finish each driver's results are there although the current speed is not", async () => {
    const s = await quiet(moment("finished"));
    const feed = (await s.get("/track/feed.json")).json;
    assert.deepEqual([feed.state, feed.speed.show, feed.speed.now], ["finished", false, null]);
    assert.ok(feed.result.drivers.length >= 2, JSON.stringify(feed.result));
    for (const d of feed.result.drivers) assert.ok(Number.isFinite(d.avgMph) && Number.isInteger(d.topRank) && Number.isFinite(d.movingS), JSON.stringify(d));
  });

  test("a hide gives the hidden body and its tag; show brings the run's body back, and a reset the quiet one", async () => {
    const s = await quiet(moment("live"));
    const open = (await s.get("/track/plan.json")).json;
    assert.ok(open.routes[0].stops.length > 0);
    assert.equal((await s.admin("hide")).status, 200);
    const hidden = await s.get("/track/plan.json");
    const paused = (await s.get("/track/feed.json")).json;
    assert.deepEqual([hidden.json.hidden, hidden.json.routes, paused.state, paused.plan.tag], [true, [], "paused", hidden.json.tag]);
    assert.equal(hidden.headers.get("cache-control"), "no-store");
    assert.equal((await s.admin("show")).status, 200);
    assert.equal((await s.get("/track/plan.json")).json.tag, open.tag);
    assert.equal((await s.admin("reset", { force: true })).status, 200);
    const after = (await s.get("/track/feed.json")).json;
    const plan = (await s.get("/track/plan.json")).json;
    assert.deepEqual([after.state, after.start, plan.routes.map((r: any) => r.stops.length), after.plan.tag], ["pre", null, [0, 0, 0], plan.tag]);
  });

  test("a preview link sees past them: the departure, overdue, every stop exactly, the next stop exactly; not past the speed switch", async () => {
    const s = await quiet(moment("past the departure"));
    const pv = `pv=${encodeURIComponent((await s.admin("previewToken", { hours: 72 })).json.token)}`;
    const feed = (await s.get(`/track/feed.json?${pv}`)).json;
    assert.deepEqual([feed.state, feed.plan.depart], ["overdue", PLAN.depart]);
    const plan = (await s.get(`/track/plan.json?${pv}`)).json;
    assert.equal(plan.depart, PLAN.depart);
    assert.deepEqual(
      plan.routes.map((r: any) => r.stops),
      PLAN.routes.map((r) => r.stops.map((x) => ({ mi: x.mi, dwellS: x.dwellS, name: x.name, lat: x.lat, lon: x.lon })))
    );
    s.at(moment("live"));
    const live = (await s.get(`/track/feed.json?${pv}`)).json;
    const pub = (await s.get("/track/feed.json")).json;
    assert.equal(live.next.name, pub.next.name);
    assert.ok(!Number.isInteger(live.next.mi) || !Number.isInteger(live.next.inMi), `exact: ${JSON.stringify(live.next)}`);
    assert.equal(typeof live.stopsDone, "number");
    assert.deepEqual([live.speed.show, live.speed.now], [false, null], "the operator sees the dial as viewers will");
  });
});
