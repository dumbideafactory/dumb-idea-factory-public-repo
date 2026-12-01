/**
 * The operator's guard (release 1.0.7), end to end: what an operator change would do to the run
 * on the public page is worked out before it is made, and a change that takes the run off the
 * page, finishes it, takes its finish back or moves its start needs a yes (force). With it:
 * locking the start, the limits on times set by hand, a reset that fails closed, an enable that
 * says when it failed, and path epochs that differ at every boot.
 *
 * The numbers engine runs on the FROZEN plan (testing/track-plan.fixture.json, as in
 * liveEngine.test.ts), on simulated drives, behind mountTrack() on a throwaway port, with a
 * clock the test moves.
 */
import { test, describe, after, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import express from "express";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLiveEngine } from "./liveEngine.js";
import { mergeBatches, simulateDrive, type SimOptions } from "./liveEngineSim.js";
import { createStubEngine } from "./liveEngineStub.js";
import { mountTrack, type TrackEngine } from "./liveHttp.js";
import { loadTrackPlan } from "./livePlan.js";
import { createLiveStore } from "./liveStore.js";
import type { Feed, StoredBatch, TrackPlan } from "./liveTypes.js";
import { SHOW_ALL } from "./testing/showAll.js";
import { tinyPlan } from "./testing/tinyPlan.js";

const ADMIN_KEY = "unit-test-admin-key-0123456789abcdef";
const A = "device-A-00000000001"; // the tracker phone: approved first, so the primary
const B = "device-B-00000000002"; // the spare
const C = "device-C-00000000003";
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const loaded = loadTrackPlan({ file: new URL("./testing/track-plan.fixture.json", import.meta.url) });
if (!loaded || loaded.rev !== "2026-11-30T16:52:16.149Z") throw new Error("the guard's tests run on the frozen fixture");
const PLAN: TrackPlan = loaded;
const T0 = PLAN.depart;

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
  const d = mkdtempSync(join(tmpdir(), "track-guard-"));
  dirs.push(d);
  return d;
}

// ───────────────────────── a tracker to act on ─────────────────────────

interface Reply {
  status: number;
  text: string;
  json: any;
}

interface Site {
  base: string;
  dataDir: string;
  now(): number;
  /** Set the server's clock. */
  at(ms: number): void;
  get(path: string): Promise<Reply>;
  ingest(body: unknown): Promise<Reply>;
  admin(action: string, body?: Record<string, unknown>): Promise<Reply>;
  set(body: Record<string, unknown>): Promise<Reply>;
  feed(): Promise<Feed>;
  status(): Promise<any>;
  /** The server started again on the same files. */
  restart(at?: number): Promise<Site>;
}

async function site(o: { at: number; dataDir?: string; engine?: TrackEngine; plan?: TrackPlan }): Promise<Site> {
  let t = o.at;
  const dataDir = o.dataDir ?? tempDir();
  const app = express();
  mountTrack(app, {
    // No key, and NODE_ENV=test: uploads are open, as on a developer's computer. The page
    // settings as the page was before the settings existed (testing/showAll.ts).
    env: { DATA_DIR: dataDir, TRACK_ADMIN_KEY: ADMIN_KEY, NODE_ENV: "test", ...SHOW_ALL },
    now: () => t,
    engine: o.engine,
    plan: o.plan ?? PLAN,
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
    return { status: r.status, text, json };
  };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> =>
    call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const admin = (action: string, body: Record<string, unknown> = {}): Promise<Reply> =>
    post("/api/track/admin", { action, ...body }, { "x-track-admin": ADMIN_KEY });
  return {
    base,
    dataDir,
    now: () => t,
    at(ms) {
      t = ms;
    },
    get: (path) => call(path),
    ingest: (body) => post("/api/track/ingest", body),
    admin,
    set: (body) => admin("set", body),
    feed: async () => (await call("/track/feed.json")).json,
    status: async () => (await admin("status")).json,
    restart: (at = t) => site({ at, dataDir, plan: o.plan }),
  };
}

const wire = (dev: string, sentAt: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1,
  dev,
  sentAt,
  share: true,
  run: null,
  driver: null,
  pts: [],
  head: null,
  ...over,
});

/** A stored batch of a simulated drive as the phone would have sent it. */
const asSent = (b: StoredBatch): Record<string, unknown> =>
  wire(b.dev, b.sentAt, { run: b.run, driver: b.driver, ev: b.ev, pts: b.pts, ...(b.st ? { st: b.st } : {}) });

/** Send what of a drive is still to come at `s.now()`, up to `until`, each upload at the moment it was received. */
async function play(s: Site, batches: StoredBatch[], until = Infinity): Promise<void> {
  for (const b of batches) {
    if (b.rx < s.now()) continue;
    if (b.rx > until) break;
    s.at(b.rx);
    const r = await s.ingest(asSent(b));
    assert.equal(r.status, 200, r.text);
  }
}

const logOf = (dataDir: string): string => join(dataDir, "track", "fixes.ndjson");
const stateOf = (dataDir: string): string => join(dataDir, "track", "state.json");

/** The files a server would have on disk after `batches`, with those phones approved (the first is the primary). */
function filesOf(batches: StoredBatch[], phones: string[]): string {
  const dataDir = tempDir();
  const at = Math.min(T0 - 8 * HOUR, batches[0]?.rx ?? Infinity);
  const store = createLiveStore({ dir: join(dataDir, "track"), now: () => at });
  for (const dev of phones) {
    const dropped = { pts: 0, future: 0, ev: 0, over: 0, fields: [] };
    store.accept({ dev, sentAt: at, share: true, run: null, driver: null, ev: [], pts: [], head: null, ack: null, ackEv: null, dropped }, at);
    assert.deepEqual(store.approve(dev), { ok: true, saved: true });
  }
  writeFileSync(logOf(dataDir), batches.map((b) => JSON.stringify(b) + "\n").join(""));
  return dataDir;
}

/** A server on its own copy of those files. */
async function siteOn(files: string, at: number, o: { engine?: TrackEngine } = {}): Promise<Site> {
  const dataDir = tempDir();
  cpSync(files, dataDir, { recursive: true });
  return site({ at, dataDir, ...o });
}

// ───────────────────────── the drives ─────────────────────────

const drive = (o: Partial<SimOptions>): StoredBatch[] => simulateDrive({ plan: PLAN, ...o }).batches;
const upTo = (batches: StoredBatch[], t: number): StoredBatch[] => batches.filter((b) => b.rx <= t);

/** Three hours into the run. B's Start was pressed in the garage 25 minutes before A's and left running. */
const ROAD = T0 + 3 * HOUR;
/** The whole drive: both pressed, 20 s apart. */
let END = 0;
let FINISH = 0;
/** DATA_DIRs to copy: A and B on the road, A alone on the road, both at the hotel. */
let road = "";
let alone = "";
let hotel = "";

before(async () => {
  const some = { fixEveryS: 20, flushS: 40, hbS: 60 };
  const a = upTo(drive({ ...some, dev: A }), ROAD);
  const b = upTo(drive({ ...some, dev: B, pressT: T0 - 25 * MIN, departT: T0, offsetM: { north: 4, east: 3 }, driver: "Sam" }), ROAD);
  road = filesOf(mergeBatches(a, b), [A, B]);
  alone = filesOf(a, [A]);
  const few = { fixEveryS: 60, flushS: 300, hbS: 300 };
  const all = mergeBatches(drive({ ...few, dev: A }), drive({ ...few, dev: B, pressT: T0 + 20 * SEC, offsetM: { north: 4, east: 3 } }));
  hotel = filesOf(all, [A, B]);
  END = all[all.length - 1].rx + MIN;
  const s = await siteOn(hotel, END);
  const f = await s.feed();
  assert.deepEqual([f.state, f.start], ["finished", T0]);
  FINISH = f.finish as number;
});

// ───────────────────────── nothing has changed ─────────────────────────

/** Everything a change could show in: the public page's answers, a preview's, the status, every file. */
async function everything(s: Site, pv: string): Promise<Record<string, unknown>> {
  const answers: Record<string, string> = {};
  for (const path of ["feed.json", "path.json?from=0", "path.json?from=100", "plan.json", `feed.json?pv=${pv}`, `path.json?pv=${pv}`, "health"]) {
    answers[path] = (await s.get(`/track/${path}`)).text;
  }
  // (After the answers: it says how long the page's last fold took.)
  const { proc: _, ...status } = await s.status();
  const dir = join(s.dataDir, "track");
  const files: Record<string, unknown> = {};
  for (const name of readdirSync(dir).sort()) {
    const st = statSync(join(dir, name));
    files[name] = st.isFile() ? [st.ino, st.mtimeMs, readFileSync(join(dir, name), "utf8")] : "a folder";
  }
  return { answers, status, files };
}

async function previewOf(s: Site): Promise<string> {
  return (await s.admin("previewToken")).json.token;
}

interface Asked {
  /** What was refused, in the server's words. */
  error: string;
  before: { state: string; start: number | null; finish: number | null };
  after: { state: string; start: number | null; finish: number | null };
}

/** The change is refused with the guard's 409, and nothing whatever has changed. */
async function refused(s: Site, action: string, body: Record<string, unknown> = {}): Promise<Asked> {
  const pv = await previewOf(s);
  const had = await everything(s, pv);
  const r = await s.admin(action, body);
  assert.equal(r.status, 409, `${action} ${JSON.stringify(body)}: ${r.text}`);
  assert.deepEqual(Object.keys(r.json), ["ok", "guard", "error", "before", "after"]);
  assert.deepEqual([r.json.ok, r.json.guard], [false, true]);
  for (const run of [r.json.before, r.json.after]) assert.deepEqual(Object.keys(run), ["state", "start", "finish"]);
  assert.match(r.json.error, /^[A-Z][^\n]*[^.]$/, "one sentence");
  assert.deepEqual(await everything(s, pv), had, `${action} ${JSON.stringify(body)}`);
  return r.json;
}

/** Refused without force; with it the change is made, says the same sentence, and the page shows what it said. */
async function refusedThenForced(s: Site, action: string, body: Record<string, unknown> = {}): Promise<Asked> {
  const asked = await refused(s, action, body);
  const r = await s.admin(action, { ...body, force: true });
  assert.deepEqual([r.status, r.json.ok, r.json.saved, r.json.guard], [200, true, true, undefined], r.text);
  assert.equal(r.json.warning, asked.error);
  assert.deepEqual([r.json.before, r.json.after], [asked.before, asked.after]);
  return asked;
}

const runOf = (f: Feed): Asked["before"] => ({ state: f.state, start: f.start, finish: f.finish });

// ───────────────────────── lockStart ─────────────────────────

describe("lockStart", () => {
  /** A wrong press in the garage, taken back, and the real one 40 s after the departure. */
  const PRESS = T0 + 40 * SEC;
  const wrong = (dev: string): StoredBatch[] => {
    const at = { lat: PLAN.start.lat, lon: PLAN.start.lon };
    const message = (t: number, type: "start" | "stop", active: boolean): StoredBatch => ({
      rx: t + 400,
      dev,
      sentAt: t,
      share: true,
      run: { id: T0 - 12 * MIN, active },
      driver: null,
      ev: [{ t, type }],
      pts: type === "start" ? [[t, at.lat, at.lon, 0, 8, null, 0]] : [],
    });
    return [message(T0 - 12 * MIN, "start", true), message(T0 - 5 * MIN, "stop", false)];
  };

  async function pullingOut(): Promise<{ s: Site; rest: StoredBatch[] }> {
    const some = { fixEveryS: 10, flushS: 20, hbS: 60, departT: PRESS };
    const a = [...wrong(A), ...drive({ ...some, dev: A })];
    const b = drive({ ...some, dev: B, pressT: PRESS + 20 * SEC, offsetM: { north: 4, east: 3 } });
    const batches = upTo(mergeBatches(a, b), T0 + 2 * HOUR);
    const s = await siteOn(filesOf([], [A, B]), T0 - 2 * HOUR);
    const now = T0 + 10 * MIN;
    await play(s, batches, T0 - 8 * MIN);
    // What an operator's screen shows from now on, if nobody refreshes it.
    assert.deepEqual([(await s.status()).start, (await s.status()).startKind], [T0 - 12 * MIN, "provisional"]);
    await play(s, batches, now);
    s.at(now);
    return { s, rest: batches.filter((x) => x.rx > now) };
  }

  test("locks the start the server has at that moment; from then on no press, phone or restart moves it, and nothing on the page changes", async () => {
    const { s, rest } = await pullingOut();
    const shown = await s.feed();
    assert.deepEqual([shown.start, (await s.status()).startKind], [PRESS, "latched"]);
    const r = await s.admin("lockStart");
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(Object.keys(r.json), ["ok", "saved", "start", "overrides", "cfg"]);
    assert.deepEqual([r.json.ok, r.json.saved, r.json.start, r.json.overrides.start], [true, true, PRESS, PRESS]);
    assert.deepEqual(await s.feed(), shown, "the same page, its path epoch included");
    const st = await s.status();
    assert.deepEqual([st.start, st.startKind, st.overrides.start], [PRESS, "admin", PRESS]);
    assert.equal(JSON.parse(readFileSync(stateOf(s.dataDir), "utf8")).overrides.start, PRESS);

    // On the road: Stop and Start on both phones, the other phone made primary, the tracker unapproved.
    await play(s, rest, T0 + 30 * MIN);
    for (const dev of [A, B]) {
      for (const type of ["stop", "start"]) {
        s.at(s.now() + 5 * SEC);
        await s.ingest(wire(dev, s.now(), { run: { id: s.now(), active: true }, ev: [{ t: s.now(), type }] }));
      }
    }
    for (const [action, id] of [["primary", B], ["unapprove", A], ["approve", A], ["primary", A]]) {
      const change = await s.admin(action, { id });
      assert.deepEqual([change.status, change.json.warning], [200, undefined], change.text);
      assert.equal((await s.feed()).start, PRESS, `${action} ${id}`);
    }
    assert.equal((await (await s.restart()).feed()).start, PRESS);
  });

  test("a start that is forced already: nothing to do, nothing written", async () => {
    const s = await siteOn(road, ROAD);
    assert.equal((await s.set({ start: T0 + 30 * SEC })).status, 200);
    const pv = await previewOf(s);
    const had = await everything(s, pv);
    const r = await s.admin("lockStart");
    assert.deepEqual([r.status, r.json.ok, r.json.start, r.json.overrides.start], [200, true, T0 + 30 * SEC, T0 + 30 * SEC]);
    assert.deepEqual(await everything(s, pv), had);
  });

  test("no start to lock: a plain 409, and nothing changed", async () => {
    const empty = await site({ at: T0 - 8 * HOUR });
    const waiting = await siteOn(filesOf([], [A, B]), T0 - HOUR);
    const away = await (await siteOn(road, ROAD)).restart();
    await away.ingest(wire(A, ROAD, { share: false })); // the primary hides, and the server starts again
    const hidden = await away.restart();
    for (const s of [empty, waiting, hidden]) {
      const pv = await previewOf(s);
      const had = await everything(s, pv);
      const r = await s.admin("lockStart");
      assert.deepEqual([r.status, r.json], [409, { ok: false, error: "there is no start on the public page to lock" }]);
      assert.deepEqual(await everything(s, pv), had);
    }
  });

  test("the page hidden, paused by the spare, or delayed: the start is the one of now", async () => {
    for (const what of ["hide", "spare", "delay"]) {
      const s = await siteOn(road, ROAD);
      if (what === "hide") await s.admin("hide");
      if (what === "spare") await s.ingest(wire(B, ROAD, { share: false }));
      if (what === "delay") {
        await s.set({ delayS: 4 * 3600 });
        assert.equal((await s.feed()).start, null);
      }
      const r = await s.admin("lockStart");
      assert.deepEqual([r.status, r.json.start, r.json.warning], [200, T0, undefined], what);
    }
  });

  test("an estimated start is locked as it stands", async () => {
    // Start pressed ten minutes down the road: the fallback.
    const late = upTo(drive({ dev: A, fixEveryS: 10, flushS: 20, hbS: 60, pressT: T0 + 10 * MIN }), T0 + HOUR);
    const s = await siteOn(filesOf(late, [A]), T0 + HOUR);
    const st = await s.status();
    assert.deepEqual([st.startKind, st.start], ["estimated", T0 + 10 * MIN]);
    const r = await s.admin("lockStart");
    assert.deepEqual([r.status, r.json.start], [200, T0 + 10 * MIN]);
    assert.deepEqual([(await s.status()).startKind, (await s.feed()).start], ["admin", T0 + 10 * MIN]);
  });

  test("a disk that will not take it: in force, and said", async () => {
    const s = await siteOn(road, ROAD);
    mkdirSync(`${stateOf(s.dataDir)}.tmp`);
    const r = await s.admin("lockStart");
    assert.deepEqual([r.status, r.json.ok, r.json.saved, r.json.start], [200, true, false, T0]);
    assert.match(r.json.warning, /^applied, but it could not be saved to disk/);
  });
});

// ───────────────────────── the guard ─────────────────────────

describe("a change that would touch the run on the public page", () => {
  const S = "Thu, Nov 26, 2:00:00 AM ET";
  type Case = [what: string, action: string, body: () => Record<string, unknown>, says: RegExp, after: () => Partial<Asked["after"]>];

  const onTheRoad: Case[] = [
    ["primary B: B's Start was pressed 25 min before A's", "primary", () => ({ id: B }), /^This moves the start from Thu, Nov 26, 2:00:00 AM ET to Thu, Nov 26, 1:35:00 AM ET$/, () => ({ state: "live", start: T0 - 25 * MIN })],
    ["unapprove A: B takes over, with its own press", "unapprove", () => ({ id: A }), /^This moves the start from Thu, Nov 26, 2:00:00 AM ET to Thu, Nov 26, 1:35:00 AM ET$/, () => ({ state: "live", start: T0 - 25 * MIN })],
    ["a start two hours late", "set", () => ({ start: T0 + 2 * HOUR }), /^This moves the start from .*2:00:00 AM ET to Thu, Nov 26, 4:00:00 AM ET$/, () => ({ state: "live", start: T0 + 2 * HOUR })],
    ["a start a minute and a millisecond late", "set", () => ({ start: T0 + MIN + 1 }), /^This moves the start /, () => ({ start: T0 + MIN + 1 })],
    ["start now", "set", () => ({ start: ROAD }), /^This moves the start from .* to Thu, Nov 26, 5:00:00 AM ET$/, () => ({ start: ROAD })],
    ["start now, by a clock a little ahead of the server's", "set", () => ({ start: ROAD + 800 }), /^This moves the start /, () => ({ start: ROAD + 800 })],
    ["a start on the wrong day", "set", () => ({ start: ROAD + DAY }), new RegExp(`^This takes the run that started ${S} off the public page until Fri, Nov 27, 5:00:00 AM ET$`), () => ({ state: "overdue", start: null })],
    ["a window that opens after the start", "set", () => ({ liveFrom: ROAD - MIN }), new RegExp(`^This takes the run that started ${S} off the public page$`), () => ({ state: "overdue", start: null })],
    ["a window that closed before the start", "set", () => ({ liveUntil: T0 - HOUR }), /off the public page$/, () => ({ state: "overdue", start: null })],
    ["a window that closes now", "set", () => ({ liveUntil: ROAD }), new RegExp(`^This closes the public window on the run that started ${S}$`), () => ({ state: "live", start: T0 })],
    ["a window that closes now, by a clock a little ahead", "set", () => ({ liveUntil: ROAD + 800 }), /^This closes the public window /, () => ({ start: T0 })],
    ["finish now", "set", () => ({ finish: ROAD }), new RegExp(`^This finishes the run that started ${S} at Thu, Nov 26, 5:00:00 AM ET$`), () => ({ state: "finished", start: T0, finish: ROAD })],
    ["finish now, by a clock a little ahead", "set", () => ({ finish: ROAD + 800 }), /^This finishes the run /, () => ({ state: "finished", finish: ROAD + 800 })],
    ["a finish in ten hours: none would be detected until then", "set", () => ({ finish: ROAD + 10 * HOUR }), /^This finishes the run .* at Thu, Nov 26, 3:00:00 PM ET$/, () => ({ state: "live", finish: null })],
    ["a finish before the start", "set", () => ({ finish: T0 - 1 }), /^The finish, Thu, Nov 26, 1:59:59 AM ET, is earlier than the start of the run, Thu, Nov 26, 2:00:00 AM ET$/, () => ({ state: "finished" })],
    ["a finish before the start that is set with it", "set", () => ({ start: T0 + 30 * SEC, finish: T0 + 10 * SEC }), /^The finish, Thu, Nov 26, 2:00:10 AM ET, is earlier than the start of the run, Thu, Nov 26, 2:00:30 AM ET$/, () => ({ state: "finished" })],
  ];
  const atTheHotel: Case[] = [
    ["unfinish", "set", () => ({ unfinish: true }), /^This takes back the finish at Fri, Nov 27, .* ET of the run that started Thu, Nov 26, 2:00:00 AM ET$/, () => ({ state: "stopped", start: T0, finish: null })],
    ["a finish ten minutes later", "set", () => ({ finish: FINISH + 10 * MIN }), /^This moves the finish from .* to .*$/, () => ({ state: "finished", finish: FINISH + 10 * MIN })],
    ["a finish half an hour earlier", "set", () => ({ finish: FINISH - 30 * MIN }), /^This moves the finish /, () => ({ state: "finished", finish: FINISH - 30 * MIN })],
    ["a finish hours from now", "set", () => ({ finish: END + 5 * HOUR }), /^This takes back the finish /, () => ({ finish: null })],
    ["a start ten minutes earlier", "set", () => ({ start: T0 - 10 * MIN }), /^This moves the start from .* to Thu, Nov 26, 1:50:00 AM ET$/, () => ({ state: "finished", start: T0 - 10 * MIN, finish: FINISH })],
    ["a window that no longer holds the run", "set", () => ({ liveFrom: END - MIN }), /^This takes the run that started .* and finished Fri, Nov 27, .* off the public page$/, () => ({ start: null, finish: null })],
    ["a window that closed in mid-run", "set", () => ({ liveUntil: T0 + 5 * HOUR }), /^This takes back the finish at .* and closes the public window on the run/, () => ({ state: "lost", finish: null })],
  ];

  for (const [where, cases, files, when] of [["on the road", onTheRoad, () => road, () => ROAD], ["at the hotel", atTheHotel, () => hotel, () => END]] as const) {
    for (const [what, action, body, says, after] of cases) {
      test(`${where}, ${what}: refused and nothing changed; with a yes the page shows what was said`, async () => {
        const s = await siteOn(files(), when());
        const shown = runOf(await s.feed());
        const asked = await refusedThenForced(s, action, body());
        assert.match(asked.error, says);
        assert.deepEqual(asked.before, shown);
        for (const [key, value] of Object.entries(after())) assert.equal(asked.after[key as keyof Asked["after"]], value, key);
        // (What was said is as of the time that was set, where that lies a moment ahead.)
        if (Object.values(body()).some((t) => t === when() + 800)) s.at(when() + 800);
        assert.deepEqual(runOf(await s.feed()), asked.after);
        assert.deepEqual(runOf(await (await s.restart()).feed()), asked.after, "and after a restart");
      });
    }
  }

  test("on a plan that leaves in July the times are told on daylight time", async () => {
    // Thursday 1 July 2027, 06:00 UTC: 2:00 AM in New York, which is four hours behind UTC in summer.
    const july: TrackPlan = { ...PLAN, depart: Date.UTC(2027, 6, 1, 6, 0, 0) };
    const t0 = july.depart;
    const batches = upTo(simulateDrive({ plan: july, dev: A, fixEveryS: 20, flushS: 40, hbS: 60 }).batches, t0 + 3 * HOUR);
    const s = await site({ at: t0 + 3 * HOUR, dataDir: filesOf(batches, [A]), plan: july });
    assert.deepEqual(runOf(await s.feed()), { state: "live", start: t0, finish: null });
    const asked = await refused(s, "set", { start: t0 + 2 * HOUR });
    assert.equal(asked.error, "This moves the start from Thu, Jul 1, 2:00:00 AM ET to Thu, Jul 1, 4:00:00 AM ET");
  });

  test("the only phone unapproved: the run is off the page; approving it again brings it back unasked", async () => {
    const s = await siteOn(alone, ROAD);
    const shown = await s.feed();
    const asked = await refusedThenForced(s, "unapprove", { id: A });
    assert.equal(asked.error, `This takes the run that started ${S} off the public page`);
    assert.deepEqual(asked.after, { state: "overdue", start: null, finish: null });
    assert.equal((await s.feed()).state, "overdue");
    const back = await s.admin("approve", { id: A });
    assert.deepEqual([back.status, back.json.warning], [200, undefined]);
    assert.deepEqual(runOf(await s.feed()), runOf(shown));
  });

  test("the phone that has driven unapproved, the other one silent since the garage: asked, with the start locked as well", async () => {
    const a = upTo(drive({ dev: A, fixEveryS: 20, flushS: 40, hbS: 60 }), ROAD);
    const b = upTo(drive({ dev: B, fixEveryS: 20, flushS: 40, hbS: 60, pressT: T0 + 20 * SEC, offsetM: { north: 4, east: 3 } }), T0 + 25 * SEC);
    const s = await siteOn(filesOf(mergeBatches(a, b), [A, B]), ROAD);
    const miles = Math.round((await s.feed()).mi?.done ?? 0);
    assert.ok(miles > 200);
    const asked = await refused(s, "unapprove", { id: A });
    assert.match(asked.error, new RegExp(`^This moves the start from ${S} to Thu, Nov 26, 2:00:20 AM ET and takes the car back from mile ${miles} to mile 0$`));
    assert.equal((await s.admin("lockStart")).status, 200);
    // A stays in the car: made the spare, its fixes are used as before, and nothing is asked.
    const second = await s.admin("primary", { id: B });
    assert.deepEqual([second.status, second.json.warning], [200, undefined]);
    assert.equal(Math.round((await s.feed()).mi?.done ?? 0), miles);
    const locked = await refusedThenForced(s, "unapprove", { id: A });
    assert.equal(locked.error, `This takes the car back from mile ${miles} to mile 0`);
    assert.deepEqual([locked.before.start, locked.after.start], [T0, T0]);
    assert.ok(((await s.feed()).mi?.done ?? 99) < 1);
    assert.equal((await s.admin("approve", { id: A })).status, 200);
    assert.equal(Math.round((await s.feed()).mi?.done ?? 0), miles);
    // A spare that is a few minutes behind (a dead zone) is not worth a question; ten are.
    for (const [minutes, status] of [[3, 200], [10, 409]]) {
      const behind = upTo(drive({ dev: B, fixEveryS: 20, flushS: 40, hbS: 60, offsetM: { north: 4, east: 3 } }), ROAD - minutes * MIN);
      const x = await siteOn(filesOf(mergeBatches(a, behind), [A, B]), ROAD);
      const r = await x.admin("unapprove", { id: A });
      assert.equal(r.status, status, r.text);
    }
  });

  test("a mistaken unapprove put right with approve leaves the other phone in the lead: giving it back is asked as well", async () => {
    const s = await siteOn(road, ROAD);
    await refusedThenForced(s, "unapprove", { id: A });
    const again = await s.admin("approve", { id: A });
    assert.deepEqual([again.status, again.json.device.primary, again.json.warning], [200, false, undefined]);
    const asked = await refusedThenForced(s, "primary", { id: A });
    assert.match(asked.error, /^This moves the start from Thu, Nov 26, 1:35:00 AM ET to Thu, Nov 26, 2:00:00 AM ET$/);
    assert.equal((await s.feed()).start, T0);
  });

  test("a run that stands still or has fallen silent is a run", async () => {
    const s = await siteOn(road, ROAD);
    s.at(ROAD + 10 * MIN);
    assert.deepEqual((await refused(s, "set", { finish: ROAD + 9 * MIN })).before, { state: "lost", start: T0, finish: null });
    // At a planned stop: both phones heard, the car at rest.
    const stop = simulateDrive({ plan: PLAN, dev: A, fixEveryS: 20, flushS: 40, hbS: 60 });
    const [t0, t1] = [stop.stops[0].t0, stop.stops[0].t1];
    const at = t0 + Math.min(4 * MIN, (t1 - t0) * 0.8);
    const still = await siteOn(filesOf(upTo(stop.batches, at), [A, B]), at);
    assert.deepEqual((await refused(still, "unapprove", { id: A })).before, { state: "stopped", start: T0, finish: null });
  });

  test("back to the automatic start: asked when it moves the run, not when it is the same one", async () => {
    const s = await siteOn(road, ROAD);
    assert.equal((await s.admin("lockStart")).status, 200);
    const same = await s.set({ start: null });
    assert.deepEqual([same.status, same.json.warning, same.json.overrides.start], [200, undefined, null]);
    await refusedThenForced(s, "set", { start: T0 + 2 * HOUR });
    const asked = await refusedThenForced(s, "set", { start: null });
    assert.match(asked.error, /^This moves the start from Thu, Nov 26, 4:00:00 AM ET to Thu, Nov 26, 2:00:00 AM ET$/);
    // A start that is not public yet (set for tomorrow, with a yes) is taken back unasked.
    await refusedThenForced(s, "set", { start: ROAD + DAY });
    const back = await s.set({ start: null });
    assert.deepEqual([back.status, back.json.warning], [200, undefined]);
    assert.deepEqual([(await s.feed()).state, (await s.feed()).start], ["live", T0]);
  });

  test("approve is asked as well: a phone whose own fixes, stored before, move the run", async () => {
    // B was approved, recorded its press in the garage, and was taken off the list; A, whose Start
    // was pressed on the road, has been in the lead since.
    const a = upTo(drive({ dev: A, fixEveryS: 20, flushS: 40, hbS: 60, pressT: T0 + 10 * MIN }), ROAD);
    const b = upTo(drive({ dev: B, fixEveryS: 20, flushS: 40, hbS: 60, offsetM: { north: 4, east: 3 } }), T0 + 5 * MIN);
    const s = await siteOn(filesOf(mergeBatches(a, b), [A, B]), ROAD);
    assert.equal((await s.admin("unapprove", { id: B, force: true })).status, 200);
    assert.deepEqual([(await s.feed()).start, (await s.status()).startKind], [T0 + 10 * MIN, "estimated"]);
    const asked = await refusedThenForced(s, "approve", { id: B });
    assert.match(asked.error, /^This moves the start from Thu, Nov 26, 2:10:00 AM ET to Thu, Nov 26, 2:00:00 AM ET$/);
    assert.deepEqual(runOf(await s.feed()), asked.after);
  });

  // ── a phone approved with its Share live off: it pauses the page ──

  const OFF = 'this phone has "Share live" off, so the public page is paused until it is switched on again; unapprove it if it is not riding along';
  /** C, which nobody has approved, is heard with its switch off. */
  async function offC(s: Site): Promise<Site> {
    assert.equal((await s.ingest(wire(C, s.now(), { share: false }))).json.pub, "unapproved");
    return s;
  }

  test("approve of a phone whose Share live is off, with a run on the page: asked; with a yes it goes through and is said, as it always was", async () => {
    for (const [state, files, when] of [["live", road, ROAD], ["lost", road, ROAD + 10 * MIN], ["finished", hotel, END]] as const) {
      const s = await offC(await siteOn(files, when));
      const shown = runOf(await s.feed());
      assert.equal(shown.state, state);
      const asked = await refused(s, "approve", { id: C });
      assert.equal(asked.error, `This takes the run off the public page: ${OFF}`);
      assert.deepEqual([asked.before, asked.after], [shown, { state: "paused", start: null, finish: null }]);
      for (const force of [false, "true", 1, null]) assert.equal((await s.admin("approve", { id: C, force })).status, 409, "anything but true is a no");
      const r = await s.admin("approve", { id: C, force: true });
      assert.deepEqual([r.status, Object.keys(r.json), r.json.device.approved, r.json.warning], [200, ["ok", "saved", "device", "warning"], true, OFF], r.text);
      assert.deepEqual(runOf(await s.feed()), asked.after);
      assert.deepEqual(runOf(await (await s.restart()).feed()), asked.after, "and after a restart");
      // Off the list again, the run is back; nothing is asked for that.
      const gone = await s.admin("unapprove", { id: C });
      assert.deepEqual([gone.status, gone.json.warning], [200, undefined]);
      assert.deepEqual(runOf(await s.feed()), shown);
    }
    // Its switch back on before it is approved: nothing to ask.
    const s = await offC(await siteOn(road, ROAD));
    assert.equal((await s.admin("approve", { id: C })).status, 409);
    await s.ingest(wire(C, ROAD + 1));
    const on = await s.admin("approve", { id: C });
    assert.deepEqual([on.status, on.json.warning, (await s.feed()).state], [200, undefined, "live"]);
  });

  test("approve of a phone whose Share live is off where that takes no run off the page: not asked, only said, as it always was", async () => {
    const said = async (s: Site, id = C): Promise<void> => {
      const r = await s.admin("approve", { id });
      assert.deepEqual([r.status, Object.keys(r.json), r.json.device.approved, r.json.warning], [200, ["ok", "saved", "device", "warning"], true, OFF], r.text);
      assert.equal((await s.feed()).state, "paused");
    };
    // No run yet: before the public window opens, inside it, and past the planned departure; the first phone of all.
    for (const at of [T0 - 8 * HOUR, T0 - HOUR, T0 + HOUR]) {
      for (const phones of [[], [A, B]]) await said(await offC(await siteOn(filesOf([], phones), at)));
    }
    // A drive that is not public: before the window opened, and one that the window was moved off.
    const early = upTo(drive({ dev: A, fixEveryS: 20, flushS: 40, hbS: 60, departT: T0 - 20 * HOUR }), T0 - 19 * HOUR);
    const rehearsal = await offC(await siteOn(filesOf(early, [A]), T0 - 19 * HOUR));
    assert.notEqual((await rehearsal.status()).run, null);
    await said(rehearsal);
    const outside = await offC(await siteOn(road, ROAD));
    assert.equal((await outside.set({ liveFrom: ROAD + HOUR, liveUntil: ROAD + 2 * HOUR, force: true })).status, 200);
    assert.notEqual((await outside.status()).run, null);
    await said(outside);
    // A page that is hidden or paused already, the run on it or not.
    for (const by of ["hide", "the spare", "the tracker", "hide and the spare"]) {
      for (const [files, when] of [[road, ROAD], [alone, ROAD], [hotel, END]] as const) {
        const s = await offC(await siteOn(files, when));
        if (by.startsWith("hide")) await s.admin("hide");
        if (by === "the tracker") await s.ingest(wire(A, when - 1, { share: false }));
        else if (by.endsWith("spare") && files !== alone) await s.ingest(wire(B, when - 1, { share: false }));
        if (by === "the spare" && files === alone) continue;
        if (files === hotel && !by.startsWith("hide")) continue; // (off after the finish: see below)
        assert.equal((await s.feed()).state, "paused", by);
        await said(s);
      }
    }
    // A phone that is approved already, C itself after a yes included.
    const s = await offC(await siteOn(road, ROAD));
    await s.ingest(wire(B, ROAD, { share: false }));
    await said(s, B);
    await s.ingest(wire(B, ROAD + 1));
    assert.equal((await s.feed()).state, "live");
    assert.equal((await s.admin("approve", { id: C })).status, 409);
    assert.equal((await s.admin("approve", { id: C, force: true })).status, 200);
    await said(s);
    // Nobody's: as before.
    const nobody = await s.admin("approve", { id: "device-D-00000000004" });
    assert.deepEqual([nobody.status, nobody.json], [404, { ok: false, error: "unknown device" }]);
  });

  test("approve of a phone whose Share live is off and whose fixes move the run: both are said; on a paused page only the move is asked", async () => {
    // B as in "approve is asked as well", with its switch off since.
    const a = upTo(drive({ dev: A, fixEveryS: 20, flushS: 40, hbS: 60, pressT: T0 + 10 * MIN }), ROAD);
    const b = upTo(drive({ dev: B, fixEveryS: 20, flushS: 40, hbS: 60, offsetM: { north: 4, east: 3 } }), T0 + 5 * MIN);
    const s = await siteOn(filesOf(mergeBatches(a, b), [A, B]), ROAD);
    assert.equal((await s.admin("unapprove", { id: B, force: true })).status, 200);
    assert.equal((await s.ingest(wire(B, ROAD, { share: false }))).json.pub, "unapproved");
    const moves = "This moves the start from Thu, Nov 26, 2:10:00 AM ET to Thu, Nov 26, 2:00:00 AM ET";
    const asked = await refused(s, "approve", { id: B });
    assert.equal(asked.error, `${moves}; ${OFF}`);
    assert.deepEqual([asked.before.start, asked.after.state], [T0 + 10 * MIN, "paused"]);
    await s.admin("hide");
    const hidden = await refused(s, "approve", { id: B });
    assert.deepEqual([hidden.error, hidden.after.state, hidden.after.start], [moves, "live", T0]);
    await s.admin("show");
    const r = await s.admin("approve", { id: B, force: true });
    assert.deepEqual([r.status, r.json.warning, r.json.before.start, r.json.after.start], [200, `${moves}; ${OFF}`, T0 + 10 * MIN, T0]);
    assert.equal((await s.feed()).state, "paused");
  });

  test("approve of a phone whose Share live is off: a disk that fails, a tracker that is off, an engine that fails", async () => {
    const s = await offC(await siteOn(road, ROAD));
    mkdirSync(`${stateOf(s.dataDir)}.tmp`); // no save gets past its first step
    await refused(s, "approve", { id: C });
    const r = await s.admin("approve", { id: C, force: true });
    assert.deepEqual([r.status, r.json.saved, r.json.warning], [200, false, `${OFF}; applied, but it could not be saved to disk and will not survive a restart`]);
    assert.equal((await s.feed()).state, "paused");

    // Switched off, it is judged as if it were on, as every other change is.
    const off = await offC(await siteOn(road, ROAD));
    await off.admin("disable");
    assert.deepEqual((await refused(off, "approve", { id: C })).before, { state: "live", start: T0, finish: null });

    const real = createLiveEngine(PLAN);
    let broken = false;
    const engine: TrackEngine = {
      ...real,
      feed(now, opts) {
        if (broken) throw new Error("a bug in the feed");
        return real.feed(now, opts);
      },
    };
    const failing = await offC(await siteOn(road, ROAD, { engine }));
    broken = true;
    const asked = await failing.admin("approve", { id: C });
    assert.deepEqual([asked.status, asked.json.guard, asked.json.before.state], [409, true, "unknown"]);
    assert.equal(asked.json.error, `What this does to the run on the public page could not be worked out: a bug in the feed; ${OFF}`);
    assert.equal((await failing.status()).devices.find((d: any) => d.id === C).approved, false);
    const forced = await failing.admin("approve", { id: C, force: true });
    assert.deepEqual([forced.status, forced.json.warning], [200, asked.json.error]);
  });

  test("what late fixes change is not laid at the change's door", async () => {
    // B alone has been heard, so its press decides; then all of A's backlog comes in, and A's does.
    const some = { fixEveryS: 20, flushS: 40, hbS: 60 };
    const b = upTo(drive({ ...some, dev: B, pressT: T0 - 25 * MIN, departT: T0 }), ROAD);
    const a = upTo(drive({ ...some, dev: A }), ROAD);
    const s = await siteOn(filesOf(b, [A, B]), ROAD);
    assert.equal((await s.feed()).start, T0 - 25 * MIN);
    const widen = async (hours: number): Promise<void> => {
      const r = await s.set({ liveUntil: ROAD + hours * HOUR });
      assert.deepEqual([r.status, r.json.warning], [200, undefined], r.text);
    };
    await widen(10);
    s.at(ROAD + SEC);
    const [ev, pts] = [a.flatMap((x) => x.ev), a.flatMap((x) => x.pts)];
    for (let i = 0; i < pts.length; i += 300) {
      const r = await s.ingest(wire(A, s.now(), { run: a[0].run, driver: a[0].driver, ev: i === 0 ? ev : [], pts: pts.slice(i, i + 300) }));
      assert.equal(r.status, 200, r.text);
    }
    s.at(ROAD + 2 * SEC);
    await widen(11);
    await widen(12);
    s.at(ROAD + 10 * SEC);
    assert.equal((await s.feed()).start, T0);
  });

  test("a move of up to a minute goes through, and the reply says so; a change that moves nothing is not remarked on", async () => {
    let s = await siteOn(road, ROAD);
    for (const start of [T0 + MIN, T0 + 45 * SEC]) {
      const r = await s.set({ start });
      assert.deepEqual([r.status, r.json.ok, r.json.before], [200, true, undefined]);
      assert.match(r.json.warning, /^This moves the start from .* to .*$/);
      assert.equal((await s.feed()).start, start);
    }
    for (const body of [{ start: T0 + 45 * SEC }, { start: T0 + 45 * SEC + 900 }, { unfinish: true }, { finish: null }, { liveUntil: ROAD + HOUR }, { liveFrom: T0 - 4 * HOUR }, { liveFrom: null, liveUntil: null }]) {
      const r = await s.set(body);
      assert.deepEqual([r.status, r.json.warning], [200, undefined], JSON.stringify(body));
    }
    // The window closed after the finish: nothing is left to follow.
    s = await siteOn(hotel, END);
    const closed = await s.set({ liveUntil: END });
    assert.deepEqual([closed.status, closed.json.warning], [200, undefined]);
    assert.deepEqual(runOf(await s.feed()), { state: "finished", start: T0, finish: FINISH });
    const near = await s.set({ finish: FINISH + 30 * SEC });
    assert.deepEqual([near.status, /^This moves the finish from .* to .*$/.test(near.json.warning)], [200, true]);
    // Made primary at the hotel, B (pressed 20 s after A) moves the start by that much.
    s = await siteOn(hotel, END);
    const b = await s.admin("primary", { id: B });
    assert.equal(b.status, 200);
    assert.match(b.json.warning, /moves the start from Thu, Nov 26, 2:00:00 AM ET to Thu, Nov 26, 2:00:20 AM ET$/);
  });

  test("what touches none of the three is never asked about: driver, banner, speed, delay, projection, cadence, hide, show, disable, enable, a phone without fixes", async () => {
    const s = await siteOn(road, ROAD);
    await s.ingest(wire(C, ROAD));
    const changes: [string, Record<string, unknown>][] = [
      ["set", { driver: "Joe" }],
      ["set", { driver: null }],
      ["set", { note: "Fuel stop" }],
      ["set", { showSpeed: false }],
      ["set", { etaMode: "paced" }],
      ["set", { cfg: { flushS: 20 } }],
      ["set", { delayS: 30 }],
      ["set", { delayS: 4 * 3600 }], // the page goes back to before the start, as it was asked to
      ["set", { delayS: 0 }],
      ["hide", {}],
      ["show", {}],
      ["disable", {}],
      ["enable", {}],
      ["approve", { id: C }],
      ["approve", { id: C }],
      ["unapprove", { id: C }],
      ["forget", { id: C }],
      ["primary", { id: A }],
      ["approve", { id: A }],
    ];
    for (const [action, body] of changes) {
      const r = await s.admin(action, body);
      assert.deepEqual([r.status, r.json.ok, r.json.warning, r.json.guard], [200, true, undefined, undefined], `${action} ${JSON.stringify(body)}`);
    }
    assert.deepEqual([(await s.feed()).state, (await s.feed()).start], ["live", T0]);
  });

  test("no run public yet: everything goes through as before, except a finish", async () => {
    for (const at of [T0 - 8 * HOUR, T0 - 2 * HOUR]) {
      const s = await siteOn(filesOf([], [A, B]), at);
      const changes: [string, Record<string, unknown>][] = [
        ["set", { start: T0 }],
        ["set", { start: null }],
        ["set", { liveFrom: at - HOUR, liveUntil: at + 12 * HOUR }],
        ["set", { liveFrom: null, liveUntil: null }],
        ["set", { unfinish: true }],
        ["set", { finish: null }],
        ["primary", { id: B }],
        ["unapprove", { id: A }],
        ["unapprove", { id: B }],
        ["approve", { id: A }],
        ["approve", { id: B }],
      ];
      for (const [action, body] of changes) {
        const r = await s.admin(action, body);
        assert.deepEqual([r.status, r.json.warning], [200, undefined], `${action} ${JSON.stringify(body)}: ${r.text}`);
      }
      const asked = await refusedThenForced(s, "set", { finish: at });
      assert.match(asked.error, /^There is no run on the public page to finish at /);
      assert.deepEqual(asked.before, { state: "pre", start: null, finish: null });
      assert.equal((await s.set({ finish: null })).status, 200);
      assert.match((await refused(s, "set", { start: at - 2 * MIN, finish: at - MIN })).error, /^There is no run on the public page/);
    }
  });

  test("a rehearsal outside the public window is not a run on the page", async () => {
    const s = await siteOn(road, ROAD);
    assert.equal((await s.set({ liveFrom: ROAD + HOUR, liveUntil: ROAD + 2 * HOUR, force: true })).status, 200);
    assert.notEqual((await s.status()).run, null);
    for (const [action, body] of [["set", { start: T0 + 2 * HOUR }], ["set", { start: null }], ["primary", { id: B }], ["unapprove", { id: A }]] as [string, Record<string, unknown>][]) {
      assert.equal((await s.admin(action, body)).status, 200, action);
    }
  });

  test("a page the operator hid is judged as if it were shown", async () => {
    const s = await siteOn(road, ROAD);
    await s.admin("hide");
    assert.equal((await s.feed()).state, "paused");
    for (const [action, body] of [["set", { start: ROAD + DAY }], ["set", { finish: ROAD }], ["primary", { id: B }], ["unapprove", { id: A }]] as [string, Record<string, unknown>][]) {
      const asked = await refused(s, action, body);
      assert.deepEqual(asked.before, { state: "live", start: T0, finish: null });
    }
    const asked = await refusedThenForced(s, "set", { finish: ROAD });
    assert.equal((await s.feed()).state, "paused");
    await s.admin("show");
    assert.deepEqual(runOf(await s.feed()), asked.after);
  });

  test("a page the car paused is judged as if it were shown: unapproving the phone that hides it is asked when it moves the run", async () => {
    let s = await siteOn(road, ROAD);
    await s.ingest(wire(A, ROAD, { share: false }));
    assert.equal((await s.feed()).state, "paused");
    for (const [action, body] of [["unapprove", { id: A }], ["primary", { id: B }], ["set", { start: ROAD + DAY }], ["set", { finish: ROAD }]] as [string, Record<string, unknown>][]) {
      assert.deepEqual((await refused(s, action, body)).before, { state: "live", start: T0, finish: null }, action);
    }
    // Also after a restart, when the engine has kept nothing of the run.
    s = await s.restart();
    const asked = await refusedThenForced(s, "unapprove", { id: A });
    assert.match(asked.error, /^This moves the start from .*2:00:00 AM ET to .*1:35:00 AM ET$/);
    assert.deepEqual(runOf(await s.feed()), asked.after, "the car is back, and the start is B's");

    // The spare's switch: taking the spare off the list moves nothing.
    s = await siteOn(road, ROAD);
    await s.ingest(wire(B, ROAD, { share: false }));
    assert.equal((await s.feed()).state, "paused");
    const gone = await s.admin("unapprove", { id: B });
    assert.deepEqual([gone.status, gone.json.warning], [200, undefined]);
    assert.deepEqual([(await s.feed()).state, (await s.feed()).start], ["live", T0]);
  });

  test("a start the operator locked keeps every phone's change unasked while the car is paused", async () => {
    const s = await siteOn(road, ROAD);
    assert.equal((await s.admin("lockStart")).status, 200);
    await s.ingest(wire(A, ROAD, { share: false }));
    const r = await s.admin("unapprove", { id: A });
    assert.deepEqual([r.status, r.json.warning], [200, undefined]);
    assert.deepEqual([(await s.feed()).state, (await s.feed()).start], ["live", T0]);
  });

  test("the publication delay plays no part", async () => {
    const s = await siteOn(road, ROAD);
    await s.set({ delayS: 4 * 3600 });
    assert.equal((await s.feed()).start, null);
    for (const [action, body] of [["set", { start: ROAD + DAY }], ["set", { start: T0 + 2 * HOUR }], ["set", { finish: ROAD }], ["unapprove", { id: A }]] as [string, Record<string, unknown>][]) {
      assert.deepEqual((await refused(s, action, body)).before, { state: "live", start: T0, finish: null });
    }
    const asked = await refusedThenForced(s, "set", { start: T0 + 2 * HOUR });
    await s.set({ delayS: 0 });
    assert.deepEqual(runOf(await s.feed()), asked.after);
  });

  test("the tracker switched off, or the window closed, with a run on record: judged all the same", async () => {
    let s = await siteOn(road, ROAD);
    await s.admin("disable");
    assert.match((await refused(s, "set", { start: ROAD + DAY })).error, /^This takes the run /);
    s = await siteOn(road, ROAD);
    assert.equal((await s.set({ liveUntil: ROAD, force: true })).status, 200);
    s.at(ROAD + HOUR);
    assert.equal((await s.feed()).state, "lost");
    assert.match((await refused(s, "set", { liveUntil: T0 - HOUR })).error, /^This takes the run /);
    assert.deepEqual((await s.set({ liveUntil: null })).json.warning, undefined);
  });

  test("several settings at once are refused as a whole", async () => {
    const s = await siteOn(road, ROAD);
    await refused(s, "set", { note: "hello", driver: "Sam", cfg: { flushS: 20 }, delayS: 60, start: ROAD + DAY });
    const r = await s.set({ note: "hello", cfg: { flushS: 20 }, start: ROAD + DAY, force: true });
    assert.deepEqual([r.status, r.json.overrides.note, r.json.cfg.flushS, r.json.overrides.start], [200, "hello", 20, ROAD + DAY]);
  });

  test("force is a yes or a no", async () => {
    const s = await siteOn(road, ROAD);
    const pv = await previewOf(s);
    const had = await everything(s, pv);
    for (const force of ["true", 1, null, {}]) {
      const r = await s.set({ finish: ROAD, force });
      assert.deepEqual([r.status, r.json], [400, { ok: false, error: "force must be true or false" }]);
      assert.deepEqual([(await s.admin("primary", { id: B, force })).status], [409], "for a phone, anything but true is a no");
    }
    assert.equal((await s.set({ finish: ROAD, force: false })).status, 409);
    assert.deepEqual((await s.set({ force: true })).json, { ok: false, error: "nothing to set" });
    assert.deepEqual(await everything(s, pv), had);
  });

  test("refused with a disk that fails: not even a failed write; forced, the change stands and both things are said", async () => {
    const s = await siteOn(road, ROAD);
    mkdirSync(`${stateOf(s.dataDir)}.tmp`); // no save gets past its first step
    for (const [action, body] of [["set", { start: ROAD + DAY }], ["set", { finish: ROAD }], ["primary", { id: B }], ["unapprove", { id: A }]] as [string, Record<string, unknown>][]) {
      await refused(s, action, body);
    }
    const st = await s.status();
    assert.deepEqual([st.store.lastError, st.health.ok, st.devices.map((d: any) => [d.id, d.primary])], [null, true, [[A, true], [B, false]]]);
    const asked = await refused(s, "set", { finish: ROAD });
    const r = await s.set({ finish: ROAD, force: true });
    assert.deepEqual([r.status, r.json.saved], [200, false]);
    assert.equal(r.json.warning, `${asked.error}; applied, but it could not be saved to disk and will not survive a restart`);
    assert.equal((await s.feed()).state, "finished");
    // The whole folder gone: still nothing to put back.
    const gone = await siteOn(road, ROAD);
    renameSync(join(gone.dataDir, "track"), join(gone.dataDir, "elsewhere"));
    const r2 = await gone.admin("primary", { id: B });
    assert.deepEqual([r2.status, r2.json.guard], [409, true]);
    assert.ok(!existsSync(join(gone.dataDir, "track")));
    assert.deepEqual((await gone.status()).devices.map((d: any) => [d.id, d.primary]), [[A, true], [B, false]]);
    assert.equal((await gone.feed()).start, T0);
  });

  test("two operators at once", async () => {
    const s = await siteOn(road, ROAD);
    const pv = await previewOf(s);
    const had = await everything(s, pv);
    const replies = await Promise.all([
      s.admin("primary", { id: B }),
      s.set({ start: ROAD + DAY }),
      s.admin("unapprove", { id: A }),
      s.set({ finish: ROAD }),
      s.set({ liveUntil: T0 - HOUR }),
    ]);
    for (const r of replies) assert.deepEqual([r.status, r.json.before], [409, { state: "live", start: T0, finish: null }]);
    assert.deepEqual(await everything(s, pv), had);
    // One of them with a yes: the other is judged by what that one made of it, or the other way round.
    const [forced, other] = await Promise.all([s.set({ start: T0 + 2 * HOUR, force: true }), s.set({ start: T0 + 20 * SEC })]);
    assert.equal(forced.status, 200);
    assert.ok(other.status === 200 || other.json.guard === true, other.text);
    assert.equal((await s.feed()).start, T0 + 2 * HOUR);
  });

  test("refusals leave no trace: hours later the page is that of a server nobody asked", async () => {
    const rest = { fixEveryS: 20, flushS: 40, hbS: 60 };
    const more = mergeBatches(drive({ ...rest, dev: A }), drive({ ...rest, dev: B, pressT: T0 - 25 * MIN, departT: T0, offsetM: { north: 4, east: 3 }, driver: "Sam" })).filter(
      (b) => b.rx > ROAD && b.rx < ROAD + 40 * MIN
    );
    const [asked, quiet] = [await siteOn(road, ROAD), await siteOn(road, ROAD)];
    // The same page, epochs counted from each server's own first one.
    const page = async (s: Site, from: number): Promise<unknown> => {
      const f = await s.feed();
      const p = (await s.get("/track/path.json?from=0")).json;
      assert.equal(p.epoch, f.path.epoch);
      return [{ ...f, path: { ...f.path, epoch: f.path.epoch - from } }, { ...p, epoch: p.epoch - from }];
    };
    const first = [(await asked.feed()).path.epoch, (await quiet.feed()).path.epoch];
    let n = 0;
    for (const b of more) {
      for (const s of [asked, quiet]) {
        s.at(b.rx);
        assert.equal((await s.ingest(asSent(b))).status, 200);
      }
      if (n++ % 10 !== 0) continue;
      for (const [action, body] of [["primary", { id: B }], ["unapprove", { id: A }], ["set", { start: ROAD + DAY }], ["set", { finish: b.rx }], ["set", { liveUntil: T0 - HOUR }]] as [string, Record<string, unknown>][]) {
        assert.equal((await asked.admin(action, body)).status, 409);
      }
      assert.deepEqual(await page(asked, first[0]), await page(quiet, first[1]));
    }
    assert.ok(n > 60, String(n));
    assert.equal((await asked.feed()).path.epoch, first[0]);
  });

  test("it costs at most two folds of the drive, however the page stands, and none where nothing is asked", async () => {
    const engine = createLiveEngine(PLAN);
    const s = await siteOn(road, ROAD, { engine });
    await s.feed();
    const folds = (): number => engine.diag(undefined, { run: false }).folds;
    const costs = async (action: string, body: Record<string, unknown>): Promise<number> => {
      s.at(s.now() + 3 * SEC); // past the cached body: what the page itself had to fold is folded
      await s.feed();
      const had = folds();
      await s.admin(action, body);
      return folds() - had;
    };
    const asked: [string, Record<string, unknown>][] = [["primary", { id: B }], ["unapprove", { id: A }], ["set", { start: ROAD + DAY }], ["set", { finish: ROAD }], ["lockStart", {}]];
    for (const [action, body] of asked.slice(0, 4)) assert.ok((await costs(action, body)) <= 2, action);
    // (Here the engine is the page's as well: what it was asked does not stay with it.)
    s.at(s.now() + 3 * SEC);
    assert.deepEqual([(await s.feed()).state, (await s.feed()).start], ["live", T0]);
    await s.admin("hide");
    for (const [action, body] of asked.slice(0, 4)) assert.ok((await costs(action, body)) <= 2, action);
    await s.admin("show");
    await s.set({ delayS: 4 * 3600 });
    for (const [action, body] of asked.slice(0, 4)) assert.ok((await costs(action, body)) <= 2, action);
    await s.set({ delayS: 0 });
    await s.ingest(wire(B, s.now(), { share: false }));
    for (const [action, body] of asked.slice(0, 4)) assert.ok((await costs(action, body)) <= 2, action);
    await s.ingest(wire(B, s.now() + 1));
    for (const body of [{ driver: "Joe" }, { note: "x" }, { showSpeed: false }, { start: null }, { finish: null }]) assert.equal(await costs("set", body), 0, JSON.stringify(body));
    for (const action of ["hide", "show", "disable", "enable"]) assert.equal(await costs(action, {}), 0, action);
    assert.ok((await costs("lockStart", {})) <= 2);
    await s.ingest(wire(C, s.now(), { share: false }));
    assert.ok((await costs("approve", { id: C })) <= 2);
    assert.notEqual((await s.feed()).state, "paused", "it was asked");
  });

  // ── what cannot be worked out ──

  const unknown = { state: "unknown", start: null, finish: null };
  const anyChange: [string, Record<string, unknown>][] = [
    ["set", { start: T0 + 30 * SEC }],
    ["primary", { id: B }],
    ["unapprove", { id: B }],
    ["set", { liveUntil: ROAD + HOUR }],
    ["set", { finish: ROAD }],
  ];

  test("the numbers engine failing: refused, as the effect is not known, also while it holds off; with a yes it goes through", async () => {
    // A plan that breaks under both engines' feet: every fold fails from here on.
    const plan = structuredClone(PLAN) as { finish: TrackPlan["finish"] | null };
    const dataDir = tempDir();
    cpSync(road, dataDir, { recursive: true });
    const s = await site({ at: ROAD, dataDir, plan: plan as TrackPlan });
    assert.equal((await s.feed()).state, "live");
    plan.finish = null;
    const had = await s.status();
    for (const later of [0, 1, 2, 7]) {
      s.at(ROAD + later * SEC);
      for (const [action, body] of anyChange) {
        const r = await s.admin(action, body);
        assert.deepEqual([r.status, r.json.guard, r.json.before, r.json.after], [409, true, unknown, unknown], r.text);
        assert.match(r.json.error, /^What this does to the run on the public page could not be worked out: public view: .*null/);
      }
    }
    const left = await s.status();
    assert.deepEqual([left.overrides, left.devices, left.store.lastError], [had.overrides, had.devices, null]);
    // Settings that do not touch the run are none of its business.
    assert.equal((await s.set({ note: "hello" })).status, 200);
    const r = await s.set({ start: T0 + 30 * SEC, force: true });
    assert.deepEqual([r.status, r.json.overrides.start], [200, T0 + 30 * SEC]);
    assert.match(r.json.warning, /could not be worked out/);
    plan.finish = PLAN.finish;
    s.at(ROAD + 20 * SEC);
    assert.deepEqual([(await s.feed()).state, (await s.feed()).start], ["live", T0 + 30 * SEC]);
    assert.deepEqual((await refused(s, "set", { finish: ROAD })).before, { state: "live", start: T0 + 30 * SEC, finish: null });
  });

  test("an engine that throws: the same", async () => {
    const real = createLiveEngine(PLAN);
    let broken = false;
    const engine: TrackEngine = {
      ...real,
      feed(now, opts) {
        if (broken) throw new Error("a bug in the feed");
        return real.feed(now, opts);
      },
    };
    const s = await siteOn(road, ROAD, { engine });
    broken = true;
    const had = await s.status();
    for (const [action, body] of anyChange) {
      const r = await s.admin(action, body);
      assert.deepEqual([r.status, r.json.guard, r.json.before, r.json.after], [409, true, unknown, unknown], r.text);
      assert.equal(r.json.error, "What this does to the run on the public page could not be worked out: a bug in the feed");
    }
    const left = await s.status();
    assert.deepEqual([left.overrides, left.devices, left.health.engineError], [had.overrides, had.devices, null]);
    const r = await s.set({ start: T0 + 30 * SEC, force: true });
    assert.deepEqual([r.status, r.json.overrides.start], [200, T0 + 30 * SEC]);
    broken = false;
    assert.equal((await s.feed()).start, T0 + 30 * SEC);
  });

  test("only what would come of it cannot be worked out: the run as it is now is told all the same", async () => {
    const real = createLiveEngine(PLAN);
    let start: number | null = null;
    const engine: TrackEngine = {
      ...real,
      onConfig(cfg) {
        start = cfg.overrides.start;
        real.onConfig(cfg);
      },
      feed(now, opts) {
        if (start !== null) throw new Error("no forced start today");
        return real.feed(now, opts);
      },
    };
    const s = await siteOn(road, ROAD, { engine });
    const asked = await refused(s, "set", { start: T0 });
    assert.deepEqual([asked.before, asked.after], [{ state: "live", start: T0, finish: null }, unknown]);
  });

  test("a boot that could not read the fixes: refused, as the effect is not known", async () => {
    const dataDir = tempDir();
    cpSync(road, dataDir, { recursive: true });
    renameSync(logOf(dataDir), `${logOf(dataDir)}.aside`);
    mkdirSync(logOf(dataDir));
    const s = await site({ at: ROAD, dataDir });
    assert.equal((await s.status()).health.bootFailed, true);
    for (const [action, body] of [["set", { start: ROAD + DAY }], ["set", { start: T0 }], ["set", { finish: ROAD }], ["primary", { id: B }], ["unapprove", { id: A }]] as [string, Record<string, unknown>][]) {
      assert.equal((await refused(s, action, body)).error, "What this does to the run on the public page could not be worked out: the stored fixes could not be replayed");
    }
    assert.equal((await s.set({ start: T0, force: true })).status, 200);
    // The log is back, and Enable reads it: the guard knows the run again.
    rmdirSync(logOf(dataDir));
    renameSync(`${logOf(dataDir)}.aside`, logOf(dataDir));
    assert.equal((await s.admin("enable")).status, 200);
    assert.deepEqual((await refused(s, "set", { finish: ROAD })).before, { state: "live", start: T0, finish: null });
  });

  // ── the operator's two tools ──

  test("the command line: lock-start, a refusal with the command that forces it, and that command", async () => {
    const cli = fileURLToPath(new URL("../scripts/track-admin.mjs", import.meta.url));
    const run = (s: Site, ...args: string[]): Promise<{ code: number; out: string; err: string }> =>
      new Promise((done) => {
        const env = { PATH: process.env.PATH, HOME: process.env.HOME, TRACK_ADMIN_KEY: ADMIN_KEY };
        execFile(process.execPath, [cli, ...args, "--base", s.base], { env }, (e, out, err) => done({ code: e ? Number(e.code) : 0, out, err }));
      });
    const s = await siteOn(road, ROAD);
    const locked = await run(s, "lock-start");
    assert.deepEqual([locked.code, JSON.parse(locked.out).start], [0, T0], locked.err);
    const no = await run(s, "set", "start=2026-11-26T04:00:00-05:00");
    assert.equal(no.code, 1);
    assert.match(no.err, /NOT DONE: This moves the start from Thu, Nov 26, 2:00:00 AM ET to Thu, Nov 26, 4:00:00 AM ET\n/);
    assert.match(no.err, /start=2026-11-26T04:00:00-05:00 force=true/);
    assert.equal((await s.feed()).start, T0);
    const yes = await run(s, "set", "start=2026-11-26T04:00:00-05:00", "force=true");
    assert.equal(yes.code, 0, yes.err);
    assert.match(yes.err, /warning: This moves the start /);
    assert.equal((await s.feed()).start, T0 + 2 * HOUR);
    const phone = await run(s, "unapprove", A, "force=true");
    assert.equal(phone.code, 0, phone.err);
    await s.ingest(wire(C, ROAD, { share: false }));
    const off = await run(s, "approve", C);
    assert.equal(off.code, 1);
    assert.match(off.err, /NOT DONE: This takes the run off the public page: this phone has "Share live" off, so the public page is paused until/);
    assert.match(off.err, /public run now    live, .*\n  with the change   paused, /);
    assert.match(off.err, new RegExp(`approve ${C} force=true`));
    assert.equal((await s.feed()).state, "live");
    const paused = await run(s, "approve", C, "force=true");
    assert.deepEqual([paused.code, /warning: this phone has "Share live" off/.test(paused.err), (await s.feed()).state], [0, true, "paused"], paused.err);
    const far = await run(s, "set", "start=2001-11-26T02:00:40-05:00", "force=true");
    assert.deepEqual([far.code, /more than 30 days from the planned departure/.test(far.err)], [1, true], far.err);
  });
});

// ───────────────────────── Share live off after the finish ─────────────────────────

describe("with Share live off after the finish, FINISHED stays through what only locks it", () => {
  async function offAtTheHotel(): Promise<Site> {
    const s = await siteOn(hotel, END);
    for (const dev of [A, B]) assert.equal((await s.ingest(wire(dev, END))).json.pub, "finished");
    s.at(END + 10 * SEC);
    for (const dev of [A, B]) assert.equal((await s.ingest(wire(dev, s.now(), { share: false }))).json.pub, "hidden");
    s.at(END + 20 * SEC);
    assert.equal((await s.feed()).state, "finished");
    return s;
  }

  test("the finish and the start locked at the times the page shows: no question, and FINISHED, also after a restart", async () => {
    const s = await offAtTheHotel();
    const changes: [string, Record<string, unknown>][] = [["set", { finish: FINISH }], ["lockStart", {}], ["set", { start: T0 }], ["set", { finish: FINISH }]];
    for (const [action, body] of changes) {
      const r = await s.admin(action, body);
      assert.deepEqual([r.status, r.json.warning], [200, undefined], r.text);
      assert.deepEqual(runOf(await s.feed()), { state: "finished", start: T0, finish: FINISH }, action);
    }
    const again = await s.restart(s.now() + DAY);
    assert.deepEqual(runOf(await again.feed()), { state: "finished", start: T0, finish: FINISH });
    assert.deepEqual((await again.status()).carHiddenBy, []);
  });

  test("anything else that touches the start or the finish pauses the page: it is asked first, whatever it moves", async () => {
    for (const body of [{ finish: FINISH + 30 * SEC }, { start: T0 + 20 * SEC }, { finish: null }, { start: null }, { finish: FINISH, start: T0 + 1 }]) {
      const s = await offAtTheHotel();
      const asked = await refused(s, "set", body);
      assert.match(asked.error, /pauses the public page, because "Share live" went off after the finish$/, JSON.stringify(body));
      const r = await s.set({ ...body, force: true });
      assert.deepEqual([r.status, r.json.warning], [200, asked.error]);
      assert.equal((await s.feed()).state, "paused");
    }
  });

  test("a phone unapproved and approved again would turn FINISHED into PAUSED: it is asked first", async () => {
    for (const dev of [B, A]) {
      const s = await offAtTheHotel();
      // Approved as it is, nothing changes: not asked, and FINISHED stays.
      const same = await s.admin("approve", { id: dev });
      assert.deepEqual([same.status, same.json.guard, (await s.feed()).state], [200, undefined, "finished"]);
      assert.equal((await s.admin("unapprove", { id: dev })).status, 200);
      const shown = runOf(await s.feed());
      assert.equal(shown.state, "finished");
      const asked = await refused(s, "approve", { id: dev });
      assert.match(asked.error, /^This takes the run off the public page: this phone has "Share live" off, so the public page is paused/);
      assert.deepEqual([asked.before, asked.after], [shown, { state: "paused", start: null, finish: null }]);
      assert.deepEqual((await s.status()).carHiddenBy, [], "the other phone's switch is still one from after the finish");
      const r = await s.admin("approve", { id: dev, force: true });
      assert.deepEqual([r.status, /^this phone has "Share live" off/.test(r.json.warning)], [200, true], r.text);
      assert.deepEqual([(await s.feed()).state, (await s.status()).carHiddenBy], ["paused", [dev]]);
      // Its switch on again, or the phone off the list again: FINISHED is back.
      s.at(s.now() + 10 * SEC);
      if (dev === A) assert.equal((await s.ingest(wire(dev, s.now()))).json.pub, "finished");
      else assert.equal((await s.admin("unapprove", { id: dev })).status, 200);
      assert.deepEqual(runOf(await s.feed()), shown);
    }
  });
});

// ───────────────────────── times set by hand ─────────────────────────

describe("times set by hand", () => {
  test("more than 30 days from the planned departure: refused with the year, also with force", async () => {
    const s = await siteOn(filesOf([], [A, B]), T0 - 8 * HOUR);
    const pv = await previewOf(s);
    const had = await everything(s, pv);
    const LASTYEAR = Date.UTC(2025, 10, 26, 7, 0, 40);
    const Y2001 = Date.UTC(2001, 10, 26, 7, 0, 40);
    for (const key of ["start", "finish", "liveFrom", "liveUntil"]) {
      for (const t of [Y2001, LASTYEAR, T0 - 30 * DAY - 1, T0 + 30 * DAY + 1, T0 + 365 * DAY]) {
        for (const force of [undefined, true]) {
          const r = await s.set({ [key]: t, note: "not this either", ...(force ? { force } : {}) });
          assert.deepEqual([r.status, r.json.ok, r.json.guard], [400, false, undefined]);
          assert.match(r.json.error, new RegExp(`^${key} would be .*, more than 30 days from the planned departure, Thu, Nov 26, 2026, 2:00:00 AM ET; nothing was changed$`));
        }
      }
    }
    assert.match((await s.set({ start: Y2001 })).json.error, /^start would be Mon, Nov 26, 2001, 2:00:40 AM ET, /);
    assert.deepEqual(await everything(s, pv), had);
    // The 30 days themselves are in.
    for (const body of [{ start: T0 - 30 * DAY }, { start: T0 + 30 * DAY }, { start: null }, { liveFrom: T0 - 30 * DAY, liveUntil: T0 + 30 * DAY }, { finish: T0 + 30 * DAY, force: true }]) {
      const r = await s.set(body);
      assert.equal(r.status, 200, r.text);
    }
  });

  test("a public window that would end before it opens, the standard ends counted: refused", async () => {
    const s = await siteOn(filesOf([], [A, B]), T0 - DAY);
    const pv = await previewOf(s);
    const had = await everything(s, pv);
    for (const body of [{ liveUntil: T0 - 18 * HOUR }, { liveFrom: T0 + 72 * HOUR }, { liveFrom: T0, liveUntil: T0 }, { liveFrom: T0, liveUntil: T0 - 1, force: true }]) {
      const r = await s.set(body);
      assert.deepEqual([r.status, /^liveFrom must be before liveUntil: /.test(r.json.error)], [400, true], r.text);
    }
    assert.deepEqual(await everything(s, pv), had);
    // A road test's window, and the way back.
    assert.equal((await s.set({ liveFrom: T0 - DAY, liveUntil: T0 - 18 * HOUR, note: "Test in progress" })).status, 200);
    assert.equal((await s.set({ liveFrom: null, liveUntil: null, note: null })).status, 200);
  });

  test("a finish that a later run would have started with is not set without a yes: the run starts live", async () => {
    const s = await siteOn(filesOf([], [A, B]), T0 - HOUR);
    assert.equal((await s.set({ finish: T0 - HOUR })).status, 409);
    await play(s, upTo(drive({ dev: A, fixEveryS: 20, flushS: 40, hbS: 60 }), T0 + 10 * MIN));
    assert.deepEqual(runOf(await s.feed()), { state: "live", start: T0, finish: null });
  });

  test("a finish the operator gives is the finish: after an unfinish, to the millisecond", async () => {
    const s = await siteOn(hotel, END);
    const asked = await refusedThenForced(s, "set", { unfinish: true });
    assert.equal(asked.before.finish, FINISH);
    const back = await refusedThenForced(s, "set", { finish: asked.before.finish });
    assert.match(back.error, /^This finishes the run that started /);
    assert.deepEqual(runOf(await s.feed()), { state: "finished", start: T0, finish: FINISH });
  });
});

// ───────────────────────── reset ─────────────────────────

describe("a reset without force fails closed", () => {
  /** Refused, for that reason, with nothing changed. */
  async function refusedReset(s: Site, why: RegExp): Promise<void> {
    const pv = await previewOf(s);
    const had = await everything(s, pv);
    for (const body of [{}, { force: false }, { force: "true" }]) {
      const r = await s.admin("reset", body);
      assert.deepEqual([r.status, Object.keys(r.json)], [409, ["ok", "error"]], r.text);
      assert.match(r.json.error, why);
      assert.match(r.json.error, /; repeat with force to reset anyway$/);
    }
    assert.deepEqual(await everything(s, pv), had);
  }
  const forced = (s: Site): Promise<Reply> => s.admin("reset", { force: true });

  test("a run in progress, a finished run; hidden, paused, delayed or switched off as well", async () => {
    for (const [what, files, when, why] of [["road", road, ROAD, /^a run is in progress;/], ["hotel", hotel, END, /^a finished run is on record;/]] as const) {
      for (const also of ["", "hide", "spare off", "delay", "disable"]) {
        const s = await siteOn(files, when);
        if (also === "hide" || also === "disable") await s.admin(also);
        if (also === "spare off") await s.ingest(wire(B, when, { share: false }));
        if (also === "delay") await s.set({ delayS: 6 * 3600 });
        await refusedReset(s, why);
        assert.equal((await s.status()).store.points > 100, true, what);
      }
    }
  });

  test("the fixes could not be replayed: refused, and Enable brings the run back", async () => {
    const dataDir = tempDir();
    cpSync(road, dataDir, { recursive: true });
    renameSync(logOf(dataDir), `${logOf(dataDir)}.aside`);
    mkdirSync(logOf(dataDir));
    const s = await site({ at: ROAD, dataDir });
    await refusedReset(s, /^the stored fixes could not be replayed, so the server cannot tell whether a run is under way \("enable" tries again\);/);
    rmdirSync(logOf(dataDir));
    renameSync(`${logOf(dataDir)}.aside`, logOf(dataDir));
    assert.equal((await s.admin("enable")).status, 200);
    assert.deepEqual([(await s.feed()).state, (await s.feed()).start], ["live", T0]);
    await refusedReset(s, /^a run is in progress;/);
  });

  test("the engine failing: its folds, or not answering at all", async () => {
    const plan = structuredClone(PLAN) as { finish: TrackPlan["finish"] | null };
    const dataDir = tempDir();
    cpSync(road, dataDir, { recursive: true });
    const s = await site({ at: ROAD, dataDir, plan: plan as TrackPlan });
    plan.finish = null; // both engines' folds fail, from the first one on
    for (const later of [0, 1, 6, 200]) {
      s.at(ROAD + later * SEC);
      await refusedReset(s, /^the numbers engine is failing \((public|preview) view: .*\), so the server cannot tell whether a run is under way;/);
    }
    plan.finish = PLAN.finish;
    s.at(ROAD + 300 * SEC);
    await refusedReset(s, /^a run is in progress;/);

    const real = createLiveEngine(PLAN);
    const engine: TrackEngine = {
      ...real,
      diag() {
        throw new Error("a bug in diag");
      },
    };
    const mute = await siteOn(road, ROAD, { engine });
    const r = await mute.admin("reset");
    assert.deepEqual([r.status, /^the numbers engine is failing \(diag: a bug in diag\), so the server cannot tell/.test(r.json.error)], [409, true], r.text);
    assert.ok(existsSync(logOf(mute.dataDir)));
  });

  test("the stored fixes cannot be judged: refused, and nothing is reset", async () => {
    // The engine answers the operator, and fails as it is asked about the stored fixes. A start
    // set for tomorrow keeps the run off the page, so only those fixes could tell of it.
    const real = createLiveEngine(PLAN);
    const engine: TrackEngine = {
      ...real,
      feed() {
        throw new Error("a bug in the feed");
      },
    };
    const s = await siteOn(road, ROAD, { engine });
    const set = await s.set({ start: ROAD + DAY, force: true });
    assert.equal(set.status, 200, set.text);
    const before = readFileSync(logOf(s.dataDir), "utf8");
    for (const body of [{}, { force: false }]) {
      const r = await s.admin("reset", body);
      assert.deepEqual([r.status, Object.keys(r.json)], [409, ["ok", "error"]], r.text);
      assert.equal(r.json.error, "the stored fixes could not be judged (a bug in the feed), so the server cannot tell whether a run is under way; repeat with force to reset anyway");
    }
    assert.equal(readFileSync(logOf(s.dataDir), "utf8"), before, "the log is where it was");
    assert.deepEqual(readdirSync(join(s.dataDir, "track")).filter((n) => n.startsWith("fixes-")), [], "nothing set aside");
  });

  test("the list of phones lost: state.json gone, or not to be read", async () => {
    for (const how of ["gone", "broken"]) {
      const dataDir = tempDir();
      cpSync(road, dataDir, { recursive: true });
      if (how === "gone") rmSync(stateOf(dataDir));
      else writeFileSync(stateOf(dataDir), '{"v":1,"dev');
      const s = await site({ at: ROAD, dataDir });
      await refusedReset(s, /^the list of phones and the settings were lost at the last start, so the server cannot tell/);
      // A phone registers again and the new list is saved: after another start it is "no phone is approved".
      assert.equal((await s.ingest(wire(A, ROAD))).json.pub, "unapproved");
      await refusedReset(await s.restart(), /^no phone is approved, so the server cannot tell/);
      // Approved again, the run is back, and is what a reset would lose.
      assert.equal((await s.admin("approve", { id: A })).status, 200);
      assert.equal((await s.feed()).start, T0);
      await refusedReset(s, /^a run is in progress;/);
      assert.equal((await forced(s)).status, 200);
      // The log it did not belong to is set aside, so what comes after is judged as ever.
      const at = simulateDrive({ plan: PLAN, dev: A, fixEveryS: 60 }).fixes.find((p) => p[0] >= ROAD);
      assert.ok(at);
      s.at(at[0] + SEC);
      assert.equal((await s.ingest(wire(A, s.now(), { pts: [at] }))).json.ack, at[0]);
      const r = await s.admin("reset");
      assert.deepEqual([r.status, r.json.points], [200, 1], r.text);
    }
  });

  test("no phone approved, or not the one the fixes are from", async () => {
    const one = await siteOn(alone, ROAD);
    assert.equal((await one.admin("unapprove", { id: A, force: true })).status, 200);
    await refusedReset(one, /^no phone is approved, so the server cannot tell/);
    const both = await siteOn(filesOf(upTo(drive({ dev: A, fixEveryS: 20, flushS: 40, hbS: 60 }), ROAD), [A, B]), ROAD);
    assert.equal((await both.admin("unapprove", { id: A, force: true })).status, 200);
    assert.equal((await both.feed()).start, null);
    await refusedReset(both, /^some of the stored fixes are from a phone that is not approved, so the server cannot tell/);
  });

  test("a run that a setting keeps off the page: a start forced for later, a window moved off it", async () => {
    for (const body of [{ start: ROAD + DAY }, { liveFrom: ROAD - MIN }, { liveUntil: T0 - HOUR }, { liveFrom: ROAD + HOUR, liveUntil: ROAD + 2 * HOUR }]) {
      const s = await siteOn(road, ROAD);
      assert.equal((await s.set({ ...body, force: true })).status, 200);
      assert.equal((await s.feed()).start, null);
      await refusedReset(s, /^a run that started Thu, Nov 26, 2:00:00 AM ET is on record, though the public page does not show it;/);
    }
    // A road test: its own window, and a start forced for later inside it.
    const at = T0 - 20 * HOUR;
    const test = upTo(drive({ dev: A, fixEveryS: 20, flushS: 40, hbS: 60, departT: at }), at + HOUR);
    const s = await siteOn(filesOf(test, [A]), at + HOUR);
    assert.equal((await s.set({ liveFrom: at - HOUR, liveUntil: at + 5 * HOUR, start: at + 2 * HOUR })).status, 200);
    await refusedReset(s, /^a run that started Wed, Nov 25, 6:00:00 AM ET is on record/);
  });

  test("a drive that no start rule let onto the page: Start pressed 45 minutes late, past mile 30", async () => {
    // The car left at T0 with the press forgotten; the phone recorded, and was stopped or not.
    const late = T0 + 45 * MIN;
    const run = { id: late, active: true };
    const sent = upTo(drive({ dev: A, fixEveryS: 20, flushS: 40, hbS: 60 }), ROAD)
      .map((x): StoredBatch => ({ ...x, run, ev: [], pts: x.pts.filter((q) => q[0] >= late) }))
      .filter((x) => x.rx >= late && x.pts.length > 0);
    sent[0] = { ...sent[0], ev: [{ t: late, type: "start" }] };
    const s = await siteOn(filesOf(sent, [A]), ROAD);
    assert.deepEqual([(await s.feed()).state, (await s.feed()).start, (await s.status()).run !== null], ["overdue", null, true]);
    await refusedReset(s, /^a drive that started Thu, Nov 26, 2:45:00 AM ET is under way, though the public page does not show it;/);
    // Stopped on the phone, it is nothing that the page could still show by itself.
    await s.ingest(wire(A, ROAD + SEC, { run: { ...run, active: false }, ev: [{ t: ROAD, type: "stop" }] }));
    assert.equal((await s.admin("reset")).status, 200);
  });

  test("a phone's switch off: the primary's, though the engine was started again; the spare's, when the run is its own", async () => {
    let s = await siteOn(road, ROAD);
    await s.ingest(wire(A, ROAD, { share: false }));
    s = await s.restart();
    await refusedReset(s, /^the primary phone has "Share live" off, so the server cannot tell/);
    s = await siteOn(filesOf(upTo(drive({ dev: B, fixEveryS: 20, flushS: 40, hbS: 60 }), ROAD), [A, B]), ROAD);
    assert.equal((await s.feed()).start, T0);
    await s.ingest(wire(B, ROAD, { share: false }));
    s = await s.restart();
    assert.equal((await s.status()).start, null);
    await refusedReset(s, /^a run that started Thu, Nov 26, 2:00:00 AM ET is on record/);
  });

  test("not configured: every operator action answers 503 with the reason, and nothing is reset or touched", async () => {
    const dataDir = tempDir();
    cpSync(road, dataDir, { recursive: true });
    const files = (): Record<string, string> =>
      Object.fromEntries(readdirSync(join(dataDir, "track")).sort().map((name) => [name, readFileSync(join(dataDir, "track", name), "utf8")]));
    const had = files();
    // A departure without its zone cannot be used: the tracker does not start on another plan.
    const app = express();
    const env = { DATA_DIR: dataDir, TRACK_ADMIN_KEY: ADMIN_KEY, NODE_ENV: "test", TRACK_DEPART: "2026-11-26 01:30" };
    assert.match(mountTrack(app, { env, now: () => ROAD, publicDir: tempDir() }), /^⚠ NOT CONFIGURED: TRACK_DEPART: /);
    const server = app.listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const action of ["status", "reset", "set", "lockStart", "approve", "unapprove", "hide", "disable", "previewToken", "rotatePreview", "export", "plan"]) {
      const r = await fetch(`${base}/api/track/admin`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-track-admin": ADMIN_KEY },
        body: JSON.stringify({ action, force: true, confirm: "ARCHIVE", id: A, start: ROAD }),
      });
      const json = await r.json();
      assert.equal(r.status, 503, action);
      assert.match(json.error, /^not configured: TRACK_DEPART: "2026-11-26 01:30" is not a time with its zone\./, action);
      assert.deepEqual([json.ok, json.problems.length], [false, 1], action);
    }
    assert.deepEqual(files(), had, "the data folder is byte for byte as it was");
  });

  test("nothing public to lose: no force is asked for", async () => {
    // Nothing stored.
    assert.equal((await (await site({ at: T0 })).admin("reset")).status, 200);
    // A rehearsal outside the window, with the phones approved, unapproved or hiding.
    const early = upTo(drive({ dev: A, fixEveryS: 20, flushS: 40, hbS: 60, departT: T0 - 20 * HOUR }), T0 - 19 * HOUR);
    for (const then of ["", "unapprove", "hides"]) {
      const s = await siteOn(filesOf(early, [A]), T0 - 18 * HOUR);
      if (then === "unapprove") await s.admin("unapprove", { id: A });
      if (then === "hides") await s.ingest(wire(A, s.now(), { share: false }));
      assert.notEqual((await s.status()).store.points, 0);
      const r = await s.admin("reset");
      assert.deepEqual([r.status, typeof r.json.archived], [200, "string"], r.text);
      assert.equal((await s.status()).run, null);
    }
    // Inside the window, a press that was taken back: it can be told that there is no run.
    const press: StoredBatch[] = [
      { rx: T0 - 2 * HOUR, dev: A, sentAt: T0 - 2 * HOUR, share: true, run: { id: T0 - 2 * HOUR, active: true }, driver: null, ev: [{ t: T0 - 2 * HOUR, type: "start" }], pts: [[T0 - 2 * HOUR, PLAN.start.lat, PLAN.start.lon, 0, 8, null, 0]] },
      { rx: T0 - 119 * MIN, dev: A, sentAt: T0 - 119 * MIN, share: true, run: { id: T0 - 2 * HOUR, active: false }, driver: null, ev: [{ t: T0 - 119 * MIN, type: "stop" }], pts: [] },
    ];
    const s = await siteOn(filesOf(press, [A, B]), T0 - HOUR);
    assert.equal((await s.feed()).start, null);
    const r = await s.admin("reset");
    assert.deepEqual([r.status, r.json.points], [200, 1], r.text);
  });

  test("forced, everything is empty, the guard included; the next run is judged afresh", async () => {
    const s = await siteOn(road, ROAD);
    const r = await forced(s);
    assert.deepEqual([r.status, typeof r.json.archived, r.json.points > 100], [200, "string", true]);
    assert.equal((await s.feed()).start, null);
    assert.match((await refused(s, "set", { finish: ROAD })).error, /^There is no run on the public page/);
    for (const [action, body] of [["primary", { id: B }], ["unapprove", { id: B }], ["approve", { id: B }], ["primary", { id: A }], ["set", { start: ROAD + HOUR }], ["set", { start: null }]] as [string, Record<string, unknown>][]) {
      assert.equal((await s.admin(action, body)).status, 200, action);
    }
    const again = upTo(drive({ dev: A, fixEveryS: 20, flushS: 40, hbS: 60, departT: ROAD + HOUR }), ROAD + 2 * HOUR);
    await play(s, again);
    s.at(ROAD + 2 * HOUR);
    const shown = runOf(await s.feed());
    assert.deepEqual([shown.state, shown.start], ["live", ROAD + HOUR]);
    assert.deepEqual((await refused(s, "unapprove", { id: A })).before, shown);
  });
});

// ───────────────────────── enable ─────────────────────────

test("an enable that cannot read the fixes answers ok:false with the reason, and the status says so", async () => {
  const dataDir = tempDir();
  cpSync(road, dataDir, { recursive: true });
  renameSync(logOf(dataDir), `${logOf(dataDir)}.aside`);
  mkdirSync(logOf(dataDir));
  const s = await site({ at: ROAD, dataDir });
  for (const disk of ["works", "fails"]) {
    if (disk === "fails") mkdirSync(`${stateOf(dataDir)}.tmp`); // the save's own error must not hide the reason
    const r = await s.admin("enable");
    assert.deepEqual([r.status, r.json.ok, r.json.enabled, r.json.warning], [503, false, false, undefined]);
    assert.match(r.json.error, /^the tracker stays off: replay of the log failed: .*not a regular file/);
    const st = await s.status();
    assert.deepEqual([st.enabled, st.health.ok, st.health.bootFailed], [false, false, true]);
    assert.equal((await s.feed()).state, "off");
  }
  rmdirSync(`${stateOf(dataDir)}.tmp`);
  rmdirSync(logOf(dataDir));
  renameSync(`${logOf(dataDir)}.aside`, logOf(dataDir));
  const r = await s.admin("enable");
  assert.deepEqual([r.status, r.json], [200, { ok: true, saved: true, enabled: true }]);
  assert.deepEqual([(await s.feed()).state, (await s.feed()).start], ["live", T0]);
});

// ───────────────────────── path epochs ─────────────────────────

describe("path epochs", () => {
  test("every boot has its own; feed and path agree, the preview's too, and paging from a point goes on", async () => {
    const seen = new Set<number>();
    let last = 0;
    const s = await siteOn(road, ROAD);
    for (let boot = 0; boot < 4; boot++) {
      const x = boot === 0 ? s : await s.restart();
      const pv = await previewOf(x);
      const f = await x.feed();
      const all = (await x.get("/track/path.json?from=0")).json;
      assert.ok(Number.isSafeInteger(f.path.epoch) && f.path.epoch > 0);
      assert.ok(f.path.epoch > last, "and a later boot's is larger");
      last = f.path.epoch;
      assert.deepEqual([all.epoch, all.from, all.pts.length], [f.path.epoch, 0, f.path.n]);
      const tail = (await x.get(`/track/path.json?from=${f.path.n - 7}`)).json;
      assert.deepEqual([tail.epoch, tail.from, tail.pts], [f.path.epoch, f.path.n - 7, all.pts.slice(-7)]);
      assert.deepEqual((await x.get(`/track/path.json?from=${f.path.n}`)).json, { epoch: f.path.epoch, from: f.path.n, pts: [] });
      const p = (await x.get(`/track/feed.json?pv=${pv}`)).json;
      const pp = (await x.get(`/track/path.json?pv=${pv}&from=3`)).json;
      assert.deepEqual([pp.epoch, pp.from, pp.pts.length], [p.path.epoch, 3, p.path.n - 3]);
      const l = (await x.get(`/track/feed.json?pv=${pv}&latest=1`)).json;
      assert.equal((await x.get(`/track/path.json?pv=${pv}&latest=1`)).json.epoch, l.path.epoch);
      for (const e of [f.path.epoch, p.path.epoch]) assert.ok(!seen.has(e), "no epoch of an earlier boot");
      for (const e of [f.path.epoch, p.path.epoch, l.path.epoch]) seen.add(e);
    }
  });

  test("a page that slept through a rebuilt path and a restart cannot take one for the other", async () => {
    // It knows this path, under this epoch.
    const s = await siteOn(road, ROAD);
    const asleep = await s.feed();
    // The path is rebuilt, several times, and the server starts again.
    for (const start of [T0 + 2 * HOUR, T0 + HOUR, null]) assert.equal((await s.set({ start, force: true })).status, 200);
    const rebuilt = await s.feed();
    const x = await s.restart();
    for (const start of [T0 + 2 * HOUR, T0 + HOUR]) {
      assert.equal((await x.set({ start, force: true })).status, 200);
      const f = await x.feed();
      assert.ok(f.path.epoch !== asleep.path.epoch && f.path.epoch !== rebuilt.path.epoch);
    }
  });

  test("0 stays 0: paused, switched off, and an engine with no path of its own", async () => {
    const blank = { epoch: 0, from: 0, pts: [] };
    const s = await siteOn(road, ROAD);
    await s.admin("hide");
    assert.deepEqual([(await s.feed()).path, (await s.get("/track/path.json")).json], [{ epoch: 0, n: 0, tail: [] }, blank]);
    await s.admin("show");
    assert.ok((await s.feed()).path.epoch > 0);
    await s.admin("disable");
    assert.deepEqual([(await s.feed()).path, (await s.get("/track/path.json")).json], [{ epoch: 0, n: 0, tail: [] }, blank]);
    // An engine with no path of its own: the stub, on the small test plan.
    const none = await site({ at: T0, plan: tinyPlan(T0), engine: createStubEngine(tinyPlan(T0)) });
    assert.deepEqual([(await none.feed()).path.epoch, (await none.get("/track/path.json")).json], [0, blank]);
    // A tracker that is not configured has no path to give, of its plan or of any other.
    const app = express();
    mountTrack(app, { env: { DATA_DIR: tempDir(), NODE_ENV: "test", TRACK_PLAN_HOURS: "soon" }, now: () => T0, publicDir: tempDir() });
    const server = app.listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/track/path.json`);
    assert.deepEqual([r.status, await r.json(), r.headers.get("access-control-allow-origin")], [503, { ok: false, error: "not configured" }, "*"]);
  });
});

// ───────────────────────── the day ─────────────────────────

test("the ordinary operator day: not one 409, and the page as it should be at every step", async () => {
  const at = T0 - 9 * HOUR;
  const s = await site({ at });
  const ok = async (action: string, body: Record<string, unknown> = {}): Promise<any> => {
    const r = await s.admin(action, body);
    assert.deepEqual([r.status, r.json.ok, r.json.saved ?? true, r.json.warning], [200, true, true, undefined], `${action} ${JSON.stringify(body)}: ${r.text}`);
    return r.json;
  };
  const state = async (): Promise<string> => (await s.feed()).state;

  // Wednesday: both phones register, are approved, and the window is opened.
  for (const dev of [A, B]) {
    s.at(s.now() + 10 * SEC);
    assert.equal((await s.ingest(wire(dev, s.now()))).json.pub, "unapproved");
  }
  await ok("approve", { id: A });
  await ok("approve", { id: B });
  assert.equal((await s.ingest(wire(A, s.now()))).json.pub, "armed");
  s.at(T0 - 8 * HOUR);
  await ok("set", { liveFrom: s.now() });
  assert.equal(await state(), "pre");

  // Thursday: Start on the tracker, on the spare 20 s later, and they drive.
  const few = { fixEveryS: 60, flushS: 300, hbS: 300 };
  const batches = mergeBatches(
    drive({ ...few, dev: A, end: { stopPressAfterS: 240, tailS: 3600 } }),
    drive({ ...few, dev: B, pressT: T0 + 20 * SEC, offsetM: { north: 4, east: 3 }, driver: "Joe" })
  );
  await play(s, batches, T0 + 10 * MIN);
  assert.deepEqual([(await s.feed()).state, (await s.feed()).start], ["live", T0]);
  assert.equal((await ok("lockStart")).start, T0);
  await ok("lockStart");
  await ok("set", { driver: "Alex" });
  assert.equal((await s.feed()).driver?.name, "Alex");
  await ok("set", { driver: null });
  await ok("set", { note: "Through the tunnel" });
  await ok("set", { showSpeed: false });
  await ok("set", { showSpeed: true, note: null });
  await ok("set", { delayS: 120 });
  await ok("set", { delayS: 0 });
  await ok("set", { etaMode: "paced" });
  await ok("set", { cfg: { sampleS: 6 } });

  // On the way: hidden and shown, the spare in the lead and back, the spare's switch off and on.
  await play(s, batches, T0 + 4 * HOUR);
  await ok("hide");
  assert.equal(await state(), "paused");
  await ok("show");
  await ok("primary", { id: B });
  await ok("primary", { id: A });
  await ok("unapprove", { id: B });
  await ok("approve", { id: B });
  assert.equal((await s.ingest(wire(B, s.now(), { share: false }))).json.pub, "hidden");
  assert.equal((await s.ingest(wire(B, s.now() + 1))).json.pub, "live");
  assert.deepEqual([await state(), (await s.feed()).start], ["live", T0]);

  // Friday: the hotel. The run finishes by itself, the crew presses Stop, and the operator locks the time.
  await play(s, batches);
  const done = await s.feed();
  assert.deepEqual([done.state, done.start], ["finished", T0]);
  assert.equal((await ok("status")).finish, done.finish);
  await ok("set", { finish: done.finish });
  // Share live off on both: the page keeps FINISHED, and locking again changes nothing.
  for (const dev of [A, B]) {
    s.at(s.now() + 10 * SEC);
    assert.equal((await s.ingest(wire(dev, s.now()))).json.pub, "finished");
    s.at(s.now() + 10 * SEC);
    assert.equal((await s.ingest(wire(dev, s.now(), { share: false }))).json.pub, "hidden");
  }
  await ok("set", { finish: done.finish });
  await ok("lockStart");
  s.at(s.now() + DAY);
  assert.deepEqual(runOf(await s.feed()), { state: "finished", start: T0, finish: done.finish });
});
