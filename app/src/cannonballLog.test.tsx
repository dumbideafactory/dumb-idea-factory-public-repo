/**
 * The phone's activity log (cannonballLog.ts): one JSON line per event, one file per local
 * day, about 50 MB in total with the oldest days dropped first, and never in the way of
 * tracking. The real module runs here against an in-memory expo-file-system
 * (testing/fakeFileSystem.ts) that behaves like the iOS one where the log depends on it.
 *
 * Every test starts a fresh JS runtime (jest.resetModules), as a relaunch of the app
 * would; the fake disk lives outside the module registry, so it survives that, as the
 * phone's disk does. Times are local wall-clock times, so the day files are named the
 * same in any time zone.
 */
jest.mock("expo-file-system", () => require("./testing/fakeFileSystem").fakeModule());
jest.mock("@react-native-async-storage/async-storage", () =>
  require("@react-native-async-storage/async-storage/jest/async-storage-mock")
);
const mockPost = jest.fn();
jest.mock("./api", () => ({
  postTrackBatch: (...args: unknown[]) => mockPost(...args),
}));

import {
  LOG_DIR_URI,
  SHARE_DIR_URI,
  disk,
  logFile,
  logFileNames,
  resetDisk,
  seedLogFile,
} from "./testing/fakeFileSystem";

type Log = typeof import("./cannonballLog");
type Uplink = typeof import("./cannonballUplink");

const MB = 1024 * 1024;

/** A local wall-clock moment (month 1..12). */
const local = (mo: number, d: number, h = 12, mi = 0, s = 0, ms = 0) =>
  new Date(2026, mo - 1, d, h, mi, s, ms).getTime();

let clock = local(11, 26, 1, 30);
const setNow = (t: number) => {
  clock = t;
};

/** Let the log's write (a microtask) and anything else already scheduled run. */
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A fresh JS runtime: the log (and the uplink, from the same registry). */
function boot(): { log: Log; uplink: Uplink } {
  jest.resetModules();
  return {
    log: require("./cannonballLog") as Log,
    uplink: require("./cannonballUplink") as Uplink,
  };
}

/** The complete JSON lines of a day file (a torn line from a failed write is skipped). */
function lines(name: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const raw of (logFile(name) ?? "").split("\n")) {
    if (!raw) continue;
    try {
      out.push(JSON.parse(raw));
    } catch {
      // half a line left by a failed write
    }
  }
  return out;
}

const events = (name: string) => lines(name).map((l) => l.ev);

beforeEach(() => {
  resetDisk();
  setNow(local(11, 26, 1, 30));
  jest.spyOn(Date, "now").mockImplementation(() => clock);
  mockPost.mockReset();
});

afterEach(() => {
  jest.restoreAllMocks();
});

// ───────────────────────────── lines and day files ─────────────────────────────

describe("lines and day files", () => {
  test("one JSON line per event, in the file of the phone's local date", async () => {
    const { log } = boot();
    log.logEvent("start", { run: 123, driver: "Joe" });
    expect(logFileNames()).toEqual([]); // queued: the write follows the caller's code
    await turn();
    expect(logFileNames()).toEqual(["2026-11-26.log"]);
    const [open, start] = lines("2026-11-26.log");
    expect(open).toMatchObject({ ev: "log", open: true }); // a new JS runtime
    expect(start).toEqual({
      t: local(11, 26, 1, 30),
      at: expect.stringMatching(/^2026-11-26T01:30:00\.000[+-]\d\d:\d\d$/),
      ev: "start",
      run: 123,
      driver: "Joe",
    });
    // The local time and its offset describe the same instant as t.
    expect(Date.parse(start.at as string)).toBe(start.t);
  });

  test("the lines of one moment go out in one write; empty fields are left out", async () => {
    const { log } = boot();
    for (let i = 0; i < 5; i++) {
      log.logEvent("fix", { i, gone: undefined, bad: Number.NaN, list: [1, "a", undefined] });
    }
    await turn();
    expect(disk().writes).toHaveLength(1);
    const fixes = lines("2026-11-26.log").filter((l) => l.ev === "fix");
    expect(fixes.map((l) => l.i)).toEqual([0, 1, 2, 3, 4]);
    expect(fixes[0]).not.toHaveProperty("gone");
    expect(fixes[0].bad).toBeNull();
    expect(fixes[0].list).toEqual([1, "a", null]);
  });

  test("appends: a later runtime adds to the day's file and never overwrites it", async () => {
    let { log } = boot();
    log.logEvent("a");
    await turn();
    ({ log } = boot()); // the app was killed and relaunched
    log.logEvent("b");
    await turn();
    expect(events("2026-11-26.log")).toEqual(["log", "a", "log", "b"]);
  });

  test("a new local day starts a new file, even inside one batch", async () => {
    const { log } = boot();
    setNow(local(11, 26, 23, 59, 59, 900));
    log.logEvent("before");
    setNow(local(11, 27, 0, 0, 0, 100));
    log.logEvent("after");
    await turn();
    expect(logFileNames()).toEqual(["2026-11-26.log", "2026-11-27.log"]);
    expect(events("2026-11-26.log")).toEqual(["log", "before"]);
    expect(events("2026-11-27.log")).toEqual(["after"]);
  });

  test("plain ASCII on disk, and the same text when it is read back", async () => {
    const { log } = boot();
    log.logEvent("driver", { name: "José", note: "O’Brien 🏁\nnext" });
    await turn();
    const text = logFile("2026-11-26.log")!;
    expect(/^[\x20-\x7e\n]*$/.test(text)).toBe(true);
    expect(lines("2026-11-26.log")[1]).toMatchObject({ name: "José", note: "O’Brien 🏁\nnext" });
  });

  test("long text is cut short; logEvent never throws, whatever it is handed", async () => {
    const { log } = boot();
    const evil: Record<string, unknown> = {};
    Object.defineProperty(evil, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter");
      },
    });
    expect(() => log.logEvent("x", evil as never)).not.toThrow();
    expect(() => log.logEvent(42 as never, null as never)).not.toThrow();
    log.logEvent("long", { text: "y".repeat(5000) });
    expect(() => log.logFlush()).not.toThrow();
    await turn();
    const [, odd, long] = lines("2026-11-26.log");
    expect(odd.ev).toBe("?");
    expect((long.text as string).length).toBe(301); // 300 characters and an ellipsis
    expect(log.logStats().lost).toBe(1); // the line that could not be built
  });

  test("a runaway burst inside one JS task keeps the newest 2000 lines", async () => {
    const { log } = boot();
    for (let i = 0; i < 2100; i++) log.logEvent("n", { i });
    await turn();
    const kept = lines("2026-11-26.log").filter((l) => l.ev === "n");
    expect(kept).toHaveLength(2000);
    expect(kept[0].i).toBe(100);
    expect(log.logStats()).toMatchObject({ written: 2000, lost: 100 });
  });
});

// ───────────────────────────── the 50 MB cap ─────────────────────────────

describe("the 50 MB cap", () => {
  test("a write that would go past 50 MB deletes the oldest days first", async () => {
    seedLogFile("2026-11-20.log", "", 20 * MB);
    seedLogFile("2026-11-21.log", "", 20 * MB);
    seedLogFile("2026-11-22.log", "", 10 * MB - 200);
    const { log } = boot();
    log.logEvent("start", { run: 1 });
    await turn();
    // Only the oldest had to go; the next-oldest and today stay.
    expect(logFileNames()).toEqual(["2026-11-21.log", "2026-11-22.log", "2026-11-26.log"]);
    expect(lines("2026-11-26.log")[0]).toMatchObject({
      ev: "log",
      open: true,
      dropped: ["2026-11-20.log"],
    });
    expect(log.logStats()).toMatchObject({ droppedDays: 1, written: 1, lost: 0, skipped: 0 });
    expect(log.logStats().bytes).toBeLessThanOrEqual(log.LOG_CAP_BYTES);

    // Under the cap again: further lines delete nothing.
    log.logEvent("stop");
    await turn();
    expect(logFileNames()).toHaveLength(3);
    expect(events("2026-11-26.log")).toEqual(["log", "start", "stop"]);
  });

  test("today is never deleted: alone over the cap, its lines are skipped and counted", async () => {
    seedLogFile("2026-11-26.log", "", 50 * MB);
    const { log } = boot();
    log.logEvent("fix", { q: 1 });
    log.logEvent("up", { q: 0 });
    await turn();
    expect(disk().writes).toHaveLength(0);
    expect(logFileNames()).toEqual(["2026-11-26.log"]);
    expect(log.logStats()).toMatchObject({ written: 0, skipped: 2, lost: 0 });

    // The next day starts its own file; yesterday is now the oldest and makes room.
    setNow(local(11, 27, 0, 5));
    log.logEvent("fix", { q: 2 });
    await turn();
    expect(logFileNames()).toEqual(["2026-11-27.log"]);
    expect(lines("2026-11-27.log")).toEqual([
      expect.objectContaining({ ev: "log", skipped: 2, lost: 0, dropped: ["2026-11-26.log"] }),
      expect.objectContaining({ ev: "fix", q: 2 }),
    ]);
  });

  test("below 100 MB of free space nothing is written; it resumes once there is room", async () => {
    disk().free = 50 * MB;
    const { log } = boot();
    log.logEvent("a");
    await turn();
    expect(logFileNames()).toEqual([]);
    disk().free = 10 * 1024 * MB; // space was freed...
    log.logEvent("b");
    await turn();
    expect(logFileNames()).toEqual([]); // ...but free space is only looked at once a minute
    setNow(clock + 61_000);
    log.logEvent("c");
    await turn();
    expect(lines("2026-11-26.log")).toEqual([
      expect.objectContaining({ ev: "log", open: true, skipped: 2 }),
      expect.objectContaining({ ev: "c" }),
    ]);
  });
});

// ───────────────────────────── when writing fails ─────────────────────────────

describe("a failed write", () => {
  test("is counted and skipped, never thrown; the next line starts clean and says so", async () => {
    disk().failWrites = 1;
    disk().partialWrites = true; // a full disk can take half a write
    const { log } = boot();
    expect(() => log.logEvent("a", { n: 1 })).not.toThrow();
    await turn();
    expect(log.logStats()).toMatchObject({ written: 0, lost: 1, failures: 1 });
    expect(logFile("2026-11-26.log")!.endsWith("\n")).toBe(false); // half a line is there

    log.logEvent("b", { n: 2 });
    await turn();
    // The torn line stays torn, but every line after it is whole.
    const text = logFile("2026-11-26.log")!;
    const tail = text.split("\n").slice(1).filter(Boolean).map((l) => JSON.parse(l));
    expect(tail).toEqual([
      expect.objectContaining({ ev: "log", open: true, lost: 1, failures: 1 }),
      expect.objectContaining({ ev: "b", n: 2 }),
    ]);
    expect(log.logStats()).toMatchObject({ written: 1, lost: 1, failures: 1 });
  });

  test("a day that cannot be deleted is left alone, and the lines are skipped", async () => {
    seedLogFile("2026-11-20.log", "", 50 * MB);
    disk().failDeletes = true;
    const { log } = boot();
    log.logEvent("a");
    await turn();
    expect(logFileNames()).toEqual(["2026-11-20.log"]);
    expect(log.logStats()).toMatchObject({ skipped: 1, failures: 1, droppedDays: 0 });
  });

  test("with no expo-file-system at all, the log is off and nothing throws", async () => {
    jest.resetModules();
    jest.doMock("expo-file-system", () => {
      throw new Error("Cannot find native module 'FileSystem'");
    });
    try {
      const log = require("./cannonballLog") as Log;
      expect(() => log.logEvent("a")).not.toThrow();
      await turn();
      expect(log.logStats()).toMatchObject({ written: 0, lost: 1 });
      await expect(log.prepareLogShare("ABC123")).resolves.toBeNull();
    } finally {
      jest.doMock("expo-file-system", () => require("./testing/fakeFileSystem").fakeModule());
    }
  });
});

// ───────────────────────────── Share log ─────────────────────────────

describe("Share log", () => {
  test("joins every day, oldest first, into one file named with the code and the days", async () => {
    seedLogFile("2026-11-25.log", '{"ev":"a"}\n');
    seedLogFile("2026-11-26.log", '{"ev":"b"}\n');
    seedLogFile("notes.txt", "not a day file");
    const { log } = boot();
    const share = await log.prepareLogShare("ABC123");
    expect(share).toEqual({
      uri: `${SHARE_DIR_URI}CannonballTracker-log-ABC123-2026-11-25-to-2026-11-26.log`,
      name: "CannonballTracker-log-ABC123-2026-11-25-to-2026-11-26.log",
      days: ["2026-11-25", "2026-11-26"],
      bytes: 22,
    });
    expect(disk().files.get(share!.uri)?.data).toBe('{"ev":"a"}\n{"ev":"b"}\n');
    // The day files themselves are untouched (the share is logged in today's).
    expect(logFile("2026-11-25.log")).toBe('{"ev":"a"}\n');
    await turn();
    expect(events("2026-11-26.log")).toEqual(["b", "log", "log-share"]);
  });

  test("the lines still waiting are written first; an earlier share is replaced", async () => {
    const { log } = boot();
    log.logEvent("stop");
    const first = await log.prepareLogShare("ABC123");
    expect(first?.name).toBe("CannonballTracker-log-ABC123-2026-11-26.log");
    expect(disk().files.get(first!.uri)?.data).toContain('"ev":"stop"');
    const second = await log.prepareLogShare("");
    expect(second?.name).toBe("CannonballTracker-log-2026-11-26.log"); // no code, no tag
    const shared = [...disk().files.keys()].filter((uri) => uri.startsWith(SHARE_DIR_URI));
    expect(shared).toEqual([second!.uri]);
  });

  test("a big log is copied in chunks, byte for byte", async () => {
    seedLogFile("2026-11-25.log", "", 3 * MB + 17); // stands for 3 MB of older lines
    seedLogFile("2026-11-26.log", "tail\n");
    const { log } = boot();
    const share = await log.prepareLogShare("ABC123");
    const data = disk().files.get(share!.uri)!.data;
    expect(data.length).toBe(3 * MB + 17 + 5);
    expect(data.endsWith("xtail\n")).toBe(true);
  });

  test("no log yet: nothing to share", async () => {
    const { log } = boot();
    await expect(log.prepareLogShare("ABC123")).resolves.toBeNull();
  });
});

// ───────────────────────────── with the uplink ─────────────────────────────

const T0 = local(11, 26, 1, 30);

function running() {
  return {
    run: { id: T0, active: true },
    driver: { name: "Joe", since: T0 },
    fg: true,
    bg: "always" as const,
    awake: true,
  };
}

function fix(t: number, over: Record<string, number | null> = {}) {
  return { t, lat: 40.75, lon: -73.97, speed: 30, accuracy: 5, heading: 270, ...over };
}

/** A server that acknowledges everything. */
function server(pub = "live") {
  return async (body: { pts: number[][]; ev?: { t: number }[]; sentAt: number }) => ({
    status: 200,
    json: {
      ok: true,
      ack: body.pts.length ? Math.max(...body.pts.map((p) => p[0])) : null,
      ackEv: body.ev && body.ev.length ? Math.max(...body.ev.map((e) => e.t)) : null,
      pub,
      now: body.sentAt,
      cfg: { sampleS: 5, flushS: 10, hbS: 30 },
    },
  });
}

/** Sharing on and a run active, with the registration heartbeat already answered. */
async function sharing(uplink: Uplink): Promise<void> {
  mockPost.mockImplementation(server());
  uplink.uplinkSetContext({ ...running(), run: null }, T0);
  await uplink.uplinkSetEnabled(true, T0);
  uplink.uplinkSetContext(running(), T0);
}

const hasPosition = (l: Record<string, unknown>) => "lat" in l || "lon" in l;

describe("what the uplink writes", () => {
  test("every kept fix with its position, and every upload with its status, pub and queue", async () => {
    const { log, uplink } = boot();
    await sharing(uplink);
    uplink.uplinkOfferFix(fix(T0 + 1000), false); // kept
    uplink.uplinkOfferFix(fix(T0 + 2000), false); // too soon after it (5 s sampling)
    uplink.uplinkOfferFix(fix(T0 + 7000, { accuracy: 500 }), false); // too coarse
    uplink.uplinkOfferFix(fix(T0 + 8000), true); // kept, from the background task
    uplink.uplinkSetContext(running(), T0 + 20_000);
    await uplink.uplinkTick(T0 + 20_000);

    mockPost.mockImplementation(async () => ({ status: 503, json: null }));
    uplink.uplinkOfferFix(fix(T0 + 30_000), false);
    uplink.uplinkSetContext(running(), T0 + 40_000);
    await uplink.uplinkTick(T0 + 40_000);
    await turn();

    const all = lines("2026-11-26.log");
    expect(all.filter((l) => l.ev === "fix")).toEqual([
      expect.objectContaining({ ft: T0 + 1000, lat: 40.75, lon: -73.97, acc: 5, bg: false, q: 1 }),
      expect.objectContaining({ ft: T0 + 8000, bg: true, q: 2 }),
      expect.objectContaining({ ft: T0 + 30_000, q: 1 }),
    ]);
    const ups = all.filter((l) => l.ev === "up");
    expect(ups).toEqual([
      // The registration heartbeat when the switch went on.
      expect.objectContaining({ kind: "normal", pts: 0, status: 200, pub: "live", q: 0 }),
      expect.objectContaining({
        pts: 2,
        status: 200,
        pub: "live",
        ack: T0 + 8000,
        q: 0,
        run: T0,
        sampled: 1,
        poor: 1,
      }),
      expect.objectContaining({ pts: 1, status: 503, err: "HTTP 503", q: 1, retryS: 10 }),
    ]);
    expect(ups[2]).not.toHaveProperty("pub");
    expect(all.find((l) => l.ev === "uplink-load")).toMatchObject({
      ok: true,
      share: false,
      q: 0,
      fresh: true,
      code: uplink.uplinkStatus().code,
    });
    expect(log.logStats().lost).toBe(0);
  });

  test("with Share live off, no position reaches the log (the app's rule)", async () => {
    const { uplink } = boot();
    mockPost.mockImplementation(server());
    uplink.uplinkSetContext(running(), T0); // a run under way, sharing never switched on
    for (let s = 1; s <= 30; s += 5) uplink.uplinkOfferFix(fix(T0 + s * 1000), false);
    await uplink.uplinkTick(T0 + 31_000);
    await turn();
    expect(lines("2026-11-26.log").some(hasPosition)).toBe(false);

    // On: positions are logged. Off again: the drop is logged as counts, then nothing.
    await sharing(uplink);
    uplink.uplinkOfferFix(fix(T0 + 40_000), false);
    await uplink.uplinkSetEnabled(false, T0 + 41_000);
    uplink.uplinkOfferFix(fix(T0 + 50_000), false);
    await uplink.uplinkTick(T0 + 60_000);
    await turn();
    const all = lines("2026-11-26.log");
    expect(all.filter(hasPosition).map((l) => l.ft)).toEqual([T0 + 40_000]);
    expect(all.find((l) => l.ev === "uplink-share" && l.on === false)).toMatchObject({
      dropped: 1,
    });
  });

  test("tracking carries on when every log write fails", async () => {
    disk().failWrites = Number.POSITIVE_INFINITY;
    const { log, uplink } = boot();
    await sharing(uplink);
    uplink.uplinkOfferFix(fix(T0 + 1000), false);
    uplink.uplinkOfferFix(fix(T0 + 6000), false);
    uplink.uplinkSetContext(running(), T0 + 20_000);
    await uplink.uplinkTick(T0 + 20_000);
    await turn();
    const last = mockPost.mock.calls[mockPost.mock.calls.length - 1][0];
    expect(last.pts.map((p: number[]) => p[0])).toEqual([T0 + 1000, T0 + 6000]);
    expect(uplink.uplinkStatus()).toMatchObject({ enabled: true, queued: 0, lastError: null, pub: "live" });
    expect(log.logStats()).toMatchObject({ written: 0 });
    expect(log.logStats().failures).toBeGreaterThan(0);
    expect(logFile("2026-11-26.log") ?? "").toBe(""); // created, never written
  });
});

// ───────────────────────────── with the background task ─────────────────────────────

describe("what the background task writes", () => {
  const mockDefineTask = jest.fn();
  const TRIP_KEY = "flightradius:cannonball:trip";
  const FG_KEY = "flightradius:cannonball:fg";

  /** A runtime iOS just started for a location, with the task defined. */
  function loadTask(trip: Record<string, unknown>, appOpen = false) {
    jest.resetModules();
    mockDefineTask.mockClear();
    jest.doMock("expo-task-manager", () => ({ defineTask: mockDefineTask }));
    jest.doMock("expo-location", () => ({
      Accuracy: { High: 4 },
      ActivityType: { AutomotiveNavigation: 2 },
      hasStartedLocationUpdatesAsync: async () => true,
    }));
    const storage = require("@react-native-async-storage/async-storage") as {
      __INTERNAL_MOCK_STORAGE__: Record<string, string>;
    };
    storage.__INTERNAL_MOCK_STORAGE__[TRIP_KEY] = JSON.stringify(trip);
    storage.__INTERNAL_MOCK_STORAGE__[FG_KEY] = appOpen ? "true" : "false";
    require("./cannonballBackgroundTask");
    return {
      run: mockDefineTask.mock.calls[0][1] as (body: unknown) => Promise<void>,
      trip: () => JSON.parse(storage.__INTERNAL_MOCK_STORAGE__[TRIP_KEY]),
      log: require("./cannonballLog") as Log,
      /** The app comes to the front (true) or leaves it (false). */
      setAppOpen: (open: boolean) => {
        storage.__INTERNAL_MOCK_STORAGE__[FG_KEY] = open ? "true" : "false";
      },
    };
  }

  afterAll(() => {
    jest.dontMock("expo-task-manager");
    jest.dontMock("expo-location");
  });

  const trip = {
    active: true,
    startedAt: T0,
    miles: 120,
    maxMph: 82,
    lastCoord: { lat: 40.75, lon: -73.97 },
    lastFixAt: T0 - 10_000,
    routeState: {},
    drivers: [],
    segments: [],
    currentDriverId: null,
  };
  /** About 300 m north of the trip's last fix, 10 s later. */
  const delivery = () => ({
    locations: [
      {
        timestamp: T0,
        coords: { latitude: 40.7527, longitude: -73.97, accuracy: 6, speed: 31, heading: 0 },
      },
    ],
  });

  test("one line per wake: how many fixes and what the odometer did, never where", async () => {
    const task = loadTask(trip);
    await task.run({ data: delivery() });
    await task.run({ data: { locations: [] } });
    await task.run({ error: { code: 1, message: "denied" } });
    await turn();
    const wakes = lines("2026-11-26.log").filter((l) => l.ev === "bg-wake");
    expect(wakes).toEqual([
      expect.objectContaining({ n: 1, first: T0, last: T0, acc: 6, odo: "counted" }),
      expect.objectContaining({ n: 0 }),
      expect.objectContaining({ err: "denied" }),
    ]);
    expect((wakes[0].mi as number) > 0.15 && (wakes[0].mi as number) < 0.25).toBe(true);
    expect(lines("2026-11-26.log").some(hasPosition)).toBe(false); // sharing is off
  });

  test("while the app is open, wakes are summed into one line a minute", async () => {
    // iOS wakes the task for every fix even with the app in front (about once a second at
    // speed); the foreground watch counts those miles, so a line each would be noise.
    const task = loadTask(trip, true);
    const at = (s: number) => ({
      locations: [
        {
          timestamp: T0 + s * 1000 + 0.4, // iOS times carry fractions of a millisecond
          coords: { latitude: 40.75, longitude: -73.97, accuracy: s === 2 ? 4 : 6 },
        },
      ],
    });
    for (const s of [0, 1, 2]) {
      setNow(T0 + s * 1000);
      await task.run({ data: at(s) });
    }
    await turn();
    expect(events("2026-11-26.log")).not.toContain("bg-wake");
    setNow(T0 + 61_000);
    await task.run({ data: at(61) }); // a minute since the first: the sum is written
    // The app leaves the foreground: the next wake gets a line of its own.
    task.setAppOpen(false);
    setNow(T0 + 62_000);
    await task.run({ data: at(62) });
    await turn();
    const wakes = lines("2026-11-26.log").filter((l) => l.ev === "bg-wake");
    expect(wakes).toEqual([
      expect.objectContaining({ odo: "fg", wakes: 4, n: 4, first: T0, last: T0 + 61_000, acc: 4 }),
      expect.objectContaining({ odo: "counted", n: 1, first: T0 + 62_000 }),
    ]);
  });

  test("wakes summed while the app was open are written before the next wake of another kind", async () => {
    const task = loadTask(trip, true);
    await task.run({ data: delivery() });
    task.setAppOpen(false);
    setNow(T0 + 5000);
    await task.run({ error: { code: 1, message: "denied" } });
    await turn();
    const wakes = lines("2026-11-26.log").filter((l) => l.ev === "bg-wake");
    expect(wakes).toEqual([
      expect.objectContaining({ odo: "fg", wakes: 1 }),
      expect.objectContaining({ err: "denied" }),
    ]);
  });

  test("the miles are counted even when every log write fails", async () => {
    disk().failWrites = Number.POSITIVE_INFINITY;
    const task = loadTask(trip);
    await expect(task.run({ data: delivery() })).resolves.toBeUndefined();
    expect(task.trip().miles).toBeGreaterThan(120.1);
    expect(task.trip().miles).toBeLessThan(120.3);
    expect(task.log.logStats()).toMatchObject({ written: 0 });
    expect(task.log.logStats().failures).toBeGreaterThan(0);
  });
});
