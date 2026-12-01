/**
 * Release 1.0.7 of the live tracker, end to end: "finished" outlives a Share switch that
 * goes off after the finish; the page id follows the plan; page files and data are shed
 * apart; the path body is memoised; the status carries the process.
 */
import { test, describe, after, before } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simulateDrive } from "./liveEngineSim.js";
import { createStubEngine } from "./liveEngineStub.js";
import { mountTrack, type TrackEngine } from "./liveHttp.js";
import { loadTrackPlan } from "./livePlan.js";
import { procStats } from "./procStats.js";
import type { StoredBatch, TrackPlan } from "./liveTypes.js";
import { SHOW_ALL } from "./testing/showAll.js";

const ADMIN_KEY = "unit-test-admin-key-0123456789abcdef";
const DEV_A = "device-A-00000000001";
const DEV_B = "device-B-00000000002";
const SEC = 1000;
const MIN = 60 * SEC;

const loaded = loadTrackPlan();
assert.ok(loaded, "the committed plan file loads");
const PLAN: TrackPlan = loaded;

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
  const d = mkdtempSync(join(tmpdir(), "track-107-"));
  dirs.push(d);
  return d;
}

interface Reply {
  status: number;
  text: string;
  json: any;
  headers: Headers;
}

interface Site {
  base: string;
  dataDir: string;
  now(): number;
  /** Set the server's clock. */
  at(ms: number): void;
  get(path: string, headers?: Record<string, string>): Promise<Reply>;
  ingest(body: unknown): Promise<Reply>;
  admin(body: Record<string, unknown>): Promise<Reply>;
}

async function site(o: { at: number; engine?: TrackEngine; plan?: TrackPlan; files?: Record<string, string>; dataDir?: string }): Promise<Site> {
  let t = o.at;
  const dataDir = o.dataDir ?? tempDir();
  const publicDir = tempDir();
  for (const [name, text] of Object.entries(o.files ?? {})) writeFileSync(join(publicDir, name), text);
  const app = express();
  mountTrack(app, {
    // No key, and NODE_ENV=test: uploads are open, as on a developer's computer. The page
    // settings as the page was before the settings existed (testing/showAll.ts).
    env: { DATA_DIR: dataDir, TRACK_ADMIN_KEY: ADMIN_KEY, NODE_ENV: "test", ...SHOW_ALL },
    now: () => t,
    engine: o.engine,
    plan: o.plan ?? PLAN,
    publicDir,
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
      // a page or a script
    }
    return { status: r.status, text, json, headers: r.headers };
  };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> =>
    call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return {
    base,
    dataDir,
    now: () => t,
    at(ms) {
      t = ms;
    },
    get: (path, headers) => call(path, { headers }),
    ingest: (body) => post("/api/track/ingest", body),
    admin: (body) => post("/api/track/admin", body, { "x-track-admin": ADMIN_KEY }),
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

// ───────────────────────── FINISHED stays ─────────────────────────

describe("Share live off after the finish", () => {
  /** DATA_DIR of a whole drive: A (primary) and B (spare) approved, a run from garage to hotel. */
  let driven = "";
  /** When the car arrived, as the public page has it, and the last moment of the drive. */
  let FINISH = 0;
  let END = 0;

  before(async () => {
    const opts = { plan: PLAN, fixEveryS: 60, flushS: 300, hbS: 300 };
    const drive = simulateDrive({ ...opts, dev: DEV_A });
    const spare = simulateDrive({ ...opts, dev: DEV_B, pressT: null, offsetM: { north: 4, east: 3 } });
    const batches = [...drive.batches, ...spare.batches].sort((a, b) => a.rx - b.rx);
    const s = await site({ at: batches[0].rx - 60 * MIN });
    for (const dev of [DEV_A, DEV_B]) {
      await s.ingest(wire(dev, s.now()));
      assert.equal((await s.admin({ action: "approve", id: dev })).status, 200);
    }
    for (const b of batches) {
      s.at(b.rx);
      const r = await s.ingest(asSent(b));
      assert.equal(r.status, 200, r.text);
    }
    END = batches[batches.length - 1].rx + MIN;
    s.at(END);
    const feed = (await s.get("/track/feed.json")).json;
    assert.equal(feed.state, "finished");
    FINISH = feed.finish;
    assert.ok(FINISH < END - 2 * SEC);
    driven = s.dataDir;
  });

  /** A server on a copy of the finished drive, one heartbeat from each phone later. */
  async function finishedSite(): Promise<Site> {
    const dataDir = tempDir();
    cpSync(driven, dataDir, { recursive: true });
    const s = await site({ at: END, dataDir });
    for (const dev of [DEV_A, DEV_B]) assert.equal((await s.ingest(wire(dev, END))).json.pub, "finished");
    s.at(END + 10 * SEC);
    return s;
  }

  const restart = (s: Site, at = s.now()): Promise<Site> => site({ at, dataDir: s.dataDir });
  const hide = (s: Site, dev: string, sentAt = s.now()): Promise<Reply> => s.ingest(wire(dev, sentAt, { share: false }));
  const tick = (s: Site, ms = 5 * SEC): void => s.at(s.now() + ms);

  async function assertFinished(s: Site): Promise<void> {
    const f = (await s.get("/track/feed.json")).json;
    assert.deepEqual([f.state, f.finish], ["finished", FINISH]);
    assert.deepEqual([f.pos.lat, f.pos.lon], [PLAN.finish.lat, PLAN.finish.lon]);
    assert.ok((await s.get("/track/path.json?from=0")).json.pts.length > 100);
    assert.equal((await s.get("/track/plan.json")).json.hidden, false);
    assert.deepEqual((await s.admin({ action: "status" })).json.carHiddenBy, []);
  }

  async function assertPaused(s: Site): Promise<void> {
    // The path first: nothing a feed request does may be needed to blank it.
    assert.deepEqual((await s.get("/track/path.json?from=0")).json, { epoch: 0, from: 0, pts: [] });
    const f = (await s.get("/track/feed.json")).json;
    assert.deepEqual([f.state, f.finish, f.pos, f.route], ["paused", null, null, null]);
    assert.equal((await s.get("/track/plan.json")).json.hidden, true);
    assert.ok((await s.admin({ action: "status" })).json.carHiddenBy.length > 0);
  }

  for (const [who, devs] of [["the primary", [DEV_A]], ["the spare", [DEV_B]], ["both phones", [DEV_A, DEV_B]], ["both, spare first", [DEV_B, DEV_A]]] as const) {
    test(`${who}: the page keeps FINISHED, also after a restart`, async () => {
      const s = await finishedSite();
      await assertFinished(s);
      for (const dev of devs) {
        const r = await hide(s, dev);
        // The phone is told what it was always told: its switch is off.
        assert.deepEqual([r.status, r.json.pub], [200, "hidden"]);
        await assertFinished(s);
        tick(s);
      }
      await assertFinished(s);
      await assertFinished(await restart(s));
      await assertFinished(await restart(s, s.now() + 48 * 60 * MIN));
    });
  }

  test("a phone still sharing goes on reading 'finished'", async () => {
    const s = await finishedSite();
    await hide(s, DEV_A);
    assert.equal((await s.ingest(wire(DEV_B, s.now()))).json.pub, "finished");
  });

  test("before the finish a switch off pauses the page, and a finish that comes later does not change that", async () => {
    const dataDir = tempDir();
    cpSync(driven, dataDir, { recursive: true });
    // The log up to two hours before the end: the car is still on the road.
    const cut = FINISH - 120 * MIN;
    const log = join(dataDir, "track", "fixes.ndjson");
    const lines = readFileSync(log, "utf8").split("\n").filter((l) => l !== "");
    writeFileSync(log, lines.filter((l) => JSON.parse(l).rx <= cut).join("\n") + "\n");
    const s = await site({ at: cut + SEC, dataDir });
    assert.notEqual((await s.get("/track/feed.json")).json.state, "finished");
    await hide(s, DEV_A);
    await assertPaused(s);
    s.at(END);
    assert.equal((await s.admin({ action: "set", finish: END - MIN, force: true })).status, 200);
    await assertPaused(s);
    // The phone says it again after the finish (with a new stamp): still the hide from the road.
    await hide(s, DEV_A);
    await assertPaused(s);
    await assertPaused(await restart(s));
  });

  test("a hide pressed before the finish and delivered after it pauses the page, however it is stamped", async () => {
    // Stamped when it was pressed: late delivery of one message.
    let s = await finishedSite();
    await hide(s, DEV_A, FINISH - 1);
    await assertPaused(s);
    await assertPaused(await restart(s));
    // Stamped afresh on every retry, as the app does: the phone has said nothing since before the finish.
    const dataDir = tempDir();
    cpSync(driven, dataDir, { recursive: true });
    const state = join(dataDir, "track", "state.json");
    const saved = JSON.parse(readFileSync(state, "utf8"));
    for (const d of saved.devices) if (d.id === DEV_B) d.stateSentAt = FINISH - 60 * MIN;
    writeFileSync(state, JSON.stringify(saved));
    const log = join(dataDir, "track", "fixes.ndjson");
    const lines = readFileSync(log, "utf8").split("\n").filter((l) => l !== "");
    writeFileSync(log, lines.filter((l) => !(JSON.parse(l).dev === DEV_B && JSON.parse(l).rx > FINISH - 60 * MIN)).join("\n") + "\n");
    s = await site({ at: END, dataDir });
    assert.equal((await s.get("/track/feed.json")).json.state, "finished");
    await hide(s, DEV_B);
    await assertPaused(s);
  });

  test("an older hide that turns up after the switch went off ends the exception at once", async () => {
    const s = await finishedSite();
    await hide(s, DEV_A);
    await assertFinished(s); // fills the memos
    await hide(s, DEV_A, FINISH - 5 * MIN);
    await assertPaused(s);
    await assertPaused(await restart(s));
  });

  test("the same hide again keeps it", async () => {
    const s = await finishedSite();
    await hide(s, DEV_A);
    tick(s);
    await hide(s, DEV_A);
    await assertFinished(s);
    await assertFinished(await restart(s));
  });

  test("an older message with fixes, delivered after the switch went off, keeps it through a restart", async () => {
    const s = await finishedSite();
    const sent = s.now() - 2 * SEC;
    await hide(s, DEV_A);
    tick(s);
    const late = [FINISH + MIN, PLAN.finish.lat, PLAN.finish.lon, 0, 5, null, 0];
    assert.equal((await s.ingest(wire(DEV_A, sent, { pts: [late] }))).json.pub, "hidden");
    await assertFinished(s);
    await assertFinished(await restart(s));
  });

  test("share on again ends it: the next switch off is judged afresh", async () => {
    const s = await finishedSite();
    await hide(s, DEV_A);
    tick(s);
    assert.equal((await s.ingest(wire(DEV_A, s.now()))).json.pub, "finished");
    const onDisk = JSON.parse(readFileSync(join(s.dataDir, "track", "state.json"), "utf8"));
    assert.ok(onDisk.devices.every((d: any) => d.offAfterFinish === undefined));
    await assertFinished(s);
    tick(s);
    await hide(s, DEV_A);
    await assertFinished(s);
    // ...and with the finish taken back while it shares, a switch off pauses.
    tick(s);
    await s.ingest(wire(DEV_A, s.now()));
    assert.equal((await s.admin({ action: "set", unfinish: true, force: true })).status, 200);
    tick(s);
    await hide(s, DEV_A);
    await assertPaused(s);
  });

  const moves: [string, (s: Site) => Record<string, unknown>][] = [
    ["unfinish", () => ({ unfinish: true })],
    ["set finish=<earlier>", () => ({ finish: FINISH - 30 * MIN })],
    ["set finish=null", () => ({ finish: null })],
    ["set start=<time>", () => ({ start: PLAN.depart + MIN })],
    ["a window that no longer holds the run", (s) => ({ liveFrom: s.now() - MIN, liveUntil: s.now() + 60 * MIN })],
  ];
  for (const [what, body] of moves) {
    test(`${what} pauses the page from that moment, also after a restart and after it is undone; without a yes it is refused and changes nothing`, async () => {
      const s = await finishedSite();
      await hide(s, DEV_A);
      await hide(s, DEV_B);
      await assertFinished(s); // fills the memos
      const asked = await s.admin({ action: "set", ...body(s) });
      assert.deepEqual([asked.status, asked.json.guard], [409, true], asked.text);
      await assertFinished(s);
      await assertFinished(await restart(s));
      assert.equal((await s.admin({ action: "set", ...body(s), force: true })).status, 200);
      await assertPaused(s);
      await assertPaused(await restart(s));
      assert.equal((await s.admin({ action: "set", start: null, finish: null, liveFrom: null, liveUntil: null, force: true })).status, 200);
      await assertPaused(s);
    });
  }

  test("a delay that puts the finish in the future again pauses the page", async () => {
    const s = await finishedSite();
    await hide(s, DEV_A);
    await assertFinished(s);
    await s.admin({ action: "set", delayS: 3600 });
    await assertPaused(s);
  });

  test("hide, show, disable and enable work as ever; a hide sent while either is on pauses", async () => {
    let s = await finishedSite();
    await hide(s, DEV_A);
    await s.admin({ action: "hide" });
    assert.equal((await s.get("/track/feed.json")).json.state, "paused");
    assert.deepEqual((await s.get("/track/path.json?from=0")).json.pts, []);
    await s.admin({ action: "show" });
    await assertFinished(s);
    await s.admin({ action: "disable" });
    assert.equal((await s.get("/track/feed.json")).json.state, "off");
    await s.admin({ action: "enable" });
    await assertFinished(s);

    await s.admin({ action: "hide" });
    tick(s);
    await hide(s, DEV_B);
    await s.admin({ action: "show" });
    await assertPaused(s);

    s = await finishedSite();
    await hide(s, DEV_A);
    await s.admin({ action: "disable" });
    tick(s);
    assert.equal((await hide(s, DEV_A)).json.pub, "off"); // the switch said again while off: doubt
    await s.admin({ action: "enable" });
    await assertPaused(s);
  });

  test("unapprove, then approve again: an approved phone with its switch off pauses the page", async () => {
    const s = await finishedSite();
    await hide(s, DEV_B);
    await assertFinished(s);
    await s.admin({ action: "unapprove", id: DEV_B });
    await assertFinished(s);
    assert.equal((await s.admin({ action: "approve", id: DEV_B })).status, 409); // asked first
    await assertFinished(s);
    assert.equal((await s.admin({ action: "approve", id: DEV_B, force: true })).status, 200);
    await assertPaused(s);
  });

  test("a device that was forgotten and comes back with its switch off pauses the page once approved", async () => {
    const s = await finishedSite();
    await hide(s, DEV_B);
    await s.admin({ action: "unapprove", id: DEV_B });
    assert.equal((await s.admin({ action: "forget", id: DEV_B })).status, 200);
    tick(s);
    await hide(s, DEV_B);
    await assertFinished(s);
    assert.equal((await s.admin({ action: "approve", id: DEV_B })).status, 409); // asked first
    await assertFinished(s);
    assert.equal((await s.admin({ action: "approve", id: DEV_B, force: true })).status, 200);
    await assertPaused(s);
  });

  test("a reset clears it", async () => {
    const s = await finishedSite();
    await hide(s, DEV_A);
    await assertFinished(s);
    assert.equal((await s.admin({ action: "reset" })).status, 409);
    assert.equal((await s.admin({ action: "reset", force: true })).status, 200);
    await assertPaused(s);
    await assertPaused(await restart(s));
  });

  test("a state.json without the flag (as 1.0.6 writes it) pauses the page", async () => {
    const s = await finishedSite();
    await hide(s, DEV_A);
    const file = join(s.dataDir, "track", "state.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(typeof saved.devices.find((d: any) => d.id === DEV_A).offAfterFinish, "number");
    for (const d of saved.devices) delete d.offAfterFinish;
    writeFileSync(file, JSON.stringify(saved));
    await assertPaused(await restart(s));
  });

  test("a flag in a state.json whose log shows no finish is not believed", async () => {
    const s = await finishedSite();
    await hide(s, DEV_A);
    rmSync(join(s.dataDir, "track", "fixes.ndjson"));
    const again = await restart(s);
    assert.equal((await again.ingest(wire(DEV_B, again.now()))).json.pub, "hidden");
    await assertPaused(again);
  });

  for (const operatorHides of [false, true]) {
    const also = operatorHides ? " and the operator's hide on" : "";
    test(`a window moved away from the run${also}: status and reset judge the switch as it stands, with no public request in between`, async () => {
      const s = await finishedSite();
      await hide(s, DEV_A);
      await hide(s, DEV_B);
      if (operatorHides) await s.admin({ action: "hide" });
      assert.equal((await s.admin({ action: "set", liveFrom: s.now() - MIN, liveUntil: s.now() + 60 * MIN, force: true })).status, 200);
      const r = await s.admin({ action: "reset" });
      assert.equal(r.status, 409, r.text);
      assert.match(r.json.error, /the primary phone has "Share live" off/);
      if (operatorHides) await s.admin({ action: "show" });
      assert.deepEqual((await s.admin({ action: "status" })).json.carHiddenBy.sort(), [DEV_A, DEV_B]);
      await assertPaused(s);
    });
  }

  test("a status while the tracker is switched off does not end it", async () => {
    const s = await finishedSite();
    await hide(s, DEV_A);
    await s.admin({ action: "disable" });
    await s.admin({ action: "set", delayS: 3600 }); // the engine shows no finish for now
    await s.admin({ action: "status" });
    await s.admin({ action: "set", delayS: 0 });
    await s.admin({ action: "enable" });
    await assertFinished(s);
  });

  test("a hide sent while the other phone pauses the page is an ordinary hide, also once that one shares again", async () => {
    const s = await finishedSite();
    await hide(s, DEV_B, FINISH - 1);
    await assertPaused(s);
    await hide(s, DEV_A);
    tick(s);
    assert.equal((await s.ingest(wire(DEV_B, s.now()))).json.pub, "hidden");
    assert.deepEqual((await s.admin({ action: "status" })).json.carHiddenBy, [DEV_A]);
    await assertPaused(s);
  });

  test("with it on, a hide the disk refuses pauses the page at once", async () => {
    const s = await finishedSite();
    await hide(s, DEV_A);
    // Started again, so that no handle on the log is open and the folder in its place is met.
    const again = await restart(s);
    await assertFinished(again); // fills the memos
    const log = join(s.dataDir, "track", "fixes.ndjson");
    renameSync(log, `${log}.aside`);
    mkdirSync(log);
    assert.equal((await hide(again, DEV_A)).status, 503);
    await assertPaused(again);
  });

  test("a finish that late data moves past the switch-off pauses the page for good", async () => {
    const stub = createStubEngine(PLAN);
    let finish: number | null = null;
    const engine: TrackEngine = {
      ...stub,
      feed: (now, opts) => ({ ...stub.feed(now, opts), state: finish === null ? "live" : "finished", finish }),
      path: () => ({ epoch: 3, from: 0, pts: [[-98.1, 39.2, 0]] }),
    };
    const s = await site({ at: END, engine });
    await s.ingest(wire(DEV_A, END));
    await s.admin({ action: "approve", id: DEV_A });
    tick(s);
    finish = s.now();
    await s.ingest(wire(DEV_A, s.now()));
    tick(s);
    const off = s.now();
    await hide(s, DEV_A);
    assert.equal((await s.get("/track/feed.json")).json.state, "finished");
    finish = off; // not past it
    tick(s);
    assert.equal((await s.get("/track/feed.json")).json.state, "finished");
    finish = off + 1;
    tick(s);
    await assertPaused(s);
    finish = off - SEC;
    tick(s);
    await assertPaused(s);
  });

  test("an engine that fails pauses the page for good; a preview is not affected by any of it", async () => {
    const stub = createStubEngine(PLAN);
    let broken = false;
    let state: "live" | "finished" = "live";
    const engine: TrackEngine = {
      ...stub,
      pubState: () => (state === "live" ? "live" : "finished"),
      feed(now, opts) {
        if (broken) throw new Error("feed bug");
        return { ...stub.feed(now, opts), state, finish: state === "finished" ? END : null };
      },
      path: () => ({ epoch: 3, from: 0, pts: [[-98.1, 39.2, 0]] }),
    };
    const s = await site({ at: END, engine });
    await s.ingest(wire(DEV_A, END));
    await s.admin({ action: "approve", id: DEV_A });
    state = "finished";
    tick(s);
    await s.ingest(wire(DEV_A, s.now()));
    tick(s);
    await hide(s, DEV_A);
    assert.equal((await s.get("/track/feed.json")).json.state, "finished");
    assert.equal((await s.get("/track/path.json")).json.pts.length, 1);
    tick(s);
    broken = true;
    await assertPaused(s);
    broken = false;
    tick(s);
    await assertPaused(s);
    const pv = (await s.admin({ action: "previewToken" })).json.token;
    assert.equal((await s.get(`/track/feed.json?pv=${pv}`)).json.state, "finished");
  });
});

// ───────────────────────── the page id ─────────────────────────

// The page id makes open pages reload themselves, so it follows the page's files only; what is
// published of the plan is told by the plan's tag, which an open page follows without a reload.
const PAGE_FILES = { "index.html": "<p>page</p>", "track.js": "1" };

/** The feed's page id and plan tag, and plan.json's tag, of a tracker on this plan and these files. */
async function idsWith(plan: TrackPlan, f: Record<string, string> = PAGE_FILES): Promise<{ page: string; tag: string | undefined; planTag: string | undefined }> {
  const s = await site({ at: PLAN.depart - 60 * MIN, plan, files: f });
  const feed = (await s.get("/track/feed.json")).json;
  return { page: feed.page, tag: feed.plan.tag, planTag: (await s.get("/track/plan.json")).json?.tag };
}

test("the page id changes with the page's files, and not with the plan", async () => {
  const { page: id } = await idsWith(PLAN);
  assert.match(id, /^[0-9a-f]{12}$/);
  assert.equal((await idsWith(PLAN)).page, id);
  assert.equal((await idsWith({ ...PLAN, builtAt: "2030-01-01T00:00:00.000Z" })).page, id);
  const moved = PLAN.routes.map((r) => ({ ...r, stops: r.stops.map((st) => ({ ...st, mi: st.mi + 1 })) }));
  assert.equal((await idsWith({ ...PLAN, routes: moved })).page, id);
  assert.equal((await idsWith({ ...PLAN, rev: "another" })).page, id);
  assert.notEqual((await idsWith(PLAN, { ...PAGE_FILES, "track.js": "2" })).page, id);
});

test("the plan's tag changes with what is published (a stop moved, another plan file), and with nothing else of the plan file", async () => {
  const first = await idsWith(PLAN);
  assert.match(first.tag ?? "", /^[0-9a-f]{16}$/);
  assert.equal(first.planTag, first.tag, "the feed names the body plan.json gives");
  assert.equal((await idsWith(PLAN)).tag, first.tag);
  assert.equal((await idsWith({ ...PLAN, builtAt: "2030-01-01T00:00:00.000Z" })).tag, first.tag); // not published
  const moved = PLAN.routes.map((r) => ({ ...r, stops: r.stops.map((st) => ({ ...st, mi: st.mi + 1 })) }));
  assert.notEqual((await idsWith({ ...PLAN, routes: moved })).tag, first.tag);
  assert.notEqual((await idsWith({ ...PLAN, rev: "another" })).tag, first.tag);
  assert.equal((await idsWith(PLAN, { ...PAGE_FILES, "track.js": "2" })).tag, first.tag);
});

// ───────────────────────── shedding ─────────────────────────

describe("shedding", () => {
  const FILES = { "index.html": "<p>the page</p>", "track.js": "1", "track.css": "p{}", "admin.html": "<p>operator</p>", "admin.js": "2" };
  const T = 1_795_700_000_000;

  /** Ask for a path n times in the same second of the server's clock; the statuses. */
  async function burst(s: Site, path: string, n: number): Promise<Reply[]> {
    const out: Reply[] = [];
    while (out.length < n) {
      const some = Math.min(40, n - out.length);
      out.push(...(await Promise.all(Array.from({ length: some }, () => s.get(path)))));
    }
    return out;
  }
  const okCount = (rs: Reply[]): number => rs.filter((r) => r.status === 200).length;

  test("page files are cut off at 600 a second, data and the path at 300, each on its own count; health never, the operator's files at 1000", async () => {
    const s = await site({ at: T, files: FILES });
    assert.equal(okCount(await burst(s, "/track/track.js", 620)), 600);
    // The viewers' rush took nothing from the data, the operator or the health check.
    assert.equal(okCount(await burst(s, "/track/feed.json", 320)), 300);
    assert.equal((await s.get("/track/plan.json")).status, 503);
    // Nor has the rush for the feed taken anything from the path, or will the other way round.
    assert.equal(okCount(await burst(s, "/track/path.json", 320)), 300);
    assert.equal((await s.get("/track/")).status, 503);
    assert.equal((await s.get("/track/health")).status, 200);
    assert.equal(okCount(await burst(s, "/track/admin.html", 500)), 500);
    assert.equal(okCount(await burst(s, "/track/admin.js", 520)), 500);
    const st = (await s.admin({ action: "status" })).json;
    assert.equal(st.sinceBoot.publicShed, 20 + 20 + 1 + 20 + 1 + 20);
    // The next second starts afresh, and files do not slow the polling down: data does.
    // (The feed body is kept for two seconds, so the hint follows that much later.)
    s.at(T + SEC);
    assert.equal((await s.get("/track/")).status, 200);
    assert.equal(okCount(await burst(s, "/track/feed.json", 250)), 250);
    s.at(T + 2 * SEC);
    assert.equal((await s.get("/track/feed.json")).json.pollSec, 30);
    s.at(T + 10 * SEC);
    await burst(s, "/track/track.js", 320);
    s.at(T + 11 * SEC);
    assert.equal((await s.get("/track/feed.json")).json.pollSec, 10);
    // Every open page asks for its path again after a restart: the polls go on as they were.
    s.at(T + 20 * SEC);
    assert.equal(okCount(await burst(s, "/track/path.json", 320)), 300);
    assert.equal((await s.get("/track/feed.json")).status, 200);
    s.at(T + 23 * SEC);
    assert.equal((await s.get("/track/feed.json")).json.pollSec, 10);
  });

  test("data requests do not use up the files' budget", async () => {
    const s = await site({ at: T, files: FILES });
    await burst(s, "/track/feed.json", 650);
    assert.equal((await s.get("/track/")).status, 200);
  });

  test("a turned-away page asks again by itself, without a script and with the site's own headers", async () => {
    const s = await site({ at: T, files: FILES });
    const good = await s.get("/track/");
    await burst(s, "/track/track.js", 600);
    const waits = new Set<number>();
    for (let i = 0; i < 40; i++) {
      const r = await s.get(i % 2 === 0 ? "/track/" : "/track/index.html");
      assert.equal(r.status, 503);
      assert.match(r.headers.get("content-type") ?? "", /^text\/html/);
      assert.equal(r.headers.get("cache-control"), "no-store");
      for (const h of ["content-security-policy", "referrer-policy", "x-content-type-options", "x-robots-tag", "cross-origin-resource-policy", "strict-transport-security", "x-frame-options"]) {
        assert.equal(r.headers.get(h), good.headers.get(h), h);
      }
      assert.ok(!/<script|javascript:|\son\w+=/i.test(r.text) && r.text.length < 1000);
      const wait = Number(/<meta http-equiv="refresh" content="(\d+)">/.exec(r.text)?.[1]);
      assert.ok(wait >= 4 && wait <= 9, String(wait));
      assert.equal(r.headers.get("retry-after"), String(wait));
      waits.add(wait);
    }
    assert.ok(waits.size > 1, "the wait varies");
    // Not a page: a plain answer.
    assert.match((await s.get("/track/track.css")).headers.get("content-type") ?? "", /^text\/plain/);
    // The operator's page may not be framed, not even when it is turned away.
    await burst(s, "/track/admin.html", 1000);
    const op = await s.get("/track/admin.html");
    assert.deepEqual([op.status, op.headers.get("x-frame-options")], [503, "DENY"]);
    assert.match(op.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  });
});

// ───────────────────────── the path memo ─────────────────────────

describe("the path memo", () => {
  const T = 1_795_700_000_000;

  function countingEngine(): { engine: TrackEngine; asked: number[]; preview: { n: number }; broken: { on: boolean } } {
    const stub = createStubEngine(PLAN);
    const asked: number[] = [];
    const preview = { n: 0 };
    const broken = { on: false };
    const engine: TrackEngine = {
      ...stub,
      path(from, _now, opts) {
        if (broken.on) throw new Error("path bug");
        if (opts.preview) preview.n++;
        else asked.push(from);
        return { epoch: 7, from, pts: [[-98.11111, 39.22222 + asked.length / 10, opts.preview ? 1 : 0]] };
      },
    };
    return { engine, asked, preview, broken };
  }

  async function pathSite(): Promise<{ s: Site } & ReturnType<typeof countingEngine>> {
    const e = countingEngine();
    const s = await site({ at: T, engine: e.engine });
    await s.ingest(wire(DEV_A, T));
    await s.admin({ action: "approve", id: DEV_A });
    return { s, ...e };
  }

  const fix = (t: number): unknown[] => [t, 40, -100, 30, 5, 270, 0];

  test("one answer per `from` is reused for two seconds, byte for byte, with the same headers", async () => {
    const { s, asked } = await pathSite();
    const a = await s.get("/track/path.json?from=0");
    const b = await s.get("/track/path.json");
    assert.deepEqual([b.text, asked], [a.text, [0]]);
    for (const h of ["content-type", "cache-control", "access-control-allow-origin"]) assert.equal(b.headers.get(h), a.headers.get(h));
    await s.get("/track/path.json?from=5");
    await s.get("/track/path.json?from=5.9");
    assert.deepEqual(asked, [0, 5]);
    s.at(T + 1999);
    await s.get("/track/path.json");
    assert.deepEqual(asked, [0, 5]);
    s.at(T + 2000);
    await s.get("/track/path.json");
    assert.deepEqual(asked, [0, 5, 0]);
    s.at(T - 1); // a clock set back: not reused
    await s.get("/track/path.json");
    assert.deepEqual(asked, [0, 5, 0, 0]);
  });

  test("it is bounded: the oldest goes first", async () => {
    const { s, asked } = await pathSite();
    for (let i = 0; i < 17; i++) await s.get(`/track/path.json?from=${i}`);
    asked.length = 0;
    await s.get("/track/path.json?from=16");
    assert.deepEqual(asked, []);
    await s.get("/track/path.json?from=0");
    assert.deepEqual(asked, [0]);
  });

  test("a batch with fixes drops it, a plain heartbeat does not", async () => {
    const { s, asked } = await pathSite();
    await s.get("/track/path.json");
    await s.ingest(wire(DEV_A, T + 10));
    await s.get("/track/path.json");
    assert.deepEqual(asked, [0]);
    await s.ingest(wire(DEV_A, T + 20, { pts: [fix(T)] }));
    await s.get("/track/path.json");
    assert.deepEqual(asked, [0, 0]);
  });

  test("hide, share off, reset, disable: the memoised path is never served, and not afterwards either", async () => {
    const BLANK = { epoch: 0, from: 0, pts: [] };
    const { s, asked } = await pathSite();
    const cases: [() => Promise<unknown>, () => Promise<unknown>][] = [
      [() => s.admin({ action: "hide" }), () => s.admin({ action: "show" })],
      [() => s.admin({ action: "disable" }), () => s.admin({ action: "enable" })],
      [() => s.ingest(wire(DEV_A, T + 100, { share: false })), () => s.ingest(wire(DEV_A, T + 200))],
    ];
    for (const [off, on] of cases) {
      const shown = await s.get("/track/path.json");
      assert.equal(shown.json.pts.length, 1);
      await off();
      assert.deepEqual((await s.get("/track/path.json")).json, BLANK);
      await on();
      const n = asked.length;
      await s.get("/track/path.json");
      assert.equal(asked.length, n + 1, "asked again after the pause");
    }
    await s.get("/track/path.json");
    const n = asked.length;
    await s.admin({ action: "reset", force: true });
    await s.get("/track/path.json");
    assert.equal(asked.length, n + 1);
  });

  test("a preview neither reads nor fills it, and a failure is not kept", async () => {
    const { s, asked, preview, broken } = await pathSite();
    const pv = (await s.admin({ action: "previewToken" })).json.token;
    const shown = await s.get(`/track/path.json?pv=${pv}`);
    assert.deepEqual([shown.json.pts[0][2], shown.headers.get("cache-control")], [1, "no-store"]);
    assert.equal((await s.get("/track/path.json")).json.pts[0][2], 0);
    assert.equal((await s.get(`/track/path.json?pv=${pv}`)).json.pts[0][2], 1);
    assert.deepEqual([preview.n, asked.length], [2, 1]);
    s.at(T + 5000);
    broken.on = true;
    assert.equal((await s.get("/track/path.json")).status, 503);
    broken.on = false;
    assert.equal((await s.get("/track/path.json")).status, 200);
  });
});

// ───────────────────────── status.proc ─────────────────────────

test("status.proc: the process and its disk; a disk that cannot be asked leaves the rest", async () => {
  const s = await site({ at: 1_795_700_000_000 });
  const saved = { ...procStats };
  try {
    procStats.rejections = 2;
    procStats.lastRejection = "a promise failed; ".repeat(50);
    const p = (await s.admin({ action: "status" })).json.proc;
    assert.deepEqual(Object.keys(p).sort(), ["diskFreeMb", "diskTotalMb", "heapLimitMb", "heapMb", "lastRejection", "node", "rejections", "rssMb", "uptimeS"]);
    assert.equal(p.node, process.version);
    for (const k of ["rssMb", "heapMb", "heapLimitMb", "diskFreeMb", "diskTotalMb"]) assert.ok(Number.isInteger(p[k]) && p[k] > 0, `${k} ${p[k]}`);
    assert.ok(Number.isInteger(p.uptimeS) && p.uptimeS >= 0);
    assert.ok(p.heapMb < p.heapLimitMb && p.diskFreeMb <= p.diskTotalMb);
    assert.deepEqual([p.rejections, p.lastRejection.length], [2, 200]);
    rmSync(join(s.dataDir, "track"), { recursive: true });
    const r = await s.admin({ action: "status" });
    assert.deepEqual([r.status, r.json.proc.diskFreeMb, r.json.proc.diskTotalMb, r.json.proc.node], [200, null, null, process.version]);
    // Not even a broken counter takes the status down.
    Object.defineProperty(procStats, "rejections", { get: () => { throw new Error("no"); }, configurable: true });
    const bare = await s.admin({ action: "status" });
    assert.deepEqual([bare.status, bare.json.ok, bare.json.proc], [200, true, null]);
  } finally {
    Object.defineProperty(procStats, "rejections", { value: 0, writable: true, configurable: true, enumerable: true });
    Object.assign(procStats, saved);
  }
});
