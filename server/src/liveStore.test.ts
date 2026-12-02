import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs, {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import type { Server as HttpServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createLiveStore,
  DEFAULT_CADENCE,
  DEFAULT_OVERRIDES,
  MAX_PENDING,
  type AcceptResult,
  type LiveStore,
} from "./liveStore.js";
import { displayCode, validateIngest, type IngestMessage } from "./liveSanitize.js";
import { createStubEngine } from "./liveEngineStub.js";
import { SHOW_ALL } from "./testing/showAll.js";
import { tinyPlan } from "./testing/tinyPlan.js";
import { mintPreviewToken, mountTrack, verifyPreviewToken, type EngineDiag, type TrackEngine } from "./liveHttp.js";
import type { LiveOverrides, PlanPlace, StoredBatch, TrackPlan, WirePoint } from "./liveTypes.js";

// Every store here runs on a fake clock in a throwaway directory, so nothing depends on
// today's date or on files another test left behind.
const T0 = 1_795_700_000_000;
const MIN = 60_000;
const DEV_A = "device-A-00000000001";
const DEV_B = "device-B-00000000002";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "track-store-"));
  dirs.push(d);
  return d;
}

function fakeClock(start = T0): { now: () => number; advance: (ms: number) => number } {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

function open(dir: string, clock = fakeClock()): { store: LiveStore; clock: ReturnType<typeof fakeClock> } {
  return { store: createLiveStore({ dir, now: clock.now }), clock };
}

const fix = (t: number, lat = 40.7, lon = -74): WirePoint => [t, lat, lon, 30, 5, 270, 0];

/** A validated message, built through the real validator so the tests feed what the HTTP layer feeds. */
function message(dev: string, body: Record<string, unknown> = {}): IngestMessage {
  const r = validateIngest(
    { v: 1, dev, sentAt: T0, share: true, run: null, driver: null, pts: [], head: null, ...body },
    T0 + 24 * 60 * MIN
  );
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.value;
}

/** Register a device and approve it. */
function approved(store: LiveStore, dev: string, at = T0): void {
  assert.deepEqual(store.accept(message(dev), at), { kind: "unapproved", registered: true });
  assert.deepEqual(store.approve(dev), { ok: true, saved: true });
}

function stored(r: AcceptResult): StoredBatch {
  assert.equal(r.kind, "stored");
  return (r as { kind: "stored"; batch: StoredBatch }).batch;
}

const logOf = (dir: string): string => join(dir, "fixes.ndjson");
const linesOf = (dir: string): string[] =>
  existsSync(logOf(dir)) ? readFileSync(logOf(dir), "utf8").split("\n").filter((l) => l !== "") : [];

function replayAll(dir: string): { store: LiveStore; batches: StoredBatch[]; result: ReturnType<LiveStore["replay"]> } {
  const { store } = open(dir);
  const batches: StoredBatch[] = [];
  const result = store.replay((b) => batches.push(b));
  return { store, batches, result };
}

/**
 * Run `during` on a disk that takes a write and then cannot make it safe: every fsync
 * fails, so an append is reported as failed although its line has reached the file, and a
 * save of state.json fails as well. (The store binds fsyncSync by name, so the built-in's
 * exports are re-synchronised around the swap.) `during` may be asynchronous: the disk is
 * put right when its promise settles.
 */
function withFailingFsync<T>(during: () => T): T {
  const real = fs.fsyncSync;
  const restore = (): void => {
    fs.fsyncSync = real;
    syncBuiltinESMExports();
  };
  fs.fsyncSync = () => {
    throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
  };
  syncBuiltinESMExports();
  let out: T;
  try {
    out = during();
  } catch (e) {
    restore();
    throw e;
  }
  if (out instanceof Promise) return out.finally(restore) as T;
  restore();
  return out;
}

/**
 * Run `during` while the log cannot be opened for writing (a directory sits at its path)
 * and state.json still can be saved. For a store that holds no descriptor for the log:
 * one that has not appended yet, or whose last append failed.
 */
function withUnwritableLog<T>(dir: string, during: () => T): T {
  const log = logOf(dir);
  const aside = `${log}.aside`;
  const had = existsSync(log);
  if (had) renameSync(log, aside);
  mkdirSync(log);
  try {
    return during();
  } finally {
    rmdirSync(log);
    if (had) renameSync(aside, log);
  }
}

describe("device registry", () => {
  test("an unknown device becomes a pending entry and nothing of it is stored", () => {
    const dir = tempDir();
    const { store } = open(dir);
    const r = store.accept(message(DEV_A, { pts: [fix(T0 - 5000)], ev: [{ t: T0 - 9000, type: "start" }] }), T0);
    assert.deepEqual(r, { kind: "unapproved", registered: true });
    const [d] = store.devices();
    assert.deepEqual([d.id, d.approved, d.primary, d.points, d.lastFixT], [DEV_A, false, false, 0, null]);
    assert.deepEqual([d.firstSeen, d.lastSeen], [T0, T0]);
    assert.deepEqual(linesOf(dir), []);
    assert.equal(store.stats().points, 0);
  });

  test("the display code is derived from the id", () => {
    const { store } = open(tempDir());
    store.accept(message("abcdefghijklmnop"), T0);
    assert.equal(store.devices()[0].code, "068BB1");
  });

  test(`pending cap: device ${MAX_PENDING + 1} is not registered`, () => {
    const { store } = open(tempDir());
    for (let i = 0; i < MAX_PENDING; i++) {
      assert.deepEqual(store.accept(message(`pending-device-${String(i).padStart(4, "0")}`), T0 + i), {
        kind: "unapproved",
        registered: true,
      });
    }
    assert.deepEqual(store.accept(message("one-device-too-many"), T0 + 100), {
      kind: "unapproved",
      registered: false,
    });
    assert.equal(store.devices().length, MAX_PENDING);
    assert.ok(!store.devices().some((d) => d.id === "one-device-too-many"));
  });

  test("approved devices do not count against the pending cap", () => {
    const { store } = open(tempDir());
    approved(store, DEV_A);
    for (let i = 0; i < MAX_PENDING; i++) store.accept(message(`pending-device-${String(i).padStart(4, "0")}`), T0);
    assert.equal(store.devices().length, MAX_PENDING + 1);
  });

  test("a full pending list gives a place to a newcomer once an entry has been silent for an hour", () => {
    const { store } = open(tempDir());
    for (let i = 0; i < MAX_PENDING; i++) store.accept(message(`pending-device-${String(i).padStart(4, "0")}`), T0 + i);
    // 59 minutes on, everyone is still "recent": no room.
    assert.equal((store.accept(message("late-device-000001"), T0 + 59 * MIN) as { registered: boolean }).registered, false);
    // A device that keeps talking is never the one that goes.
    store.accept(message("pending-device-0000"), T0 + 60 * MIN);
    const r = store.accept(message("late-device-000002"), T0 + 61 * MIN);
    assert.deepEqual(r, { kind: "unapproved", registered: true });
    const ids = store.devices().map((d) => d.id);
    assert.equal(ids.length, MAX_PENDING);
    assert.ok(ids.includes("pending-device-0000"));
    assert.ok(!ids.includes("pending-device-0001"), "the entry silent the longest gave up its place");
  });

  test("approvals persist across a restart; the first approved device is the primary", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    approved(store, DEV_B, T0 + 1000);
    const view = (s: LiveStore) => s.devices().map((d) => [d.id, d.approved, d.primary]);
    assert.deepEqual(view(store), [[DEV_A, true, true], [DEV_B, true, false]]);

    const again = open(dir).store;
    assert.deepEqual(view(again), [[DEV_A, true, true], [DEV_B, true, false]]);
    assert.deepEqual(again.engineConfig().approved, [DEV_A, DEV_B]);
    assert.equal(again.engineConfig().primary, DEV_A);
  });

  test("primary can be moved; unapproving the primary hands over to the device approved longest", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    approved(store, DEV_B, T0 + 1000);
    assert.deepEqual(store.setPrimary(DEV_B), { ok: true, saved: true });
    assert.equal(store.engineConfig().primary, DEV_B);
    assert.deepEqual(store.unapprove(DEV_B), { ok: true, saved: true });
    assert.equal(store.engineConfig().primary, DEV_A);
    assert.deepEqual(store.engineConfig().approved, [DEV_A]);
    store.unapprove(DEV_A);
    assert.equal(store.engineConfig().primary, null);
    assert.equal(open(dir).store.engineConfig().primary, null);
  });

  test("approve / primary refuse an unknown device, and primary refuses an unapproved one", () => {
    const { store } = open(tempDir());
    store.accept(message(DEV_A), T0);
    assert.deepEqual(store.approve("never-seen-device-01"), { ok: false, error: "unknown device" });
    assert.deepEqual(store.unapprove("never-seen-device-01"), { ok: false, error: "unknown device" });
    assert.deepEqual(store.setPrimary("never-seen-device-01"), { ok: false, error: "unknown device" });
    assert.deepEqual(store.setPrimary(DEV_A), { ok: false, error: "device is not approved" });
  });

  test("an unapproved device has nothing stored, also after it was approved for a while", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    stored(store.accept(message(DEV_A, { pts: [fix(T0 + 1000)] }), T0 + 2000));
    store.unapprove(DEV_A);
    const r = store.accept(message(DEV_A, { pts: [fix(T0 + 6000)] }), T0 + 7000);
    assert.deepEqual(r, { kind: "unapproved", registered: true });
    assert.equal(linesOf(dir).length, 1);
    assert.equal(store.devices()[0].points, 1);
  });

  test("the registry remembers what the phone last said (share, run, driver, health, app)", () => {
    const dir = tempDir();
    const { store } = open(dir);
    const st = { fg: true, q: 4, bg: "always", awake: true, lastFixT: T0 - 1000 };
    store.accept(
      message(DEV_A, { app: "1.3.4", share: false, run: { id: T0 - MIN, active: true }, driver: { name: "Joe", since: T0 - MIN }, st }),
      T0
    );
    const d = open(dir).store.devices()[0];
    assert.deepEqual([d.share, d.app, d.driver, d.run, d.st], [false, "1.3.4", "Joe", { id: T0 - MIN, active: true }, st]);
  });

  test("forget removes one device that is not approved, and refuses an approved one", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    store.accept(message(DEV_B), T0);
    assert.deepEqual(store.forget(DEV_A), { ok: false, error: "device is approved" });
    assert.deepEqual(store.forget("never-seen-device-01"), { ok: false, error: "unknown device" });
    assert.deepEqual(store.devices().map((d) => d.id), [DEV_A, DEV_B], "a refusal removes nothing");

    assert.deepEqual(store.forget(DEV_B), { ok: true, saved: true });
    assert.deepEqual(store.devices().map((d) => [d.id, d.approved, d.primary]), [[DEV_A, true, true]]);
    assert.deepEqual(open(dir).store.devices().map((d) => d.id), [DEV_A], "and the removal was saved");
    assert.deepEqual(store.forget(DEV_B), { ok: false, error: "unknown device" });
    // A phone that is still sharing simply registers again with its next message.
    assert.deepEqual(store.accept(message(DEV_B), T0 + 1000), { kind: "unapproved", registered: true });
    // Once it has been unapproved, the former car can be forgotten too.
    store.unapprove(DEV_A);
    assert.deepEqual(store.forget(DEV_A), { ok: true, saved: true });
  });

  test("forgetPending clears every device that is not approved, which frees the pending places", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    // Anyone with the app key can do this: fill every pending place with an invented id.
    for (let i = 0; i < MAX_PENDING; i++) store.accept(message(`invented-device-${String(i).padStart(4, "0")}`), T0 + i);
    assert.deepEqual(store.accept(message(DEV_B), T0 + 100), { kind: "unapproved", registered: false }, "no room for the spare phone");

    assert.deepEqual(store.forgetPending(), { ok: true, saved: true, removed: MAX_PENDING });
    assert.deepEqual(store.devices().map((d) => [d.id, d.approved, d.primary]), [[DEV_A, true, true]]);
    assert.deepEqual(open(dir).store.devices().map((d) => d.id), [DEV_A], "saved");
    assert.deepEqual(store.accept(message(DEV_B), T0 + 200), { kind: "unapproved", registered: true });

    assert.deepEqual(store.forgetPending(), { ok: true, saved: true, removed: 1 });
    assert.deepEqual(store.forgetPending(), { ok: true, saved: true, removed: 0 });
    assert.deepEqual(store.engineConfig().approved, [DEV_A], "approvals are never touched");
  });
});

describe("the log", () => {
  test("append then replay equals the original, batch for batch", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    approved(store, DEV_B);
    const run = { id: T0 + 1000, active: true };
    const originals = [
      stored(
        store.accept(
          message(DEV_A, {
            run,
            driver: { name: "Joe", since: T0 + 1000 },
            st: { fg: true, q: 0, bg: "always", awake: true, lastFixT: T0 + 9000 },
            ev: [{ t: T0 + 1000, type: "start" }],
            pts: [fix(T0 + 4000), fix(T0 + 9000, 40.71, -74.01)],
            head: fix(T0 + 9000, 40.71, -74.01),
          }),
          T0 + 10_000
        )
      ),
      stored(store.accept(message(DEV_B, { run, pts: [fix(T0 + 5000, 40.9, -74.2)] }), T0 + 11_000)),
      stored(
        store.accept(
          message(DEV_A, {
            run,
            driver: { name: "Tom", since: T0 + 15_000 },
            ev: [{ t: T0 + 15_000, type: "driver", name: "Tom" }],
            pts: [fix(T0 + 14_000, 40.72, -74.02), [T0 + 19_000, 40.73, -74.03, null, null, null, 1]],
            head: [T0 + 19_000, 40.73, -74.03, null, null, null, 1],
          }),
          T0 + 20_000
        )
      ),
    ];
    assert.equal(linesOf(dir).length, 3);

    const { store: again, batches, result } = replayAll(dir);
    assert.deepEqual(batches, originals);
    assert.deepEqual([result.ok, result.batches, result.points, result.badLines], [true, 3, 5, 0]);
    assert.equal(again.stats().points, 5);
    assert.equal(again.stats().bytes, readFileSync(logOf(dir)).length);
    const a = again.devices().find((d) => d.id === DEV_A)!;
    assert.deepEqual([a.points, a.lastFixT, a.driver], [4, T0 + 19_000, "Tom"]);
    assert.equal(typeof again.stats().replayMs, "number");
  });

  test("head is stored with the queue, in time order, and only once", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    // A backlog: the queue carries old fixes, head is the newest one the phone holds.
    const b1 = stored(store.accept(message(DEV_A, { pts: [fix(T0 + 1000), fix(T0 + 2000)], head: fix(T0 + 90_000) }), T0 + 91_000));
    assert.deepEqual(b1.pts.map((p) => p[0]), [T0 + 1000, T0 + 2000, T0 + 90_000]);
    // The backlog drains; in the end the queue reaches the fix that head already delivered.
    const b2 = stored(store.accept(message(DEV_A, { pts: [fix(T0 + 3000), fix(T0 + 90_000)], head: fix(T0 + 90_000) }), T0 + 92_000));
    assert.deepEqual(b2.pts.map((p) => p[0]), [T0 + 3000]);
    assert.equal(store.devices()[0].points, 4);
  });

  test("duplicates are stored once: the same message again writes nothing", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    const m = () => message(DEV_A, { ev: [{ t: T0, type: "start" }], pts: [fix(T0 + 1000), fix(T0 + 2000)], head: fix(T0 + 2000) });
    stored(store.accept(m(), T0 + 3000));
    const second = store.accept(m(), T0 + 4000);
    assert.equal(second.kind, "heard");
    assert.deepEqual((second as { batch: StoredBatch }).batch.pts, []);
    assert.deepEqual((second as { batch: StoredBatch }).batch.ev, []);
    assert.equal(linesOf(dir).length, 1);
    assert.equal(store.stats().points, 2);

    // An overlapping message stores only what is new, whatever order it arrives in.
    const third = stored(
      store.accept(message(DEV_A, { ev: [{ t: T0, type: "start" }, { t: T0 + 500, type: "stop" }], pts: [fix(T0 + 500), fix(T0 + 2000), fix(T0 + 2500)] }), T0 + 5000)
    );
    assert.deepEqual(third.pts.map((p) => p[0]), [T0 + 500, T0 + 2500]);
    assert.deepEqual(third.ev, [{ t: T0 + 500, type: "stop" }]);
    assert.equal(store.stats().points, 4);

    // ...and the same holds after a restart, because replay rebuilds the indexes.
    const { store: again } = replayAll(dir);
    assert.equal(again.accept(m(), T0 + 6000).kind, "heard");
    assert.equal(again.stats().points, 4);
  });

  test("de-duplication is per device: two phones may report the same instant", () => {
    const { store } = open(tempDir());
    approved(store, DEV_A);
    approved(store, DEV_B);
    stored(store.accept(message(DEV_A, { pts: [fix(T0 + 1000)] }), T0 + 2000));
    const b = stored(store.accept(message(DEV_B, { pts: [fix(T0 + 1000)] }), T0 + 2000));
    assert.equal(b.pts.length, 1);
    assert.equal(store.stats().points, 2);
  });

  test("a plain heartbeat is not written; a change of driver, run or share on one is", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    assert.equal(store.accept(message(DEV_A), T0 + 1000).kind, "heard");
    assert.equal(store.accept(message(DEV_A, { st: { fg: true, q: 9, bg: "always", awake: true, lastFixT: null } }), T0 + 2000).kind, "heard");
    assert.deepEqual(linesOf(dir), []);

    const run = { id: T0 + 3000, active: true };
    const b = stored(store.accept(message(DEV_A, { run, driver: { name: "Joe", since: T0 + 3000 } }), T0 + 4000));
    assert.deepEqual([b.pts, b.ev, b.run, b.driver], [[], [], run, { name: "Joe", since: T0 + 3000 }]);
    assert.equal(store.accept(message(DEV_A, { run, driver: { name: "Joe", since: T0 + 3000 } }), T0 + 5000).kind, "heard");
    stored(store.accept(message(DEV_A, { run: { ...run, active: false }, driver: { name: "Joe", since: T0 + 3000 } }), T0 + 6000));
    assert.equal(linesOf(dir).length, 2);
  });

  test("share:false is stored, reaches the engine config and survives a restart; true clears it", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    const off = store.accept(message(DEV_A, { share: false }), T0 + 1000);
    assert.equal(off.kind, "stored");
    assert.equal((off as { shareChanged: boolean }).shareChanged, true);
    assert.deepEqual(store.engineConfig().sharingOff, [DEV_A]);
    assert.deepEqual(open(dir).store.engineConfig().sharingOff, [DEV_A]);

    // Switched back on: a message the phone sent AFTER the hide (see "follow the order the
    // phone sent its messages in" below for one sent before it).
    const on = store.accept(message(DEV_A, { share: true, sentAt: T0 + 1500 }), T0 + 2000);
    assert.deepEqual([on.kind, (on as { shareChanged: boolean }).shareChanged], ["stored", true]);
    assert.deepEqual(store.engineConfig().sharingOff, []);
    assert.equal((store.accept(message(DEV_A, { sentAt: T0 + 2500 }), T0 + 3000) as { shareChanged: boolean }).shareChanged, false);
  });

  test("after a crash between the append and the state save, the log corrects the registry", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    stored(store.accept(message(DEV_A, { pts: [fix(T0 + 1000)] }), T0 + 2000));
    // The hide message reached the log (fsynced), then the process died before state.json was rewritten.
    const hide: StoredBatch = { rx: T0 + 9000, dev: DEV_A, sentAt: T0 + 8900, share: false, run: null, driver: null, ev: [], pts: [] };
    appendFileSync(logOf(dir), JSON.stringify(hide) + "\n");

    const { store: again } = replayAll(dir);
    assert.deepEqual(again.engineConfig().sharingOff, [DEV_A]);
    assert.equal(again.devices()[0].share, false);
    // ...and the correction itself was saved.
    assert.deepEqual(open(dir).store.engineConfig().sharingOff, [DEV_A]);
  });

  test("a truncated last line is skipped, and the next append starts on a fresh line", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    const b1 = stored(store.accept(message(DEV_A, { pts: [fix(T0 + 1000)] }), T0 + 2000));
    const b2 = stored(store.accept(message(DEV_A, { pts: [fix(T0 + 6000)] }), T0 + 7000));
    // kill -9 in the middle of a write: half a line, no newline.
    appendFileSync(logOf(dir), '{"rx":1795700012000,"dev":"device-A-00000000001","sentAt":17957000');

    const first = replayAll(dir);
    assert.deepEqual(first.batches, [b1, b2]);
    assert.deepEqual([first.result.ok, first.result.badLines, first.result.points], [true, 1, 2]);
    assert.equal(first.store.enabled(), true);

    const b3 = stored(first.store.accept(message(DEV_A, { pts: [fix(T0 + 11_000)] }), T0 + 12_000));
    const second = replayAll(dir);
    assert.deepEqual(second.batches, [b1, b2, b3], "the new batch was not glued onto the torn fragment");
    assert.equal(second.result.badLines, 1);
  });

  test("unreadable and foreign lines anywhere in the log are skipped", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    const b1 = stored(store.accept(message(DEV_A, { pts: [fix(T0 + 1000)] }), T0 + 2000));
    appendFileSync(
      logOf(dir),
      ["not json at all", "[1,2,3]", '{"rx":5,"dev":"short","sentAt":1,"share":true,"pts":[],"ev":[]}', "", '{"rx":"x"}'].join("\n") + "\n"
    );
    const b2 = stored(open(dir).store.accept(message(DEV_A, { pts: [fix(T0 + 6000)] }), T0 + 7000));
    const { batches, result } = replayAll(dir);
    assert.deepEqual(batches, [b1, b2]);
    assert.equal(result.badLines, 4); // the empty line is not counted
  });

  test("a stored point that no longer validates is dropped on replay, not passed to the engine", () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    const line = { rx: T0, dev: DEV_A, sentAt: T0, share: true, run: null, driver: null, ev: [{ t: T0, type: "warp" }], pts: [fix(T0), [T0 + 1, 999, 0, 0, 0, 0, 0]] };
    writeFileSync(logOf(dir), JSON.stringify(line) + "\n");
    const { batches } = replayAll(dir);
    assert.deepEqual(batches, [{ ...line, ev: [], pts: [fix(T0)] }]);
  });

  test("a line far longer than any batch is skipped without being held in memory", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    const b1 = stored(store.accept(message(DEV_A, { pts: [fix(T0 + 1000)] }), T0 + 2000));
    appendFileSync(logOf(dir), "x".repeat(1_200_000) + "\n");
    const b2 = stored(open(dir).store.accept(message(DEV_A, { pts: [fix(T0 + 6000)] }), T0 + 7000));
    const { batches, result } = replayAll(dir);
    assert.deepEqual(batches, [b1, b2]);
    assert.equal(result.badLines, 1);
  });

  test("appendBatch: true only once the line is on disk; leaves out what the log already holds", () => {
    const dir = tempDir();
    const { store } = open(dir);
    const batch: StoredBatch = { rx: T0, dev: DEV_A, sentAt: T0, share: true, run: null, driver: null, ev: [], pts: [fix(T0 - 2000), fix(T0 - 1000)] };
    assert.equal(store.appendBatch(batch), true);
    assert.deepEqual(JSON.parse(linesOf(dir)[0]), batch);
    assert.equal(store.appendBatch({ ...batch, rx: T0 + 1, pts: [fix(T0 - 1000), fix(T0)] }), true);
    assert.deepEqual(JSON.parse(linesOf(dir)[1]).pts, [fix(T0)]);
    assert.deepEqual([store.stats().points, store.stats().lastAppend], [3, T0]);
    assert.equal(store.stats().bytes, readFileSync(logOf(dir)).length);
  });
});

// The phone gives up on a request that stalls and sends a newer one, and the abandoned one
// can still arrive afterwards. What tells the two apart is `sentAt`, the phone's clock when
// it built the message, so these tests set it: s(n) is n seconds into the drive, and the
// second argument of accept() is when the server received the message.
describe("share, run and driver follow the order the phone sent its messages in", () => {
  const s = (n: number): number => T0 + n * 1000;
  const from = (sentAt: number, body: Record<string, unknown> = {}): IngestMessage => message(DEV_A, { sentAt, ...body });
  const shareChanged = (r: AcceptResult): boolean => (r as { shareChanged: boolean }).shareChanged;
  const RUN = { id: s(1), active: true };
  const JOE = { name: "Joe", since: s(1) };
  const TOM = { name: "Tom", since: s(40) };

  test("an older message that arrives after the hide cannot switch sharing back on; its fixes and events are still stored", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    stored(store.accept(from(s(10), { run: RUN, driver: JOE, pts: [fix(s(9))] }), s(11)));
    // The crew switches sharing off. The phone says so once.
    const hide = store.accept(from(s(30), { share: false, run: RUN, driver: JOE }), s(31));
    assert.deepEqual([hide.kind, shareChanged(hide)], ["stored", true]);

    // A request the phone gave up on at 0:20 gets through after all.
    const late = store.accept(
      from(s(20), { run: RUN, driver: JOE, ev: [{ t: s(1), type: "start" }], pts: [fix(s(15)), fix(s(19))] }),
      s(33)
    );
    assert.deepEqual([late.kind, shareChanged(late)], ["stored", false]);
    const line = stored(late);
    assert.equal(line.share, false, "the stored line says what the device's state IS, not what the older message said");
    assert.deepEqual(line.pts.map((p) => p[0]), [s(15), s(19)]);
    assert.deepEqual(line.ev, [{ t: s(1), type: "start" }]);
    assert.deepEqual(store.engineConfig().sharingOff, [DEV_A]);
    assert.deepEqual([store.devices()[0].share, store.devices()[0].points], [false, 3]);

    // It is the send time that decides, not how late a message arrives: one sent after
    // the hide (the crew switched sharing on again) does bring the car back.
    const on = store.accept(from(s(35), { run: RUN, driver: JOE }), s(36));
    assert.deepEqual([on.kind, shareChanged(on)], ["stored", true]);
    assert.deepEqual(store.engineConfig().sharingOff, []);
  });

  test("...nor after a restart, whether or not the last state save reached the disk", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    stored(store.accept(from(s(10), { pts: [fix(s(9))] }), s(11)));
    const stateBeforeHide = readFileSync(join(dir, "state.json"), "utf8");
    stored(store.accept(from(s(30), { share: false }), s(31)));
    const stateAfterHide = readFileSync(join(dir, "state.json"), "utf8");
    assert.equal(JSON.parse(stateAfterHide).devices[0].stateSentAt, s(30), "the hide's send time is saved with it");

    // A crash between the append and the state save: state.json is one save behind, so
    // the log has to supply the hide AND the send time that makes older messages older.
    writeFileSync(join(dir, "state.json"), stateBeforeHide);
    const crashed = replayAll(dir).store;
    assert.deepEqual(crashed.engineConfig().sharingOff, [DEV_A]);
    assert.equal(shareChanged(crashed.accept(from(s(20), { pts: [fix(s(19))] }), s(40))), false);
    assert.deepEqual(crashed.engineConfig().sharingOff, [DEV_A]);

    // A clean restart: state.json itself holds both.
    writeFileSync(join(dir, "state.json"), stateAfterHide);
    const clean = open(dir).store;
    assert.equal(shareChanged(clean.accept(from(s(25), { pts: [fix(s(24))] }), s(50))), false);
    assert.deepEqual(clean.engineConfig().sharingOff, [DEV_A]);
    // ...and the lines those older messages left in the log do not undo it at the next start.
    assert.deepEqual(replayAll(dir).store.engineConfig().sharingOff, [DEV_A]);
  });

  test("an older message cannot bring back an earlier run or driver, nor its phone health", () => {
    const { store } = open(tempDir());
    approved(store, DEV_A);
    const st = (q: number) => ({ fg: true, q, bg: "always", awake: true, lastFixT: null });
    stored(store.accept(from(s(10), { run: RUN, driver: JOE, st: st(0) }), s(11)));
    // Tom takes over at 0:40 and the run is stopped at 0:50.
    const stopped = { ...RUN, active: false };
    stored(store.accept(from(s(50), { app: "1.3.5", run: stopped, driver: TOM, st: st(2) }), s(51)));

    // What the phone sent at 0:20 (Joe driving, run active, 7 queued) arrives last.
    const late = stored(store.accept(from(s(20), { app: "1.3.4", run: RUN, driver: JOE, st: st(7), pts: [fix(s(19))] }), s(53)));
    assert.deepEqual([late.run, late.driver], [stopped, TOM]);
    assert.ok(!("st" in late), "the engine takes health from the newest batch, so an older one carries none");
    assert.deepEqual(late.pts.map((p) => p[0]), [s(19)]);
    const d = store.devices()[0];
    assert.deepEqual([d.run, d.driver, d.st?.q, d.app, d.lastSeen], [stopped, "Tom", 2, "1.3.5", s(53)]);

    // Two messages stamped in the same millisecond are not older than each other: both count.
    stored(store.accept(from(s(50), { run: stopped, driver: JOE }), s(54)));
    assert.equal(store.devices()[0].driver, "Joe");
  });

  test("a hide is taken whenever it arrives, even stamped earlier than a message already applied", () => {
    // The stamp is the clock reading of whichever caller got the request out, so the phone
    // can stamp its hide a moment earlier than a message it sent before it. The hide is
    // sent once: ignored here, it would be ignored for good.
    const { store } = open(tempDir());
    approved(store, DEV_A);
    stored(store.accept(from(s(60), { pts: [fix(s(59))] }), s(61)));
    const hide = store.accept(from(s(55), { share: false, driver: TOM }), s(62));
    assert.deepEqual([hide.kind, shareChanged(hide)], ["stored", true]);
    assert.deepEqual(store.engineConfig().sharingOff, [DEV_A]);
    assert.equal(store.devices()[0].driver, null, "nothing else of that older message is taken");

    // An older share:true still cannot undo it...
    assert.equal(shareChanged(store.accept(from(s(58)), s(63))), false);
    assert.deepEqual(store.engineConfig().sharingOff, [DEV_A]);
    // ...while the phone's next message, sent after everything applied so far, does.
    assert.equal(shareChanged(store.accept(from(s(70)), s(71))), true);
    assert.deepEqual(store.engineConfig().sharingOff, []);
  });

  test("a message stamped in the same millisecond as the hide cannot undo it", () => {
    const { store } = open(tempDir());
    approved(store, DEV_A);
    stored(store.accept(from(s(10), { share: false }), s(11)));
    assert.equal(shareChanged(store.accept(from(s(10), { pts: [fix(s(9))] }), s(12))), false);
    assert.deepEqual(store.engineConfig().sharingOff, [DEV_A]);
    assert.equal(shareChanged(store.accept(from(s(10) + 1), s(13))), true, "one millisecond later is later");
  });

  test("a stamp far ahead of the server's clock is not believed: a phone whose clock was wrong is heard again two minutes on", () => {
    const { store } = open(tempDir());
    approved(store, DEV_A);
    // The phone's clock is a day ahead (someone rehearsing the departure, say).
    stored(store.accept(from(s(0) + 24 * 60 * MIN, { driver: JOE }), s(0)));
    // The clock is put right. Without a limit, everything it sends would now be older news
    // until tomorrow. With it, that lasts as long as a fix may be stamped ahead: 120 s.
    assert.equal(store.accept(from(s(60), { driver: TOM }), s(60)).kind, "heard");
    assert.equal(store.devices()[0].driver, "Joe");
    stored(store.accept(from(s(121), { driver: TOM }), s(121)));
    assert.equal(store.devices()[0].driver, "Tom");
  });

  test("the same holds for a device still waiting for approval, and its hide is saved at once", () => {
    const dir = tempDir();
    const { store } = open(dir);
    store.accept(from(s(1)), s(2)); // registers the device
    // Three seconds later: far inside the 30 s that "last seen" may wait for a save.
    store.accept(from(s(4), { share: false }), s(5));
    store.accept(from(s(3)), s(6)); // sent before the hide, arrives after it
    assert.equal(store.devices()[0].share, false);

    // A restart now must forget neither the hide nor when it was sent. Nothing of an
    // unapproved device is in the log, so state.json is all there is to go by.
    const restarted = open(dir).store;
    assert.equal(restarted.devices()[0].share, false);
    restarted.accept(from(s(3.5)), s(7));
    assert.equal(restarted.devices()[0].share, false, "still older news after the restart");
    // Approved later, the device is still not sharing.
    restarted.approve(DEV_A);
    assert.deepEqual(restarted.engineConfig().sharingOff, [DEV_A]);
    assert.deepEqual(restarted.carHiddenBy(), [DEV_A]);
    // Until its crew switches sharing on again.
    restarted.accept(from(s(8)), s(9));
    assert.deepEqual(restarted.engineConfig().sharingOff, []);
  });

  // The crew sends its "switch on" between two hides, and that message stalls or is turned
  // away. The second hide then changes nothing the registry can see (the device is hidden
  // already), the phone takes the 200 it gets as "delivered", and it never says it again.
  test("a hide repeated while the device is already hidden counts like the first: a 'share on' sent between the two stays older news after a restart", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    stored(store.accept(from(s(2), { share: false }), s(3)));
    // Switched on at 0:03 (stalled on its way), and off again at 0:04.
    const again = store.accept(from(s(4), { share: false }), s(5));
    assert.deepEqual([again.kind, shareChanged(again)], ["stored", false], "written, though nothing changed for the engine");
    const saved = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).devices[0];
    assert.deepEqual([saved.share, saved.stateSentAt, saved.stateRx], [false, s(4), s(5)], "saved with the hide, not half a minute later");

    // A restart, and only then does the stalled "switch on" get through.
    const restarted = replayAll(dir).store;
    assert.equal(shareChanged(restarted.accept(from(s(3)), s(8))), false);
    assert.deepEqual(restarted.engineConfig().sharingOff, [DEV_A]);

    // The log alone says as much: here state.json is one save behind (a crash between the
    // append and the save), holding the first hide and its send time only.
    const behind = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    Object.assign(behind.devices[0], { stateSentAt: s(2), stateRx: s(3) });
    writeFileSync(join(dir, "state.json"), JSON.stringify(behind));
    const crashed = replayAll(dir).store;
    assert.equal(shareChanged(crashed.accept(from(s(3.5)), s(9))), false);
    assert.deepEqual(crashed.engineConfig().sharingOff, [DEV_A]);
    // A message sent after the second hide is the crew switching on again.
    assert.equal(shareChanged(crashed.accept(from(s(10)), s(11))), true);
  });

  test("...and so does one from a device still waiting for approval, whose hides live in state.json alone", () => {
    const dir = tempDir();
    const { store } = open(dir);
    store.accept(from(s(1)), s(1)); // registers the device
    store.accept(from(s(2), { share: false }), s(2));
    // The same again two seconds on: far inside the 30 s that "last seen" may wait for a save.
    store.accept(from(s(4), { share: false }), s(4));

    const restarted = open(dir).store;
    restarted.accept(from(s(3)), s(8)); // the "switch on" sent between the two hides
    assert.equal(restarted.devices()[0].share, false);
    restarted.approve(DEV_A);
    assert.deepEqual(restarted.carHiddenBy(), [DEV_A]);
  });

  test("the in-car hide works from any approved phone: the spare's switch as much as the primary's, never an unapproved phone's", () => {
    const { store } = open(tempDir());
    assert.deepEqual(store.carHiddenBy(), [], "no device at all");
    approved(store, DEV_A);
    approved(store, DEV_B, T0 + 1);
    assert.deepEqual(store.carHiddenBy(), []);
    // The crew hides from whichever phone is at hand. Here it is the spare.
    stored(store.accept(message(DEV_B, { sentAt: s(10), share: false }), s(11)));
    assert.deepEqual(store.carHiddenBy(), [DEV_B], "the spare's switch hides the car");
    assert.deepEqual(store.engineConfig().sharingOff, [DEV_B]);
    stored(store.accept(from(s(10), { share: false }), s(12)));
    assert.deepEqual(store.carHiddenBy(), [DEV_A, DEV_B]);
    // Switched back on at the primary alone: the spare still says "hide".
    stored(store.accept(from(s(20)), s(21)));
    assert.deepEqual(store.carHiddenBy(), [DEV_B]);
    // Which phone is the primary has nothing to do with it.
    store.setPrimary(DEV_B);
    assert.deepEqual(store.carHiddenBy(), [DEV_B]);

    // A phone that is not riding along is taken out of it by unapproving it: a phone that
    // is not approved hides nothing, whatever its switch says...
    store.unapprove(DEV_B);
    assert.deepEqual(store.carHiddenBy(), []);
    store.accept(message("pending-device-0001", { sentAt: s(30), share: false }), s(31));
    assert.deepEqual(store.carHiddenBy(), []);
    // ...and approving one whose switch is off hides the car at once.
    store.approve(DEV_B);
    assert.deepEqual(store.carHiddenBy(), [DEV_B]);
    stored(store.accept(message(DEV_B, { sentAt: s(40) }), s(41)));
    assert.deepEqual(store.carHiddenBy(), []);
  });
});

// The Start press is the event the public run begins from, and the phone can send it more
// than once (after "Share live" is switched off and on mid-run) or long after it was made
// (stamped with the run's start, when sharing is first switched on with a run under way).
describe("the Start press, repeated or late", () => {
  const HOUR = 60 * MIN;
  const startOf = (dir: string): number =>
    linesOf(dir).flatMap((l) => (JSON.parse(l) as StoredBatch).ev).filter((e) => e.type === "start").length;

  test("the same press again, after sharing was switched off and on, is stored once", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    const run = { id: T0 + 1000, active: true };
    const press = { t: run.id, type: "start" };
    const first = message(DEV_A, { sentAt: T0 + 1000, run, ev: [press] });
    assert.deepEqual(stored(store.accept(first, T0 + 2000)).ev, [press]);
    assert.equal(first.ackEv, run.id, "what the reply acknowledges comes from the message, not from what was new");

    stored(store.accept(message(DEV_A, { sentAt: T0 + 60_000, share: false, run }), T0 + 61_000));
    // Switched on again: the phone queues the run's Start press once more.
    const again = message(DEV_A, { sentAt: T0 + 120_000, run, ev: [press], pts: [fix(T0 + 119_000)] });
    const b = stored(store.accept(again, T0 + 121_000));
    assert.deepEqual(b.ev, [], "the engine is not handed the press a second time");
    assert.equal(b.pts.length, 1);
    assert.equal(again.ackEv, run.id, "and the phone may drop it from its queue again");
    assert.equal(startOf(dir), 1);

    // After a restart it is still the same press.
    const { store: reopened, batches } = replayAll(dir);
    assert.equal(batches.flatMap((x) => x.ev).length, 1);
    assert.equal(reopened.accept(message(DEV_A, { sentAt: T0 + 180_000, run, ev: [press] }), T0 + 181_000).kind, "heard");
    assert.equal(startOf(dir), 1);
  });

  test("a press sent hours late is stored like any other, also when its message is older news", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    // The run began three hours ago; sharing was only switched on now.
    const run = { id: T0 - 3 * HOUR, active: true };
    const press = { t: run.id, type: "start" };
    const late = message(DEV_A, { sentAt: T0 + 1000, run, ev: [press] });
    assert.deepEqual(stored(store.accept(late, T0 + 2000)).ev, [press]);
    assert.equal(late.ackEv, run.id);
    assert.equal(startOf(dir), 1);

    // A second run's press, in a message that was overtaken by a newer one: still stored.
    const next = { id: T0 + 10_000, active: true };
    stored(store.accept(message(DEV_A, { sentAt: T0 + 30_000, run: next }), T0 + 31_000));
    const overtaken = message(DEV_A, { sentAt: T0 + 20_000, run: next, ev: [{ t: next.id, type: "start" }] });
    assert.deepEqual(stored(store.accept(overtaken, T0 + 32_000)).ev, [{ t: next.id, type: "start" }]);
    assert.equal(startOf(dir), 2);
  });

  test("a device waiting for approval has its press neither stored nor lost: it is stored once approved", () => {
    const dir = tempDir();
    const { store } = open(dir);
    const run = { id: T0 - HOUR, active: true };
    const press = { t: run.id, type: "start" };
    // The registration heartbeat carries the press. Nothing is stored for an unapproved
    // device, and the HTTP layer acknowledges nothing, so the phone keeps the press queued.
    assert.deepEqual(store.accept(message(DEV_A, { sentAt: T0, run, ev: [press] }), T0), { kind: "unapproved", registered: true });
    assert.equal(startOf(dir), 0);
    store.approve(DEV_A);
    assert.deepEqual(stored(store.accept(message(DEV_A, { sentAt: T0 + 30_000, run, ev: [press] }), T0 + 31_000)).ev, [press]);
    assert.equal(startOf(dir), 1);
  });
});

describe("failures are contained", () => {
  test("a failed append returns false, records lastError, and the batch can be retried", () => {
    const dir = tempDir();
    const { store, clock } = open(dir);
    approved(store, DEV_A);
    mkdirSync(logOf(dir)); // the log path cannot be opened for writing
    const m = () => message(DEV_A, { driver: { name: "Joe", since: T0 }, pts: [fix(T0 + 1000)] });
    assert.deepEqual(store.accept(m(), T0 + 2000), { kind: "failed", shareChanged: false });
    assert.equal(store.appendBatch({ rx: T0, dev: DEV_B, sentAt: T0, share: true, run: null, driver: null, ev: [], pts: [fix(T0)] }), false);
    assert.match(store.stats().lastError ?? "", /could not append to the log/);
    assert.equal(store.stats().lastErrorAt, T0);
    assert.equal(store.healthy(), false);
    assert.equal(store.stats().points, 0);
    assert.equal(store.devices()[0].driver, null, "the registry did not move ahead of the log");

    rmdirSync(logOf(dir));
    const b = stored(store.accept(m(), T0 + 3000));
    assert.deepEqual([b.pts.length, b.driver], [1, { name: "Joe", since: T0 }]);
    assert.equal(store.healthy(), true);
    assert.match(store.stats().lastError ?? "", /could not append/, "the last error stays readable for the operator");
    assert.equal(replayAll(dir).batches.length, 1);
    clock.advance(1);
  });

  test("an unrecovered failure stops counting against health after five minutes of silence", () => {
    const dir = tempDir();
    const { store, clock } = open(dir);
    approved(store, DEV_A);
    mkdirSync(logOf(dir));
    store.accept(message(DEV_A, { pts: [fix(T0)] }), T0);
    assert.equal(store.healthy(), false);
    clock.advance(4 * MIN);
    assert.equal(store.healthy(), false);
    clock.advance(2 * MIN);
    assert.equal(store.healthy(), true);
  });

  test("a hide that cannot be written is applied all the same, and still reaches the log with the retry", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    const stateWhileSharing = readFileSync(join(dir, "state.json"), "utf8");
    mkdirSync(logOf(dir)); // the log path cannot be opened for writing
    const hide = (sentAt: number) => message(DEV_A, { sentAt, share: false });

    assert.deepEqual(store.accept(hide(T0 + 1000), T0 + 2000), { kind: "failed", shareChanged: true });
    assert.deepEqual(store.engineConfig().sharingOff, [DEV_A], "the car is hidden before the phone is told to try again");
    assert.equal(store.devices()[0].share, false);
    assert.equal(store.healthy(), false, "it is still a failure: the phone must keep the message");
    // state.json could still be written here, so a restart would not bring the car back either.
    assert.deepEqual(open(dir).store.engineConfig().sharingOff, [DEV_A]);
    // An older share:true that gets in while the log is still failing changes nothing.
    assert.deepEqual(store.accept(message(DEV_A, { sentAt: T0 + 500, pts: [fix(T0 + 400)] }), T0 + 2500), {
      kind: "failed",
      shareChanged: false,
    });
    assert.deepEqual(store.engineConfig().sharingOff, [DEV_A]);

    // The phone got its 503 and sends the hide again. The registry no longer sees a change
    // in it, but the log has never had it, so it is written now...
    rmdirSync(logOf(dir));
    const retry = store.accept(hide(T0 + 12_000), T0 + 13_000);
    assert.equal(retry.kind, "stored");
    assert.equal((retry as { shareChanged: boolean }).shareChanged, false, "the engine was told the first time");
    assert.deepEqual(linesOf(dir).map((l) => JSON.parse(l).share), [false]);
    // ...and from then on the log alone is enough to keep the car hidden: here state.json
    // is put back to what it was while the device was still sharing.
    writeFileSync(join(dir, "state.json"), stateWhileSharing);
    assert.deepEqual(replayAll(dir).store.engineConfig().sharingOff, [DEV_A]);
    // A hide is written every time it is said (see the next test for why).
    assert.equal(store.accept(hide(T0 + 22_000), T0 + 23_000).kind, "stored");
    assert.deepEqual(linesOf(dir).map((l) => JSON.parse(l).share), [false, false]);
  });

  test("a hide repeated while the device is already hidden is written like the first: a 'share on' the disk half-took cannot come back at a restart", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    const newestLine = (): StoredBatch => JSON.parse(linesOf(dir).at(-1) ?? "{}");
    stored(store.accept(message(DEV_A, { sentAt: T0 + 1000, pts: [fix(T0 + 900)] }), T0 + 1100));
    stored(store.accept(message(DEV_A, { sentAt: T0 + 2000, share: false }), T0 + 2100));
    const stateAfterFirstHide = readFileSync(join(dir, "state.json"), "utf8");

    // The crew switches sharing on again and the disk fails at the worst moment: the line
    // reaches the file, the fsync fails. The phone is told 503 and the car stays hidden,
    // but the log now ends with a line that says "sharing".
    const on = withFailingFsync(() => store.accept(message(DEV_A, { sentAt: T0 + 3000 }), T0 + 3100));
    assert.deepEqual(on, { kind: "failed", shareChanged: false });
    assert.deepEqual([newestLine().share, newestLine().rx], [true, T0 + 3100], "the line the store turned away is in the file all the same");
    assert.deepEqual(store.engineConfig().sharingOff, [DEV_A]);

    // They switch it off again. Nothing changes that the registry can see, the phone is
    // answered 200 and will not say it twice: so this hide is written like any other.
    const again = store.accept(message(DEV_A, { sentAt: T0 + 4000, share: false }), T0 + 4100);
    assert.deepEqual([again.kind, (again as { shareChanged: boolean }).shareChanged], ["stored", false]);
    assert.deepEqual([newestLine().share, newestLine().rx], [false, T0 + 4100]);

    // A restart takes each device's state from its newest line: it has to be the hide.
    const restarted = replayAll(dir).store;
    assert.deepEqual(restarted.engineConfig().sharingOff, [DEV_A]);
    assert.equal(restarted.devices()[0].share, false);
    // ...also when state.json is a save behind and knows nothing of the second hide.
    writeFileSync(join(dir, "state.json"), stateAfterFirstHide);
    assert.deepEqual(replayAll(dir).store.engineConfig().sharingOff, [DEV_A]);
  });

  test("...and when that second hide cannot be written either, it is still taken (and the phone told to say it again)", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    stored(store.accept(message(DEV_A, { sentAt: T0 + 2000, share: false }), T0 + 2100));
    withFailingFsync(() => store.accept(message(DEV_A, { sentAt: T0 + 3000 }), T0 + 3100));

    // The log still cannot be written when the crew switches off again (the phone gets 503
    // and keeps its hide), so state.json has to carry it: the time it arrived, which
    // outranks the "sharing" line, and the time it was sent.
    const again = withUnwritableLog(dir, () => store.accept(message(DEV_A, { sentAt: T0 + 4000, share: false }), T0 + 4100));
    assert.deepEqual(again, { kind: "failed", shareChanged: false });
    const saved = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).devices[0];
    assert.deepEqual([saved.share, saved.stateRx, saved.stateSentAt], [false, T0 + 4100, T0 + 4000]);

    const restarted = replayAll(dir).store;
    assert.deepEqual(restarted.engineConfig().sharingOff, [DEV_A], "the half-taken 'sharing' line did not win");
    assert.equal((restarted.accept(message(DEV_A, { sentAt: T0 + 3500 }), T0 + 9000) as { shareChanged: boolean }).shareChanged, false);
    assert.deepEqual(restarted.engineConfig().sharingOff, [DEV_A]);
  });

  test("...and a message sent before that hide stays older news, though the hide itself never reached the log", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    mkdirSync(logOf(dir));
    assert.deepEqual(store.accept(message(DEV_A, { sentAt: T0 + 1000, share: false }), T0 + 2000), { kind: "failed", shareChanged: true });
    rmdirSync(logOf(dir));
    // The disk is back, and the first message through is one the phone sent before the
    // hide and gave up on. It says "sharing": it must not undo the hide. It carries nothing
    // new either, but the registry holds a hide the log has never had, so it is written,
    // with the device's state as it now stands.
    const older = store.accept(message(DEV_A, { sentAt: T0 + 500 }), T0 + 3000);
    assert.deepEqual([older.kind, (older as { shareChanged: boolean }).shareChanged], ["stored", false]);
    assert.deepEqual(store.engineConfig().sharingOff, [DEV_A]);
    assert.deepEqual(linesOf(dir).map((l) => JSON.parse(l).share), [false]);
  });

  test("only a hide jumps the queue: switching sharing back ON waits for the disk like everything else", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    mkdirSync(logOf(dir));
    assert.deepEqual(store.accept(message(DEV_A, { sentAt: T0 + 1000, share: false }), T0 + 2000), { kind: "failed", shareChanged: true });
    // Sent after the hide, so it would switch sharing on again if it could be stored.
    // It cannot: the device stays hidden, which is the safe way round to fail.
    const on = () => message(DEV_A, { sentAt: T0 + 5000, driver: { name: "Joe", since: T0 }, pts: [fix(T0 + 4000)] });
    assert.deepEqual(store.accept(on(), T0 + 6000), { kind: "failed", shareChanged: false });
    assert.deepEqual(store.engineConfig().sharingOff, [DEV_A]);
    assert.equal(store.devices()[0].driver, null);

    rmdirSync(logOf(dir));
    const r = store.accept(on(), T0 + 7000);
    assert.deepEqual([r.kind, (r as { shareChanged: boolean }).shareChanged], ["stored", true]);
    assert.deepEqual(store.engineConfig().sharingOff, []);
    assert.equal(store.devices()[0].driver, "Joe");
  });

  test("a replay that fails outright leaves the store disabled instead of throwing", () => {
    const dir = tempDir();
    mkdirSync(logOf(dir), { recursive: true }); // not a regular file
    const { store } = open(dir);
    const sunk: StoredBatch[] = [];
    const r = store.replay((b) => sunk.push(b));
    assert.equal(r.ok, false);
    assert.equal(store.enabled(), false);
    assert.equal(store.healthy(), false);
    assert.equal(store.stats().bootFailed, true);
    assert.match(store.stats().lastError ?? "", /replay of the log failed/);

    rmdirSync(logOf(dir));
    assert.equal(store.replay().ok, true);
    assert.equal(store.enabled(), true);
  });

  test("an engine that chokes on one stored batch does not stop the replay", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    for (let i = 0; i < 3; i++) stored(store.accept(message(DEV_A, { pts: [fix(T0 + 1000 * i)] }), T0 + 1000 * i + 500));

    const again = open(dir).store;
    const seen: number[] = [];
    const r = again.replay((b) => {
      if (b.pts[0][0] === T0 + 1000) throw new Error("engine bug");
      seen.push(b.pts[0][0]);
    });
    assert.deepEqual([r.ok, r.batches, r.points], [true, 3, 3]);
    assert.deepEqual(seen, [T0, T0 + 2000]);
    assert.equal(again.enabled(), true);
    assert.match(again.stats().lastError ?? "", /engine refused a stored batch: engine bug/);
  });

  test("an engine that fails on batch after batch calls the replay off", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    for (let i = 0; i < 40; i++) stored(store.accept(message(DEV_A, { pts: [fix(T0 + 1000 * i)] }), T0 + 1000 * i + 500));
    const again = open(dir).store;
    const r = again.replay(() => {
      throw new Error("broken engine");
    });
    assert.equal(r.ok, false);
    assert.equal(again.enabled(), false);
  });

  test("a corrupt state.json does not take the store down, and is kept for inspection", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "state.json"), '{"v":1,"devices":[{"id":"dev');
    const { store } = open(dir);
    assert.deepEqual(store.devices(), []);
    assert.deepEqual(store.overrides(), DEFAULT_OVERRIDES);
    assert.match(store.stats().lastError ?? "", /could not read state\.json/);
    assert.ok(existsSync(join(dir, "state.json.bad")));
    approved(store, DEV_A); // and it works from here on
    assert.equal(open(dir).store.devices().length, 1);
  });

  test("a save that was cut off before its rename is finished at the next start", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    const older = readFileSync(join(dir, "state.json"), "utf8");
    approved(store, DEV_B, T0 + 1000);
    // As if the process died between writing the temp file and renaming it: state.json is
    // one save behind, and the whole newer state sits in state.json.tmp.
    writeFileSync(join(dir, "state.json.tmp"), readFileSync(join(dir, "state.json"), "utf8"));
    writeFileSync(join(dir, "state.json"), older);

    const again = open(dir).store;
    assert.deepEqual(again.devices().map((d) => [d.id, d.approved]), [[DEV_A, true], [DEV_B, true]]);
    assert.deepEqual(readdirSync(dir).sort(), ["state.json"]);
    assert.equal(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).devices.length, 2);
    assert.equal(again.stats().lastError, null);
  });

  test("a half-written state.json.tmp is ignored: state.json still holds", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    writeFileSync(join(dir, "state.json.tmp"), '{\n "v": 1,\n "enabled": true,\n "devices": [\n  {\n   "id": "dev');
    const again = open(dir).store;
    assert.deepEqual(again.devices().map((d) => [d.id, d.approved]), [[DEV_A, true]]);
    assert.equal(again.stats().lastError, null);
    assert.equal(again.healthy(), true);
  });

  test("when state.json is unreadable, a complete state.json.tmp is used", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    const good = readFileSync(join(dir, "state.json"), "utf8");
    writeFileSync(join(dir, "state.json.tmp"), good);
    writeFileSync(join(dir, "state.json"), "");
    const again = open(dir).store;
    assert.deepEqual(again.devices().map((d) => [d.id, d.approved]), [[DEV_A, true]]);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).devices.length, 1);
  });

  test("a hand-edited state.json is read defensively", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({
        enabled: "yes",
        devices: [
          { id: DEV_A, approved: true, primary: true, firstSeen: T0 },
          { id: DEV_B, approved: true, primary: true, firstSeen: T0 },
          { id: "bad id" },
          "junk",
        ],
        overrides: { hidden: 1, driver: "Tom2 <b>", note: "  hi‮ there ", delayS: -4, etaMode: "warp", start: "soon", noAutoFinishBefore: "then" },
        cfg: { sampleS: 1, flushS: 20, hbS: 9999 },
        previewEpoch: 3.7,
      })
    );
    const { store } = open(dir);
    assert.deepEqual(store.devices().map((d) => [d.id, d.primary]), [[DEV_A, true], [DEV_B, false]]);
    assert.deepEqual(store.overrides(), { ...DEFAULT_OVERRIDES, driver: "Driver", note: "hi there" });
    assert.deepEqual(store.cfg(), { sampleS: 5, flushS: 20, hbS: 30 });
    assert.equal(store.previewEpoch(), 3);
    assert.equal(store.enabled(), true);
  });
});

// The operator's "disable" turns everything off, and the phone is answered 200 with pub
// "off" for whatever it sends. It reads any 200 as "delivered", and it sends its hide once.
describe("a hide that arrives while the tracker is switched off (hideOnly)", () => {
  test("is taken from a device the registry knows, and nothing else is: no log line, no new device, no other field", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    stored(store.accept(message(DEV_A, { sentAt: T0 + 1000, driver: { name: "Joe", since: T0 }, pts: [fix(T0 + 900)] }), T0 + 2000));
    store.setEnabled(false);
    const before = { lines: linesOf(dir).length, seen: store.devices()[0].lastSeen };

    // A normal message while off: nothing of it is taken.
    const tom = { name: "Tom", since: T0 + 4000 };
    assert.equal(store.hideOnly(message(DEV_A, { sentAt: T0 + 5000, driver: tom, pts: [fix(T0 + 4500)] }), T0 + 6000), false);
    // A hide from a stranger: not registered.
    assert.equal(store.hideOnly(message(DEV_B, { sentAt: T0 + 7000, share: false }), T0 + 8000), false);
    // The hide from the car.
    assert.equal(store.hideOnly(message(DEV_A, { sentAt: T0 + 9000, share: false, driver: tom }), T0 + 10_000), true);
    assert.equal(store.hideOnly(message(DEV_A, { sentAt: T0 + 9500, share: false }), T0 + 10_500), false, "already off: no change to report");

    const devices = store.devices();
    assert.deepEqual(devices.map((d) => d.id), [DEV_A]);
    assert.deepEqual([devices[0].share, devices[0].driver, devices[0].lastSeen, devices[0].points], [false, "Joe", before.seen, 1]);
    assert.equal(linesOf(dir).length, before.lines);
    assert.deepEqual(store.engineConfig().sharingOff, [DEV_A]);
    assert.deepEqual(store.carHiddenBy(), [DEV_A]);

    // Saved at once, with the time it was sent, and not undone by the log (whose newest
    // line still says "sharing"): a restart, the tracker switched on, a message sent
    // before the hide.
    const restarted = replayAll(dir).store;
    assert.deepEqual([restarted.enabled(), restarted.engineConfig().sharingOff], [false, [DEV_A]]);
    restarted.setEnabled(true);
    restarted.accept(message(DEV_A, { sentAt: T0 + 8500 }), T0 + 15_000);
    assert.deepEqual(restarted.engineConfig().sharingOff, [DEV_A]);
    restarted.setEnabled(false); // (that store shares the directory: leave it as it was found)

    // Switched on again: a message sent before the hide cannot undo it. That message is
    // also the first chance to get the hide into the log, and it is taken.
    store.setEnabled(true);
    const older = store.accept(message(DEV_A, { sentAt: T0 + 8000 }), T0 + 20_000);
    assert.deepEqual([older.kind, (older as { shareChanged: boolean }).shareChanged], ["stored", false]);
    assert.equal(JSON.parse(linesOf(dir).at(-1) ?? "{}").share, false);
    assert.deepEqual(store.engineConfig().sharingOff, [DEV_A]);
    // The crew switches sharing on again: a message sent after the hide.
    assert.equal((store.accept(message(DEV_A, { sentAt: T0 + 30_000 }), T0 + 31_000) as { shareChanged: boolean }).shareChanged, true);
    assert.deepEqual(store.engineConfig().sharingOff, []);
  });

  test("a device waiting for approval can be hidden while off, too", () => {
    const dir = tempDir();
    const { store } = open(dir);
    store.accept(message(DEV_A), T0);
    store.setEnabled(false);
    assert.equal(store.hideOnly(message(DEV_A, { sentAt: T0 + 1000, share: false }), T0 + 2000), true);
    const again = open(dir).store;
    assert.equal(again.devices()[0].share, false);
    again.setEnabled(true);
    again.approve(DEV_A);
    assert.deepEqual(again.engineConfig().sharingOff, [DEV_A]);
  });

  test("a hide repeated while off, from a device that is hidden already, is saved at once like the first", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    stored(store.accept(message(DEV_A, { sentAt: T0 + 2000, share: false }), T0 + 2100));
    // A "switch on" the disk half-took: turned away, but its line is the log's newest.
    withFailingFsync(() => store.accept(message(DEV_A, { sentAt: T0 + 3000 }), T0 + 3100));
    store.setEnabled(false);

    // The crew switches off again four seconds in: far inside the 30 s a save may wait.
    assert.equal(store.hideOnly(message(DEV_A, { sentAt: T0 + 4000, share: false }), T0 + 4100), false, "already hidden: no change to report");
    const saved = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).devices[0];
    assert.deepEqual([saved.share, saved.stateRx, saved.stateSentAt], [false, T0 + 4100, T0 + 4000]);

    // A restart: the "sharing" line in the log is older than that hide and does not win,
    // and a "switch on" sent between the two hides is still older news once the tracker is on.
    const restarted = replayAll(dir).store;
    assert.deepEqual([restarted.enabled(), restarted.engineConfig().sharingOff], [false, [DEV_A]]);
    restarted.setEnabled(true);
    restarted.accept(message(DEV_A, { sentAt: T0 + 3500 }), T0 + 9000);
    assert.deepEqual(restarted.engineConfig().sharingOff, [DEV_A]);
  });
});

describe("a switch that goes off after the finish (offAfterFinish)", () => {
  // What the HTTP layer makes of it, with the numbers engine, is in live107.test.ts.
  const FIN = T0 + 10 * MIN;
  const hide = (dev: string, sentAt: number): IngestMessage => message(dev, { sentAt, share: false });
  const heard = (store: LiveStore, dev: string, at: number): AcceptResult => store.accept(message(dev, { sentAt: at }), at);

  function arrived(dir: string): LiveStore {
    const { store } = open(dir);
    approved(store, DEV_A);
    approved(store, DEV_B, T0 + 1000);
    heard(store, DEV_A, FIN + 1000);
    return store;
  }

  test("is remembered, survives a restart, and neither hides the car nor leaves the engine without that phone", () => {
    const dir = tempDir();
    const store = arrived(dir);
    assert.equal(stored(store.accept(hide(DEV_A, FIN + 2000), FIN + 3000, FIN)).share, false);
    for (const s of [store, open(dir).store]) {
      s.replay();
      assert.deepEqual(s.offAfterFinish(), [{ id: DEV_A, at: FIN + 2000 }]);
      assert.deepEqual([s.carHiddenBy(), s.engineConfig().sharingOff], [[], []]);
      assert.equal(s.devices()[0].share, false);
    }
    assert.ok(!linesOf(dir).some((l) => l.includes("offAfterFinish")), "the log's format is untouched");
  });

  test("any doubt is an ordinary hide: no finish shown, sent before it, not heard sharing since it, no approval, a stamp ahead of the receipt that the receipt does not bear out", () => {
    const cases: [string, number, number, number | null | undefined][] = [
      [DEV_A, FIN + 2000, FIN + 2000, null],
      [DEV_A, FIN + 2000, FIN + 2000, undefined],
      [DEV_A, FIN - 1, FIN + 2000, FIN],
      [DEV_B, FIN + 2000, FIN + 2000, FIN],
      [DEV_A, FIN + 2000, FIN - 1, FIN],
    ];
    for (const [dev, sentAt, rx, finish] of cases) {
      const store = arrived(tempDir());
      store.accept(hide(dev, sentAt), rx, finish);
      assert.deepEqual([store.offAfterFinish(), store.carHiddenBy()], [[], [dev]], `${dev} ${sentAt - FIN} ${rx - FIN} ${finish}`);
    }
    // A phone whose clock runs ahead: it said "sharing" after the finish by its own clock only.
    const ahead = arrived(tempDir());
    ahead.accept(message(DEV_B, { sentAt: FIN + 10_000 }), FIN - 20_000);
    ahead.accept(hide(DEV_B, FIN + 60_000), FIN + 30_000, FIN);
    assert.deepEqual([ahead.offAfterFinish(), ahead.carHiddenBy()], [[], [DEV_B]]);

    const store = arrived(tempDir());
    store.unapprove(DEV_A);
    store.accept(hide(DEV_A, FIN + 2000), FIN + 2000, FIN);
    store.approve(DEV_A);
    assert.deepEqual([store.offAfterFinish(), store.carHiddenBy()], [[], [DEV_A]]);
  });

  test("a hide the disk refuses pauses, and so does one said again while the tracker is off", () => {
    const dir = tempDir();
    let store = arrived(dir);
    const failed = withUnwritableLog(dir, () => store.accept(hide(DEV_A, FIN + 2000), FIN + 2000, FIN));
    assert.deepEqual(failed, { kind: "failed", shareChanged: true });
    store.accept(hide(DEV_A, FIN + 4000), FIN + 4000, FIN);
    assert.deepEqual([store.offAfterFinish(), store.carHiddenBy()], [[], [DEV_A]]);

    store = arrived(tempDir());
    store.accept(hide(DEV_A, FIN + 2000), FIN + 2000, FIN);
    assert.equal(store.hideOnly(hide(DEV_A, FIN + 5000), FIN + 5000), true);
    assert.deepEqual([store.offAfterFinish(), store.carHiddenBy()], [[], [DEV_A]]);
  });

  test("switching on, a reset, unapprove, a moved finish and clearOffAfterFinish each end it, on disk as well", () => {
    const ends: [string, (s: LiveStore) => unknown][] = [
      ["on", (s) => heard(s, DEV_A, FIN + 9000)],
      ["reset", (s) => s.reset()],
      ["unapprove", (s) => s.unapprove(DEV_A)],
      ["start", (s) => s.setOverrides({ start: T0 })],
      ["finish", (s) => s.setOverrides({ finish: null })],
      ["unfinish", (s) => s.setOverrides({ noAutoFinishBefore: FIN })],
      ["clear", (s) => s.clearOffAfterFinish()],
    ];
    for (const [what, end] of ends) {
      const dir = tempDir();
      const store = arrived(dir);
      store.accept(hide(DEV_A, FIN + 2000), FIN + 2000, FIN);
      store.setOverrides({ hidden: true, note: "hello", delayS: 5 }); // these leave it alone
      assert.equal(store.offAfterFinish().length, 1, what);
      end(store);
      assert.deepEqual(store.offAfterFinish(), [], what);
      const again = open(dir).store;
      again.replay();
      assert.deepEqual(again.offAfterFinish(), [], `${what}, after a restart`);
    }
  });

  test("after a crash before the save, a later line in the log that says 'sharing' or is a bare hide ends it; one with fixes does not", () => {
    const lines: [Partial<StoredBatch>, number][] = [
      [{ share: true, pts: [fix(FIN + 8000)] }, 0],
      [{ share: false }, 0],
      [{ share: false, pts: [fix(FIN + 1500)] }, 1],
    ];
    for (const [over, kept] of lines) {
      const dir = tempDir();
      arrived(dir).accept(hide(DEV_A, FIN + 2000), FIN + 2000, FIN);
      const line: StoredBatch = { rx: FIN + 9000, dev: DEV_A, sentAt: FIN + 9000, share: false, run: null, driver: null, ev: [], pts: [], ...over };
      appendFileSync(logOf(dir), JSON.stringify(line) + "\n");
      const { store } = open(dir);
      store.replay();
      assert.equal(store.offAfterFinish().length, kept, JSON.stringify(over));
    }
  });

  test("a hand-edited flag is read only where it can be true", () => {
    const dir = tempDir();
    arrived(dir);
    const file = join(dir, "state.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    for (const d of saved.devices) d.offAfterFinish = d.id === DEV_A ? FIN : "yes";
    saved.devices.find((d: { id: string }) => d.id === DEV_B).share = false;
    writeFileSync(file, JSON.stringify(saved)); // A still shares; B's is not a time
    const { store } = open(dir);
    assert.deepEqual([store.offAfterFinish(), store.carHiddenBy()], [[], [DEV_B]]);
  });
});

describe("operator state", () => {
  test("defaults: enabled, not hidden, speed hidden, no delay, plan mode, cadence 5/10/30", () => {
    const { store } = open(tempDir());
    assert.equal(store.enabled(), true);
    assert.deepEqual(store.overrides(), {
      hidden: false,
      liveFrom: null,
      liveUntil: null,
      start: null,
      finish: null,
      noAutoFinishBefore: null,
      driver: null,
      showSpeed: false,
      delayS: 0,
      etaMode: "plan",
      note: null,
    });
    assert.deepEqual(store.cfg(), { sampleS: 5, flushS: 10, hbS: 30 });
    assert.deepEqual(store.cfg(), DEFAULT_CADENCE);
    assert.equal(store.previewEpoch(), 0);
    assert.deepEqual(store.engineConfig(), { approved: [], primary: null, sharingOff: [], overrides: DEFAULT_OVERRIDES });
  });

  describe("the speed switch: where TRACK_SHOW_SPEED puts it at every start, unless the operator has set it", () => {
    const store = (dir: string, showSpeed?: boolean): LiveStore => createLiveStore({ dir, now: fakeClock().now, showSpeed });
    const speedIn = (dir: string, showSpeed?: boolean): boolean => store(dir, showSpeed).overrides().showSpeed;
    const saved = (dir: string): Record<string, unknown> => JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).overrides;

    test("a store created with the setting on starts with the speed shown, and tells the engine", () => {
      const shown = store(tempDir(), true);
      assert.equal(shown.overrides().showSpeed, true);
      assert.equal(shown.engineConfig().overrides.showSpeed, true);
      assert.equal(speedIn(tempDir(), false), false);
      assert.equal(speedIn(tempDir()), false, "without the setting");
    });

    test("a state.json saved for another change holds no choice: the setting decides at the next start", () => {
      const dir = tempDir();
      store(dir, false).setOverrides({ note: "x" });
      assert.equal(saved(dir).speedSet, undefined);
      assert.equal(speedIn(dir, true), true);
      assert.equal(speedIn(dir, false), false);
    });

    test("the operator's choice is marked, and outlives a restart under either setting", () => {
      for (const [chosen, setting] of [[true, false], [false, true], [true, true], [false, false]] as const) {
        const dir = tempDir();
        const s = store(dir, setting);
        assert.deepEqual(s.setOverrides({ showSpeed: chosen }), { ok: true, saved: true });
        assert.deepEqual([s.overrides().showSpeed, s.overrides().speedSet], [chosen, true]);
        assert.equal(saved(dir).speedSet, true);
        for (const later of [true, false, undefined]) assert.equal(speedIn(dir, later), chosen, `chose ${chosen} under ${setting}, started under ${later}`);
        // Another change later does not take the choice away.
        store(dir, !chosen).setOverrides({ note: "y" });
        assert.equal(speedIn(dir, !chosen), chosen);
      }
    });

    test("null hands the switch back to the setting, at once and after a restart", () => {
      const dir = tempDir();
      const s = store(dir, true);
      s.setOverrides({ showSpeed: false });
      assert.deepEqual(s.setOverrides({ showSpeed: null }), { ok: true, saved: true });
      assert.deepEqual([s.overrides().showSpeed, "speedSet" in s.overrides()], [true, false]);
      assert.equal(s.engineConfig().overrides.showSpeed, true);
      assert.equal(saved(dir).speedSet, undefined);
      assert.equal(speedIn(dir, false), false, "it follows the setting from then on");
      assert.equal(speedIn(dir, true), true);
    });

    test("a state.json from before the mark follows the setting, whatever switch it holds", () => {
      for (const switched of [true, false, undefined]) {
        const dir = tempDir();
        writeFileSync(join(dir, "state.json"), JSON.stringify({ v: 1, enabled: true, devices: [], overrides: { hidden: false, showSpeed: switched, delayS: 30 } }));
        assert.equal(speedIn(dir, false), false, String(switched));
        assert.equal(speedIn(dir, true), true, String(switched));
        assert.equal(store(dir).overrides().delayS, 30, "the rest of it is kept");
      }
      // A mark that is not exactly true, or a switch that is not a boolean, is no choice.
      for (const overrides of [{ showSpeed: true, speedSet: "yes" }, { showSpeed: "true", speedSet: true }]) {
        const dir = tempDir();
        writeFileSync(join(dir, "state.json"), JSON.stringify({ v: 1, enabled: true, devices: [], overrides }));
        assert.deepEqual([speedIn(dir, false), "speedSet" in store(dir).overrides()], [false, false], JSON.stringify(overrides));
      }
    });
  });

  test("overrides, cadence, the switch and the preview epoch persist", () => {
    const dir = tempDir();
    const { store } = open(dir);
    assert.deepEqual(store.setOverrides({ hidden: true, delayS: 120, note: "Fuel stop", start: T0 }), { ok: true, saved: true });
    store.setCfg({ flushS: 20 });
    store.rotatePreview();
    store.rotatePreview();
    store.setEnabled(false);

    const again = open(dir).store;
    assert.deepEqual(again.overrides(), { ...DEFAULT_OVERRIDES, hidden: true, delayS: 120, note: "Fuel stop", start: T0 });
    assert.deepEqual(again.cfg(), { sampleS: 5, flushS: 20, hbS: 30 });
    assert.equal(again.previewEpoch(), 2);
    assert.equal(again.enabled(), false);
    again.setEnabled(true);
    assert.equal(open(dir).store.enabled(), true);
  });

  test("an unfinish (noAutoFinishBefore) reaches the engine config and survives a restart", () => {
    const dir = tempDir();
    const { store } = open(dir);
    // What the admin `set unfinish=true` action stores: no forced finish, and the moment it was issued.
    assert.deepEqual(store.setOverrides({ finish: null, noAutoFinishBefore: T0 + 5 * MIN }), { ok: true, saved: true });
    assert.equal(store.engineConfig().overrides.noAutoFinishBefore, T0 + 5 * MIN);
    assert.equal(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).overrides.noAutoFinishBefore, T0 + 5 * MIN);

    // Every deploy is a restart; if the stamp were lost, the replayed log would finish the run again.
    const again = open(dir).store;
    assert.deepEqual(again.overrides(), { ...DEFAULT_OVERRIDES, noAutoFinishBefore: T0 + 5 * MIN });
    assert.equal(again.engineConfig().overrides.noAutoFinishBefore, T0 + 5 * MIN);
  });

  test("overrides() hands out a copy, not the live object", () => {
    const { store } = open(tempDir());
    store.overrides().hidden = true;
    store.engineConfig().overrides.hidden = true;
    assert.equal(store.overrides().hidden, false);
  });

  test("state.json is replaced whole (no temp file is left behind)", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    assert.deepEqual(readdirSync(dir).sort(), ["state.json"]);
    assert.equal(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).devices[0].id, DEV_A);
  });

  test("last-seen times are saved at most every 30 s, and a change of state at once", () => {
    const dir = tempDir();
    const clock = fakeClock();
    const { store } = open(dir, clock);
    approved(store, DEV_A);
    const savedLastSeen = () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).devices[0].lastSeen;
    store.accept(message(DEV_A), clock.advance(10_000));
    assert.equal(savedLastSeen(), T0, "a heartbeat 10 s later is not worth a write");
    store.accept(message(DEV_A), clock.advance(25_000));
    assert.equal(savedLastSeen(), T0 + 35_000);
    store.accept(message(DEV_A, { driver: { name: "Joe", since: T0 } }), clock.advance(1000));
    assert.equal(savedLastSeen(), T0 + 36_000, "a driver change is saved immediately");
  });
});

describe("driver without a start time", () => {
  test("the time the name was first heard stands in, and stays put", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    const named = (name: string) => message(DEV_A, { driver: { name } });
    const b = stored(store.accept(named("Joe"), T0 + 5000));
    assert.deepEqual(b.driver, { name: "Joe", since: T0 + 5000 });
    assert.equal(store.accept(named("Joe"), T0 + 35_000).kind, "heard", "same name: nothing changed");
    assert.deepEqual(stored(store.accept(named("Tom"), T0 + 65_000)).driver, { name: "Tom", since: T0 + 65_000 });
    // A real start time, when the phone sends one, always wins.
    assert.deepEqual(stored(store.accept(message(DEV_A, { driver: { name: "Tom", since: T0 + 60_000 } }), T0 + 70_000)).driver, {
      name: "Tom",
      since: T0 + 60_000,
    });
  });
});

describe("status readout", () => {
  test("max gap is between consecutive fixes in TIME order, within the current run", () => {
    const { store } = open(tempDir());
    approved(store, DEV_A);
    const run = { id: T0, active: true };
    // head first (far ahead), then the backlog: arrival order says nothing about gaps.
    stored(store.accept(message(DEV_A, { run, pts: [fix(T0 + 5000)], head: fix(T0 + 130_000) }), T0 + 131_000));
    stored(store.accept(message(DEV_A, { run, pts: [fix(T0 + 10_000), fix(T0 + 70_000), fix(T0 + 125_000)] }), T0 + 132_000));
    // A fix from before this run began (an old, cached location) is not part of it.
    stored(store.accept(message(DEV_A, { run, pts: [fix(T0 - 10 * MIN)] }), T0 + 133_000));
    const d = store.devices()[0];
    assert.equal(d.points, 6);
    assert.equal(d.maxGapS, 60); // 10 s → 70 s
    assert.equal(d.lastFixT, T0 + 130_000);
  });

  test("max gap is 0 with fewer than two fixes, and keeps describing the last run after Stop", () => {
    const { store } = open(tempDir());
    approved(store, DEV_A);
    assert.equal(store.devices()[0].maxGapS, 0);
    const run = { id: T0, active: true };
    stored(store.accept(message(DEV_A, { run, pts: [fix(T0 + 1000)] }), T0 + 2000));
    assert.equal(store.devices()[0].maxGapS, 0);
    stored(store.accept(message(DEV_A, { run, pts: [fix(T0 + 31_000)] }), T0 + 32_000));
    stored(store.accept(message(DEV_A, { run: null }), T0 + 40_000)); // run ended
    assert.equal(store.devices()[0].maxGapS, 30);
  });

  test("devices are listed primary first, then approved, then pending", () => {
    const { store } = open(tempDir());
    store.accept(message("pending-device-0001"), T0);
    approved(store, DEV_A, T0 + 1);
    approved(store, DEV_B, T0 + 2);
    store.setPrimary(DEV_B);
    assert.deepEqual(store.devices().map((d) => d.id), [DEV_B, DEV_A, "pending-device-0001"]);
  });
});

describe("reset", () => {
  test("archives the log, forgets the points, keeps devices and approvals", () => {
    const dir = tempDir();
    const clock = fakeClock();
    const { store } = open(dir, clock);
    approved(store, DEV_A);
    const m = () => message(DEV_A, { ev: [{ t: T0, type: "start" }], pts: [fix(T0 + 1000), fix(T0 + 2000)] });
    stored(store.accept(m(), T0 + 3000));
    const before = readFileSync(logOf(dir), "utf8");
    store.setOverrides({ hidden: true, start: T0, finish: T0 + MIN, noAutoFinishBefore: T0 + 2 * MIN, note: "rehearsal" });

    clock.advance(5 * MIN);
    const r = store.reset();
    assert.equal(r.ok, true);
    const archived = (r as { archived: string | null }).archived;
    assert.equal(archived, `fixes-${new Date(T0 + 5 * MIN).toISOString().replace(/[:.]/g, "-")}.ndjson`);
    assert.match(archived ?? "", /^fixes-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.ndjson$/);
    assert.equal((r as { points: number }).points, 2);
    assert.equal(readFileSync(join(dir, archived ?? ""), "utf8"), before);
    assert.equal(existsSync(logOf(dir)), false);

    assert.deepEqual([store.stats().points, store.stats().bytes, store.stats().lastAppend], [0, 0, null]);
    const [d] = store.devices();
    assert.deepEqual([d.id, d.approved, d.primary, d.points, d.lastFixT], [DEV_A, true, true, 0, null]);
    // A forced start/finish and an unfinish belonged to the archived run; the other settings stay.
    assert.deepEqual(store.overrides(), { ...DEFAULT_OVERRIDES, hidden: true, note: "rehearsal" });
    assert.deepEqual(open(dir).store.overrides(), { ...DEFAULT_OVERRIDES, hidden: true, note: "rehearsal" });

    // The very same fixes are new again, and a restart sees only the new log.
    assert.equal(stored(store.accept(m(), T0 + 6 * MIN)).pts.length, 2);
    const { batches, store: again } = replayAll(dir);
    assert.equal(batches.length, 1);
    assert.deepEqual(again.devices().map((x) => [x.approved, x.points]), [[true, 2]]);
  });

  test("with nothing stored there is nothing to archive", () => {
    const dir = tempDir();
    const { store } = open(dir);
    approved(store, DEV_A);
    assert.deepEqual(store.reset(), { ok: true, saved: true, archived: null, points: 0 });
    assert.deepEqual(readdirSync(dir).sort(), ["state.json"]);
  });

  test("refuses when the log cannot be set aside, unless forced", () => {
    const dir = tempDir();
    const clock = fakeClock();
    const { store } = open(dir, clock);
    approved(store, DEV_A);
    stored(store.accept(message(DEV_A, { pts: [fix(T0 + 1000)] }), T0 + 2000));
    // Occupy the archive's name with a non-empty directory so the rename must fail.
    const target = join(dir, `fixes-${new Date(T0).toISOString().replace(/[:.]/g, "-")}.ndjson`);
    mkdirSync(target);
    writeFileSync(join(target, "in-the-way"), "x");

    assert.deepEqual(store.reset(), { ok: false, error: "could not archive the log" });
    assert.equal(store.stats().points, 1, "nothing was forgotten");
    assert.equal(linesOf(dir).length, 1);

    const forced = store.reset({ force: true });
    assert.deepEqual(forced, { ok: true, saved: true, archived: null, points: 1 });
    assert.equal(store.stats().points, 0);
    assert.deepEqual(linesOf(dir), []);
  });

  test("a reset is a way out of a failed boot", () => {
    const dir = tempDir();
    mkdirSync(logOf(dir), { recursive: true });
    const { store } = open(dir);
    assert.equal(store.replay().ok, false);
    rmdirSync(logOf(dir));
    assert.equal(store.reset().ok, true);
    assert.equal(store.enabled(), true);
    assert.equal(store.healthy(), true);
  });
});

// The preview links of liveHttp.ts. They live here because they are checked against the
// epoch this store keeps, and because a time-limited token wants a clock the test controls.
describe("preview tokens", () => {
  const KEY = "k".repeat(40);
  const HOUR = 60 * MIN;

  test("a minted token verifies until it expires, and only under its own key and epoch", () => {
    const token = mintPreviewToken(KEY, 3, T0 + 12 * HOUR);
    assert.match(token, /^\d+\.3\.[0-9a-f]{64}$/);
    assert.equal(verifyPreviewToken(token, KEY, 3, T0), true);
    assert.equal(verifyPreviewToken(token, KEY, 3, T0 + 12 * HOUR - 1), true);
    assert.equal(verifyPreviewToken(token, KEY, 3, T0 + 12 * HOUR), false, "expired");
    assert.equal(verifyPreviewToken(token, KEY, 4, T0), false, "the epoch was rotated");
    assert.equal(verifyPreviewToken(token, "j".repeat(40), 3, T0), false, "another key");
  });

  test("the expiry and the epoch are covered by the signature", () => {
    const token = mintPreviewToken(KEY, 0, T0 + HOUR);
    const [expiry, epoch, mac] = token.split(".");
    assert.equal(verifyPreviewToken(`${Number(expiry) + 72 * HOUR}.${epoch}.${mac}`, KEY, 0, T0), false);
    assert.equal(verifyPreviewToken(`${expiry}.1.${mac}`, KEY, 1, T0), false);
    assert.equal(verifyPreviewToken(`${expiry}.${epoch}.${mac.replace(/.$/, (c) => (c === "0" ? "1" : "0"))}`, KEY, 0, T0), false);
  });

  test("anything that is not a token is refused without throwing", () => {
    const good = mintPreviewToken(KEY, 0, T0 + HOUR);
    for (const bad of [undefined, null, 42, "", "a.b.c", "1.0.zz", `${good}.x`, ` ${good}`, [good], { pv: good }, good.toUpperCase()]) {
      assert.equal(verifyPreviewToken(bad, KEY, 0, T0), false, JSON.stringify(bad));
    }
  });

  test("without a real admin key nothing verifies, not even a correctly signed token", () => {
    const short = "short-key";
    assert.equal(verifyPreviewToken(mintPreviewToken(short, 0, T0 + HOUR), short, 0, T0), false);
    assert.equal(verifyPreviewToken(mintPreviewToken("", 0, T0 + HOUR), "", 0, T0), false);
  });

  test("rotating the store's epoch kills every token minted before", () => {
    const { store } = open(tempDir());
    const token = mintPreviewToken(KEY, store.previewEpoch(), T0 + HOUR);
    assert.equal(verifyPreviewToken(token, KEY, store.previewEpoch(), T0), true);
    store.rotatePreview();
    assert.equal(verifyPreviewToken(token, KEY, store.previewEpoch(), T0), false);
    assert.equal(verifyPreviewToken(mintPreviewToken(KEY, store.previewEpoch(), T0 + HOUR), KEY, store.previewEpoch(), T0), true);
  });
});

// The HTTP layer (liveHttp.ts), in this process. The integration suite drives the real
// server as a child process, with the real clock and the built-in engine. The rules below
// need a clock the test moves and an engine the test scripts, so they run mountTrack() on
// a bare express app instead: a throwaway port, the store in a temp directory, no plan
// file. They live in this file for the same reason the preview tokens do.
describe("the HTTP layer with a clock and an engine the test controls", () => {
  const ADMIN_KEY = "unit-test-admin-key-0123456789abcdef";
  /** The plan of the tests that need none in particular: it leaves 25,400 s before T0. */
  const TINY = tinyPlan(T0 - 25_400_000);
  /** The tracker's own hostname in these tests: a name reserved for testing, never a real host. */
  const TEST_HOST = "track.example.test";

  interface Reply {
    status: number;
    json: any;
    headers: Headers;
  }

  interface Site {
    clock: ReturnType<typeof fakeClock>;
    /** Where the site listens: http://127.0.0.1:<port>. */
    base: string;
    /** What mountTrack() returned for the startup banner. */
    banner: string;
    /** The DATA_DIR; the tracker keeps its files in its `track` folder. */
    dataDir: string;
    /** The folder the page's files are served from. */
    publicDir: string;
    get(path: string, headers?: Record<string, string>): Promise<Reply>;
    /** Any method, no body. */
    request(method: string, path: string, headers?: Record<string, string>): Promise<Reply>;
    /** An upload; with `key`, sent as X-API-Key. */
    ingest(body: unknown, key?: string): Promise<Reply>;
    admin(body: Record<string, unknown>, key?: string | null): Promise<Reply>;
  }

  const sites: HttpServer[] = [];
  after(() => {
    for (const s of sites) {
      s.closeAllConnections();
      s.close();
    }
  });

  async function site(
    o: {
      engine?: TrackEngine;
      env?: NodeJS.ProcessEnv;
      /** "settings": none handed in, so the tracker takes its plan from the settings in `env`. */
      plan?: TrackPlan | "settings";
      /** Files of the page, by path below the site folder. */
      files?: Record<string, string>;
      /** Start on the files an earlier site left in its DATA_DIR: a restart of the server. */
      dataDir?: string;
    } = {}
  ): Promise<Site> {
    const clock = fakeClock();
    const dataDir = o.dataDir ?? tempDir();
    const publicDir = tempDir();
    for (const [name, text] of Object.entries(o.files ?? {})) {
      mkdirSync(join(publicDir, name, ".."), { recursive: true });
      writeFileSync(join(publicDir, name), text);
    }
    const app = express();
    // As index.ts has it: one proxy hop is trusted, so X-Forwarded-Host names the host.
    app.set("trust proxy", 1);
    const banner = mountTrack(app, {
      // No key, and NODE_ENV=test: uploads are open, as on a developer's computer.
      // TRACK_HOST is a reserved test name (there is no default host to fall back on). The
      // page settings as the page was before the settings existed (testing/showAll.ts).
      env: o.env ?? { DATA_DIR: dataDir, TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_HOST: TEST_HOST, NODE_ENV: "test", ...SHOW_ALL },
      now: clock.now,
      // A test that names no plan gets the small test plan, and with no engine of its own the
      // stub on it: a tracker that serves no run. One that names a plan gets the real engine.
      engine: o.engine ?? (o.plan ? undefined : createStubEngine(TINY)),
      plan: o.plan === "settings" ? undefined : (o.plan ?? TINY),
      publicDir,
    });
    const server = app.listen(0, "127.0.0.1");
    sites.push(server);
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (path: string, init?: RequestInit): Promise<Reply> => {
      const r = await fetch(base + path, init);
      const text = await r.text();
      let json: any = text;
      try {
        json = JSON.parse(text);
      } catch {
        // not JSON (a page, a script, the bare app's own 404 page): the text itself
      }
      return { status: r.status, json, headers: r.headers };
    };
    const post = (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> =>
      call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return {
      clock,
      base,
      banner,
      dataDir,
      publicDir,
      get: (path, headers) => call(path, { headers }),
      request: (method, path, headers) => call(path, { method, headers }),
      ingest: (body, key) => post("/api/track/ingest", body, key === undefined ? {} : { "x-api-key": key }),
      admin: (body, key = ADMIN_KEY) => post("/api/track/admin", body, key === null ? {} : { "x-track-admin": key }),
    };
  }

  const TRACK_ADMIN = fileURLToPath(new URL("../scripts/track-admin.mjs", import.meta.url));

  /** Run the operator's command line (scripts/track-admin.mjs) against a site; what it printed. */
  async function trackAdmin(s: Site, ...args: string[]): Promise<string> {
    const { stdout } = await promisify(execFile)(process.execPath, [TRACK_ADMIN, ...args, "--base", s.base], {
      env: { ...process.env, TRACK_ADMIN_KEY: ADMIN_KEY },
    });
    return stdout;
  }

  /** A message as the phone sends it (the wire body, not yet validated). */
  const wire = (dev: string, at: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    v: 1,
    dev,
    sentAt: at,
    share: true,
    run: null,
    driver: null,
    pts: [],
    head: null,
    ...over,
  });

  /**
   * The numbers engine, scripted, in the respects these tests are about (each mirrors
   * liveEngine.ts): a run is live once a batch has arrived; "silent for" only moves when
   * the engine is handed the time, by a feed, an upload or diag(now); and an internal
   * error is reported in diag() instead of thrown. `says` sets what diag() adds.
   */
  function scriptedEngine(): { engine: TrackEngine; says(extra: Partial<EngineDiag>): void } {
    const stub = createStubEngine(TINY);
    let heard: number | null = null;
    let lastNow: number | null = null;
    let extra: Partial<EngineDiag> = {};
    const engine: TrackEngine = {
      ...stub,
      onBatch(batch) {
        heard = batch.rx;
      },
      pubState(dev, now) {
        lastNow = now;
        return heard === null ? stub.pubState(dev, now) : "live";
      },
      feed(now, opts) {
        lastNow = now;
        return stub.feed(now, opts);
      },
      diag(now?: number) {
        if (now !== undefined) lastNow = now;
        const silentS = heard !== null && lastNow !== null ? Math.round((lastNow - heard) / 1000) : null;
        return { start: heard, finish: null, foldMs: null, liveSilentS: silentS, ...extra };
      },
    };
    return {
      engine,
      says(e) {
        extra = e;
      },
    };
  }

  test("a live run that falls silent turns /track/health to 503 with nobody polling the feed", async () => {
    const s = await site({ engine: scriptedEngine().engine });
    await s.ingest(wire(DEV_A, T0)); // the first message registers the device
    assert.equal((await s.admin({ action: "approve", id: DEV_A })).status, 200);
    const up = await s.ingest(wire(DEV_A, T0, { pts: [fix(T0 - 1000)] }));
    assert.deepEqual([up.status, up.json.pub, up.json.ack], [200, "live", T0 - 1000]);
    assert.deepEqual((await s.get("/track/health")).json, { ok: true });

    // The phone dies. Nobody has the page open, so from here on the health check is the
    // only caller the engine has: it must be the one to tell it the time.
    s.clock.advance(5 * MIN - 1000);
    assert.equal((await s.get("/track/health")).status, 200);
    s.clock.advance(1000);
    const down = await s.get("/track/health");
    assert.deepEqual([down.status, down.json], [503, { ok: false, problems: ["silent"] }]);
    s.clock.advance(15 * MIN);
    assert.equal((await s.admin({ action: "status" })).json.health.liveSilentS, 20 * 60);

    // The phone comes back: the alarm clears with its next upload.
    const back = await s.ingest(wire(DEV_A, s.clock.now(), { pts: [fix(s.clock.now() - 1000)] }));
    assert.equal(back.status, 200);
    assert.deepEqual((await s.get("/track/health")).json, { ok: true });
  });

  test("an error the engine reports instead of throwing reaches health and the status", async () => {
    const { engine, says } = scriptedEngine();
    const s = await site({ engine });
    assert.equal((await s.get("/track/health")).status, 200);
    assert.equal((await s.admin({ action: "status" })).json.health.engineError, null);

    says({ error: "public view: Cannot read properties of undefined" });
    const down = await s.get("/track/health");
    assert.deepEqual([down.status, down.json], [503, { ok: false, problems: ["engine"] }]);
    const status = (await s.admin({ action: "status" })).json;
    assert.deepEqual([status.health.ok, status.health.engineError], [false, "public view: Cannot read properties of undefined"]);

    // The report carries no time and is not withdrawn, so it counts for as long as it is there...
    s.clock.advance(30 * MIN);
    assert.equal((await s.get("/track/health")).status, 503);
    // ...and for five minutes after the engine stops reporting it.
    says({});
    s.clock.advance(5 * MIN - 1000);
    assert.equal((await s.get("/track/health")).status, 503);
    s.clock.advance(1000);
    assert.deepEqual((await s.get("/track/health")).json, { ok: true });
  });

  test("an engine that counts its errors: the alarm lasts five minutes from the newest one", async () => {
    const { engine, says } = scriptedEngine();
    const s = await site({ engine });
    says({ error: "preview view: boom", errors: 1 });
    assert.equal((await s.get("/track/health")).status, 503);
    s.clock.advance(5 * MIN);
    assert.equal((await s.get("/track/health")).status, 200, "the same one error, five minutes on");
    const status = (await s.admin({ action: "status" })).json;
    assert.deepEqual([status.health.ok, status.health.engineError], [true, "preview view: boom"]); // still there to read
    says({ error: "preview view: boom", errors: 2 });
    assert.equal((await s.get("/track/health")).status, 503, "it happened again");
  });

  test("status passes on how the start was decided and what finished the run", async () => {
    const { engine, says } = scriptedEngine();
    const s = await site({ engine });
    const plain = (await s.admin({ action: "status" })).json;
    assert.deepEqual([plain.startKind, plain.startEstimated, plain.finishBy], [null, false, null]);
    says({ startKind: "estimated", startEstimated: true, finishBy: "near" });
    const status = (await s.admin({ action: "status" })).json;
    assert.deepEqual([status.startKind, status.startEstimated, status.finishBy], ["estimated", true, "near"]);
  });

  test("unfinish reaches the engine as 'no forced finish' plus the moment it was issued; a reset clears it", async () => {
    const { engine } = scriptedEngine();
    const told: LiveOverrides[] = [];
    const s = await site({
      engine: {
        ...engine,
        onConfig(cfg) {
          told.push(cfg.overrides);
          engine.onConfig(cfg);
        },
      },
    });
    // (With no run on the page the guard asks before a finish is set: the yes is given here.)
    assert.equal((await s.admin({ action: "set", finish: T0 - MIN, force: true })).status, 200);
    assert.equal(told.at(-1)?.finish, T0 - MIN);

    s.clock.advance(90_000);
    const r = await s.admin({ action: "set", unfinish: true });
    assert.deepEqual([r.status, r.json.overrides.finish, r.json.overrides.noAutoFinishBefore], [200, null, T0 + 90_000]);
    assert.deepEqual([told.at(-1)?.finish, told.at(-1)?.noAutoFinishBefore], [null, T0 + 90_000]);
    assert.equal((await s.admin({ action: "status" })).json.overrides.noAutoFinishBefore, T0 + 90_000);

    // It belonged to the run it was issued for: archiving that run clears it.
    assert.equal((await s.admin({ action: "reset" })).status, 200);
    assert.equal(told.at(-1)?.noAutoFinishBefore, null);
  });

  test("admin lockout: ten wrong keys lock wrong keys out for a minute, never the right one", async () => {
    const s = await site();
    const wrong = (i: number): Promise<Reply> => s.admin({ action: "status" }, `wrong-key-${i}-0123456789abcdef0123456789`);
    for (let i = 0; i < 10; i++) assert.equal((await wrong(i)).status, 401, `attempt ${i + 1}`);
    const locked = await wrong(10);
    assert.deepEqual([locked.status, locked.json, locked.headers.get("retry-after")], [429, { ok: false, error: "too many attempts" }, "60"]);
    assert.equal((await s.admin({ action: "status" }, null)).status, 429);

    // Anyone can run up ten wrong keys (the endpoint is named in the operator page's
    // script), so the operator must never be among those the lock turns away.
    assert.equal((await s.admin({ action: "status" })).status, 200);
    assert.deepEqual((await s.admin({ action: "hide" })).json.hidden, true);

    // The right key does not end the lock for the others; it ends by itself.
    s.clock.advance(MIN - 1000);
    assert.equal((await wrong(11)).status, 429);
    s.clock.advance(1000);
    assert.equal((await wrong(12)).status, 401);
  });

  test("no key and not development mode (NODE_ENV not set, production, staging): every upload gets 503, a hide too, and nothing is stored or registered", async () => {
    for (const NODE_ENV of [undefined, "production", "staging"]) {
      const dataDir = tempDir();
      const env: NodeJS.ProcessEnv = { DATA_DIR: dataDir, TRACK_ADMIN_KEY: ADMIN_KEY };
      if (NODE_ENV !== undefined) env.NODE_ENV = NODE_ENV;
      const told: string[] = [];
      const engine: TrackEngine = { ...createStubEngine(TINY), onBatch: (batch) => void told.push(batch.dev) };
      const s = await site({ env, dataDir, engine });
      assert.match(s.banner, / · ingest: ⚠ REFUSING uploads \(set API_ACCESS_KEY or TRACK_INGEST_KEY\) · /, String(NODE_ENV));
      // 503 is "keep the batch and try again later": the phone loses nothing, not even its hide.
      for (const [what, body] of [
        ["fixes", wire(DEV_A, T0, { pts: [fix(T0 - 1000)], head: fix(T0 - 500) })],
        ["a hide", wire(DEV_A, T0 + 1000, { share: false })],
        ["a body that is not an upload", { v: 99 }],
      ] as const) {
        s.clock.advance(1000);
        const r = await s.ingest(body);
        assert.deepEqual([r.status, r.json], [503, { ok: false, error: "ingest not configured" }], `${NODE_ENV}: ${what}`);
        assert.equal(r.headers.get("cache-control"), "no-store");
      }
      const st = (await s.admin({ action: "status" })).json;
      assert.deepEqual(
        [st.devices, st.carHiddenBy, st.store.points, st.sinceBoot.ingest, st.sinceBoot.rejected, st.sinceBoot.unauthorized],
        [[], [], 0, 0, 0, 0],
        String(NODE_ENV)
      );
      assert.equal(existsSync(join(dataDir, "track", "fixes.ndjson")), false, String(NODE_ENV));
      assert.deepEqual(told, [], String(NODE_ENV));
    }
  });

  describe("the app's key and the upload key", () => {
    const APP_KEY = "unit-test-app-key";
    const INGEST_KEY = "unit-test-upload-key-0123456789abcdef";
    const keyed = (more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
      DATA_DIR: tempDir(),
      TRACK_ADMIN_KEY: ADMIN_KEY,
      NODE_ENV: "production",
      API_ACCESS_KEY: APP_KEY,
      TRACK_INGEST_KEY: INGEST_KEY,
      ...more,
    });

    test("share one budget of 30 uploads a second, counted after the key check", async () => {
      const s = await site({ env: keyed() });
      for (let i = 0; i < 30; i++) {
        const r = await s.ingest(wire(DEV_A, T0 + i), i % 2 === 0 ? APP_KEY : INGEST_KEY);
        assert.deepEqual([r.status, r.json.pub], [200, "unapproved"], `upload ${i + 1}`);
      }
      const busy = await s.ingest(wire(DEV_A, T0 + 30), APP_KEY);
      assert.deepEqual([busy.status, busy.json, busy.headers.get("retry-after")], [429, { ok: false, error: "busy" }, "1"]);
      assert.equal((await s.admin({ action: "status" })).json.sinceBoot.ingestBusy, 1);
      assert.equal((await s.ingest(wire(DEV_A, T0 + 31), INGEST_KEY)).status, 429);
      assert.equal((await s.admin({ action: "status" })).json.sinceBoot.ingestBusy, 2);
      s.clock.advance(1000);
      assert.equal((await s.ingest(wire(DEV_A, T0 + 32), INGEST_KEY)).status, 200);
    });

    test("a refused key uses none of the budget", async () => {
      const s = await site({ env: keyed() });
      for (let i = 0; i < 30; i++) {
        const r = await s.ingest(wire(DEV_A, T0 + i), `${INGEST_KEY}-${i}`);
        assert.deepEqual([r.status, r.json], [401, { ok: false, error: "unauthorized" }], `wrong key ${i + 1}`);
      }
      for (let i = 0; i < 30; i++) {
        assert.equal((await s.ingest(wire(DEV_A, T0 + 30 + i), i % 2 === 0 ? INGEST_KEY : APP_KEY)).status, 200, `right key ${i + 1}`);
      }
      const { sinceBoot } = (await s.admin({ action: "status" })).json;
      assert.deepEqual([sinceBoot.unauthorized, sinceBoot.ingestBusy, sinceBoot.ingest], [30, 0, 30]);
    });

    test("what the banner, the status and the command line say about uploads, for each way of setting the keys", async () => {
      const rows: [string, NodeJS.ProcessEnv, string, unknown, string][] = [
        ["the app's key", { TRACK_INGEST_KEY: undefined }, "app key required", { gate: "key", appKey: true, ingestKey: false }, "need a key (the app's key)"],
        ["both keys", {}, "app key or upload key required", { gate: "key", appKey: true, ingestKey: true }, "need a key (the app's key or the upload key)"],
        ["the upload key", { API_ACCESS_KEY: undefined }, "upload key required", { gate: "key", appKey: false, ingestKey: true }, "need a key (the upload key)"],
        [
          "the upload key, development mode",
          { API_ACCESS_KEY: undefined, NODE_ENV: "test" },
          "upload key required",
          { gate: "key", appKey: false, ingestKey: true },
          "need a key (the upload key)",
        ],
        [
          "no key, development mode",
          { API_ACCESS_KEY: undefined, TRACK_INGEST_KEY: undefined, NODE_ENV: "development" },
          "open to anyone (development mode: no key set)",
          { gate: "open", appKey: false, ingestKey: false },
          "open to anyone: development mode, no key set",
        ],
        [
          "no key",
          { API_ACCESS_KEY: undefined, TRACK_INGEST_KEY: undefined },
          "⚠ REFUSING uploads (set API_ACCESS_KEY or TRACK_INGEST_KEY)",
          { gate: "closed", appKey: false, ingestKey: false },
          "REFUSED: no key is set on this server",
        ],
      ];
      for (const [name, more, banner, uploads, line] of rows) {
        const env = keyed(more);
        for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
        const s = await site({ env });
        assert.ok(s.banner.includes(` · ingest: ${banner} · `), `${name}: ${s.banner}`);
        assert.deepEqual((await s.admin({ action: "status" })).json.uploads, uploads, name);
        const readout = await trackAdmin(s, "status");
        assert.ok(readout.includes(`\n  uploads       ${line}\n`), `${name}:\n${readout}`);
        for (const text of [s.banner, readout]) {
          for (const k of [APP_KEY, INGEST_KEY, ADMIN_KEY]) assert.ok(!text.includes(k), `${name}: a key in ${text}`);
        }
      }
    });
  });

  test("TRACK_ENABLED=false: uploads get 503, so the phone keeps its queue; nothing else is mounted", async () => {
    const s = await site({ env: { TRACK_ENABLED: "false", DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY } });
    assert.match(s.banner, /^off \(TRACK_ENABLED=false\); uploads get 503/);
    // 503 is "keep the batch and try again later". (The phone keeps a batch on 404 as well
    // since its rule was amended, but the tracker's kill switch does not lean on that.)
    const up = await s.ingest(wire(DEV_A, T0, { pts: [fix(T0 - 1000)] }));
    assert.deepEqual([up.status, up.json], [503, { ok: false, error: "tracker off" }]);
    assert.equal(up.headers.get("cache-control"), "no-store");
    assert.equal(up.headers.get("x-powered-by"), null);
    assert.equal(up.headers.get("x-content-type-options"), "nosniff");
    // Everything else falls through to the app (here: the bare test app's 404).
    assert.equal((await s.admin({ action: "status" })).status, 404);
    for (const path of ["/track/", "/track/feed.json", "/track/health", "/api/track/ingest"]) {
      assert.equal((await s.get(path)).status, 404, path);
    }
  });

  test("a tracker that cannot start holds uploads the same way", async () => {
    const env: NodeJS.ProcessEnv = { DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY };
    Object.defineProperty(env, "TRACK_HOST", {
      enumerable: true,
      get() {
        throw new Error("no host today");
      },
    });
    const s = await site({ env });
    assert.match(s.banner, /not started \(no host today\).*uploads get 503/);
    const up = await s.ingest(wire(DEV_A, T0, { pts: [fix(T0 - 1000)] }));
    assert.deepEqual([up.status, up.json], [503, { ok: false, error: "tracker off" }]);
    assert.equal((await s.get("/track/")).status, 404);
    assert.equal((await s.admin({ action: "status" })).status, 404);
  });

  describe("not configured: a setting of the plan or of the page cannot be used", () => {
    /** The operator's command line against a site, ending as it ends: its exit code and what it said. */
    const cli = (s: Site, ...args: string[]): Promise<{ code: number; out: string; err: string }> =>
      new Promise((done) => {
        const env = { PATH: process.env.PATH, HOME: process.env.HOME, TRACK_ADMIN_KEY: ADMIN_KEY };
        execFile(process.execPath, [TRACK_ADMIN, ...args, "--base", s.base], { env }, (e, out, err) => done({ code: e ? Number(e.code) : 0, out, err }));
      });
    const BAD_DEPART = 'TRACK_DEPART: "2030-05-01 01:30" is not a time with its zone. Write it like 2030-05-01T01:30:00-04:00 (the clock time, then the zone\'s offset from UTC), or end it with Z for UTC.';
    /** A tracker that takes its plan from these settings, two of which cannot be used. */
    const unset = (more: NodeJS.ProcessEnv = {}): Promise<Site> =>
      site({
        plan: "settings",
        files: PAGE_FILES,
        env: { DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_HOST: TEST_HOST, NODE_ENV: "test", TRACK_DEPART: "2030-05-01 01:30", TRACK_SHOW_STOPS: "sometimes", ...more },
      });

    test("the banner names the first problem and how many more", async () => {
      const s = await unset();
      assert.equal(s.banner, `⚠ NOT CONFIGURED: ${BAD_DEPART} (and 1 more); the page says so, and uploads get 503, so the phones keep their queues`);
    });

    test("uploads: 503 before the body is read, never 400, and nothing is stored or registered", async () => {
      const s = await unset();
      for (const body of [wire(DEV_A, T0, { pts: [fix(T0 - 1000)] }), wire(DEV_A, T0, { share: false }), "not json", { v: 99 }]) {
        const up = await s.ingest(body);
        assert.deepEqual([up.status, up.json], [503, { ok: false, error: "tracker not configured" }], JSON.stringify(body));
        assert.deepEqual([up.headers.get("cache-control"), up.headers.get("x-content-type-options"), up.headers.get("x-powered-by")], ["no-store", "nosniff", null]);
      }
      const huge = await fetch(`${s.base}/api/track/ingest`, { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(300_000) });
      assert.equal(huge.status, 503, "not even a body too large is read");
      assert.deepEqual(readdirSync(s.dataDir), [], "nothing stored");
      assert.equal((await s.request("GET", "/api/track/ingest")).status, 405);
    });

    test("the operator: with the key every action answers 503 with every problem; without it, what the gate answers", async () => {
      const s = await unset();
      for (const action of ["status", "plan", "reset", "approve", "export"]) {
        const r = await s.admin({ action, force: true });
        assert.deepEqual([r.status, r.json.ok, r.json.error], [503, false, `not configured: ${BAD_DEPART}`], action);
        assert.deepEqual(r.json.problems, [BAD_DEPART, 'TRACK_SHOW_STOPS: "sometimes" is not one of after-start, always, never.'], action);
      }
      assert.equal((await s.admin({ action: "status" }, "wrong-key-0123456789abcdef0123456789")).status, 401);
      assert.equal((await s.admin({ action: "status" }, null)).status, 401);
      assert.equal((await s.request("GET", "/api/track/admin")).status, 405);
      // With no operator key set the endpoint does not exist, as on any tracker.
      const keyless = await unset({ TRACK_ADMIN_KEY: undefined });
      assert.equal((await keyless.admin({ action: "status" })).status, 404);
    });

    test("the page, its data and its health: 503 and what is wrong, never another plan", async () => {
      const s = await unset();
      for (const [path, headers] of [["/track/feed.json", {}], ["/track/path.json", {}], ["/track/plan.json?pv=x", {}], ["/plan.json", TRACK_HOST]] as const) {
        const r = await s.get(path, headers);
        assert.deepEqual([r.status, r.json], [503, { ok: false, error: "not configured" }], path);
        assert.deepEqual([r.headers.get("access-control-allow-origin"), r.headers.get("retry-after"), r.headers.get("cache-control")], ["*", "60", "no-store"], path);
      }
      for (const [path, headers] of [["/track/health", {}], ["/health", TRACK_HOST]] as const) {
        const r = await s.get(path, headers);
        assert.deepEqual([r.status, r.json], [503, { ok: false, problems: ["plan"] }], path);
      }
      for (const [path, headers] of [["/track/", {}], ["/track/index.html", {}], ["/track/track.js", {}], ["/track/admin.html", {}], ["/", TRACK_HOST], ["/track", {}]] as const) {
        const r = await s.get(path, headers);
        assert.equal(r.status, 503, path);
        assert.match(r.json, /This tracker is not set up yet\. If you run it: its log says what is missing\./, path);
        assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'self'/, path);
        assert.deepEqual([r.headers.get("retry-after"), r.headers.get("cache-control"), r.headers.get("x-robots-tag")], ["60", "no-store", "noindex"], path);
      }
      // Nothing else of the API is the tracker's, on the track host the API is not there.
      assert.deepEqual([(await s.get("/elsewhere")).status, (await s.get("/elsewhere")).headers.get("x-robots-tag")], [404, null]);
      assert.equal((await s.get("/api/track/status", TRACK_HOST)).status, 404);
    });

    test("the command line says why, every problem, and what to do", async () => {
      const s = await unset();
      const r = await cli(s, "status");
      assert.equal(r.code, 1);
      assert.match(r.err, new RegExp(`HTTP 503: not configured: TRACK_DEPART: "2030-05-01 01:30" is not a time with its zone\\.`));
      assert.match(r.err, /\n {2}TRACK_SHOW_STOPS: "sometimes" is not one of after-start, always, never\.\n/);
      assert.match(r.err, /fix the settings it names on the server, then restart it; "node server\/scripts\/track-plan\.mjs" tries them out first/);
    });

    test("a tracker that cannot even work out that it is not configured holds uploads as before", async () => {
      const env: NodeJS.ProcessEnv = { DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_DEPART: "never" };
      Object.defineProperty(env, "TRACK_HOST", {
        enumerable: true,
        get() {
          throw new Error("no host today");
        },
      });
      const s = await site({ plan: "settings", env });
      assert.match(s.banner, /not started \(no host today\).*uploads get 503/);
      assert.deepEqual((await s.ingest(wire(DEV_A, T0))).json, { ok: false, error: "tracker off" });
    });
  });

  describe("the sample plan: the plan that ships, with no departure of the team's own", () => {
    /** A tracker on the plan that ships, with these settings (none: the sample). */
    // The page settings as the page was before the settings existed (testing/showAll.ts).
    const shipped = (more: NodeJS.ProcessEnv = {}): Promise<Site> =>
      site({ plan: "settings", env: { DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY, NODE_ENV: "test", ...SHOW_ALL, ...more } });

    test("plan.json says so, and no answer has a departure: the state is pre, before and long after the sample's own", async () => {
      const s = await shipped();
      assert.match(s.banner, / · plan [^ ]+ \(SAMPLE PLAN: no departure is set\)$/);
      const plan = (await s.get("/track/plan.json")).json;
      assert.deepEqual([plan.sample, plan.depart], [true, null]);
      // At T0, a year after it and a day before it: the page is pre whatever the sample's departure.
      for (const at of [T0, T0 + 365 * 24 * 60 * MIN, T0 - 24 * 60 * MIN]) {
        s.clock.advance(at - s.clock.now());
        const feed = (await s.get("/track/feed.json")).json;
        assert.deepEqual([feed.state, feed.plan.depart], ["pre", null], new Date(at).toISOString());
      }
      // A preview link sees the sample's departure, as it sees everything. The sample's departure is
      // years after T0, so the preview is before it.
      s.clock.advance(T0 - s.clock.now());
      const pv = encodeURIComponent((await s.admin({ action: "previewToken", hours: 1 })).json.token);
      const preview = (await s.get(`/track/feed.json?pv=${pv}`)).json;
      assert.deepEqual([preview.state, typeof preview.plan.depart], ["pre", "number"]);
      assert.ok(preview.plan.depart > T0);
      assert.deepEqual([(await s.get(`/track/plan.json?pv=${pv}`)).json.sample, typeof (await s.get(`/track/plan.json?pv=${pv}`)).json.depart], [true, "number"]);
    });

    test("the status' plan block and the action plan say what runs, and say sample", async () => {
      const s = await shipped();
      const st = (await s.admin({ action: "status" })).json;
      assert.deepEqual(st.planLoaded, true);
      assert.deepEqual({ ...st.plan, depart: typeof st.plan.depart, totalS: typeof st.plan.totalS }, {
        rev: st.plan.file,
        depart: "number",
        route: "central",
        totalS: "number",
        file: st.plan.file,
        sample: true,
        from: "shipped",
        settings: [],
        stops: 5,
        miles: 2817,
      });
      const p = (await s.admin({ action: "plan" })).json;
      assert.deepEqual([p.ok, p.rev, p.file, p.sample, p.settings, p.notes], [true, st.plan.rev, st.plan.file, true, [], []]);
      assert.match(p.words.join("\n"), /^SAMPLE PLAN {2}no departure is set \(TRACK_DEPART\)\. The page says "Sample plan" and shows no run\.$/m);
      // The command line prints the words, and the plan line of status says sample.
      assert.equal(await trackAdmin(s, "plan"), `${p.words.join("\n")}\n`);
      assert.match(await trackAdmin(s, "status"), /\n {16}SAMPLE PLAN: no departure is set \(TRACK_DEPART\); the public page says "Sample plan" and shows no run\n/);
    });

    test("with a departure of the team's own it is no sample; the revision that follows the settings is the operator's alone", async () => {
      const s = await shipped({ TRACK_DEPART: "2026-11-27T02:30:00-05:00", TRACK_STOPS: "466:12, 942:12" });
      const st = (await s.admin({ action: "status" })).json;
      assert.deepEqual([st.plan.sample, st.plan.settings, st.plan.stops, st.plan.depart], [false, ["TRACK_DEPART", "TRACK_STOPS"], 2, Date.UTC(2026, 10, 27, 7, 30)]);
      assert.match(st.plan.rev, new RegExp(`^${st.plan.file.replace(/[.]/g, "\\.")}~[0-9a-f]{12}$`));
      const pv = encodeURIComponent((await s.admin({ action: "previewToken", hours: 1 })).json.token);
      for (const path of ["/track/feed.json", "/track/plan.json", "/track/path.json", "/track/health", `/track/feed.json?pv=${pv}`, `/track/plan.json?pv=${pv}`]) {
        const r = await s.get(path);
        assert.ok(!JSON.stringify(r.json).includes(st.plan.rev), `${path} has the revision of what the settings made`);
      }
      const plan = (await s.get("/track/plan.json")).json;
      assert.deepEqual([plan.rev, plan.sample, plan.depart, plan.routes[0].stops.map((x: { mi: number }) => x.mi)], [st.plan.file, false, st.plan.depart, [466, 942]]);
      assert.equal((await s.get("/track/feed.json")).json.plan.rev, st.plan.file);
    });

    test("a time more than 30 days from the sample's departure: the refusal says to set your own", async () => {
      const s = await shipped();
      const r = await s.admin({ action: "set", liveFrom: T0 + 90 * 24 * 60 * MIN });
      assert.equal(r.status, 400);
      assert.match(r.json.error, /more than 30 days from the planned departure, .* \(this is the sample plan's departure: set TRACK_DEPART to your own\); nothing was changed$/);
    });
  });

  test("under the quiet defaults too, the revision that follows the settings is in no public answer; the status has it, and the settings", async () => {
    const env = { DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY, NODE_ENV: "test", TRACK_DEPART: "2026-11-27T02:30:00-05:00", TRACK_STOPS: "466:12, 942:12" };
    const s = await site({ plan: "settings", env });
    const st = (await s.admin({ action: "status" })).json;
    assert.match(st.plan.rev, /~[0-9a-f]{12}$/);
    assert.deepEqual(st.reveal, { departure: false, stops: "after-start", stopDetail: "name", speed: false });
    const pv = encodeURIComponent((await s.admin({ action: "previewToken", hours: 1 })).json.token);
    for (const path of ["/track/feed.json", "/track/plan.json", "/track/path.json", "/track/health", `/track/feed.json?pv=${pv}`, `/track/plan.json?pv=${pv}`]) {
      assert.ok(!JSON.stringify((await s.get(path)).json).includes(st.plan.rev), path);
    }
    const plan = (await s.get("/track/plan.json")).json;
    assert.deepEqual([plan.rev, plan.depart, plan.routes[0].stops], [st.plan.file, null, []]);
    assert.equal((await s.get(`/track/plan.json?pv=${pv}`)).json.depart, st.plan.depart, "a preview link sees the departure");
  });

  test("set showSpeed=null: the switch follows TRACK_SHOW_SPEED again, now and after a restart; the command line says default", async () => {
    // TRACK_SHOW_SPEED=true here (testing/showAll.ts).
    const s = await site();
    const shown = async (site: Site): Promise<[boolean, boolean, boolean]> => {
      const o = (await site.admin({ action: "status" })).json.overrides;
      return [(await site.get("/track/feed.json")).json.speed.show, o.showSpeed, o.speedSet === true];
    };
    assert.deepEqual(await shown(s), [true, true, false]);
    const off = await s.admin({ action: "set", showSpeed: false });
    assert.deepEqual([off.status, off.json.overrides.showSpeed, off.json.overrides.speedSet], [200, false, true]);
    assert.deepEqual(await shown(s), [false, false, true]);
    // The operator's choice outlives a restart, under the same setting.
    const again = await site({ dataDir: s.dataDir });
    assert.deepEqual(await shown(again), [false, false, true]);
    const back = await again.admin({ action: "set", showSpeed: null });
    assert.deepEqual([back.status, back.json.overrides.showSpeed, "speedSet" in back.json.overrides], [200, true, false]);
    assert.deepEqual(await shown(again), [true, true, false]);
    // Handed back, it follows the setting at the next start, whatever it is then.
    const quiet = await site({ dataDir: s.dataDir, env: { DATA_DIR: s.dataDir, TRACK_ADMIN_KEY: ADMIN_KEY, NODE_ENV: "test" } });
    assert.deepEqual(await shown(quiet), [false, false, false]);
    // The command line: the word default, and the status says who put the switch where it is.
    assert.match(await trackAdmin(quiet, "status"), /\n {2}page {10}speed hidden \(TRACK_SHOW_SPEED\), /);
    await trackAdmin(quiet, "set", "showSpeed=true");
    assert.deepEqual(await shown(quiet), [true, true, true]);
    assert.match(await trackAdmin(quiet, "status"), /\n {2}page {10}speed shown \(the operator's choice\), /);
    await trackAdmin(quiet, "set", "showSpeed=default");
    assert.deepEqual(await shown(quiet), [false, false, false]);
    const refused = await s.admin({ action: "set", showSpeed: "default" });
    assert.deepEqual([refused.status, refused.json.error], [400, "showSpeed must be true or false, or null to follow TRACK_SHOW_SPEED"]);
  });

  test("with no TRACK_HOST the page is served under /track/ only, whatever the hostname; the banner says which host has it at its root", async () => {
    // The tracker's replies all carry X-Robots-Tag; the bare test app's 404 does not.
    const fellThrough = (r: Reply, what: string): void => assert.deepEqual([r.status, r.headers.get("x-robots-tag")], [404, null], what);
    const none = await site({ env: { DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_HOST: "  " }, files: PAGE_FILES });
    assert.match(none.banner, /^on — \/track\/ on every host, and no host at its root \(TRACK_HOST is not set\) · ingest: /);
    assert.equal((await none.admin({ action: "status" })).json.host, "");
    for (const headers of [{}, TRACK_HOST]) {
      const what = JSON.stringify(headers);
      assert.equal((await none.get("/track/", headers)).status, 200, what);
      assert.equal((await none.get("/track/feed.json", headers)).status, 200, what);
      for (const path of ["/", "/feed.json", "/admin.html", "/track.js"]) fellThrough(await none.get(path, headers), `${path} ${what}`);
    }
    // HTTP/1.0 allows a request without a Host header. Its hostname is empty, and the empty
    // host must not match it: the root stays the app's.
    const port = Number(new URL(none.base).port);
    const raw = await new Promise<string>((done, fail) => {
      const socket = connect(port, "127.0.0.1");
      let text = "";
      socket.on("data", (d) => (text += d));
      socket.on("end", () => done(text));
      socket.on("error", fail);
      socket.write("GET / HTTP/1.0\r\n\r\n");
    });
    assert.match(raw, /^HTTP\/1\.[01] 404 /);
    assert.doesNotMatch(raw, /x-robots-tag/i);

    // Named (trimmed, any case), the host has the page at its root, and only that host.
    const named = await site({ env: { DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_HOST: " Track.Example.TEST " }, files: PAGE_FILES });
    assert.match(named.banner, /^on — \/track\/ on every host, and the root of https:\/\/track\.example\.test\/ · ingest: /);
    assert.equal((await named.admin({ action: "status" })).json.host, TEST_HOST);
    assert.equal((await named.get("/", TRACK_HOST)).status, 200);
    assert.equal((await named.get("/feed.json", TRACK_HOST)).status, 200);
    fellThrough(await named.get("/feed.json"), "another hostname");
    fellThrough(await named.get("/feed.json", { "X-Forwarded-Host": "tracker.example.org" }), "another hostname");
  });

  // ───────── the public gates, against an engine that always has a car to show ─────────
  //
  // With the stand-in engine (which never shows a position) every "nothing of the car is
  // public" assertion would hold with no gate at all. The engine below always answers with
  // a position, a route, a trail and a path, whatever it was told about hiding, so what
  // these tests see blank was blanked by the HTTP layer itself.

  type EngineConfig = Parameters<TrackEngine["onConfig"]>[0];

  /** A plan small enough to read: one route with one stop, the two pins, three named places. */
  const PLAN: TrackPlan = {
    v: 1,
    rev: "unit-test-plan",
    builtAt: "2026-11-23T00:00:00.000Z",
    // Where the lines come from, as the plan files say it. Only the credit is published.
    source: {
      geometry: "OpenStreetMap contributors",
      licence: "ODbL-1.0",
      licenceUrl: "https://opendatacommons.org/licenses/odbl/1-0/",
      attribution: "© OpenStreetMap contributors",
      router: "https://router.example.test",
      generated: "2026-11-23T00:00:00.000Z",
    },
    depart: T0 + 60 * MIN,
    planRoute: "central",
    totalS: 36_000,
    start: { name: "Garage", lat: 40.74413, lon: -73.98021 },
    finish: { name: "Hotel", lat: 33.84488, lon: -118.39537 },
    routes: [
      {
        id: "central",
        name: "Central",
        color: "#F2D5A0",
        miles: 2817,
        line: [[-73.98021, 40.74413], [-98.5, 39.5], [-118.39537, 33.84488]],
        mi: [0, 1400, 2817],
        moving: [[0, 0], [2817, 34_000]],
        stops: [{ mi: 472, dwellS: 738, name: "Driver change + fuel", lat: 39.95014, lon: -81.9643 }],
        totalS: 34_738,
      },
    ],
    // The middle one carries a coordinate, which the plan file's places do not have today:
    // if they ever do, the public plan must still publish a name and a mile and no more.
    places: [
      { name: "Garage, Manhattan", mi: 0 },
      { name: "Columbus, OH", mi: 528.04, lat: 39.9612, lon: -82.9988 } as PlanPlace,
      { name: "Hotel, Redondo Beach", mi: 2817 },
    ],
  };

  /** Where the loud engine says the car is and has been. No other number here looks like these. */
  const CAR = { lat: 39.12345, lon: -98.54321, hdg: 271, t: T0 - 1000 };
  const TRAIL: [number, number, 0 | 1][] = [[-98.11111, 39.22222, 0], [-98.33333, 39.44444, 1]];
  const PREVIEW_NOTE = "PREVIEW ONLY";
  /**
   * The optional parts of a feed that only exist while there is a car to describe. Kept
   * as a plain record so that this file does not depend on which of them the feed's type
   * lists today.
   */
  const CAR_EXTRAS: Record<string, unknown> = {
    stopsDone: 1,
    legs: [{ name: "Joe", fromMi: 0, toMi: 611, since: T0 - 60 * MIN }],
    local: { offsetMin: -360, abbr: "CT", daylight: true, nextSun: T0 + 3 * 60 * MIN },
    stateSince: T0 - 5000,
  };
  /** Every trace the loud engine or the plan's places can leave in a reply. */
  const TRACES = /39\.12345|98\.54321|98\.11111|39\.22222|98\.33333|39\.44444|Columbus|Manhattan|Redondo|PREVIEW/;

  function loudEngine(): { engine: TrackEngine; told: EngineConfig[]; batches: StoredBatch[] } {
    const stub = createStubEngine(PLAN);
    const told: EngineConfig[] = [];
    const batches: StoredBatch[] = [];
    const engine: TrackEngine = {
      ...stub,
      onConfig(cfg) {
        told.push(cfg);
        stub.onConfig(cfg);
      },
      onBatch(batch) {
        batches.push(batch);
      },
      feed(now, opts) {
        return {
          ...stub.feed(now, opts),
          state: "live",
          start: T0 - 60 * MIN,
          pos: CAR,
          heard: now,
          route: { id: "central", totalMi: 2817, offRoute: false, dim: [] },
          mi: { done: 611, left: 2206 },
          time: { elapsedS: 3600, toGoS: 100_000, elapsedPct: 3.5, toGoPct: 96.5, eta: T0 + 100_000_000, aheadS: 60, mode: "plan" },
          driver: { name: "Joe", since: T0 - 60 * MIN },
          next: { name: "Driver change + fuel", mi: 956, inMi: 345 },
          near: "83 mi past Columbus, OH",
          path: { epoch: 7, n: TRAIL.length, tail: TRAIL },
          // What tells a preview body from a public one in the tests below.
          note: opts.preview ? PREVIEW_NOTE : null,
          // The feed's optional extras say where the car is, too (its time zone, how far it has come).
          ...CAR_EXTRAS,
        };
      },
      path() {
        return { epoch: 7, from: 0, pts: TRAIL };
      },
    };
    return { engine, told, batches };
  }

  interface Views {
    feed: Reply;
    path: Reply;
    plan: Reply;
  }

  /** The three things the page reads, as the public gets them (or with a query added). */
  async function views(s: Site, query = ""): Promise<Views> {
    return {
      feed: await s.get(`/track/feed.json${query}`),
      path: await s.get(`/track/path.json${query}`),
      plan: await s.get(`/track/plan.json${query}`),
    };
  }

  /** The car is on the page: position, trail, route line, pins and place names are all there. */
  function assertCarShown(v: Views): void {
    assert.deepEqual([v.feed.status, v.path.status, v.plan.status], [200, 200, 200]);
    assert.equal(v.feed.json.state, "live");
    assert.deepEqual(v.feed.json.pos, CAR);
    assert.deepEqual(v.feed.json.path.tail, TRAIL);
    assert.deepEqual([v.feed.json.local, v.feed.json.legs], [CAR_EXTRAS.local, CAR_EXTRAS.legs]);
    assert.deepEqual(v.path.json.pts, TRAIL);
    assert.deepEqual([v.plan.json.hidden, v.plan.json.routes.length, v.plan.json.places.length], [false, 1, 3]);
    assert.deepEqual([v.plan.json.start, v.plan.json.finish], [PLAN.start, PLAN.finish]);
  }

  /** Nothing of the car anywhere: no position, no trail, no route line, no pin, no place name. */
  function assertNothingOfTheCar(v: Views, state: "paused" | "off"): void {
    assert.deepEqual([v.feed.status, v.path.status, v.plan.status], [200, 200, 200]);
    const f = v.feed.json;
    assert.equal(f.state, state);
    assert.deepEqual([f.start, f.finish, f.pos, f.heard, f.route, f.mi, f.time, f.driver, f.next, f.near], Array(10).fill(null));
    assert.deepEqual(f.path, { epoch: 0, n: 0, tail: [] });
    // None of the optional extras either: absent, null, zero or an empty list, never the engine's.
    for (const extra of Object.keys(CAR_EXTRAS)) {
      const value: unknown = f[extra];
      assert.ok(value === undefined || value === null || value === 0 || (Array.isArray(value) && value.length === 0), `${extra}: ${JSON.stringify(value)}`);
    }
    assert.deepEqual(v.path.json, { epoch: 0, from: 0, pts: [] });
    const p = v.plan.json;
    assert.deepEqual([p.hidden, p.start, p.finish, p.routes, p.places], [true, null, null, [], []]);
    assert.equal(v.plan.headers.get("cache-control"), "no-store");
    for (const reply of [v.feed, v.path, v.plan]) {
      const text = JSON.stringify(reply.json);
      assert.ok(!TRACES.test(text), text);
      assert.ok(!/"lat"|"lon"|"line"/.test(text), text);
    }
  }

  /** Register a device with its first message and approve it. */
  async function approvedDevice(s: Site, dev: string): Promise<void> {
    assert.equal((await s.ingest(wire(dev, T0))).json.pub, "unapproved");
    assert.equal((await s.admin({ action: "approve", id: dev })).status, 200);
  }

  const TRACK_HOST = { "X-Forwarded-Host": TEST_HOST };

  test("hidden by the operator, hidden from the car, switched off: feed, path and plan carry nothing of the car, whatever the engine holds", async () => {
    const loud = loudEngine();
    const s = await site({ engine: loud.engine, plan: PLAN });
    await approvedDevice(s, DEV_A); // the primary
    await approvedDevice(s, DEV_B); // the spare
    // Open: everything is there. Without this the rest would prove nothing.
    assertCarShown(await views(s));

    // Each check below is made at the very instant of the change (the clock does not
    // move), so it also shows that the change does not wait for the cached feed to expire.

    // 1. The operator's hide.
    assert.equal((await s.admin({ action: "hide" })).json.hidden, true);
    assertNothingOfTheCar(await views(s), "paused");
    await s.admin({ action: "show" });
    assertCarShown(await views(s));

    // 2. The in-car hide: the primary phone's Share switch goes off.
    const hide = await s.ingest(wire(DEV_A, T0 + 1000, { share: false }));
    assert.deepEqual([hide.status, hide.json.pub], [200, "hidden"]);
    assertNothingOfTheCar(await views(s), "paused");
    assert.deepEqual(loud.told.at(-1)?.sharingOff, [DEV_A]);
    // On the tracker's own hostname the same three files say the same.
    const onHost = {
      feed: await s.get("/feed.json", TRACK_HOST),
      path: await s.get("/path.json", TRACK_HOST),
      plan: await s.get("/plan.json", TRACK_HOST),
    };
    assertNothingOfTheCar(onHost, "paused");
    // ...and back on (a message sent after the hide).
    assert.equal((await s.ingest(wire(DEV_A, T0 + 2000))).json.pub, "armed");
    assertCarShown(await views(s));

    // 3. The in-car hide from the other phone. The app shows the same switch and makes the
    // same promise on both, so the spare's switch is the car's as much as the primary's.
    assert.equal((await s.ingest(wire(DEV_B, T0 + 3000, { share: false }))).json.pub, "hidden");
    assertNothingOfTheCar(await views(s), "paused");
    assert.deepEqual(loud.told.at(-1)?.sharingOff, [DEV_B]);
    // The primary goes on uploading. That brings nothing back, and its fixes are still kept.
    const meanwhile = await s.ingest(wire(DEV_A, T0 + 4000, { pts: [fix(T0 + 3500)] }));
    assert.deepEqual([meanwhile.status, meanwhile.json.ack], [200, T0 + 3500]);
    assert.deepEqual(loud.batches.at(-1)?.pts.map((p) => p[0]), [T0 + 3500]);
    assertNothingOfTheCar(await views(s), "paused");
    // Switched on again at the spare: the car is back.
    assert.equal((await s.ingest(wire(DEV_B, T0 + 5000))).json.pub, "armed");
    assertCarShown(await views(s));

    // 4. The whole tracker switched off.
    assert.equal((await s.admin({ action: "disable" })).json.enabled, false);
    assertNothingOfTheCar(await views(s), "off");
    await s.admin({ action: "enable" });
    assertCarShown(await views(s));
  });

  test("a hide takes effect inside the two seconds the public feed is cached for", async () => {
    const s = await site({ engine: loudEngine().engine, plan: PLAN });
    await approvedDevice(s, DEV_A);
    const shown = await s.get("/track/feed.json");
    assert.deepEqual(shown.json.pos, CAR);
    s.clock.advance(500);
    // Half a second on, the very same body is served: the clock inside it has not moved.
    assert.equal((await s.get("/track/feed.json")).json.now, shown.json.now);

    // The operator hides the car.
    await s.admin({ action: "hide" });
    assert.equal((await s.get("/track/feed.json")).json.pos, null);
    await s.admin({ action: "show" });
    assert.deepEqual((await s.get("/track/feed.json")).json.pos, CAR);
    // The crew hides it from the car.
    s.clock.advance(500);
    await s.ingest(wire(DEV_A, T0 + 1000, { share: false }));
    assert.equal((await s.get("/track/feed.json")).json.pos, null);
  });

  test("a preview is never cached, never becomes the public body, and sees past the hide", async () => {
    const s = await site({ engine: loudEngine().engine, plan: PLAN });
    await approvedDevice(s, DEV_A);
    const minted = await s.admin({ action: "previewToken", hours: 1 });
    const pv = `?pv=${encodeURIComponent(minted.json.token)}`;

    // The public first, so that its body is cached; then a preview; then the public again.
    const before = await s.get("/track/feed.json");
    assert.deepEqual([before.json.note, before.headers.get("cache-control")], [null, "public, max-age=5"]);
    const preview = await s.get(`/track/feed.json${pv}`);
    assert.deepEqual([preview.json.note, preview.headers.get("cache-control")], [PREVIEW_NOTE, "no-store"]);
    const after = await s.get("/track/feed.json");
    assert.deepEqual(after.json, before.json);
    assert.equal(after.headers.get("cache-control"), "public, max-age=5");

    // The other way round: the cached body has expired and a preview is the first to ask.
    s.clock.advance(3000);
    assert.equal((await s.get(`/track/feed.json${pv}`)).json.note, PREVIEW_NOTE);
    const cold = await s.get("/track/feed.json");
    assert.deepEqual([cold.json.note, cold.headers.get("cache-control")], [null, "public, max-age=5"]);

    // Hidden: the public sees nothing; the preview still sees the car, and none of it may be cached.
    await s.admin({ action: "hide" });
    assertNothingOfTheCar(await views(s), "paused");
    const seen = await views(s, pv);
    assert.deepEqual([seen.feed.json.pos, seen.feed.json.note], [CAR, PREVIEW_NOTE]);
    assert.deepEqual(seen.path.json.pts, TRAIL);
    assert.equal(seen.plan.json.routes.length, 1);
    for (const reply of [seen.feed, seen.path, seen.plan]) assert.equal(reply.headers.get("cache-control"), "no-store");
    // ...and asking for the preview did not put the car back on the public page.
    assertNothingOfTheCar(await views(s), "paused");

    // A made-up token is simply the public view.
    const forged = await s.get(`/track/feed.json?pv=${"1".repeat(13)}.0.${"0".repeat(64)}`);
    assert.deepEqual([forged.json.state, forged.json.pos, forged.headers.get("cache-control")], ["paused", null, "public, max-age=5"]);
  });

  test("a hide sticks though the log cannot be written: the phone gets its 503, and the car is off the page at once", async () => {
    const loud = loudEngine();
    const s = await site({ engine: loud.engine, plan: PLAN });
    await approvedDevice(s, DEV_A);
    assertCarShown(await views(s));
    // The disk "fails": the log's path cannot be opened for writing.
    const log = join(s.dataDir, "track", "fixes.ndjson");
    mkdirSync(log);

    const hide = await s.ingest(wire(DEV_A, T0 + 1000, { share: false }));
    assert.deepEqual([hide.status, hide.json], [503, { ok: false, error: "store unavailable" }]);
    assertNothingOfTheCar(await views(s), "paused");
    assert.deepEqual(loud.told.at(-1)?.sharingOff, [DEV_A], "the engine was told as well");
    const status = (await s.admin({ action: "status" })).json;
    assert.deepEqual([status.devices[0].share, status.sinceBoot.storeFailed, status.health.ok], [false, 1, false]);

    // The disk comes back and the phone, which was told 503, sends its hide again: now
    // it is acknowledged, and it is in the log.
    rmdirSync(log);
    const retry = await s.ingest(wire(DEV_A, T0 + 11_000, { share: false }));
    assert.deepEqual([retry.status, retry.json.pub], [200, "hidden"]);
    assert.equal(JSON.parse(readFileSync(log, "utf8").trim()).share, false);
    assertNothingOfTheCar(await views(s), "paused");
  });

  test("a hide sent while the operator has the tracker switched off is not lost", async () => {
    const loud = loudEngine();
    const s = await site({ engine: loud.engine, plan: PLAN });
    await approvedDevice(s, DEV_A);
    await s.admin({ action: "disable" });

    // Whatever arrives while off is answered 200 "off", and nothing of it is kept...
    const fixes = await s.ingest(wire(DEV_A, T0 + 1000, { pts: [fix(T0 - 1000)] }));
    assert.deepEqual([fixes.status, fixes.json.pub, fixes.json.ack], [200, "off", null]);
    const junk = await s.ingest({ v: 99 });
    assert.deepEqual([junk.status, junk.json.pub], [200, "off"]);
    const stranger = await s.ingest(wire(DEV_B, T0 + 2000, { share: false }));
    assert.deepEqual([stranger.status, stranger.json.pub], [200, "off"]);
    // ...except a hide from the car. The phone sends it once and takes this 200 as "delivered".
    const hide = await s.ingest(wire(DEV_A, T0 + 3000, { share: false }));
    assert.deepEqual([hide.status, hide.json.pub, hide.json.ack, hide.json.ackEv], [200, "off", null, null]);

    const off = (await s.admin({ action: "status" })).json;
    assert.deepEqual(off.devices.map((d: any) => [d.id, d.share, d.points]), [[DEV_A, false, 0]]);
    assert.equal(off.sinceBoot.ingest, 1, "only the registration, before it was switched off, counted as an upload");
    assert.equal(existsSync(join(s.dataDir, "track", "fixes.ndjson")), false, "no log line while off");
    assert.deepEqual(loud.told.at(-1)?.sharingOff, [DEV_A]);

    // Switched on again: the car is still hidden, and a message sent before the hide does
    // not change that (its fix is stored like any other).
    await s.admin({ action: "enable" });
    assertNothingOfTheCar(await views(s), "paused");
    const older = await s.ingest(wire(DEV_A, T0 + 2500, { pts: [fix(T0 - 500)] }));
    assert.deepEqual([older.json.pub, older.json.ack], ["hidden", T0 - 500]);
    assertNothingOfTheCar(await views(s), "paused");
    // The crew switches sharing on again.
    assert.equal((await s.ingest(wire(DEV_A, T0 + 60_000))).json.pub, "armed");
    assertCarShown(await views(s));
  });

  test("a hide said again while the phone is already hidden survives a restart, though the disk half-took a 'switch on' in between", async () => {
    const s = await site({ engine: loudEngine().engine, plan: PLAN });
    await approvedDevice(s, DEV_A);
    // Ten seconds apart, as the phone sends them; each stamped when it was sent.
    const send = (over: Record<string, unknown> = {}): Promise<Reply> => s.ingest(wire(DEV_A, s.clock.advance(10_000), over));
    assert.equal((await send({ pts: [fix(T0)] })).json.pub, "armed");
    assertCarShown(await views(s));
    assert.equal((await send({ share: false })).json.pub, "hidden");

    // The crew switches on again while the disk takes writes and cannot make them safe.
    // The phone gets 503 and the car stays hidden, but the log now ends in "sharing".
    const on = await withFailingFsync(() => send());
    assert.deepEqual([on.status, on.json], [503, { ok: false, error: "store unavailable" }]);
    assertNothingOfTheCar(await views(s), "paused");
    // Off again, with the disk back: the phone is answered 200 and will not say it twice.
    const again = await send({ share: false });
    assert.deepEqual([again.status, again.json.pub], [200, "hidden"]);
    const stalled = wire(DEV_A, s.clock.now() - 5000); // a "switch on" sent between the two

    // Every deploy restarts the server on the same data directory.
    const restarted = await site({ engine: loudEngine().engine, plan: PLAN, dataDir: s.dataDir });
    restarted.clock.advance(60_000);
    assertNothingOfTheCar(await views(restarted), "paused");
    const status = (await restarted.admin({ action: "status" })).json;
    assert.deepEqual(status.devices.map((d: any) => [d.id, d.share]), [[DEV_A, false]]);
    assert.equal((await restarted.ingest(stalled)).json.pub, "hidden");
    assertNothingOfTheCar(await views(restarted), "paused");
    // Only a message sent after the last hide is the crew switching on again.
    assert.equal((await restarted.ingest(wire(DEV_A, restarted.clock.now()))).json.pub, "armed");
    assertCarShown(await views(restarted));
  });

  test("no phone is told it is on the map while the car is hidden: the reply agrees with the page, whatever the engine answers", async () => {
    // An engine that knows nothing of hiding: to it, every approved phone is live.
    const s = await site({ engine: { ...loudEngine().engine, pubState: () => "live" }, plan: PLAN });
    await approvedDevice(s, DEV_A); // the primary
    await approvedDevice(s, DEV_B); // the spare
    const told = async (dev: string, over: Record<string, unknown> = {}): Promise<string> =>
      (await s.ingest(wire(dev, s.clock.advance(1000), over))).json.pub;
    assert.deepEqual([await told(DEV_A), await told(DEV_B)], ["live", "live"]);

    // Hidden from the spare: the primary's panel must not go on reading "Live on site".
    assert.equal(await told(DEV_B, { share: false }), "hidden");
    assert.equal(await told(DEV_A, { pts: [fix(T0)] }), "hidden");
    assert.equal(await told(DEV_B), "live", "switched on again");
    assert.equal(await told(DEV_A), "live");
    // Hidden from the primary: the same for the spare.
    assert.equal(await told(DEV_A, { share: false }), "hidden");
    assert.equal(await told(DEV_B), "hidden");
    assert.equal(await told(DEV_A), "live");
    // Hidden by the operator: both.
    await s.admin({ action: "hide" });
    assert.deepEqual([await told(DEV_A), await told(DEV_B)], ["hidden", "hidden"]);
    // A phone that is not approved is told that, hidden or not.
    assert.equal(await told("pending-phone-00001"), "unapproved");
    await s.admin({ action: "show" });
    assert.deepEqual([await told(DEV_A), await told(DEV_B)], ["live", "live"]);
  });

  test("the operator's status says which phones hide the car, and the command line names them", async () => {
    const s = await site();
    await approvedDevice(s, DEV_A); // the primary
    await approvedDevice(s, DEV_B); // the spare
    await s.ingest(wire("pending-phone-00001", T0, { share: false })); // not approved: its switch is nobody's business
    const [codeA, codeB] = [displayCode(DEV_A), displayCode(DEV_B)];
    const shown = (await s.admin({ action: "status" })).json;
    assert.deepEqual([shown.hidden, shown.carHiddenBy], [false, []]);
    assert.doesNotMatch(await trackAdmin(s, "status"), /HIDDEN/);

    // The crew hides from the spare. `hidden` stays the operator's own switch (the one
    // "show" undoes); what the car did is said beside it, by device.
    await s.ingest(wire(DEV_B, T0 + 1000, { share: false }));
    const status = (await s.admin({ action: "status" })).json;
    assert.deepEqual([status.hidden, status.carHiddenBy], [false, [DEV_B]]);
    const readout = await trackAdmin(s, "status");
    assert.ok(readout.includes(`state         on, HIDDEN by the car: "Share live" is off on ${codeB} (spare)\n`), readout);
    assert.match(readout, /unapprove a phone that is not riding along/);

    // Both phones off, and the operator's hide on top.
    await s.ingest(wire(DEV_A, T0 + 2000, { share: false }));
    await s.admin({ action: "hide" });
    const both = await trackAdmin(s, "status");
    assert.ok(
      both.includes(`HIDDEN from the public page, HIDDEN by the car: "Share live" is off on ${codeA} (primary) and ${codeB} (spare)\n`),
      both
    );

    // A phone that is not riding along is taken out of it by unapproving it.
    await s.admin({ action: "show" });
    await s.ingest(wire(DEV_A, T0 + 3000));
    await s.admin({ action: "unapprove", id: DEV_B });
    assert.deepEqual((await s.admin({ action: "status" })).json.carHiddenBy, []);
    assert.doesNotMatch(await trackAdmin(s, "status"), /HIDDEN/);
  });

  test("approving a phone whose switch is off hides the car there and then, and the operator is told so", async () => {
    const DEV_C = "device-C-00000000003";
    const s = await site({ engine: loudEngine().engine, plan: PLAN });
    await approvedDevice(s, DEV_A);
    // Two more phones register. One has "Share live" switched off again while it waits.
    await s.ingest(wire(DEV_B, T0));
    await s.ingest(wire(DEV_B, T0 + 1000, { share: false }));
    await s.ingest(wire(DEV_C, T0));
    assertCarShown(await views(s)); // a phone that is not approved hides nothing

    const sharing = await s.admin({ action: "approve", id: DEV_C });
    assert.deepEqual([sharing.status, sharing.json.warning], [200, undefined]);
    assertCarShown(await views(s));
    assert.equal((await s.admin({ action: "approve", id: DEV_B })).status, 409); // asked first (liveGuard.test.ts)
    const off = await s.admin({ action: "approve", id: DEV_B, force: true });
    assert.equal(off.status, 200);
    assert.match(off.json.warning, /"Share live" off, so the public page is paused.*unapprove it if it is not riding along/);
    assertNothingOfTheCar(await views(s), "paused");
    // Said again if the operator repeats it, and beside the other warning a change can
    // carry (it took effect, but the disk would not take it), not instead of it.
    const unsaved = await withFailingFsync(() => s.admin({ action: "approve", id: DEV_B }));
    assert.equal(unsaved.json.saved, false);
    assert.match(unsaved.json.warning, /the public page is paused.*; applied, but it could not be saved to disk/);
    const plain = await withFailingFsync(() => s.admin({ action: "approve", id: DEV_C }));
    assert.deepEqual([plain.json.saved, plain.json.warning], [false, "applied, but it could not be saved to disk and will not survive a restart"]);
    // Taking the approval away brings the car back.
    const gone = await s.admin({ action: "unapprove", id: DEV_B });
    assert.deepEqual([gone.status, gone.json.warning], [200, undefined]);
    assertCarShown(await views(s));
  });

  test("the duplicates readout counts fixes the log already held; a head that repeats the last queued fix is not one", async () => {
    const s = await site();
    await approvedDevice(s, DEV_A);
    const t = (n: number): number => T0 - 60_000 + n * 1000;
    const upload = (pts: number[], head: number | null): Promise<Reply> =>
      s.ingest(wire(DEV_A, s.clock.advance(10_000), { pts: pts.map((n) => fix(t(n))), head: head === null ? null : fix(t(head)) }));
    const counted = async (): Promise<number[]> => {
      const c = (await s.admin({ action: "status" })).json.sinceBoot;
      return [c.points, c.duplicates];
    };

    // Normal uploads: head repeats the newest queued fix. Nothing here is a duplicate.
    await upload([1, 2], 2);
    await upload([3], 3);
    assert.deepEqual(await counted(), [3, 0]);
    // The same batch again (its reply was lost on the way): one fix offered, one duplicate.
    await upload([3], 3);
    assert.deepEqual(await counted(), [3, 1]);
    // A backlog: head is a fix of its own, well ahead of the queue. New, so not a duplicate...
    await upload([4], 9);
    assert.deepEqual(await counted(), [5, 1]);
    // ...and when the next message carries the same head again, that is one.
    await upload([5], 9);
    assert.deepEqual(await counted(), [6, 2]);
    // A heartbeat offers nothing.
    await upload([], null);
    assert.deepEqual(await counted(), [6, 2]);
  });

  test("forget and forgetPending: the operator can clear devices that are not approved, never an approved one", async () => {
    const s = await site();
    await approvedDevice(s, DEV_A);
    const PENDING = ["pending-phone-00001", "pending-phone-00002", "pending-phone-00003"];
    for (const dev of [DEV_B, ...PENDING]) await s.ingest(wire(dev, T0));
    const listed = async (): Promise<string[]> => (await s.admin({ action: "status" })).json.devices.map((d: any) => d.id);
    assert.deepEqual(await listed(), [DEV_A, DEV_B, ...PENDING]);

    const code = (await s.admin({ action: "status" })).json.devices[1].code;
    const refused: [Record<string, unknown>, number, string][] = [
      [{ action: "forget" }, 400, "id must be a full device id"],
      [{ action: "forget", id: code }, 400, "id must be a full device id"],
      [{ action: "forget", id: "never-seen-device-0001" }, 404, "unknown device"],
      [{ action: "forget", id: DEV_A }, 409, "device is approved"],
    ];
    for (const [body, status, error] of refused) {
      const r = await s.admin(body);
      assert.deepEqual([r.status, r.json], [status, { ok: false, error }], JSON.stringify(body));
    }
    assert.deepEqual(await listed(), [DEV_A, DEV_B, ...PENDING]);

    const one = await s.admin({ action: "forget", id: DEV_B });
    assert.deepEqual([one.status, one.json], [200, { ok: true, saved: true, forgotten: DEV_B }]);
    assert.deepEqual(await listed(), [DEV_A, ...PENDING]);
    const rest = await s.admin({ action: "forgetPending" });
    assert.deepEqual([rest.status, rest.json], [200, { ok: true, saved: true, removed: 3 }]);
    assert.deepEqual(await listed(), [DEV_A]);
    assert.deepEqual((await s.admin({ action: "forgetPending" })).json, { ok: true, saved: true, removed: 0 });
    // Both need the operator's key, like every other action.
    assert.equal((await s.admin({ action: "forgetPending" }, null)).status, 401);
    assert.equal((await s.admin({ action: "forget", id: DEV_A }, null)).status, 401);
    // The car is untouched, and a forgotten phone that is still sharing registers again.
    assert.equal((await s.ingest(wire(DEV_A, T0 + 1000))).json.pub, "armed");
    assert.equal((await s.ingest(wire(DEV_B, T0 + 1000))).json.pub, "unapproved");
    assert.deepEqual(await listed(), [DEV_A, DEV_B]);
  });

  // ───────── headers ─────────

  /** A page folder like the real one: the page, the operator page, and the map library. */
  const PAGE_FILES = {
    "index.html": '<!doctype html><title>Tracker</title><script src="track.js"></script>',
    "track.js": "console.log('page');",
    "track.css": "body { margin: 0 }",
    "admin.html": '<!doctype html><title>Operator</title><script src="admin.js"></script>',
    "admin.js": "console.log('operator');",
    "vendor/maplibre-gl.js": "/* the map library */",
  };

  /**
   * The headers of a browser asking "has this changed?" about a copy it holds. The
   * Cache-Control is there for Node's fetch: given a validator and nothing else it adds
   * "Cache-Control: no-cache" by itself, which is a forced reload, and a forced reload is
   * rightly answered with the whole file.
   */
  const revalidating = (etag: string | null): Record<string, string> => ({ "If-None-Match": etag ?? "", "Cache-Control": "max-age=0" });

  /** A Content-Security-Policy as its list of directives. */
  const directives = (csp: string | null): string[] =>
    (csp ?? "")
      .split(";")
      .map((d) => d.trim())
      .filter((d) => d !== "");

  test("the operator page cannot be framed by any site; the public page can be framed by every site", async () => {
    const s = await site({ files: PAGE_FILES });
    const page = await s.get("/track/");
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("x-frame-options"), null);
    const pagePolicy = directives(page.headers.get("content-security-policy"));
    assert.ok(pagePolicy.includes("default-src 'self'"), pagePolicy.join("; "));
    assert.ok(!pagePolicy.some((d) => d.startsWith("frame-ancestors")), pagePolicy.join("; "));
    for (const path of ["/track/track.js", "/track/track.css", "/track/vendor/maplibre-gl.js", "/track/feed.json", "/track/health"]) {
      const r = await s.get(path);
      assert.deepEqual([r.status, r.headers.get("x-frame-options")], [200, null], path);
      assert.deepEqual(directives(r.headers.get("content-security-policy")), pagePolicy, path);
    }

    // The operator page and its script, however the URL spells them, on either hostname.
    const operator: [string, Record<string, string>][] = [
      ["/track/admin.html", {}],
      ["/track/admin.js", {}],
      ["/track/%61dmin.html", {}],
      ["/track/admin%2Ejs", {}],
      ["/admin.html", TRACK_HOST],
      ["/admin.js", TRACK_HOST],
    ];
    for (const [path, headers] of operator) {
      const r = await s.get(path, headers);
      assert.equal(r.status, 200, path);
      assert.equal(r.headers.get("x-frame-options"), "DENY", path);
      // The page's own policy, with framing forbidden on top.
      assert.deepEqual(directives(r.headers.get("content-security-policy")), [...pagePolicy, "frame-ancestors 'none'"], path);
      assert.equal(r.headers.get("x-robots-tag"), "noindex", path);
      assert.equal(r.headers.get("access-control-allow-origin"), null, path);
    }
    // A revalidation that finds nothing changed says the same.
    const first = await s.get("/track/admin.html");
    const again = await s.get("/track/admin.html", revalidating(first.headers.get("etag")));
    assert.deepEqual([again.status, again.headers.get("x-frame-options")], [304, "DENY"]);
    assert.ok(directives(again.headers.get("content-security-policy")).includes("frame-ancestors 'none'"));
  });

  test("the page's own files are revalidated on every use; only the versioned map library is kept", async () => {
    const s = await site({ files: PAGE_FILES });
    for (const path of ["/track/", "/track/index.html", "/track/track.js", "/track/track.css", "/track/admin.html", "/track/admin.js"]) {
      const r = await s.get(path);
      assert.deepEqual([r.status, r.headers.get("cache-control")], [200, "no-cache"], path);
      assert.ok((r.headers.get("etag") ?? "").length > 2, `${path} carries an ETag to revalidate against`);
    }
    const vendor = await s.get("/track/vendor/maplibre-gl.js");
    assert.deepEqual([vendor.status, vendor.headers.get("cache-control")], [200, "public, max-age=86400"]);

    // What a browser does with "no-cache": it asks again, with the ETag it holds.
    const first = await s.get("/track/track.js");
    const etag = first.headers.get("etag") ?? "";
    const unchanged = await s.get("/track/track.js", revalidating(etag));
    assert.deepEqual([unchanged.status, unchanged.json, unchanged.headers.get("cache-control")], [304, "", "no-cache"]);
    // A deploy replaces the script: the same question now gets the new file.
    writeFileSync(join(s.publicDir, "track.js"), "console.log('the page, after a deploy');");
    const changed = await s.get("/track/track.js", revalidating(etag));
    assert.deepEqual([changed.status, changed.json], [200, "console.log('the page, after a deploy');"]);
    assert.notEqual(changed.headers.get("etag"), etag);
  });

  test("only POST on the two endpoints: every other method gets this module's 405, not Express's automatic reply", async () => {
    const s = await site();
    for (const path of ["/api/track/ingest", "/api/track/admin"]) {
      for (const method of ["OPTIONS", "GET", "HEAD", "PUT", "DELETE", "PATCH"]) {
        const what = `${method} ${path}`;
        const r = await s.request(method, path);
        assert.deepEqual([r.status, r.headers.get("allow")], [405, "POST"], what);
        if (method !== "HEAD") assert.deepEqual(r.json, { ok: false, error: "method not allowed" }, what);
        // The hardening every POST reply of these endpoints carries.
        assert.equal(r.headers.get("x-powered-by"), null, what);
        assert.equal(r.headers.get("x-content-type-options"), "nosniff", what);
        assert.equal(r.headers.get("x-frame-options"), "SAMEORIGIN", what);
        assert.ok(r.headers.get("strict-transport-security"), what);
        assert.equal(r.headers.get("cache-control"), "no-store", what);
        assert.equal(r.headers.get("x-robots-tag"), "noindex", what);
        assert.equal(r.headers.get("access-control-allow-origin"), null, what);
      }
    }
    // On the tracker's own hostname as well.
    const viaHost = await s.request("OPTIONS", "/api/track/ingest", TRACK_HOST);
    assert.deepEqual([viaHost.status, viaHost.headers.get("allow")], [405, "POST"]);
    // POST itself is untouched, and its replies carry the same headers.
    const up = await s.ingest(wire(DEV_A, T0));
    assert.deepEqual([up.status, up.headers.get("x-frame-options"), up.headers.get("x-powered-by")], [200, "SAMEORIGIN", null]);
    assert.equal((await s.admin({ action: "status" })).status, 200);
  });

  test("feed, path and plan may be read from any origin, in every variant; nothing else may", async () => {
    const s = await site({ engine: loudEngine().engine, plan: PLAN, files: PAGE_FILES });
    await approvedDevice(s, DEV_A);
    const pv = `pv=${encodeURIComponent((await s.admin({ action: "previewToken", hours: 1 })).json.token)}`;
    const data = ["/track/feed.json", "/track/path.json", "/track/plan.json"];
    const readable = async (label: string, paths: string[] = data, headers?: Record<string, string>): Promise<Reply[]> => {
      const replies: Reply[] = [];
      for (const path of paths) {
        const r = await s.get(path, headers);
        assert.deepEqual([r.status < 400, r.headers.get("access-control-allow-origin")], [true, "*"], `${label}: ${path}`);
        replies.push(r);
      }
      return replies;
    };
    await readable("public");
    await readable("preview", data.map((p) => `${p}?${pv}`));
    await readable("on the tracker's hostname", ["/feed.json", "/path.json", "/plan.json"], TRACK_HOST);
    // A browser's conditional request for the plan.
    const etag = (await s.get("/track/plan.json")).headers.get("etag") ?? "";
    const [notModified] = await readable("revalidated", ["/track/plan.json"], revalidating(etag));
    assert.equal(notModified.status, 304);
    const head = await s.request("HEAD", "/track/feed.json");
    assert.deepEqual([head.status, head.headers.get("access-control-allow-origin")], [200, "*"]);
    await s.admin({ action: "hide" });
    await readable("hidden");
    await s.admin({ action: "show" });
    await s.admin({ action: "disable" });
    await readable("switched off");
    await s.admin({ action: "enable" });

    // Nothing else: not the page or its files, not the operator page, not the health
    // check, and not the two POST endpoints, whatever they answer.
    for (const path of ["/track/", "/track/track.js", "/track/admin.html", "/track/admin.js", "/track/health", "/track/no-such-file"]) {
      assert.equal((await s.get(path)).headers.get("access-control-allow-origin"), null, path);
    }
    const posts = [
      await s.ingest(wire(DEV_A, T0 + 1000)),
      await s.ingest({}),
      await s.admin({ action: "status" }),
      await s.admin({ action: "status" }, "wrong-key-0123456789abcdef0123456789"),
    ];
    assert.deepEqual(
      posts.map((r) => [r.status, r.headers.get("access-control-allow-origin")]),
      [[200, null], [400, null], [200, null], [401, null]]
    );
  });

  test("...and so may their error replies: not configured, an engine that fails, a server too busy to answer", async () => {
    const broken: TrackEngine = {
      ...createStubEngine(TINY),
      feed() {
        throw new Error("feed bug");
      },
      path() {
        throw new Error("path bug");
      },
    };
    const s = await site({ engine: broken });
    const failed = async (on: Site, path: string, status: number, error: string): Promise<void> => {
      const r = await on.get(path);
      assert.deepEqual([r.status, r.json, r.headers.get("access-control-allow-origin")], [status, { ok: false, error }, "*"], path);
    };
    // A tracker whose plan settings cannot be used: not one of the three is served.
    const unset = await site({ plan: "settings", env: { DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY, NODE_ENV: "test", TRACK_STOPS: "at the diner" } });
    await failed(unset, "/track/plan.json", 503, "not configured");
    await failed(s, "/track/feed.json", 503, "unavailable");
    await failed(s, "/track/path.json", 503, "unavailable");
    // Busy: the server answers 300 public requests a second and sheds the rest. The
    // test's clock stands still, so every request here falls in the same second.
    let busy: Reply | null = null;
    for (let i = 0; i < 320 && busy === null; i++) {
      const r = await s.get("/track/plan.json");
      if (r.status === 503) busy = r;
    }
    assert.deepEqual([busy?.json, busy?.headers.get("access-control-allow-origin")], [{ ok: false, error: "busy" }, "*"]);
  });

  test("plan.json carries the places as a name and a road mile each, and its ETag follows what is published", async () => {
    const s = await site({ plan: PLAN });
    const r = await s.get("/track/plan.json");
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.places, [
      { name: "Garage, Manhattan", mi: 0 },
      { name: "Columbus, OH", mi: 528.04 },
      { name: "Hotel, Redondo Beach", mi: 2817 },
    ]);
    assert.deepEqual(Object.keys(r.json).sort(), ["depart", "finish", "hidden", "places", "planRoute", "rev", "routes", "sample", "source", "start", "tag", "totalS", "v"]);
    await s.admin({ action: "hide" });
    assert.deepEqual((await s.get("/track/plan.json")).json.places, []);

    // The same plan revision, published without its places (as a deploy from before they
    // were added did): a browser revalidating that copy must get the new body, not a 304.
    const older = await site({ plan: { ...PLAN, places: [] } });
    const stale = (await older.get("/track/plan.json")).headers.get("etag") ?? "";
    assert.ok(stale.length > 2);
    await s.admin({ action: "show" });
    assert.equal((await s.get("/track/plan.json", revalidating(stale))).status, 200);
    assert.equal((await s.get("/track/plan.json", revalidating(r.headers.get("etag")))).status, 304);
  });

  test("plan.json passes on the credit for the lines (attribution, licence and its address) and no more of the source", async () => {
    const s = await site({ plan: PLAN });
    const r = await s.get("/track/plan.json");
    assert.deepEqual(r.json.source, {
      attribution: "© OpenStreetMap contributors",
      licence: "ODbL-1.0",
      licenceUrl: "https://opendatacommons.org/licenses/odbl/1-0/",
    });
    assert.doesNotMatch(JSON.stringify(r.json), /router\.example|geometry|generated/);
    // Hidden there are no lines, so nothing to credit.
    await s.admin({ action: "hide" });
    assert.equal("source" in (await s.get("/track/plan.json")).json, false);
    // A plan file without a source block publishes none.
    const { source: _none, ...unsourced } = PLAN;
    const bare = await site({ plan: unsourced });
    assert.equal("source" in (await bare.get("/track/plan.json")).json, false);
  });

  test("a Start press is acknowledged every time it is sent and reaches the engine once, however late or repeated", async () => {
    const batches: StoredBatch[] = [];
    const s = await site({
      engine: {
        ...createStubEngine(TINY),
        onBatch(batch) {
          batches.push(batch);
        },
      },
    });
    const starts = (): number => batches.flatMap((b) => b.ev).filter((e) => e.type === "start").length;
    // The run began three hours before "Share live" was switched on.
    const run = { id: T0 - 3 * 60 * MIN, active: true };
    const press = { t: run.id, type: "start" };

    // The registration heartbeat carries the press. The device is not approved yet, so
    // nothing is acknowledged, and the phone keeps the press in its queue.
    const first = await s.ingest(wire(DEV_A, T0, { run, ev: [press] }));
    assert.deepEqual([first.status, first.json.pub, first.json.ackEv], [200, "unapproved", null]);
    assert.equal(starts(), 0);
    await s.admin({ action: "approve", id: DEV_A });

    // Sent again, more than three hours after it was pressed: accepted and acknowledged.
    const late = await s.ingest(wire(DEV_A, s.clock.advance(30_000), { run, ev: [press] }));
    assert.deepEqual([late.status, late.json.pub, late.json.ackEv], [200, "armed", run.id]);
    assert.equal(starts(), 1);

    // Sharing is switched off and on again mid-run: the phone sends the very same press.
    await s.ingest(wire(DEV_A, s.clock.advance(30_000), { share: false, run }));
    const at = s.clock.advance(30_000);
    const repeat = await s.ingest(wire(DEV_A, at, { run, ev: [press], pts: [fix(at - 1000)] }));
    assert.deepEqual([repeat.status, repeat.json.pub, repeat.json.ackEv, repeat.json.ack], [200, "armed", run.id, at - 1000]);
    assert.equal(starts(), 1, "acknowledged again, handed to the engine once");
    const log = readFileSync(join(s.dataDir, "track", "fixes.ndjson"), "utf8");
    assert.equal(log.split('"type":"start"').length - 1, 1, "and in the log once");
    assert.equal((await s.admin({ action: "status" })).json.sinceBoot.events, 1);
  });
});
