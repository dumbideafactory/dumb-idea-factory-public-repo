/**
 * The admin export of the stored log (release 1.0.10), end to end: the file, unchanged, and only
 * for the admin key; out of ingest's way while a copy is on its way; the logs a reset set aside;
 * the operator's command (scripts/track-admin.mjs export); the converter to GPX, CSV and a
 * timeline (scripts/track-log.mjs); and a drive sent in through the phones' endpoint
 * (scripts/replay-track.mjs).
 *
 * Behind mountTrack() on a throwaway port, as in liveGuard.test.ts, with a clock the test moves;
 * the replays stamp their fixes with the real time, so they run on the real clock. A copy is
 * "held" by a client that reads nothing: with a log far larger than what the sockets buffer
 * (about 0.5 MB on macOS loopback, a few MB on Linux), the server's stream then waits on it.
 */
import { test, describe, after, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import express from "express";
import { once } from "node:events";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SERVER_VERSION } from "./changelog.js";
import { mergeBatches, simulateDrive } from "./liveEngineSim.js";
import { createStubEngine } from "./liveEngineStub.js";
import { mountTrack } from "./liveHttp.js";
import { loadTrackPlan } from "./livePlan.js";
import { displayCode } from "./liveSanitize.js";
import { createLiveStore } from "./liveStore.js";
import type { PhoneHealth, StoredBatch, TrackPlan, WirePoint } from "./liveTypes.js";
import { SHOW_ALL } from "./testing/showAll.js";
import { tinyPlan } from "./testing/tinyPlan.js";

// Plain .mjs without types, imported by address (as in trackTools.test.ts), so `any` here.
const scriptAt = (p: string): string => fileURLToPath(new URL(`../scripts/${p}`, import.meta.url));
const trackLog = await import(new URL("../scripts/track-log.mjs", import.meta.url).href);

const ADMIN_KEY = "unit-test-admin-key-0123456789abcdef";
const A = "device-A-00000000001";
const B = "device-B-00000000002";
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const MB = 1024 * 1024;
/** Thu Nov 26, 1:30 AM ET. */
const T0 = Date.UTC(2026, 10, 26, 6, 30);
/** The plan of these tests: it leaves at T0. */
const TINY = tinyPlan(T0);

const loaded = loadTrackPlan({ file: new URL("./testing/track-plan.fixture.json", import.meta.url) });
if (!loaded) throw new Error("the frozen plan fixture is missing");
const PLAN: TrackPlan = loaded;

const dirs: string[] = [];
const servers: Server[] = [];
after(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "track-export-test-"));
  dirs.push(d);
  return d;
}

// ───────────────────────── a tracker to export from ─────────────────────────

interface Reply {
  status: number;
  headers: Headers;
  body: Buffer;
  text: string;
  json: any;
}

interface Site {
  base: string;
  dataDir: string;
  trackDir: string;
  /** DATA_DIR/track/fixes.ndjson */
  log: string;
  at(ms: number): void;
  now(): number;
  ingest(body: unknown): Promise<Reply>;
  /** POST /api/track/admin with the right key, or with `key` (null: no header at all). */
  admin(body: Record<string, unknown>, key?: string | null): Promise<Reply>;
}

async function site(
  o: { at?: number; dataDir?: string; adminKey?: string | null; realClock?: boolean; env?: Record<string, string> } = {}
): Promise<Site> {
  let t = o.at ?? T0;
  const dataDir = o.dataDir ?? tempDir();
  // No key, and NODE_ENV=test: uploads are open, as on a developer's computer. The page
  // settings as the page was before the settings existed (testing/showAll.ts).
  const env: Record<string, string> = { DATA_DIR: dataDir, NODE_ENV: "test", ...SHOW_ALL };
  if (o.adminKey !== null) env.TRACK_ADMIN_KEY = o.adminKey ?? ADMIN_KEY;
  Object.assign(env, o.env);
  const app = express();
  // The small test plan and the stub engine on it: a tracker that serves no run. (The real
  // engine would start runs from the replayed drives, and the reset guard would ask.)
  mountTrack(app, { env, now: o.realClock ? Date.now : () => t, plan: TINY, engine: createStubEngine(TINY), publicDir: tempDir() });
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, init: RequestInit): Promise<Reply> => {
    const r = await fetch(base + path, init);
    const body = Buffer.from(await r.arrayBuffer());
    const text = body.toString("utf8");
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON: a log
    }
    return { status: r.status, headers: r.headers, body, text, json };
  };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> =>
    call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return {
    base,
    dataDir,
    trackDir: join(dataDir, "track"),
    log: join(dataDir, "track", "fixes.ndjson"),
    at(ms) {
      t = ms;
    },
    now: () => (o.realClock ? Date.now() : t),
    ingest: (body) => post("/api/track/ingest", body),
    admin: (body, key = ADMIN_KEY) => post("/api/track/admin", body, key === null ? {} : { "x-track-admin": key }),
  };
}

/** A data directory with these phones approved (the first is the primary) and this log. */
function prepared(log: string | Buffer, phones: string[] = [A], at = T0 - HOUR): string {
  const dataDir = tempDir();
  const store = createLiveStore({ dir: join(dataDir, "track"), now: () => at });
  for (const dev of phones) {
    const dropped = { pts: 0, future: 0, ev: 0, over: 0, fields: [] };
    store.accept({ dev, sentAt: at, share: true, run: null, driver: null, ev: [], pts: [], head: null, ack: null, ackEv: null, dropped }, at);
    assert.deepEqual(store.approve(dev), { ok: true, saved: true });
  }
  writeFileSync(join(dataDir, "track", "fixes.ndjson"), log);
  return dataDir;
}

const health = (lastFixT: number | null, more: Partial<PhoneHealth> = {}): PhoneHealth => ({ fg: true, q: 0, bg: "always", awake: true, lastFixT, ...more });
const pt = (t: number, i = 0): WirePoint => [t, 40.7128 + i * 1e-4, -74.006 + i * 1e-4, 12.5, 5, 270, 0];

/** A message as the phone sends it. */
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

/** A line of the log as the store writes one. */
const batch = (dev: string, rx: number, pts: WirePoint[], over: Partial<StoredBatch> = {}): StoredBatch => ({
  rx,
  dev,
  sentAt: rx - 300,
  share: true,
  run: { id: T0, active: true },
  driver: { name: "Zoë", since: T0 },
  st: health(pts.at(-1)?.[0] ?? null),
  ev: [],
  pts,
  ...over,
});
const line = (b: StoredBatch | Record<string, unknown>): string => `${JSON.stringify(b)}\n`;

let big: Buffer | null = null;
/** About 24 MB of real lines (each padded to 20 KB): far more than any socket buffers. */
function bigLog(): Buffer {
  if (big) return big;
  const pad = "x".repeat(20_000);
  const lines: string[] = [];
  let bytes = 0;
  for (let i = 0; bytes < 24 * MB; i++) {
    const t = T0 - 2 * HOUR + i * SEC;
    const l = line({ ...batch(A, t, [pt(t, i)]), pad });
    lines.push(l);
    bytes += l.length;
  }
  big = Buffer.from(lines.join(""), "utf8");
  return big;
}

interface Held {
  status: number;
  headers: IncomingHttpHeaders;
  /** Read the rest of the copy: the body, or a rejection when it was cut off. */
  finish(): Promise<Buffer>;
  /** Hang up. */
  abandon(): void;
}

/** Ask for a copy and read nothing of it (until finish()). */
function holdExport(s: Site, body: Record<string, unknown> = {}): Promise<Held> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ action: "export", ...body });
    const req = request(
      `${s.base}/api/track/admin`,
      { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), "x-track-admin": ADMIN_KEY } },
      (res) => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          finish: async () => {
            const chunks: Buffer[] = [];
            for await (const c of res) chunks.push(c as Buffer);
            return Buffer.concat(chunks);
          },
          abandon: () => res.destroy(),
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
}

/** Wait (up to 5 s) until `check` holds. */
async function eventually(what: string, check: () => Promise<boolean>): Promise<void> {
  const until = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > until) assert.fail(`never happened: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const running = async (s: Site): Promise<number> => (await s.admin({ action: "export", list: true })).json.running;

/** Run one of the scripts as the operator would; what it printed and its exit code. */
function cli(script: string, args: string[], o: { cwd?: string; env?: Record<string, string> } = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((done) => {
    const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TRACK_ADMIN_KEY: ADMIN_KEY, API_ACCESS_KEY: "", ...o.env };
    execFile(process.execPath, [scriptAt(script), ...args], { env, cwd: o.cwd, maxBuffer: 64 * MB }, (e, out, err) =>
      done({ code: e ? Number((e as { code?: unknown }).code ?? 1) : 0, out, err })
    );
  });
}

// ───────────────────────── the admin action ─────────────────────────

describe("the admin export", () => {
  test("refused without the admin key: 404 where the server has none, 401 without it or with a wrong one, 429 once wrong keys are locked out; never a byte of the log", async () => {
    const log = line(batch(A, T0, [pt(T0)]));
    const none = await site({ dataDir: prepared(log), adminKey: null });
    for (const key of [null, ADMIN_KEY]) {
      const r = await none.admin({ action: "export" }, key);
      assert.deepEqual([r.status, r.json], [404, { ok: false, error: "not found" }]);
    }
    const s = await site({ dataDir: prepared(log) });
    let wrong = 0;
    for (const body of [{ action: "export" }, { action: "export", list: true }, { action: "export", file: "fixes.ndjson" }]) {
      for (const key of [null, "", `${ADMIN_KEY}x`, "nope"]) {
        const r = await s.admin(body, key);
        assert.deepEqual([r.status, r.json], [401, { ok: false, error: "unauthorized" }], `${JSON.stringify(body)} with ${key}`);
        assert.ok(!r.text.includes(A));
        if (key) wrong++; // no key, or an empty one, is not a guess
      }
    }
    for (; wrong < 10; wrong++) assert.equal((await s.admin({ action: "export" }, "nope")).status, 401);
    const locked = await s.admin({ action: "export" }, "nope");
    assert.equal(locked.status, 429);
    assert.ok(!locked.text.includes(A));
    const right = await s.admin({ action: "export" });
    assert.equal(right.status, 200);
    assert.ok(right.body.equals(readFileSync(s.log)));
  });

  test("sends the log unchanged, every byte, and says its length twice over; UTF-8 and a torn last line included", async () => {
    const pad = "é".repeat(200_000); // 400 KB of two-byte characters a line
    const bytes = Buffer.from(
      [
        line(batch(A, T0, [pt(T0), pt(T0 + 5 * SEC, 1)], { ev: [{ t: T0, type: "start" }, { t: T0, type: "driver", name: "Zoë" }] })),
        ...Array.from({ length: 8 }, (_, i) => line({ ...batch(A, T0 + (i + 1) * MIN, [pt(T0 + (i + 1) * MIN, i + 2)]), note: `${pad}🚗` })),
        `{"rx":${T0 + HOUR},"dev":"${A}","sentAt":`, // a write that a failure cut off
      ].join(""),
      "utf8"
    );
    assert.ok(bytes.length > 3 * MB);
    const s = await site({ dataDir: prepared(bytes) });
    const r = await s.admin({ action: "export" });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.ok(r.body.equals(bytes), "byte for byte");
    assert.equal(r.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
    assert.equal(r.headers.get("content-length"), String(bytes.length));
    assert.equal(r.headers.get("x-track-log-bytes"), String(bytes.length));
    assert.equal(r.headers.get("x-track-log"), "fixes.ndjson");
    assert.equal(r.headers.get("content-disposition"), 'attachment; filename="fixes.ndjson"');
    assert.equal(r.headers.get("cache-control"), "no-store, no-transform");
    assert.ok(readFileSync(s.log).equals(bytes), "and the file is as it was");
  });

  test("is the log as it stood when it was asked for: a batch stored while the copy is on its way is in the next copy", async () => {
    const s = await site({ dataDir: prepared(bigLog()) });
    const before = readFileSync(s.log);
    const held = await holdExport(s);
    assert.deepEqual([held.status, held.headers["content-length"]], [200, String(before.length)]);
    s.at(T0 + MIN);
    const up = await s.ingest(wire(A, T0 + MIN, { pts: [pt(T0 + MIN - SEC, 7)], head: pt(T0 + MIN - SEC, 7) }));
    assert.deepEqual([up.status, up.json.ack], [200, T0 + MIN - SEC], up.text);
    const grown = readFileSync(s.log);
    assert.ok(grown.length > before.length && grown.subarray(0, before.length).equals(before));
    assert.ok((await held.finish()).equals(before), "the copy is the log as it was");
    const next = await s.admin({ action: "export" });
    assert.ok(next.body.equals(grown), "the next copy has the batch");
    assert.equal(JSON.parse(next.text.trimEnd().split("\n").at(-1) as string).pts[0][0], T0 + MIN - SEC);
  });

  test("leaves ingest alone: with two copies held open by clients that read nothing (a third is asked to wait), uploads are answered and stored exactly as by a server with no copy under way", async () => {
    const files = prepared(bigLog());
    const original = readFileSync(join(files, "track", "fixes.ndjson"));
    const copyOf = (): string => {
      const d = tempDir();
      cpSync(files, d, { recursive: true });
      return d;
    };
    const busy = await site({ dataDir: copyOf() });
    const calm = await site({ dataDir: copyOf() });
    const memory = (): number => process.memoryUsage().arrayBuffers;
    const before = memory();
    const held = [await holdExport(busy), await holdExport(busy)];
    // Streamed: each held copy keeps a read buffer or two, not the 24 MB file.
    assert.ok(memory() - before < 16 * MB, `two held copies cost ${Math.round((memory() - before) / MB)} MB`);
    const third = await busy.admin({ action: "export" });
    assert.deepEqual([third.status, third.headers.get("retry-after")], [429, "10"], third.text.slice(0, 200));
    assert.equal(await running(busy), 2);

    const t1 = T0 + MIN;
    const run = { id: t1, active: true };
    const driver = { name: "Joe", since: t1 };
    const uploads = [
      wire(A, t1, { run, driver, ev: [{ t: t1, type: "start" }, { t: t1, type: "driver", name: "Joe" }], pts: [pt(t1)], head: pt(t1), st: health(t1) }),
      ...Array.from({ length: 12 }, (_, i) => {
        const t = t1 + (i + 1) * 10 * SEC;
        return wire(A, t, { run, driver, pts: [pt(t - 5 * SEC, 2 * i + 1), pt(t, 2 * i + 2)], head: pt(t, 2 * i + 2), st: health(t) });
      }),
      wire(A, t1 + 3 * MIN, { share: false, run, driver, st: health(t1 + 2 * MIN) }), // the in-car hide
      wire(A, t1 + 4 * MIN, { run, driver, pts: [pt(t1 + 4 * MIN, 40)], head: pt(t1 + 4 * MIN, 40), st: health(t1 + 4 * MIN) }),
      wire(A, t1 + 4 * MIN + 30 * SEC, { run, driver, st: health(t1 + 4 * MIN) }), // a heartbeat
      wire(B, t1 + 5 * MIN), // a phone nobody approved
    ];
    for (const body of uploads) {
      const at = (body.sentAt as number) + 200;
      busy.at(at);
      calm.at(at);
      const started = performance.now();
      const a = await busy.ingest(body);
      const ms = performance.now() - started;
      const b = await calm.ingest(body);
      assert.equal(a.status, 200, a.text);
      assert.deepEqual(a.json, b.json);
      assert.ok(ms < 2000, `an upload took ${Math.round(ms)} ms while two copies were held`);
    }
    assert.equal(await running(busy), 2, "both copies are still on their way");
    for (const name of ["fixes.ndjson", "state.json"]) {
      assert.ok(readFileSync(join(busy.trackDir, name)).equals(readFileSync(join(calm.trackDir, name))), `${name} is the same on both`);
    }
    const seen = async (s: Site): Promise<unknown> => {
      const st = (await s.admin({ action: "status" })).json;
      const { points, bytes, lastAppend, lastError } = st.store; // not dir, nor how long the boot took
      return { sinceBoot: st.sinceBoot, store: { points, bytes, lastAppend, lastError }, devices: st.devices, carHiddenBy: st.carHiddenBy };
    };
    assert.deepEqual(await seen(busy), await seen(calm));
    for (const h of held) assert.ok((await h.finish()).equals(original), "each copy is the log as it was asked for");
    await eventually("both copies done", async () => (await running(busy)) === 0);
    assert.ok((await busy.admin({ action: "export" })).body.equals(readFileSync(busy.log)));
  });

  test("a copy that comes up short is cut off, never ended as if it were whole, and the server carries on", async () => {
    const s = await site({ dataDir: prepared(bigLog()) });
    const said: string[] = [];
    const warn = console.warn;
    console.warn = (...words: unknown[]) => void said.push(words.join(" "));
    try {
      const held = await holdExport(s);
      truncateSync(s.log, MB); // what a forced reset does when it cannot rename the log
      await assert.rejects(held.finish());
      await eventually("the copy given up", async () => (await running(s)) === 0);
    } finally {
      console.warn = warn;
    }
    // Said by the server as it happened, not found out by a client that waited for the rest.
    assert.ok(
      said.some((l) => /^\[track\] export of fixes\.ndjson \(\d+ bytes\) did not complete after \d+ ms: the log came up short: \d+ of \d+ bytes$/.test(l)),
      said.join("\n")
    );
    const r = await s.admin({ action: "export" });
    assert.deepEqual([r.status, r.body.length], [200, MB]);
    s.at(T0 + MIN);
    assert.equal((await s.ingest(wire(A, T0 + MIN, { pts: [pt(T0 + MIN)], head: pt(T0 + MIN) }))).status, 200);
  });

  test("a client that hangs up part way gives its place back, and the server carries on", async () => {
    const s = await site({ dataDir: prepared(bigLog()) });
    const held = [await holdExport(s), await holdExport(s)];
    assert.equal((await s.admin({ action: "export" })).status, 429);
    held[0].abandon();
    await eventually("one place free", async () => (await running(s)) === 1);
    const again = await s.admin({ action: "export" });
    assert.equal(again.status, 200);
    assert.ok(again.body.equals(readFileSync(s.log)));
    held[1].abandon();
    await eventually("both places free", async () => (await running(s)) === 0);
  });

  test("the logs a reset set aside: listed after the current one, oldest first, and sent by their exact name; no other name and no path", async () => {
    const s = await site({ dataDir: prepared(line(batch(A, T0 - MIN, [pt(T0 - MIN)]))) });
    const first = readFileSync(s.log);
    s.at(T0);
    assert.equal((await s.admin({ action: "reset", force: true })).json.archived, "fixes-2026-11-26T06-30-00-000Z.ndjson");
    s.at(T0 + MIN);
    assert.equal((await s.ingest(wire(A, T0 + MIN, { pts: [pt(T0 + MIN, 1)], head: pt(T0 + MIN, 1) }))).status, 200);
    const second = readFileSync(s.log);
    s.at(T0 + HOUR);
    assert.equal((await s.admin({ action: "reset", force: true })).json.archived, "fixes-2026-11-26T07-30-00-000Z.ndjson");
    s.at(T0 + HOUR + MIN);
    assert.equal((await s.ingest(wire(A, T0 + HOUR + MIN, { pts: [pt(T0 + HOUR + MIN, 2)], head: pt(T0 + HOUR + MIN, 2) }))).status, 200);
    const current = readFileSync(s.log);
    // Things in the folder that are not logs, and a folder with a log's name.
    writeFileSync(join(s.trackDir, "state.json.bad"), "{}");
    writeFileSync(join(s.trackDir, "notes.ndjson"), "x\n");
    mkdirSync(join(s.trackDir, "fixes-2026-11-26T09-00-00-000Z.ndjson"));

    const listed = await s.admin({ action: "export", list: true });
    assert.equal(listed.status, 200);
    assert.deepEqual(
      listed.json.logs.map((l: any) => [l.name, l.bytes, l.current, Number.isInteger(l.modified)]),
      [
        ["fixes.ndjson", current.length, true, true],
        ["fixes-2026-11-26T06-30-00-000Z.ndjson", first.length, false, true],
        ["fixes-2026-11-26T07-30-00-000Z.ndjson", second.length, false, true],
      ]
    );
    assert.deepEqual([listed.json.ok, listed.json.now, listed.json.serverVersion, listed.json.dir, listed.json.running], [true, s.now(), SERVER_VERSION, s.trackDir, 0]);
    for (const [file, bytes] of [
      ["fixes-2026-11-26T06-30-00-000Z.ndjson", first],
      ["fixes-2026-11-26T07-30-00-000Z.ndjson", second],
      ["fixes.ndjson", current],
      [null, current],
    ] as const) {
      const r = await s.admin({ action: "export", file });
      assert.deepEqual([r.status, r.headers.get("x-track-log")], [200, file ?? "fixes.ndjson"]);
      assert.ok(r.body.equals(bytes), String(file));
    }
    for (const file of [
      "state.json",
      "state.json.bad",
      "notes.ndjson",
      "../state.json",
      "./fixes.ndjson",
      "track/fixes.ndjson",
      "fixes.ndjson/",
      join(s.trackDir, "fixes.ndjson"),
      "fixes-2026-11-26T06-30-00-000Z.ndjson/../state.json",
      "fixes-2026-11-26T06-30-00-000Z.ndjson.bad",
      "FIXES.NDJSON",
      "fixes-x.ndjson",
      "fixes.ndjson\u0000",
      "",
      42,
      true,
      {},
      [],
    ]) {
      const r = await s.admin({ action: "export", file });
      assert.equal(r.status, 400, `${JSON.stringify(file)}: ${r.text}`);
      assert.match(r.json.error, /^file must be fixes\.ndjson or the name of a log a reset set aside/);
    }
    const gone = await s.admin({ action: "export", file: "fixes-2026-11-27T00-00-00-000Z.ndjson" });
    assert.deepEqual([gone.status, gone.json], [404, { ok: false, error: "no log named fixes-2026-11-27T00-00-00-000Z.ndjson" }]);
    const folder = await s.admin({ action: "export", file: "fixes-2026-11-26T09-00-00-000Z.ndjson" });
    assert.deepEqual([folder.status, folder.json.error], [503, "fixes-2026-11-26T09-00-00-000Z.ndjson is not a regular file"]);
  });

  test("a log that is empty, missing or not a file is said to be so", async () => {
    const s = await site({ dataDir: prepared("") });
    const empty = await s.admin({ action: "export" });
    assert.deepEqual([empty.status, empty.body.length, empty.headers.get("content-length"), empty.headers.get("x-track-log-bytes")], [200, 0, "0", "0"]);
    rmSync(s.log);
    const missing = await s.admin({ action: "export" });
    assert.deepEqual([missing.status, missing.json], [404, { ok: false, error: "no log: nothing has been stored since the last reset" }]);
    assert.deepEqual((await s.admin({ action: "export", list: true })).json.logs, []);
    mkdirSync(s.log);
    const folder = await s.admin({ action: "export" });
    assert.deepEqual([folder.status, folder.json], [503, { ok: false, error: "fixes.ndjson is not a regular file" }]);
    assert.deepEqual((await s.admin({ action: "export", list: true })).json.logs, []);
  });

  test("changes nothing: the folder holds the same files, of the same sizes, times and contents, and the status counts the same, after copies, lists and refusals", async () => {
    const s = await site({ dataDir: prepared(bigLog()) });
    s.at(T0);
    const archived = (await s.admin({ action: "reset", force: true })).json.archived;
    s.at(T0 + MIN);
    assert.equal((await s.ingest(wire(A, T0 + MIN, { pts: [pt(T0 + MIN)], head: pt(T0 + MIN) }))).status, 200);
    const look = (): unknown =>
      readdirSync(s.trackDir)
        .sort()
        .map((name) => {
          const st = statSync(join(s.trackDir, name));
          return [name, st.size, st.mtimeMs, createHash("sha256").update(readFileSync(join(s.trackDir, name))).digest("hex")];
        });
    const counts = async (): Promise<unknown> => {
      const st = (await s.admin({ action: "status" })).json;
      return { sinceBoot: st.sinceBoot, store: st.store, devices: st.devices };
    };
    const before = look();
    const countedBefore = await counts();
    assert.equal((await s.admin({ action: "export", list: true })).status, 200);
    assert.equal((await s.admin({ action: "export" })).status, 200);
    assert.equal((await s.admin({ action: "export", file: archived })).status, 200);
    assert.equal((await s.admin({ action: "export", file: "../state.json" })).status, 400);
    const held = await holdExport(s, { file: archived });
    held.abandon();
    await eventually("the copy given up", async () => (await running(s)) === 0);
    assert.deepEqual(look(), before);
    assert.deepEqual(await counts(), countedBefore);
  });
});

// ───────────────────────── the operator's command ─────────────────────────

describe("track-admin.mjs export", () => {
  test("writes the logs as the server has them into a new folder, with their sizes and lines, and overwrites nothing", async () => {
    const s = await site({ dataDir: prepared(line(batch(A, T0 - 2 * MIN, [pt(T0 - 2 * MIN)])) + line(batch(A, T0 - MIN, [pt(T0 - MIN, 1)]))) });
    const archive = readFileSync(s.log);
    s.at(T0);
    const archived = (await s.admin({ action: "reset", force: true })).json.archived;
    s.at(T0 + MIN);
    for (const t of [T0 + 50 * SEC, T0 + MIN]) assert.equal((await s.ingest(wire(A, t, { pts: [pt(t, 2)], head: pt(t, 2) }))).status, 200);
    appendFileSync(s.log, `{"rx":${T0 + MIN},"dev":"${A}"`); // a write a failure cut off
    const current = readFileSync(s.log);

    const out = join(tempDir(), "copy");
    const r1 = await cli("track-admin.mjs", ["export", "--out", out, "--base", s.base]);
    assert.equal(r1.code, 0, r1.err);
    assert.deepEqual(readdirSync(out), ["fixes.ndjson"]);
    assert.ok(readFileSync(join(out, "fixes.ndjson")).equals(current));
    assert.ok(r1.out.startsWith(`Export from ${s.base} (server ${SERVER_VERSION}) into ${out}\n`), r1.out);
    assert.match(r1.out, new RegExp(`\\n  fixes\\.ndjson +${current.length.toLocaleString("en-US")} +\\d+(\\.\\d)? (B|KB) +3\\n`));
    assert.match(r1.out, /fixes\.ndjson ends part way through a line/);
    assert.match(r1.out, /1 log\(s\) set aside by a reset are there too: add --archived/);
    assert.match(r1.out, /GPX, CSV and a timeline of a log: node server\/scripts\/track-log\.mjs \S+fixes\.ndjson\n$/);

    const r2 = await cli("track-admin.mjs", ["export", "--archived", "--out", out, "--base", s.base]);
    assert.equal(r2.code, 1);
    // Before it acts the command names the server, and what named it.
    const named = `Server: ${s.base} (from --base)\n`;
    assert.ok(r2.err.startsWith(named), r2.err);
    assert.match(r2.err.slice(named.length), /^Nothing was exported: .+ holds fixes\.ndjson already\. Name another folder with --out\.\n$/);
    assert.deepEqual(readdirSync(out), ["fixes.ndjson"]);

    const out2 = join(tempDir(), "both");
    const r3 = await cli("track-admin.mjs", ["export", "--archived", "--out", out2, "--base", s.base]);
    assert.equal(r3.code, 0, r3.err);
    assert.deepEqual(readdirSync(out2).sort(), [archived, "fixes.ndjson"].sort());
    assert.ok(readFileSync(join(out2, archived)).equals(archive));
    assert.match(r3.out, new RegExp(`\\n  ${archived.replace(/\./g, "\\.")} +${archive.length} +\\d+(\\.\\d)? (B|KB) +2\\n`));

    // Without --out: a new folder here, named after the server's time.
    const here = tempDir();
    const r4 = await cli("track-admin.mjs", ["export", "--base", s.base], { cwd: here });
    assert.equal(r4.code, 0, r4.err);
    assert.deepEqual(readdirSync(here), ["track-export-2026-11-26T06-31-00Z"]);
    assert.match(r4.out, /track-log\.mjs track-export-2026-11-26T06-31-00Z\/fixes\.ndjson\n$/);
  });

  test("says so when the server is older than 1.0.10 or holds no log, and refuses its options elsewhere", async () => {
    const old = express();
    old.post("/api/track/admin", (_req, res) => {
      res.status(400).json({ ok: false, error: "unknown action" });
    });
    const server = old.listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    const out = join(tempDir(), "x");
    const r = await cli("track-admin.mjs", ["export", "--out", out, "--base", `http://127.0.0.1:${(server.address() as AddressInfo).port}`]);
    assert.equal(r.code, 1);
    assert.match(r.err, /HTTP 400: unknown action\nthis server is older than 1\.0\.10, which brought export/);
    assert.equal(existsSync(out), false);

    const s = await site({ dataDir: prepared("") });
    rmSync(s.log);
    const nothing = await cli("track-admin.mjs", ["export", "--out", out, "--base", s.base]);
    assert.equal(nothing.code, 1);
    const named = `Server: ${s.base} (from --base)\n`;
    assert.ok(nothing.err.startsWith(named), nothing.err);
    assert.match(nothing.err.slice(named.length), /^Nothing to export at .+: no log has been stored since the last reset\.\n$/);
    assert.equal(existsSync(out), false);

    const misuse = await cli("track-admin.mjs", ["status", "--archived", "--base", s.base]);
    assert.deepEqual([misuse.code, misuse.err], [2, "--out and --archived go with export only\n"]);
    const words = await cli("track-admin.mjs", ["export", "file=fixes.ndjson", "--base", s.base]);
    assert.equal(words.code, 2);
  });
});

// ───────────────────────── the converter ─────────────────────────

/** A message as the phone sent a stored batch. */
const asSent = (b: StoredBatch, over: Record<string, unknown> = {}): Record<string, unknown> =>
  wire(b.dev, b.sentAt, { run: b.run, driver: b.driver, ev: b.ev, pts: b.pts, ...(b.st ? { st: b.st } : {}), ...over });

describe("track-log.mjs: GPX, CSV and a timeline of a stored log", () => {
  const CA = displayCode(A);
  const CB = displayCode(B);
  let logFile = "";
  let lines: string[] = [];
  /** The windows put on the drive (see before()). */
  let hideAt = 0;
  let showAt = 0;
  let bgFrom = 0;
  let bgTo = 0;
  let sleepFrom = 0;
  let sleepTo = 0;

  before(async () => {
    // Two phones over the first 20 miles of the plan route, the spare a minute behind, each with a
    // ten-minute fuel stop at mile 10, where Sam takes the wheel; Stop pressed at the end. Before
    // the stop the spare's Share live is off for six minutes, then the tracker phone lets its screen
    // sleep for two; after it the spare's app is in the background for two.
    const some = { plan: PLAN, toMile: 20, fixEveryS: 5, flushS: 10, hbS: 30, stops: [{ mi: 10, durS: 600 }] };
    const a = simulateDrive({ ...some, dev: A, changes: [{ name: "Sam", mi: 10, afterS: 60 }], end: { stopPressAfterS: 60, tailS: 120 } });
    const b = simulateDrive({ ...some, dev: B, departT: PLAN.depart + MIN, offsetM: { north: 3, east: 2 }, end: { tailS: 120 } });
    hideAt = b.timeAtMile(2);
    showAt = hideAt + 6 * MIN;
    sleepFrom = a.timeAtMile(5);
    sleepTo = sleepFrom + 2 * MIN;
    bgFrom = b.timeAtMile(12);
    bgTo = bgFrom + 2 * MIN;
    assert.ok(
      showAt < sleepFrom && sleepTo < a.stops[0].t0 && b.stops[0].t1 < bgFrom && bgTo < a.arriveT,
      "the windows fall in the order the timeline test reads them in"
    );
    const s = await site({ dataDir: prepared("", [A, B], PLAN.depart - HOUR) });
    let hidden = false;
    let lastRx = 0;
    for (const batch of mergeBatches(a.batches, b.batches)) {
      if (batch.dev === B && !hidden && batch.sentAt >= hideAt) {
        // The switch goes off: the phone says so once, then records and sends nothing until it is back on.
        hidden = true;
        lastRx = Math.max(lastRx, hideAt + 100);
        s.at(lastRx);
        const hide = await s.ingest(wire(B, hideAt, { share: false, run: batch.run, driver: batch.driver, st: batch.st }));
        assert.equal(hide.status, 200, hide.text);
      }
      if (batch.dev === B && batch.sentAt >= hideAt && batch.sentAt < showAt) continue;
      let body: Record<string, unknown>;
      if (batch.dev === B && batch.sentAt >= bgFrom && batch.sentAt < bgTo) {
        body = asSent(batch, { st: { ...batch.st, fg: false }, pts: batch.pts.map((p) => [...p.slice(0, 6), 1]) });
      } else if (batch.dev === A && batch.sentAt >= sleepFrom && batch.sentAt < sleepTo) body = asSent(batch, { st: { ...batch.st, awake: false } });
      else body = asSent(batch);
      lastRx = Math.max(lastRx, batch.rx);
      s.at(lastRx);
      const r = await s.ingest(body);
      assert.equal(r.status, 200, r.text);
    }
    lines = readFileSync(s.log, "utf8").split("\n").filter((l) => l !== "");
    // A retry after a failed write leaves a batch on two lines; and a write cut off leaves a torn last line.
    const twice = lines.find((l) => JSON.parse(l).dev === A && JSON.parse(l).pts.length === 2) as string;
    logFile = join(tempDir(), "fixes.ndjson");
    writeFileSync(logFile, `${lines.join("\n")}\n${twice}\n{"rx":${T0},"dev":"${A}","sen`);
  });

  /** Distinct fixes of one phone in the lines, by time. */
  const fixesOf = (dev: string): Map<number, WirePoint> => {
    const m = new Map<number, WirePoint>();
    for (const l of lines) {
      const b = JSON.parse(l);
      if (b.dev !== dev) continue;
      for (const p of b.pts) if (!m.has(p[0])) m.set(p[0], p);
    }
    return m;
  };

  test("the GPX: every fix once, one track per phone by its code, a new segment after each gap, the presses as waypoints, and no device id", async () => {
    const out = tempDir();
    const done = await trackLog.convertFile(logFile, { out });
    const gpx = readFileSync(join(out, "fixes.gpx"), "utf8");
    assert.equal(done.files.gpx, join(out, "fixes.gpx"));
    assert.ok(gpx.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="CannonballTracker track-log.mjs" xmlns="http://www.topografix.com/GPX/1/1"'));
    assert.ok(gpx.endsWith("</gpx>\n"));
    for (const tag of ["trk", "trkseg", "trkpt", "wpt", "metadata", "extensions", "gpxtpx:TrackPointExtension"]) {
      assert.equal(gpx.split(`<${tag}>`).length + gpx.split(`<${tag} `).length - 2, gpx.split(`</${tag}>`).length - 1, `<${tag}> opened and closed alike`);
    }
    const tracks = gpx.split("<trk>").slice(1);
    assert.deepEqual(tracks.map((t) => /^<name>(.+?)<\/name>/.exec(t)?.[1]), [`Phone ${CA}`, `Phone ${CB}`]);
    for (const [i, dev] of [A, B].entries()) {
      const want = [...fixesOf(dev).values()].sort((x, y) => x[0] - y[0]);
      const got = [...tracks[i].matchAll(/<trkpt lat="([^"]+)" lon="([^"]+)"><time>([^<]+)<\/time>/g)].map((m) => [Date.parse(m[3]), Number(m[1]), Number(m[2])]);
      assert.deepEqual(got, want.map((p) => [p[0], p[1], p[2]]), `${dev}: every fix once, in time order`);
    }
    // A: one gap (the stop). B: the stop, and the two minutes its Share live was off.
    assert.deepEqual(tracks.map((t) => t.split("<trkseg>").length - 1), [2, 3]);
    const waypoints = [...gpx.matchAll(/<wpt [^>]+><time>([^<]+)<\/time><name>([^<]+)<\/name>/g)].map((m) => m[2]);
    assert.deepEqual(waypoints, [`Start pressed (${CA})`, `Start pressed (${CB})`, `driver: Sam (${CA})`, `Stop pressed (${CA})`]);
    assert.match(gpx, /<gpxtpx:TrackPointExtension><gpxtpx:speed>[\d.]+<\/gpxtpx:speed><gpxtpx:course>[\d.]+<\/gpxtpx:course><\/gpxtpx:TrackPointExtension>/);
    for (const file of Object.values(done.files) as string[]) {
      const text = readFileSync(file, "utf8");
      assert.ok(!text.includes(A) && !text.includes(B), `${file} names phones by their codes only`);
    }
  });

  test("the CSV: a row per fix in time order, with the phone's background flag, the driver, Share live and the line it came from", async () => {
    const out = tempDir();
    await trackLog.convertFile(logFile, { out });
    const [head, ...rows] = readFileSync(join(out, "fixes.csv"), "utf8").trimEnd().split("\n").map((r) => r.split(","));
    assert.deepEqual(head, trackLog.CSV_COLUMNS);
    const col = (name: string): number => head.indexOf(name);
    assert.equal(rows.length, fixesOf(A).size + fixesOf(B).size);
    const times = rows.map((r) => Number(r[col("t_ms")]));
    assert.deepEqual(times, [...times].sort((x, y) => x - y));
    for (const r of rows) {
      const t = Number(r[col("t_ms")]);
      assert.equal(r[col("time_utc")], new Date(t).toISOString());
      assert.match(r[col("local_time")], /^2026-11-26 0\d:\d\d:\d\d EST$/);
      const background = r[col("phone")] === CB && t >= bgFrom - 10 * SEC && t < bgTo;
      if (r[col("background")] === "1") assert.ok(background, `background flag at ${t}`);
      const line = lines[Number(r[col("log_line")]) - 1];
      assert.ok(JSON.parse(line).pts.some((p: WirePoint) => p[0] === t), "log_line is the line of the fix");
    }
    assert.ok(rows.some((r) => r[col("background")] === "1"));
    assert.ok(rows.some((r) => r[col("phone")] === CA && r[col("driver")] === "Sam"));
    assert.ok(rows.every((r) => r[col("share_live")] === "1"));
  });

  test("the timeline: presses, drivers, Share live and what the phones said of themselves, in order, with the skipped lines", async () => {
    const out = tempDir();
    await trackLog.convertFile(logFile, { out });
    const text = readFileSync(join(out, "fixes-timeline.txt"), "utf8");
    const held = (JSON.parse(lines.find((l) => JSON.parse(l).dev === A && JSON.parse(l).pts.length === 2) as string).pts as WirePoint[]).length;
    assert.match(text, new RegExp(`^Live tracker log fixes\\.ndjson\\n  ${(lines.length + 2).toLocaleString("en-US")} lines, `));
    assert.match(text, new RegExp(`; 2 phone\\(s\\), ${(fixesOf(A).size + fixesOf(B).size).toLocaleString("en-US")} fixes \\(${held} more held twice, counted once\\), 4 trip events\\n`));
    assert.match(text, new RegExp(`\\n  1 line\\(s\\) skipped: line ${lines.length + 2} \\(not JSON, and the last line ends without a newline`));
    assert.match(text, /\n  times in America\/New_York, by the phones' clocks;/);
    assert.match(text, new RegExp(`\\n  ${CA} +${fixesOf(A).size.toLocaleString("en-US")} +Thu, Nov 26, 2:00:\\d\\d AM EST`));
    const order = [
      [CA, "first message in this log: Share live on, app in the foreground, location permission \"always\""],
      [CA, "Start pressed"],
      [CB, "Start pressed"],
      [CB, /^no fix for 6 min \d+ s, until .+ \(Share live was off\)$/],
      [CB, "Share live switched OFF (the car leaves the public map while it is off)"],
      [CB, "Share live switched ON"],
      [CA, "phone: screen allowed to sleep"],
      [CA, "phone: screen kept awake again"],
      [CA, /^no fix for 1\d min/],
      [CA, "driver: Sam"],
      [CB, "phone: app in the BACKGROUND"],
      [CB, "phone: app in the foreground again"],
      [CA, "Stop pressed"],
    ] as const;
    const entries = text.split("\nTimeline\n")[1].trimEnd().split("\n").map((l) => /^ {2}(\w{3}, \w{3} \d+, [\d:]+ [AP]M EST) {2}(\w{6}) {2}(.+)$/.exec(l));
    assert.ok(entries.every(Boolean), "every entry: time, phone, text");
    let from = 0;
    for (const [code, what] of order) {
      const i = entries.findIndex((e, k) => k >= from && e?.[2] === code && (typeof what === "string" ? e[3] === what : what.test(e?.[3] ?? "")));
      assert.ok(i >= 0, `${code} ${what} after entry ${from}:\n${text}`);
      from = i + 1;
    }
  });

  test("a new run starts a new track segment, and the way back to its start is not counted as driven", async () => {
    const run1 = { id: T0, active: true };
    const run2 = { id: T0 + 80 * SEC, active: true };
    const north = (i: number): WirePoint => [T0 + i * 5 * SEC, 40 + i * 0.001, -74, 10, 5, 0, 0];
    const file = join(tempDir(), "two-runs.ndjson");
    writeFileSync(
      file,
      [
        line(batch(A, T0 + 10 * SEC, [north(0), north(1)], { run: run1, ev: [{ t: T0, type: "start" }] })),
        line(batch(A, T0 + 20 * SEC, [north(2), north(3)], { run: run1 })),
        // A minute later Start is pressed again, back where the first run began.
        line(batch(A, T0 + 90 * SEC, [[T0 + 80 * SEC, 40, -74, 0, 5, null, 0], [T0 + 85 * SEC, 40.0005, -74, 1, 5, 0, 0]], { run: run2, ev: [{ t: T0 + 80 * SEC, type: "start" }] })),
      ].join("")
    );
    const done = await trackLog.convertFile(file);
    assert.deepEqual([done.gpx.segments, done.gpx.points, done.gpx.waypoints], [2, 6, 2]);
    // Three steps of 0.001° north and one of 0.0005°, about 111.2 m a thousandth: not the 333 m back.
    const along = done.model.phones[0].alongM;
    assert.ok(Math.abs(along - 3.5 * 111.195) < 1, String(along));
  });

  test("the same files whatever the computer's time zone; --tz moves the timeline and the CSV's local time, not the GPX", async () => {
    const outs: string[] = [];
    for (const tz of ["Asia/Kolkata", "America/Los_Angeles", "UTC"]) {
      const out = tempDir();
      const r = await cli("track-log.mjs", [logFile, "--out", out], { env: { TZ: tz } });
      assert.equal(r.code, 0, r.err);
      outs.push(out);
    }
    for (const name of ["fixes.gpx", "fixes.csv", "fixes-timeline.txt"]) {
      const files = outs.map((o) => readFileSync(join(o, name)));
      assert.ok(files.every((f) => f.equals(files[0])), name);
    }
    const kolkata = tempDir();
    const r = await cli("track-log.mjs", [logFile, "--out", kolkata, "--tz", "Asia/Kolkata", "--gap", "20"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /fixes\.gpx +\d+(\.\d)? (KB|MB) +2 track\(s\), 2 segment\(s\), \d+ points, 4 waypoints\n/);
    assert.match(readFileSync(join(kolkata, "fixes-timeline.txt"), "utf8"), /\n {2}Thu, Nov 26, 12:3\d:\d\d PM GMT\+5:30 {2}/);
    assert.match(readFileSync(join(kolkata, "fixes.csv"), "utf8"), /,2026-11-26 12:3\d:\d\d GMT\+5:30,/);
    assert.notEqual(readFileSync(join(kolkata, "fixes.gpx"), "utf8"), readFileSync(join(outs[0], "fixes.gpx"), "utf8"), "only the gap changes the GPX");
    const bad = await cli("track-log.mjs", [logFile, "--tz", "Mars/Olympus"]);
    assert.deepEqual([bad.code, bad.err], [2, '--tz: "Mars/Olympus" is not a time zone (try America/New_York) (try --help)\n']);
    const none = await cli("track-log.mjs", [join(tempDir(), "missing.ndjson")]);
    assert.equal(none.code, 1);
    assert.match(none.err, /missing\.ndjson: no such file\n$/);
  });
});

// ───────────────────────── a drive through the phones' endpoint ─────────────────────────

describe("replay-track.mjs", () => {
  const DEV = "replay-test-device-0001";

  test("plain http goes to this computer only, and a stored log as well", async () => {
    for (const base of ["http://track.example.test", "http://192.168.1.10:8787"]) {
      const r = await cli("replay-track.mjs", ["--base", base]);
      assert.deepEqual(
        [r.code, r.err],
        [2, "plain http goes to a tracker on this computer only (localhost, 127.0.0.1 or [::1]); a deployed one is sent to over https (try --help)\n"],
        base
      );
    }
    // A stored log holds real phones' messages: refused before anything is read or asked.
    const log = await cli("replay-track.mjs", ["--base", "https://tracker.example.test", "--log", join(tempDir(), "missing.ndjson")]);
    assert.deepEqual([log.code, log.out], [1, ""]);
    assert.match(log.err, /^Nothing was sent: a stored log is never sent to a deployed server: it holds real phones' ids and old send times/);
  });

  test("a deployed server takes nothing without its name as the word, and is told how to clean up", async () => {
    // The command itself, with the server's status and the uploads in the test's hands: no network.
    const replay = await import(new URL("../scripts/replay-track.mjs", import.meta.url).href);
    const shipped = loadTrackPlan();
    assert.ok(shipped);
    const now = Date.now();
    // A run of the team's own a month away: its window closed now, no run, no phone on the road.
    const depart = now + 30 * 24 * HOUR;
    const status: any = {
      ok: true, now, start: null, liveFrom: depart - 3 * HOUR, liveUntil: depart + 72 * HOUR, devices: [],
      plan: { rev: shipped.rev, depart, sample: false }, overrides: { liveFrom: null, liveUntil: null, note: null },
    };
    const sent: any[] = [];
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      readStatus: async () => ({ status, error: null, noKey: false }),
      deliver: async (_base: string, _key: string, body: any) => (sent.push(body), { status: 200, reply: { ok: true, pub: "armed" }, waits: 0 }),
      out: (line: string) => void out.push(line),
      err: (line: string) => void err.push(line),
    };
    const args = ["--base", "https://tracker.example.test", "--minutes", "2"];
    assert.equal(await replay.main(args, io), 1);
    assert.equal(sent.length, 0, "nothing without the word");
    const said = out.join("\n");
    assert.match(said, /^This sends a made-up drive \(2 min of the central route, as replay-track-device-01\) to tracker\.example\.test\.\nThe public page there will NOT show it: its public window opens only .+\. A preview link shows it\.\n/);
    assert.ok(
      said.includes(
        "The log stored there will hold the made-up fixes until you run:\n  node server/scripts/track-admin.mjs reset force=true confirm=ARCHIVE --base https://tracker.example.test\n" +
          'then:\n  node server/scripts/track-admin.mjs unapprove replay-track-device-01 --base https://tracker.example.test\n"status" must then show the default window, no banner, and no fixes.'
      ),
      said
    );
    assert.match(said, /\nIf that is what you want, type exactly:\n {2}node server\/scripts\/replay-track\.mjs --base https:\/\/tracker\.example\.test --minutes 2 --confirm tracker\.example\.test$/);
    // Another word: nothing either.
    assert.equal(await replay.main([...args, "--confirm", "tracker.example.org"], io), 1);
    assert.equal(sent.length, 0);
    assert.equal(err.at(-1), "Nothing was sent: --confirm tracker.example.org is not tracker.example.test, the server it would go to");
    // The word: the drive goes, as the app sends it, and the clean-up is said once more.
    out.length = 0;
    assert.equal(await replay.main([...args, "--confirm", "tracker.example.test"], io), 0);
    assert.ok(sent.length > 2 && sent.every((b) => b.dev === "replay-track-device-01"), String(sent.length));
    assert.ok(out.join("\n").includes("node server/scripts/track-admin.mjs reset force=true confirm=ARCHIVE --base https://tracker.example.test"));
    // A run on its page by now: nothing more goes, whatever the word.
    sent.length = 0;
    status.start = now - HOUR;
    assert.equal(await replay.main([...args, "--confirm", "tracker.example.test"], io), 1);
    assert.equal(sent.length, 0);
    assert.match(err.at(-1) ?? "", /^Nothing was sent: a run is on the public page there/);
  });

  test("--realtime under a test banner: the drive's own run on the public page does not stop it; another run does", async () => {
    const replay = await import(new URL("../scripts/replay-track.mjs", import.meta.url).href);
    const shipped = loadTrackPlan();
    assert.ok(shipped);
    // The command's clock, moved on by its own waits: three minutes of driving take no time here.
    let clock = Date.now();
    // A run of the team's own a month away; the window opened by hand a minute ago, under a test banner.
    const window = { liveFrom: clock - MIN, liveUntil: clock + 6 * HOUR };
    const fresh = (): any => ({
      ok: true, now: clock, start: null, ...window, devices: [],
      plan: { rev: shipped.rev, depart: clock + 30 * 24 * HOUR, sample: false }, overrides: { ...window, note: "Test in progress. This is not the real run." },
    });
    let status = fresh();
    /** The start of a run that is not the drive's, put on the page with the drive's Start; null: the drive's own. */
    let other: number | null = null;
    let reads = 0;
    const sent: any[] = [];
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      now: () => clock,
      sleep: async (ms: number) => void (clock += ms),
      readStatus: async () => (reads++, { status: { ...status, now: clock }, error: null, noKey: false }),
      deliver: async (_base: string, _key: string, body: any) => {
        sent.push(body);
        // As the server: a Start inside the window puts the run on the page, and the phone is on that run.
        const press = body.ev?.find((e: any) => e.type === "start");
        if (press) status = { ...status, start: other ?? press.t, devices: [{ id: body.dev, code: "REPLAY", approved: true, run: body.run }] };
        return { status: 200, reply: { ok: true, pub: "live" }, waits: 0 };
      },
      out: (line: string) => void out.push(line),
      err: (line: string) => void err.push(line),
    };
    const args = ["--base", "https://tracker.example.test", "--minutes", "3", "--realtime"];
    assert.equal(await replay.main(args, io), 1);
    assert.match(out.join("\n"), /\nThe public page there WILL show it, under the banner "Test in progress\. This is not the real run\."\.\n/);
    // With the word: the status is read before the drive and at each of its three minutes, and
    // every upload goes, the run on the page being the drive's own.
    assert.equal(await replay.main([...args, "--confirm", "tracker.example.test"], io), 0, err.join("\n"));
    assert.deepEqual([reads, sent.length], [5, 19], "read once for the words, once before the drive, three times on the way; the first word and 18 uploads");
    // Another run on the page: the drive stops at the next look, a minute in.
    status = fresh();
    other = clock - HOUR;
    sent.length = 0;
    assert.equal(await replay.main([...args, "--confirm", "tracker.example.test"], io), 1);
    assert.match(err.at(-1) ?? "", /^Stopped after 5 of 18 uploads: a run is on the public page there \(started .+\): a made-up drive would be taken for it$/);
    assert.equal(sent.length, 6);
  });

  test("a drive goes in as the app sends it (once its phone is approved) and comes out of export and track-log whole", async () => {
    const s = await site({ realClock: true });
    const args = ["--base", s.base, "--dev", DEV, "--minutes", "3", "--change", "Sam@1.5", "--background", "1-2", "--stop", "--hide"];
    const first = await cli("replay-track.mjs", args);
    assert.equal(first.code, 3, first.err);
    assert.match(first.err, new RegExp(`device ${DEV} is not approved there.+\\n  node server/scripts/track-admin\\.mjs approve ${DEV} --local\\n$`, "s"));
    assert.equal((await s.admin({ action: "approve", id: DEV })).status, 200);
    const sent = await cli("replay-track.mjs", args);
    assert.equal(sent.code, 0, sent.err);
    assert.match(sent.out, /^Sending 3 min of the central route \(mile 0 to [\d.]+\) as replay-test-device-0001 to http:\/\/127\.0\.0\.1:\d+: 37 fixes in \d+ uploads; Start, driver Joe, Sam from minute 1\.5, app in the background from minute 1 to 2, Stop, Share live off\n/);

    const stored = readFileSync(s.log, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
    assert.equal(new Set(stored.flatMap((b) => b.pts.map((p: WirePoint) => p[0]))).size, 37);
    assert.deepEqual(stored.flatMap((b) => b.ev.map((e: any) => (e.name ? `${e.type} ${e.name}` : e.type))), ["start", "driver Joe", "driver Sam", "stop"]);
    assert.equal(stored.at(-1).share, false);

    const copy = join(tempDir(), "copy");
    const exported = await cli("track-admin.mjs", ["export", "--out", copy, "--base", s.base]);
    assert.equal(exported.code, 0, exported.err);
    assert.ok(readFileSync(join(copy, "fixes.ndjson")).equals(readFileSync(s.log)));
    const converted = await trackLog.convertFile(join(copy, "fixes.ndjson"));
    assert.deepEqual([converted.gpx.tracks, converted.gpx.points, converted.gpx.waypoints, converted.log.bad.length], [1, 37, 4, 0]);
    const timeline = readFileSync(join(copy, "fixes-timeline.txt"), "utf8");
    for (const what of ["Start pressed", "driver: Joe", "driver: Sam", "phone: app in the BACKGROUND", "phone: app in the foreground again", "Stop pressed", "Share live switched OFF"]) {
      assert.ok(timeline.includes(`  ${displayCode(DEV)}  ${what}`), `${what}:\n${timeline}`);
    }
  });

  test("the key it sends: the upload key where the server asks for one; a wrong key, or a server with no key, is told what to do", async () => {
    const INGEST = "replay-test-upload-key-0123456789abcdef";
    const keyed = await site({ realClock: true, env: { NODE_ENV: "production", TRACK_INGEST_KEY: INGEST } });
    const args = ["--base", keyed.base, "--dev", DEV, "--minutes", "1"];
    // Taken, so the server says what it says to any phone it does not know yet: approve it.
    const right = await cli("replay-track.mjs", args, { env: { TRACK_INGEST_KEY: INGEST } });
    assert.equal(right.code, 3, right.err);
    assert.match(right.err, /not approved there/);
    // The upload key goes first where both are set (the app's key here is wrong on purpose).
    const both = await cli("replay-track.mjs", args, { env: { TRACK_INGEST_KEY: INGEST, API_ACCESS_KEY: "not-this-server's-app-key" } });
    assert.equal(both.code, 3, both.err);
    const wrong = await cli("replay-track.mjs", args, { env: { TRACK_INGEST_KEY: `${INGEST}x` } });
    assert.deepEqual([wrong.code, wrong.err], [1, "HTTP 401: unauthorized (the key here must match the server's: TRACK_INGEST_KEY or API_ACCESS_KEY)\n"]);
    // A server with no key and not in development mode: said at once, not waited out.
    const closed = await site({ realClock: true, env: { NODE_ENV: "production" } });
    const t0 = Date.now();
    const none = await cli("replay-track.mjs", ["--base", closed.base, "--dev", DEV, "--minutes", "1"]);
    assert.deepEqual(
      [none.code, none.err],
      [1, 'HTTP 503: ingest not configured (the server has no key and is not in development mode: start it with "npm run dev", or set a key)\n']
    );
    assert.ok(Date.now() - t0 < 10_000, "it did not wait for the server to change its mind");
    for (const r of [right, both, wrong, none]) assert.ok(!`${r.out}${r.err}`.includes(INGEST), "the key is never printed");
  });

  test("an upload the server asks to wait (429, 503) is sent again, as the phone sends it, and nothing is lost", async () => {
    const dev = "replay-test-device-0002";
    const s = await site({ realClock: true, dataDir: prepared("", [dev], Date.now() - HOUR) });
    // In front of the tracker: every third upload is turned away, now as too many, now as unavailable.
    const front = express();
    front.use(express.text({ type: () => true, limit: "1mb" }));
    let seen = 0;
    let refused = 0;
    front.post("/api/track/ingest", async (req, res) => {
      seen++;
      if (seen % 3 === 0) {
        refused++;
        res.setHeader("Retry-After", "0.05");
        res.status(seen % 2 === 0 ? 503 : 429).json({ ok: false, error: "busy" });
        return;
      }
      const r = await fetch(`${s.base}/api/track/ingest`, { method: "POST", headers: { "content-type": "application/json" }, body: req.body });
      // The tracker behind may ask it to wait as well: it takes 30 uploads a second, and without
      // --realtime the replay sends them as fast as they are answered. That one is sent again too.
      if (r.status === 429 || r.status === 503) refused++;
      res.status(r.status).type("application/json").send(await r.text());
    });
    const server = front.listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    const r = await cli("replay-track.mjs", ["--base", `http://127.0.0.1:${(server.address() as AddressInfo).port}`, "--dev", dev, "--minutes", "5"]);
    assert.equal(r.code, 0, r.err);
    // 5 minutes: 61 fixes in 30 uploads, and the first word before them.
    assert.equal(seen, 31 + refused);
    assert.match(r.out, new RegExp(`\\n30 uploads answered 200 \\(\\d+ sent again after the server asked them to wait, as a phone does\\);`));
    const stored = readFileSync(s.log, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
    const times = stored.flatMap((b) => b.pts.map((p: WirePoint) => p[0]));
    assert.deepEqual([times.length, new Set(times).size], [61, 61], "every fix stored, and each once");
  });

  test("--log sends a stored log again: the copy has the same fixes and presses, so the same GPX", async () => {
    const one = await site({ realClock: true, dataDir: prepared("", [DEV], Date.now() - HOUR) });
    const drove = await cli("replay-track.mjs", ["--base", one.base, "--dev", DEV, "--minutes", "4", "--change", "Ann@2", "--stop"]);
    assert.equal(drove.code, 0, drove.err);
    const two = await site({ realClock: true, dataDir: prepared("", [DEV], Date.now() - HOUR) });
    const again = await cli("replay-track.mjs", ["--base", two.base, "--log", one.log]);
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /^Sending the \d+ batches of .+fixes\.ndjson \(1 phone\(s\)\) to http:\/\/127\.0\.0\.1:\d+\n/);
    const gpx = async (log: string): Promise<string> => (await trackLog.convertFile(log, { out: tempDir() })).gpx.text;
    assert.equal(await gpx(two.log), await gpx(one.log));
  });
});
