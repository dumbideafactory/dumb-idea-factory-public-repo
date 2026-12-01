/**
 * The live-map uplink (cannonballUplink.ts): sampling, the queue, the send rules and the
 * "Share live" switch. The app cannot be updated while the car is moving, so every rule
 * of the phone's side of the ingest contract is pinned here.
 *
 * Two things keep these tests deterministic:
 *  - The module has no clock of its own: every call takes `now`. All times below hang off
 *    T0, a fixed instant in 2001, so nothing depends on today's date or the trip date.
 *  - Each test starts a fresh JS runtime with boot() (jest.resetModules), which is also
 *    how a restart is simulated: boot(true) keeps the phone's storage and nothing else.
 */

// storage.ts -> AsyncStorage has no native module under jest; use the library's own mock.
jest.mock("@react-native-async-storage/async-storage", () =>
  require("@react-native-async-storage/async-storage/jest/async-storage-mock")
);
// The activity log (cannonballLog.ts) writes through expo-file-system, which cannot load
// under jest: an in-memory stand-in, so every rule below holds with the log switched on
// and writing, as on the phone. (cannonballLog.test.tsx pins the log itself.)
jest.mock("expo-file-system", () => require("./testing/fakeFileSystem").fakeModule());

// The network. The factory hands out a wrapper rather than the jest.fn itself so it can
// be evaluated before `mockPost` is initialised and again after every resetModules().
const mockPost = jest.fn();
jest.mock("./api", () => ({
  postTrackBatch: (...args: unknown[]) => mockPost(...args),
}));

type Uplink = typeof import("./cannonballUplink");
type Body = import("./cannonballUplink").IngestBody;
type Context = import("./cannonballUplink").UplinkContext;
type Reply = { status: number; json: unknown };

const T0 = 1_000_000_000_000;
/** T0 plus this many seconds. */
const at = (seconds: number) => T0 + seconds * 1000;

const CFG_KEY = "flightradius:cannonball:live:cfg";
const QUEUE_KEY = "flightradius:cannonball:live:q";
const TRIP_KEY = "flightradius:cannonball:trip";

/** The AsyncStorage mock of the CURRENT module registry. */
function storage() {
  return require("@react-native-async-storage/async-storage") as {
    __INTERNAL_MOCK_STORAGE__: Record<string, string>;
    getItem: jest.Mock;
    setItem: jest.Mock;
  };
}

/** The phone's storage ("disk"), key -> raw JSON string. */
function disk(): Record<string, string> {
  return storage().__INTERNAL_MOCK_STORAGE__;
}

/** A fresh JS runtime. With keepDisk the phone's storage survives, as in an app restart. */
function boot(keepDisk = false): Uplink {
  const saved = keepDisk ? { ...disk() } : {};
  jest.resetModules();
  Object.assign(disk(), saved);
  return require("./cannonballUplink") as Uplink;
}

function storedQueue(): { pts: number[][]; ev: { t: number; type: string; name?: string }[] } {
  return JSON.parse(disk()[QUEUE_KEY]);
}

function storedCfg(): { enabled: boolean; dev: string; hideUntil?: number } {
  return JSON.parse(disk()[CFG_KEY]);
}

/** One 200 reply; `over` replaces fields. */
function reply(over: Record<string, unknown> = {}): Reply {
  return {
    status: 200,
    json: {
      ok: true,
      ack: null,
      ackEv: null,
      pub: "live",
      now: 0,
      cfg: { sampleS: 5, flushS: 10, hbS: 30 },
      ...over,
    },
  };
}

/** A well-behaved server: acknowledges everything it was sent. */
function server(pub = "live", over: Record<string, unknown> = {}) {
  return async (body: Body): Promise<Reply> =>
    reply({
      ack: body.pts.length ? Math.max(...body.pts.map((p) => p[0])) : null,
      ackEv: body.ev && body.ev.length ? Math.max(...body.ev.map((e) => e.t)) : null,
      pub,
      now: body.sentAt,
      ...over,
    });
}

const failing = (status: number) => async (): Promise<Reply> => ({ status, json: null });

/** What the tracker hook tells the uplink while a run is active and the app is open. */
function running(over: Partial<Context> = {}): Context {
  return {
    run: { id: T0, active: true },
    driver: { name: "Joe", since: T0 },
    fg: true,
    bg: "always",
    awake: true,
    ...over,
  };
}

function fix(t: number, over: Record<string, number | null> = {}) {
  return { t, lat: 40.75, lon: -73.97, speed: 30, accuracy: 5, heading: 270, ...over };
}

/**
 * Sharing on, a run active, and the registration heartbeat (at T0) already out. In the
 * order of the day: the switch goes on first ("Armed"), then the run starts. (Switching on
 * while a run is already under way also reports that run's Start; it has its own tests.)
 */
async function start(pub = "live"): Promise<Uplink> {
  const u = boot();
  mockPost.mockImplementation(server(pub));
  u.uplinkSetContext(running({ run: null }), T0);
  await u.uplinkSetEnabled(true, T0);
  u.uplinkSetContext(running(), T0);
  mockPost.mockClear();
  return u;
}

/** One turn as the hook gives it: fresh context, then a tick. */
function tick(u: Uplink, seconds: number, context: Context = running()): Promise<void> {
  u.uplinkSetContext(context, at(seconds));
  return u.uplinkTick(at(seconds));
}

const bodies = (): Body[] => mockPost.mock.calls.map((call) => call[0] as Body);
const lastBody = (): Body => bodies()[bodies().length - 1];
const times = (pts: number[][] | Body["pts"]) => pts.map((p) => p[0]);

/** Let everything that is already scheduled (promises, storage) run. */
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  mockPost.mockReset();
  mockPost.mockImplementation(server());
});

// ───────────────────────────── pure rules ─────────────────────────────

describe("publicDriverName", () => {
  test("keeps the first name only, and never lets a phone number through", () => {
    const { publicDriverName } = boot();
    expect(publicDriverName("Joe Example")).toBe("Joe");
    expect(publicDriverName("+1 917 555 0100")).toBe("Driver");
    expect(publicDriverName("Tom2")).toBe("Driver");
    expect(publicDriverName("")).toBe("Driver");
  });

  test("letters, apostrophe and hyphen only, at most 16 characters", () => {
    const { publicDriverName } = boot();
    expect(publicDriverName("  Jean-Luc   Picard ")).toBe("Jean-Luc");
    expect(publicDriverName("O’Brien")).toBe("O'Brien"); // the curly apostrophe iOS types
    expect(publicDriverName("Dr. Who")).toBe("Dr");
    expect(publicDriverName("José")).toBe("José");
    expect(publicDriverName("Bartholomew-Maximilian")).toBe("Bartholomew-Maxi");
    expect(publicDriverName("9175550100")).toBe("Driver");
    expect(publicDriverName("１２３")).toBe("Driver"); // full-width digits are digits too
    expect(publicDriverName("<b>")).toBe("b");
    expect(publicDriverName("'-")).toBe("Driver"); // no letter left
    expect(publicDriverName("   ")).toBe("Driver");
    expect(publicDriverName(null)).toBe("Driver");
    expect(publicDriverName(42)).toBe("Driver");
  });

  test("falls back to plain ASCII rules rather than ever throw", () => {
    // Every message carries the driver, so a name helper that threw would stop uploads.
    const { publicDriverName } = boot();
    const broken = jest.spyOn(Array, "from").mockImplementation(() => {
      throw new Error("engine quirk");
    });
    try {
      expect(publicDriverName("Joe Example")).toBe("Joe");
      expect(publicDriverName("O'Brien-Smith III")).toBe("O'Brien-Smith");
      expect(publicDriverName("+1 917 555 0100")).toBe("Driver");
      expect(publicDriverName("Tom2")).toBe("Driver");
      expect(publicDriverName("...")).toBe("Driver");
    } finally {
      broken.mockRestore();
    }
  });

  test("is stable when applied twice (the hook and the module both apply it)", () => {
    const { publicDriverName } = boot();
    for (const raw of ["Joe Example", "O’Brien", "+1 917 555 0100", ""]) {
      const once = publicDriverName(raw);
      expect(publicDriverName(once)).toBe(once);
    }
  });
});

describe("displayCode", () => {
  test("is pinned to the contract's FNV-1a vector (the server pins the same value)", () => {
    const { displayCode } = boot();
    expect(displayCode("abcdefghijklmnop")).toBe("068BB1");
    expect(displayCode("a")).toBe("E40C29"); // FNV-1a 32 of "a" is e40c292c
    expect(displayCode("")).toBe("811C9D"); // the offset basis
  });
});

describe("tripContext", () => {
  const trip = {
    active: true,
    startedAt: T0,
    drivers: [
      { id: "d1", phone: "+19175550100", name: "Joe Example", fromContact: true },
      { id: "d2", phone: "+19175550101", name: "+1 917 555 0101", fromContact: false },
    ],
    segments: [
      { driverId: "d1", startedAt: T0, endedAt: at(600), miles: 9, maxMph: 80 },
      { driverId: "d2", startedAt: at(600), endedAt: null, miles: 1, maxMph: 70 },
    ],
    currentDriverId: "d2",
  };

  test("run id is the trip's start; the driver is sanitised with their leg's start", () => {
    const { tripContext } = boot();
    expect(tripContext(trip)).toEqual({
      run: { id: T0, active: true },
      driver: { name: "Driver", since: at(600) }, // a phone number never leaves the phone
    });
    expect(tripContext({ ...trip, currentDriverId: "d1" }).driver).toEqual({
      name: "Joe",
      since: T0, // their latest leg, even though it has closed
    });
  });

  test("no trip, no run; no driver picked, no driver; no leg yet, no since", () => {
    const { tripContext } = boot();
    expect(tripContext({ ...trip, startedAt: null, active: false }).run).toBeNull();
    expect(tripContext({ ...trip, currentDriverId: null }).driver).toBeNull();
    expect(tripContext({ ...trip, currentDriverId: "gone" }).driver).toBeNull();
    expect(tripContext({ ...trip, segments: [] }).driver).toEqual({ name: "Driver", since: null });
  });

  test("a damaged roster or leg entry in storage is stepped over", () => {
    const { tripContext } = boot();
    const damaged = {
      ...trip,
      drivers: [null, ...trip.drivers] as never,
      segments: [...trip.segments, null, "leg"] as never,
    };
    expect(tripContext(damaged).driver).toEqual({ name: "Driver", since: at(600) });
  });
});

// ───────────────────────────── settings ─────────────────────────────

describe("the Share live switch", () => {
  test("is off by default, and off means nothing is queued or sent", async () => {
    const u = boot();
    u.uplinkSetContext(running(), T0);
    u.uplinkOfferFix(fix(at(1)), false);
    await u.uplinkEvent({ t: at(2), type: "start" });
    for (const s of [3, 30, 60, 600]) await tick(u, s);
    expect(mockPost).not.toHaveBeenCalled();
    expect(u.uplinkStatus()).toMatchObject({ enabled: false, queued: 0, pub: null });
    expect(u.uplinkAlert(at(601))).toBeNull();
    // The install still gets its id (stored on the phone only) so the panel can show a code.
    expect(storedCfg().enabled).toBe(false);
    expect(storedCfg().dev).toMatch(/^[a-z0-9]{32}$/);
    expect(u.uplinkStatus().code).toBe(u.displayCode(storedCfg().dev));
    expect(u.uplinkStatus().code).toMatch(/^[0-9A-F]{6}$/);
  });

  test("turning it on sends one heartbeat at once (this registers the phone)", async () => {
    const u = boot();
    u.uplinkSetContext(running({ run: null }), T0);
    await u.uplinkSetEnabled(true, T0);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(lastBody()).toEqual({
      v: 1,
      dev: storedCfg().dev,
      app: "1.3.5",
      sentAt: T0,
      share: true,
      run: null,
      driver: { name: "Joe", since: T0 },
      st: { fg: true, q: 0, bg: "always", awake: true, lastFixT: null },
      ev: [],
      pts: [],
      head: null,
    });
    expect(storedCfg().enabled).toBe(true);
    expect(u.uplinkStatus()).toMatchObject({
      enabled: true,
      pub: "live",
      lastOkAt: T0,
      lastAttemptAt: T0,
      lastError: null,
      sending: false,
    });
    // Already on: nothing more to do.
    await u.uplinkSetEnabled(true, at(1));
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  test("the app version in the context is passed on", async () => {
    const u = boot();
    u.uplinkSetContext(running({ app: "1.3.6" }), T0);
    await u.uplinkSetEnabled(true, T0);
    expect(lastBody().app).toBe("1.3.6");
  });

  test("turning it off sends one share:false message and then nothing", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    await u.uplinkSetEnabled(false, at(2));
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(lastBody()).toMatchObject({ share: false, pts: [], head: null, ev: [] });

    u.uplinkOfferFix(fix(at(10)), false);
    await u.uplinkEvent({ t: at(11), type: "driver", name: "Tom" });
    for (const s of [12, 30, 60, 120, 600]) await tick(u, s);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(u.uplinkStatus()).toMatchObject({ enabled: false, queued: 0 });
    // The fix that was waiting is gone from the phone as well.
    expect(storedQueue()).toEqual({ pts: [], ev: [] });
    expect(storedCfg()).toEqual({ enabled: false, dev: storedCfg().dev });

    // Still off, and still silent, after a restart.
    const again = boot(true);
    await again.uplinkTick(at(700));
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(again.uplinkStatus().enabled).toBe(false);
  });

  test("the hide message waits its turn behind a request already in the air", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    const gate = deferred<Reply>();
    mockPost.mockImplementationOnce(() => gate.promise);
    const data = tick(u, 10);
    await turn();
    const off = u.uplinkSetEnabled(false, at(11));
    await turn();
    expect(mockPost).toHaveBeenCalledTimes(1); // never two requests at once
    gate.resolve(reply({ ack: at(1) }));
    await Promise.all([data, off]);
    expect(bodies().map((b) => b.share)).toEqual([true, false]);
  });

  test("a hide message that cannot be delivered is retried, and only it", async () => {
    const u = await start();
    mockPost.mockImplementation(failing(0));
    await u.uplinkSetEnabled(false, at(2)); // attempt 1 fails: retry from at(12)
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(storedCfg().hideUntil).toBe(at(2) + 6 * 3600 * 1000);
    await tick(u, 11);
    expect(mockPost).toHaveBeenCalledTimes(1);
    await tick(u, 12); // attempt 2 fails: retry from at(32)
    expect(mockPost).toHaveBeenCalledTimes(2);

    // The app is restarted before it gets through: the hide is still owed.
    const again = boot(true);
    mockPost.mockImplementation(server("hidden"));
    again.uplinkOfferFix(fix(at(33)), false);
    await again.uplinkTick(at(34));
    expect(mockPost).toHaveBeenCalledTimes(3);
    for (const s of [40, 100, 1000]) await again.uplinkTick(at(s));
    expect(mockPost).toHaveBeenCalledTimes(3);
    for (const body of bodies()) expect(body).toMatchObject({ share: false, pts: [], head: null });
    expect(storedCfg().hideUntil).toBeUndefined();
    expect(again.uplinkStatus()).toMatchObject({ enabled: false, queued: 0 });
  });

  test("the hide retry stops when the server refuses it, and after six hours", async () => {
    const refused = await start();
    mockPost.mockImplementation(failing(400));
    await refused.uplinkSetEnabled(false, at(2));
    for (const s of [12, 60, 600]) await tick(refused, s);
    expect(mockPost).toHaveBeenCalledTimes(1);
    // Given up on, and the status does not pretend otherwise: the car may still be shown.
    expect(refused.uplinkStatus()).toMatchObject({
      enabled: false,
      hidePending: false,
      hideFailed: true,
    });

    const offline = await start();
    mockPost.mockImplementation(failing(0));
    await offline.uplinkSetEnabled(false, at(2));
    const calls = mockPost.mock.calls.length;
    await tick(offline, 2 + 6 * 3600 + 1);
    expect(mockPost).toHaveBeenCalledTimes(calls);
    expect(storedCfg().hideUntil).toBeUndefined();
    expect(offline.uplinkStatus()).toMatchObject({
      enabled: false,
      hidePending: false,
      hideFailed: true,
    });
    // Switching on again starts over.
    mockPost.mockImplementation(server("armed"));
    await offline.uplinkSetEnabled(true, at(2 + 6 * 3600 + 2));
    expect(offline.uplinkStatus()).toMatchObject({
      enabled: true,
      hidePending: false,
      hideFailed: false,
    });
  });

  // "Off" on the panel has to mean the server knows. Until the hide message has been
  // accepted the server still shows the car where it last was.
  test("the status says whether the hide has reached the server", async () => {
    const u = await start();
    expect(u.uplinkStatus()).toMatchObject({ hidePending: false, hideFailed: false });

    // No signal as the switch goes off: the hide is owed.
    mockPost.mockImplementation(failing(0));
    await u.uplinkSetEnabled(false, at(2));
    expect(u.uplinkStatus()).toMatchObject({
      enabled: false,
      hidePending: true,
      hideFailed: false,
      lastError: "no connection",
    });

    // Still owed after a restart, before anything has been tried again.
    const again = boot(true);
    await again.uplinkReady();
    expect(again.uplinkStatus()).toMatchObject({
      enabled: false,
      hidePending: true,
      hideFailed: false,
      lastError: null,
    });

    // The server takes it: plain "off" from here on.
    mockPost.mockImplementation(server("hidden"));
    await again.uplinkTick(at(40));
    expect(lastBody()).toMatchObject({ share: false });
    expect(again.uplinkStatus()).toMatchObject({
      enabled: false,
      hidePending: false,
      hideFailed: false,
      lastError: null,
    });
  });

  test("a hide that gets through at the first attempt is never shown as owed afterwards", async () => {
    const u = await start();
    await u.uplinkSetEnabled(false, at(2));
    expect(u.uplinkStatus()).toMatchObject({
      enabled: false,
      hidePending: false,
      hideFailed: false,
      lastError: null,
    });
  });

  // 404 (a missing route) and any 4xx the server itself never sends say nothing about
  // the hide: it is retried like a 503, not given up after one attempt.
  test.each([404, 403, 503])("a hide answered %i is retried, with the usual back-off", async (status) => {
    const u = await start();
    mockPost.mockImplementation(failing(status));
    await u.uplinkSetEnabled(false, at(2)); // attempt 1
    const attempts: number[] = [];
    for (let s = 3; s <= 260; s++) {
      const before = mockPost.mock.calls.length;
      await tick(u, s);
      if (mockPost.mock.calls.length > before) attempts.push(s);
    }
    expect(attempts).toEqual([12, 32, 72, 132, 192, 252]); // 10, 20, 40, then 60 s apart
    expect(u.uplinkStatus()).toMatchObject({ enabled: false, hidePending: true, hideFailed: false });
    for (const body of bodies()) expect(body).toMatchObject({ share: false, pts: [], head: null });

    mockPost.mockImplementation(server("hidden"));
    await tick(u, 312);
    expect(mockPost).toHaveBeenCalledTimes(8);
    expect(lastBody()).toMatchObject({ share: false, pts: [], head: null, ev: [] });
    expect(u.uplinkStatus()).toMatchObject({ hidePending: false, hideFailed: false, lastError: null });
    expect(storedCfg().hideUntil).toBeUndefined();
    for (const s of [313, 400, 1000]) await tick(u, s);
    expect(mockPost).toHaveBeenCalledTimes(8); // delivered: nothing more is sent
  });

  test("on again after off: a fresh registration heartbeat with share:true", async () => {
    const u = await start();
    mockPost.mockImplementation(failing(0));
    await u.uplinkSetEnabled(false, at(2)); // the hide is still owed...
    mockPost.mockImplementation(server("armed"));
    await u.uplinkSetEnabled(true, at(3)); // ...but the switch is back on: no hide now
    expect(lastBody()).toMatchObject({ share: true, pts: [], head: null });
    expect(storedCfg()).toEqual({ enabled: true, dev: storedCfg().dev });
    expect(u.uplinkStatus()).toMatchObject({ enabled: true, pub: "armed", lastError: null });
  });

  test("the device id is made once and survives restarts", async () => {
    const u = await start();
    const { dev } = storedCfg();
    expect(dev).toMatch(/^[a-z0-9]{32}$/);
    const code = u.uplinkStatus().code;
    const again = boot(true);
    await again.uplinkTick(at(5));
    expect(storedCfg().dev).toBe(dev);
    expect(again.uplinkStatus()).toMatchObject({ enabled: true, code });
    expect(lastBody().dev).toBe(dev);
    // A different install gets a different id.
    const other = boot();
    await other.uplinkTick(at(5));
    expect(storedCfg().dev).not.toBe(dev);
  });

  test("a storage read that fails never mints a new id or wipes the queue", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    await u.uplinkPersistNow();
    const before = { ...disk() };

    const again = boot(true);
    const read = storage().getItem.getMockImplementation();
    storage().getItem.mockImplementation(() => Promise.reject(new Error("locked")));
    again.uplinkOfferFix(fix(at(8)), true);
    await again.uplinkTick(at(9));
    await again.uplinkSetEnabled(false, at(9));
    await again.uplinkPersistNow();
    expect(again.uplinkStatus()).toMatchObject({ enabled: false, code: "" });
    expect(mockPost).not.toHaveBeenCalled();
    expect(disk()).toEqual(before); // nothing was overwritten while storage was unreadable

    // Storage answers again: same id, same switch, same queue, and the fix that was
    // offered meanwhile is still in hand (it could not be judged until now).
    storage().getItem.mockImplementation(read as (...args: unknown[]) => unknown);
    again.uplinkSetContext(running(), at(10));
    await again.uplinkTick(at(10));
    expect(storedCfg()).toEqual(JSON.parse(before[CFG_KEY]));
    expect(times(lastBody().pts)).toEqual([at(1), at(8)]);
  });

  test("one failed read is retried directly before anything is concluded", async () => {
    await start();
    const { dev } = storedCfg();
    const again = boot(true);
    // The first read (settings, through storage.ts) fails once; the direct re-read works.
    storage().getItem.mockImplementationOnce(() => Promise.reject(new Error("busy")));
    await again.uplinkTick(at(5));
    expect(storedCfg().dev).toBe(dev);
    expect(again.uplinkStatus().enabled).toBe(true);
  });

  // After a cold start the panel must not read "Off" (and a dash for the code) until the
  // first upload has been answered: on a weak signal that is up to 12 s.
  test("uplinkReady: the saved switch and code can be shown without waiting for the network", async () => {
    await start("armed");
    const again = boot(true);
    mockPost.mockImplementation(() => new Promise<Reply>(() => {})); // the server never answers
    expect(again.uplinkStatus()).toMatchObject({ enabled: false, code: "" }); // not read yet
    await again.uplinkReady();
    expect(again.uplinkStatus()).toMatchObject({ enabled: true, pub: null, lastError: null });
    expect(again.uplinkStatus().code).toBe(again.displayCode(storedCfg().dev));
    expect(mockPost).not.toHaveBeenCalled(); // reading the settings sends nothing
    // Asking again is harmless.
    await again.uplinkReady();
    expect(again.uplinkStatus().enabled).toBe(true);
  });
});

// ───────────────────────────── fixes and the queue ─────────────────────────────

describe("sampling", () => {
  test("keeps one fix per 5 s; the newest fix still travels as head", async () => {
    const u = await start();
    for (let s = 1; s <= 20; s++) u.uplinkOfferFix(fix(at(s)), false);
    expect(u.uplinkStatus().queued).toBe(4);
    await tick(u, 21);
    expect(times(lastBody().pts)).toEqual([at(1), at(6), at(11), at(16)]);
    expect(lastBody().head).toEqual([at(20), 40.75, -73.97, 30, 5, 270, 0]);
    expect(lastBody().st).toMatchObject({ q: 0, lastFixT: at(20) });
    expect(u.uplinkStatus().queued).toBe(0);
  });

  test("the foreground watch and the background task can both offer the same fix", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    u.uplinkOfferFix(fix(at(1)), true); // same fix, second path
    u.uplinkOfferFix(fix(at(7)), true);
    u.uplinkOfferFix(fix(at(7)), false);
    u.uplinkOfferFix(fix(at(3)), false); // older than the last one kept
    await tick(u, 10);
    expect(lastBody().pts).toEqual([
      [at(1), 40.75, -73.97, 30, 5, 270, 0],
      [at(7), 40.75, -73.97, 30, 5, 270, 1], // flag 1: delivered by the background task
    ]);
  });

  test("invalid speed and heading become null; values are rounded for the wire", async () => {
    const u = await start();
    u.uplinkOfferFix(
      {
        t: at(1) + 0.4,
        lat: 40.7512345678,
        lon: -73.9712345678,
        speed: -1,
        accuracy: 4.96,
        heading: -1,
      },
      false
    );
    u.uplinkOfferFix(
      { t: at(7), lat: 40.75, lon: -73.97, speed: 31.26, accuracy: null, heading: 359.94 },
      false
    );
    await tick(u, 10);
    expect(lastBody().pts).toEqual([
      [at(1), 40.751235, -73.971235, null, 5, null, 0],
      [at(7), 40.75, -73.97, 31.3, null, 359.9, 0], // unknown accuracy is kept
    ]);
  });

  test("a fix worse than 100 m is not queued, but as the newest fix it is the head", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1), { accuracy: 100 }), false);
    u.uplinkOfferFix(fix(at(7), { accuracy: 250 }), false); // inside the garage, say
    expect(u.uplinkStatus().queued).toBe(1);
    await tick(u, 10);
    expect(times(lastBody().pts)).toEqual([at(1)]);
    expect(lastBody().head).toEqual([at(7), 40.75, -73.97, 30, 250, 270, 0]);
  });

  test("garbage is ignored: no time, off the globe, or an invalid position", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(Number.NaN), false);
    u.uplinkOfferFix(fix(0), false);
    u.uplinkOfferFix(fix(at(1), { lat: 91 }), false);
    u.uplinkOfferFix(fix(at(2), { lon: -181 }), false);
    u.uplinkOfferFix(fix(at(3), { accuracy: -1 }), false); // iOS: the position is invalid
    u.uplinkOfferFix(null as never, false);
    expect(u.uplinkStatus().queued).toBe(0);
    await tick(u, 30); // a heartbeat: none of it became the head either
    expect(lastBody()).toMatchObject({ pts: [], head: null });
  });

  test("fixes are ignored while no run is active", async () => {
    const u = await start();
    u.uplinkSetContext(running({ run: { id: T0, active: false } }), at(1));
    u.uplinkOfferFix(fix(at(1)), false);
    u.uplinkSetContext(running({ run: null }), at(2));
    u.uplinkOfferFix(fix(at(7)), false);
    expect(u.uplinkStatus().queued).toBe(0);
    await tick(u, 30, running({ run: null }));
    expect(lastBody()).toMatchObject({ run: null, pts: [], head: null });
  });

  test("the queue cap thins the oldest half and leaves the newest half alone", async () => {
    const u = await start();
    for (let i = 1; i <= 6000; i++) u.uplinkOfferFix(fix(at(i * 5)), false);
    expect(u.uplinkStatus().queued).toBe(6000); // exactly full: untouched
    u.uplinkOfferFix(fix(at(6001 * 5)), false);
    expect(u.uplinkStatus().queued).toBe(4501);
    await u.uplinkPersistNow();
    const kept = times(storedQueue().pts);
    expect(kept).toHaveLength(4501);
    // Oldest half: every second fix dropped, so 10 s apart, starting with the very oldest.
    expect(kept.slice(0, 3)).toEqual([at(5), at(15), at(25)]);
    expect(kept[1499]).toBe(at(14995));
    // Newest half: still one fix per 5 s, up to the newest.
    expect(kept.slice(1500, 1503)).toEqual([at(15005), at(15010), at(15015)]);
    expect(kept[4500]).toBe(at(30005));
  });

  test("a clock that was moved back does not block the fixes that follow", async () => {
    const u = await start();
    mockPost.mockImplementation(failing(503)); // keep everything on the phone
    u.uplinkOfferFix(fix(at(4000)), false); // stamped over an hour ahead of the clock
    u.uplinkOfferFix(fix(at(5)), false); // looks "older than the last one": dropped
    expect(u.uplinkStatus().queued).toBe(1);
    await tick(u, 10); // the tick sees the anchor is ahead of the clock and forgets it
    u.uplinkOfferFix(fix(at(11)), false);
    u.uplinkOfferFix(fix(at(16)), false);
    expect(u.uplinkStatus().queued).toBe(3);
    await u.uplinkPersistNow();
    // The queue stays in time order, so "oldest first" and the ack rule still hold.
    expect(times(storedQueue().pts)).toEqual([at(11), at(16), at(4000)]);
  });
});

// ───────────────────────────── sending ─────────────────────────────

describe("sending", () => {
  test("a 200 with ack deletes exactly the acknowledged points", async () => {
    const u = await start();
    for (const s of [1, 6, 11, 16]) u.uplinkOfferFix(fix(at(s)), false);
    mockPost.mockImplementationOnce(async () => reply({ ack: at(6) }));
    await tick(u, 20);
    expect(times(lastBody().pts)).toEqual([at(1), at(6), at(11), at(16)]);
    expect(u.uplinkStatus().queued).toBe(2);
    await u.uplinkPersistNow();
    expect(times(storedQueue().pts)).toEqual([at(11), at(16)]);
    // The rest goes again with the next batch.
    await tick(u, 60);
    expect(times(lastBody().pts)).toEqual([at(11), at(16)]);
    expect(u.uplinkStatus().queued).toBe(0);
  });

  test("an ack never deletes a fix that was not in that message", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    const gate = deferred<Reply>();
    mockPost.mockImplementationOnce(() => gate.promise);
    const inFlight = tick(u, 12);
    await turn();
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(u.uplinkStatus().sending).toBe(true);
    u.uplinkOfferFix(fix(at(13)), false); // queued while the request is in the air
    gate.resolve(reply({ ack: at(999) })); // an ack far beyond what was sent
    await inFlight;
    expect(u.uplinkStatus()).toMatchObject({ queued: 1, sending: false });
    await tick(u, 22);
    expect(times(lastBody().pts)).toEqual([at(13)]);
  });

  test("an ack of null, or one that is not a number, deletes nothing", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    mockPost.mockImplementationOnce(async () => reply({ ack: null }));
    await tick(u, 10);
    expect(u.uplinkStatus().queued).toBe(1);
    mockPost.mockImplementationOnce(async () => reply({ ack: "all" }));
    await tick(u, 40);
    expect(u.uplinkStatus()).toMatchObject({ queued: 1, lastError: null });
  });

  test("points go oldest first, 300 at a time, with the newest fix as head", async () => {
    const u = await start();
    for (let i = 1; i <= 700; i++) u.uplinkOfferFix(fix(at(i * 5)), false);
    await tick(u, 3600);
    expect(lastBody().pts).toHaveLength(300);
    expect(lastBody().pts[0][0]).toBe(at(5));
    expect(lastBody().head?.[0]).toBe(at(3500)); // the map can jump to "now" at once
    expect(lastBody().st?.q).toBe(400);
    await tick(u, 3610);
    expect(lastBody().pts[0][0]).toBe(at(1505));
    await tick(u, 3620);
    expect(lastBody().pts).toHaveLength(100);
    expect(u.uplinkStatus().queued).toBe(0);
  });

  test("a failed send keeps the queue and backs off 10, 20, 40, then 60 s", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    mockPost.mockImplementation(failing(503));
    const attemptsAfter = async (s: number) => {
      await tick(u, s);
      return mockPost.mock.calls.length;
    };
    expect(await attemptsAfter(10)).toBe(1); // first attempt; next not before 20
    expect(await attemptsAfter(19)).toBe(1);
    expect(await attemptsAfter(20)).toBe(2); // +20 s
    expect(await attemptsAfter(39)).toBe(2);
    expect(await attemptsAfter(40)).toBe(3); // +40 s
    expect(await attemptsAfter(79)).toBe(3);
    expect(await attemptsAfter(80)).toBe(4); // +60 s from here on
    expect(await attemptsAfter(139)).toBe(4);
    expect(await attemptsAfter(140)).toBe(5);
    expect(await attemptsAfter(199)).toBe(5);
    expect(u.uplinkStatus()).toMatchObject({ queued: 1, lastError: "HTTP 503", lastOkAt: T0 });
    for (const body of bodies()) expect(times(body.pts)).toEqual([at(1)]);

    // It gets through: the queue empties and the backoff starts over.
    mockPost.mockImplementation(server());
    expect(await attemptsAfter(200)).toBe(6);
    expect(u.uplinkStatus()).toMatchObject({ queued: 0, lastError: null, lastOkAt: at(200) });
    u.uplinkOfferFix(fix(at(201)), false);
    mockPost.mockImplementation(failing(0));
    expect(await attemptsAfter(210)).toBe(7);
    expect(u.uplinkStatus().lastError).toBe("no connection");
    expect(await attemptsAfter(219)).toBe(7);
    expect(await attemptsAfter(220)).toBe(8); // 10 s again, not 60
  });

  // 404 is a missing route (a deploy from before the tracker existed, or the tracker not
  // mounted). 403, 409, 422 and the like are never sent by the ingest endpoint itself, so
  // they come from something between the phone and the server. None of them says anything
  // about the batch.
  test.each([401, 403, 404, 408, 409, 422, 429, 451, 500, 502, 503, 0])(
    "status %i keeps the batch",
    async (status) => {
      const u = await start();
      u.uplinkOfferFix(fix(at(1)), false);
      mockPost.mockImplementation(failing(status));
      await tick(u, 10);
      expect(u.uplinkStatus().queued).toBe(1);
      await tick(u, 15);
      expect(mockPost).toHaveBeenCalledTimes(1); // backing off
      // And it is delivered once the server answers properly again.
      mockPost.mockImplementation(server());
      await tick(u, 20);
      expect(times(lastBody().pts)).toEqual([at(1)]);
      expect(u.uplinkStatus()).toMatchObject({ queued: 0, lastError: null });
    }
  );

  /**
   * The server answers `status` for five minutes while 100 fixes and a driver change are
   * waiting, then recovers. Returns what happened, in a form two statuses can be compared by.
   */
  async function outage(status: number) {
    const u = await start();
    // Crawling, so that the "GPS has stopped" alert is not what this measures.
    for (let i = 1; i <= 100; i++) u.uplinkOfferFix(fix(at(i * 5), { speed: 2 }), false);
    mockPost.mockImplementation(failing(status));
    u.uplinkSetContext(running(), at(500));
    await u.uplinkEvent({ t: at(500), type: "driver", name: "Tom" }); // the first attempt
    const attempts: number[] = [];
    let alertAfter: number | null = null;
    for (let s = 501; s <= 800; s++) {
      const before = mockPost.mock.calls.length;
      await tick(u, s);
      if (mockPost.mock.calls.length > before) attempts.push(s - 500);
      if (alertAfter == null && u.uplinkAlert(at(s)) != null) alertAfter = s - 500;
    }
    const during = { queued: u.uplinkStatus().queued, stored: storedQueue() };
    mockPost.mockClear();
    mockPost.mockImplementation(server());
    for (let s = 801; s <= 900; s++) await tick(u, s);
    return {
      attempts,
      alertAfter,
      during,
      delivered: bodies().flatMap((b) => times(b.pts)),
      events: bodies().flatMap((b) => b.ev ?? []),
      queuedAfter: u.uplinkStatus().queued,
    };
  }

  // Read as "drop" (as it once was), five minutes of 404 emptied the queue 300 fixes at a
  // time, every 10 s, together with every Start, driver and Stop press that was waiting.
  test("a 404 loses nothing and is retried exactly like a 503", async () => {
    const missing = await outage(404);
    // Backed off 10, 20, 40, then 60 s: six attempts in five minutes, never a tight loop.
    expect(missing.attempts).toEqual([10, 30, 70, 130, 190, 250]);
    expect(missing.alertAfter).toBe(180); // the spoken alert, after three minutes
    expect(missing.during.queued).toBe(100);
    expect(missing.during.stored.pts).toHaveLength(100); // and durable
    expect(missing.during.stored.ev).toEqual([{ t: at(500), type: "driver", name: "Tom" }]);
    // Recovery: every fix and the driver change arrive.
    expect(missing.delivered).toEqual(Array.from({ length: 100 }, (_, i) => at((i + 1) * 5)));
    expect(missing.events).toEqual([{ t: at(500), type: "driver", name: "Tom" }]);
    expect(missing.queuedAfter).toBe(0);
    expect(missing).toEqual(await outage(503));
  });

  test("a 200 that is not our server's reply is treated as a failure", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    mockPost.mockImplementationOnce(async () => ({ status: 200, json: null })); // captive portal
    await tick(u, 10);
    expect(u.uplinkStatus()).toMatchObject({ queued: 1, lastError: "HTTP 200", lastOkAt: T0 });
    mockPost.mockImplementationOnce(async () => ({ status: 200, json: { ok: false } }));
    await tick(u, 20);
    expect(u.uplinkStatus()).toMatchObject({ queued: 1, lastError: "HTTP 200" });
  });

  test("a failed send writes the queue to storage at once", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    await tick(u, 5); // first write (nothing was stored yet)
    u.uplinkOfferFix(fix(at(6)), false);
    mockPost.mockImplementation(failing(0));
    await tick(u, 10); // only 5 s since the last write, but the send failed
    expect(times(storedQueue().pts)).toEqual([at(1), at(6)]);
  });

  test("413 halves the batch (never below 20) and keeps every point", async () => {
    const u = await start();
    for (let i = 1; i <= 400; i++) u.uplinkOfferFix(fix(at(i * 5)), false);
    mockPost.mockImplementation(failing(413));
    const sizes: number[] = [];
    for (let s = 2010; s <= 2060; s += 10) {
      await tick(u, s);
      sizes.push(lastBody().pts.length);
    }
    expect(sizes).toEqual([300, 150, 75, 37, 20, 20]);
    expect(u.uplinkStatus().queued).toBe(400);
    // At the floor a 413 is just a failure: back off instead of hammering.
    await tick(u, 2065);
    expect(mockPost).toHaveBeenCalledTimes(6);
    // The smaller batch gets through and the queue drains from the oldest.
    mockPost.mockImplementation(server());
    await tick(u, 2200);
    expect(times(lastBody().pts)).toEqual(Array.from({ length: 20 }, (_, i) => at((i + 1) * 5)));
    expect(u.uplinkStatus().queued).toBe(380);
  });

  // 400 is the one answer that is a verdict on the message: the server read it and refused it.
  test("a 400 drops that batch and carries on", async () => {
    const u = await start();
    for (let i = 1; i <= 400; i++) u.uplinkOfferFix(fix(at(i * 5)), false);
    mockPost.mockImplementation(failing(400));
    await tick(u, 2010);
    expect(lastBody().pts).toHaveLength(300);
    // Those 300 will never be accepted, so they are gone; the 100 newer fixes are not.
    expect(u.uplinkStatus()).toMatchObject({ queued: 100, lastError: "HTTP 400" });
    expect(storedQueue().pts[0][0]).toBe(at(1505)); // and storage already agrees
    // Carries on at the normal pace: a rejection is not followed by a backoff.
    mockPost.mockImplementation(server());
    await tick(u, 2019);
    expect(mockPost).toHaveBeenCalledTimes(1);
    await tick(u, 2020);
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(lastBody().pts).toHaveLength(100);
    expect(u.uplinkStatus()).toMatchObject({ queued: 0, lastError: null });
  });

  test("a 400 drops only what that message carried", async () => {
    const u = await start();
    for (let i = 1; i <= 350; i++) u.uplinkOfferFix(fix(at(i * 5)), false);
    mockPost.mockImplementation(failing(400));
    await tick(u, 1800);
    expect(lastBody().pts).toHaveLength(300);
    expect(u.uplinkStatus().queued).toBe(50);
    await u.uplinkPersistNow();
    expect(storedQueue().pts[0][0]).toBe(at(1505)); // the newest 50 are still there
  });

  test("a rejected message takes its events with it, so one bad event cannot poison the rest", async () => {
    const u = await start();
    mockPost.mockImplementation(failing(400));
    await u.uplinkEvent({ t: at(1), type: "start" });
    expect(lastBody().ev).toEqual([{ t: at(1), type: "start" }]);
    mockPost.mockImplementation(server());
    u.uplinkOfferFix(fix(at(2)), false);
    await tick(u, 11);
    expect(lastBody().ev).toEqual([]);
    expect(times(lastBody().pts)).toEqual([at(2)]);
  });

  test("never two requests at once", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    const gate = deferred<Reply>();
    mockPost.mockImplementationOnce(() => gate.promise);
    const first = tick(u, 10);
    await turn();
    await tick(u, 11);
    await tick(u, 25);
    u.uplinkOfferFix(fix(at(26)), false);
    await tick(u, 40);
    expect(mockPost).toHaveBeenCalledTimes(1);
    gate.resolve(reply({ ack: at(1) }));
    await first;
    await tick(u, 41);
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(times(lastBody().pts)).toEqual([at(26)]);
  });

  test("a request that never settles cannot block uploads for good", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    mockPost.mockImplementationOnce(() => new Promise<Reply>(() => {})); // lost
    void tick(u, 10);
    await turn();
    await tick(u, 30);
    await tick(u, 54);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(u.uplinkStatus().sending).toBe(true);
    await tick(u, 55); // 45 s: given up on, and the batch goes again
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(u.uplinkStatus()).toMatchObject({ queued: 0, sending: false, lastError: null });
  });

  test("a phone clock that was moved back does not hold uploads up", async () => {
    const u = await start();
    await tick(u, 3600); // a heartbeat, an hour in
    u.uplinkOfferFix(fix(at(3601)), false);
    mockPost.mockImplementation(failing(503));
    await tick(u, 3610); // fails: backing off until 3620
    mockPost.mockClear();
    mockPost.mockImplementation(server());

    // The clock is set back an hour. Every time the module remembers is now far ahead:
    // none of them may make it wait an hour before it sends again.
    await tick(u, 12);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(times(lastBody().pts)).toEqual([at(3601)]);
    u.uplinkOfferFix(fix(at(13)), false);
    await tick(u, 22);
    expect(times(lastBody().pts)).toEqual([at(13)]);
    await tick(u, 51);
    expect(mockPost).toHaveBeenCalledTimes(2);
    await tick(u, 52); // and heartbeats are back on their 30 s pace
    expect(mockPost).toHaveBeenCalledTimes(3);
    expect(times(storedQueue().pts)).toEqual([]);
  });

  test("the server's cadence hints are applied within fixed clamps", async () => {
    const u = await start();
    mockPost.mockImplementation(server("live", { cfg: { sampleS: 1, flushS: 600, hbS: 5 } }));
    await tick(u, 30); // heartbeat: picks up the hints (clamped to 2 / 60 / 15)
    for (let s = 31; s <= 40; s++) u.uplinkOfferFix(fix(at(s)), false);
    expect(u.uplinkStatus().queued).toBe(5); // one fix per 2 s, not per 1 s
    await tick(u, 89);
    expect(mockPost).toHaveBeenCalledTimes(1); // flush every 60 s, not every 600
    await tick(u, 90);
    expect(mockPost).toHaveBeenCalledTimes(2);

    // Hints that are missing or not numbers change nothing.
    mockPost.mockImplementation(server("live", { cfg: { sampleS: "fast", hbS: null } }));
    await tick(u, 150);
    u.uplinkOfferFix(fix(at(151)), false);
    u.uplinkOfferFix(fix(at(152)), false);
    expect(u.uplinkStatus().queued).toBe(1);
  });

  test("a reply that acknowledges nothing slows resends to the heartbeat pace", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    mockPost.mockImplementation(async () => reply({ pub: "off", ack: null }));
    await tick(u, 10);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(u.uplinkStatus()).toMatchObject({ queued: 1, pub: "off", lastError: null });
    await tick(u, 20);
    await tick(u, 39);
    expect(mockPost).toHaveBeenCalledTimes(1); // not every 10 s
    await tick(u, 40);
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(times(lastBody().pts)).toEqual([at(1)]);
    // Once the server takes it again, the normal pace returns.
    mockPost.mockImplementation(server());
    await tick(u, 70);
    u.uplinkOfferFix(fix(at(71)), false);
    await tick(u, 80);
    expect(times(lastBody().pts)).toEqual([at(71)]);
  });

  // The server puts a phone's share, run and driver in order by sentAt. A caller's clock
  // reading can be seconds old by the time its message is built (it waited for storage, or
  // for a request in the air), so the raw reading could make the newer message look older.
  test("the send time never runs backwards from one message to the next", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    await tick(u, 20); // stamped with the caller's clock, as always
    expect(lastBody().sentAt).toBe(at(20));
    // A driver change that read its clock at at(15) and is only built now.
    u.uplinkSetContext(running({ driver: { name: "Tom", since: at(15) } }), at(15));
    await u.uplinkEvent({ t: at(15), type: "driver", name: "Tom" });
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(lastBody()).toMatchObject({ driver: { name: "Tom" }, sentAt: at(20) + 1 });
    // The hide message is stamped after everything before it too.
    await u.uplinkSetEnabled(false, at(10));
    expect(lastBody()).toMatchObject({ share: false, sentAt: at(20) + 2 });
    // And once the caller's clock is ahead again, it is used as it is.
    await u.uplinkSetEnabled(true, at(50));
    expect(lastBody()).toMatchObject({ share: true, sentAt: at(50) });
  });
});

// ───────────────────────────── heartbeats ─────────────────────────────

describe("heartbeats", () => {
  test("a heartbeat carries no points and head null", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    await tick(u, 10); // the fix goes, with itself as head
    expect(lastBody().head?.[0]).toBe(at(1));
    await tick(u, 39);
    expect(mockPost).toHaveBeenCalledTimes(1); // parked: nothing new to say yet
    await tick(u, 40);
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(lastBody()).toMatchObject({
      share: true,
      run: { id: T0, active: true },
      driver: { name: "Joe", since: T0 },
      st: { fg: true, q: 0, bg: "always", awake: true, lastFixT: at(1) },
      ev: [],
      pts: [],
      head: null, // the old fix is NOT repeated: a heartbeat never carries a position
    });
  });

  test("with no run and the switch on, a heartbeat goes out every hbS", async () => {
    const u = boot();
    const idle = running({ run: null, awake: false });
    u.uplinkSetContext(idle, T0);
    await u.uplinkSetEnabled(true, T0); // heartbeat 1
    const sentAt: number[] = [];
    for (let s = 1; s <= 125; s++) {
      await tick(u, s, idle);
      if (mockPost.mock.calls.length > sentAt.length + 1) sentAt.push(s);
    }
    expect(sentAt).toEqual([30, 60, 90, 120]);
    for (const body of bodies()) {
      expect(body).toMatchObject({ share: true, run: null, pts: [], head: null });
    }
  });

  test("before the run, a picked driver's `since` stays put from heartbeat to heartbeat", async () => {
    // The server compares driver.since between messages; one that moved with every
    // heartbeat would read as a driver change (and a write to its log) every 30 s.
    const u = boot();
    const picked = (name: string): Context =>
      running({ run: null, driver: { name, since: null } }); // no leg yet
    u.uplinkSetContext(picked("Joe Example"), T0);
    await u.uplinkSetEnabled(true, T0);
    await tick(u, 30, picked("Joe Example"));
    await tick(u, 60, picked("Joe Example"));
    await tick(u, 90, picked("Tom")); // someone else is picked: a new since, once
    await tick(u, 120, picked("Tom"));
    // The run starts and the leg's own start takes over.
    await tick(u, 150, running({ driver: { name: "Tom", since: at(140) } }));
    expect(bodies().map((b) => b.driver)).toEqual([
      { name: "Joe", since: T0 },
      { name: "Joe", since: T0 },
      { name: "Joe", since: T0 },
      { name: "Tom", since: at(90) },
      { name: "Tom", since: at(90) },
      { name: "Tom", since: at(140) },
    ]);
  });

  test("a caller that ticks every 15 s still lands a heartbeat every 30 s", async () => {
    const u = boot();
    const idle = running({ run: null });
    u.uplinkSetContext(idle, T0);
    await u.uplinkSetEnabled(true, T0);
    // A timer that fires a few ms short of 30 s must not push the heartbeat out to 45 s.
    for (const ms of [14_998, 29_996, 44_990, 59_995]) {
      u.uplinkSetContext(idle, T0 + ms);
      await u.uplinkTick(T0 + ms);
    }
    expect(bodies().map((b) => b.sentAt - T0)).toEqual([0, 29_996, 59_995]);
  });

  test("the newest fix goes out on its own when sampling skipped it (the car pulled up)", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1), { speed: 20 }), false);
    await tick(u, 10);
    u.uplinkOfferFix(fix(at(11), { speed: 6 }), false);
    u.uplinkOfferFix(fix(at(13), { speed: 0.4 }), false); // 2 s later: not queued, but newest
    await tick(u, 20);
    expect(times(lastBody().pts)).toEqual([at(11)]);
    expect(lastBody().head?.slice(0, 4)).toEqual([at(13), 40.75, -73.97, 0.4]);

    // The very last fix before standing still lands inside the 5 s window again. Nothing
    // is queued, yet it is news (the server needs it to see the car has stopped), so it
    // goes at the flush pace as head alone.
    u.uplinkOfferFix(fix(at(15), { speed: 0 }), false);
    expect(u.uplinkStatus().queued).toBe(0);
    await tick(u, 29);
    expect(mockPost).toHaveBeenCalledTimes(2);
    await tick(u, 30);
    expect(mockPost).toHaveBeenCalledTimes(3);
    expect(lastBody().pts).toEqual([]);
    expect(lastBody().head?.slice(0, 4)).toEqual([at(15), 40.75, -73.97, 0]);

    // Delivered once. After that the car is parked and only heartbeats follow.
    await tick(u, 40);
    await tick(u, 59);
    expect(mockPost).toHaveBeenCalledTimes(3);
    await tick(u, 60);
    expect(mockPost).toHaveBeenCalledTimes(4);
    expect(lastBody()).toMatchObject({ pts: [], head: null });
  });

  test("pub 'unapproved': heartbeats only, while the queue keeps growing", async () => {
    const u = await start("unapproved"); // the registration heartbeat already said so
    expect(u.uplinkStatus().pub).toBe("unapproved");
    for (let s = 1; s <= 28; s += 5) u.uplinkOfferFix(fix(at(s)), false);
    await tick(u, 10);
    await tick(u, 29);
    expect(mockPost).not.toHaveBeenCalled(); // fixes are waiting, but not for a flush
    await tick(u, 30);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(lastBody()).toMatchObject({ share: true, pts: [], head: null });
    expect(lastBody().st).toMatchObject({ q: 6, lastFixT: at(26) });

    for (let s = 31; s <= 58; s += 5) u.uplinkOfferFix(fix(at(s)), false);
    await tick(u, 60);
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(lastBody()).toMatchObject({ pts: [], head: null });
    expect(u.uplinkStatus()).toMatchObject({ queued: 12, pub: "unapproved", lastError: null });
    expect(u.uplinkAlert(at(600))).toBeNull(); // the server IS answering: no alarm

    // Approved: the next heartbeat's reply says so, and the backlog follows.
    mockPost.mockImplementation(server("armed"));
    await tick(u, 90);
    expect(lastBody()).toMatchObject({ pts: [], head: null });
    expect(u.uplinkStatus().pub).toBe("armed");
    await tick(u, 100);
    expect(lastBody().pts).toHaveLength(12);
    expect(lastBody().head?.[0]).toBe(at(56));
    expect(u.uplinkStatus().queued).toBe(0);
  });

  test("a device that sends fixes before it learns it is unapproved loses none of them", async () => {
    const u = boot();
    mockPost.mockImplementation(failing(0));
    u.uplinkSetContext(running(), T0);
    await u.uplinkSetEnabled(true, T0); // no answer yet: the server's verdict is unknown
    u.uplinkOfferFix(fix(at(1)), false);
    mockPost.mockImplementation(server("unapproved", { ack: null }));
    await tick(u, 10); // so the fix goes along; the server acknowledges nothing
    expect(lastBody().pts).toHaveLength(1);
    expect(u.uplinkStatus()).toMatchObject({ queued: 1, pub: "unapproved" });
    await tick(u, 40);
    expect(lastBody()).toMatchObject({ pts: [], head: null });
    expect(u.uplinkStatus().queued).toBe(1);
  });
});

// ───────────────────────────── events ─────────────────────────────

describe("trip events", () => {
  test("an event goes out at once and is resent until acknowledged", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    mockPost.mockImplementation(failing(0));
    await u.uplinkEvent({ t: at(3), type: "start" }); // 3 s after the last attempt: still sent
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(lastBody().ev).toEqual([{ t: at(3), type: "start" }]);
    expect(times(lastBody().pts)).toEqual([at(1)]);
    expect(storedQueue().ev).toEqual([{ t: at(3), type: "start" }]); // durable straight away

    // A second event during the backoff is still sent at once, with the first.
    await u.uplinkEvent({ t: at(5), type: "driver", name: "Tom Smith" });
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(lastBody().ev).toEqual([
      { t: at(3), type: "start" },
      { t: at(5), type: "driver", name: "Tom" },
    ]);

    mockPost.mockImplementation(server());
    await tick(u, 60);
    expect(lastBody().ev).toHaveLength(2);
    await tick(u, 90);
    expect(lastBody().ev).toEqual([]); // acknowledged: gone
    expect(storedQueue().ev).toEqual([]);
  });

  test("a driver event never carries more than a first name", async () => {
    const u = await start();
    await u.uplinkEvent({ t: at(1), type: "driver", name: "+1 917 555 0100" });
    expect(lastBody().ev).toEqual([{ t: at(1), type: "driver", name: "Driver" }]);
    await u.uplinkEvent({ t: at(2), type: "driver" });
    expect(lastBody().ev).toEqual([{ t: at(2), type: "driver", name: "Driver" }]);
  });

  test("the context is sanitised too: driver name and run", async () => {
    const u = await start();
    u.uplinkSetContext(
      running({ driver: { name: "+1 917 555 0100", since: Number.NaN } }),
      at(1)
    );
    await u.uplinkEvent({ t: at(1), type: "start" });
    expect(lastBody().driver).toEqual({ name: "Driver", since: at(1) });
  });

  test("the same event queued twice is sent once; unknown events are ignored", async () => {
    const u = await start();
    mockPost.mockImplementation(failing(0));
    await u.uplinkEvent({ t: at(1), type: "stop" });
    await u.uplinkEvent({ t: at(1), type: "stop" });
    await u.uplinkEvent({ t: at(2), type: "lunch" as never });
    await u.uplinkEvent({ t: Number.NaN, type: "stop" });
    await u.uplinkEvent(null as never);
    expect(storedQueue().ev).toEqual([{ t: at(1), type: "stop" }]);
  });

  test("fixes still queued when the run stops are sent afterwards", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    mockPost.mockImplementation(failing(0));
    const stopped = running({ run: { id: T0, active: false } });
    u.uplinkSetContext(stopped, at(2));
    await u.uplinkEvent({ t: at(2), type: "stop" }); // no signal at the hotel door
    mockPost.mockImplementation(server("finished"));
    await tick(u, 12, stopped);
    expect(lastBody()).toMatchObject({ run: { id: T0, active: false } });
    expect(times(lastBody().pts)).toEqual([at(1)]);
    expect(lastBody().ev).toEqual([{ t: at(2), type: "stop" }]);
    expect(u.uplinkStatus()).toMatchObject({ queued: 0, pub: "finished" });
  });
});

// ───────────────────────────── one run after another ─────────────────────────────
//
// The newest fix and its time are remembered for the whole app session. A second run in
// the same session must not inherit them. If it did, its Start message would report the old
// run's last fix time, and if the old run had ended while rolling, the first tick of the new
// run would say "GPS has stopped updating" before a single fix could have arrived.

describe("a second run in the same app session", () => {
  const first = (active: boolean): Context => running({ run: { id: T0, active } });
  const second = (): Context =>
    running({ run: { id: at(600), active: true }, driver: { name: "Joe", since: at(600) } });

  /** Run 1: a fix at speed, then one more as the car is stopped (sampled out: head only). */
  async function firstRunStopped(): Promise<Uplink> {
    const u = await start();
    u.uplinkOfferFix(fix(at(10), { speed: 30 }), false);
    await tick(u, 11, first(true));
    u.uplinkOfferFix(fix(at(12), { speed: 28 }), false);
    u.uplinkSetContext(first(false), at(13));
    await u.uplinkEvent({ t: at(13), type: "stop" });
    return u;
  }

  test("the Stop message still carries the last fix of the run it ends", async () => {
    await firstRunStopped();
    expect(lastBody()).toMatchObject({
      run: { id: T0, active: false },
      ev: [{ t: at(13), type: "stop" }],
      st: { lastFixT: at(12) },
    });
    expect(lastBody().head?.[0]).toBe(at(12));
  });

  test("the next run does not inherit the last fix of the one before it", async () => {
    const u = await firstRunStopped();
    // Ten minutes later, without restarting the app, the next run starts.
    u.uplinkSetContext(second(), at(600));
    await u.uplinkEvent({ t: at(600), type: "start" });
    expect(lastBody()).toMatchObject({
      run: { id: at(600), active: true },
      ev: [{ t: at(600), type: "start" }],
      pts: [],
      head: null,
    });
    expect(lastBody().st?.lastFixT).toBeNull(); // not the old run's at(12)

    // The hook's first tick of the new run: no fix can have arrived yet. Not an alarm.
    await tick(u, 601, second());
    expect(u.uplinkAlert(at(601))).toBeNull();
    for (const s of [660, 720, 780]) {
      await tick(u, s, second());
      expect(u.uplinkAlert(at(s))).toBeNull();
    }

    // The new run's own fixes are reported as usual...
    u.uplinkOfferFix(fix(at(790), { speed: 30 }), false);
    await tick(u, 791, second());
    expect(lastBody().st?.lastFixT).toBe(at(790));
    expect(lastBody().head?.[0]).toBe(at(790));
    // ...and a real stall in it is still caught, two minutes after its last fix.
    await tick(u, 909, second());
    expect(u.uplinkAlert(at(909))).toBeNull();
    await tick(u, 910, second());
    expect(u.uplinkAlert(at(910))).toBe("GPS has stopped updating");
  });

  test("a failing upload in the new run is announced after three minutes, not five", async () => {
    // Otherwise the stale alert would spend the five-minute throttle at the Start press.
    const u = await firstRunStopped();
    mockPost.mockImplementation(failing(0));
    u.uplinkSetContext(second(), at(600));
    await u.uplinkEvent({ t: at(600), type: "start" }); // the first failure
    let spokenAt: number | null = null;
    for (let s = 601; s <= 900 && spokenAt == null; s++) {
      await tick(u, s, second());
      if (u.uplinkAlert(at(s)) != null) spokenAt = s;
    }
    expect(spokenAt).toBe(780);
  });

  test("a Reset still sends the newest fix of the run it wipes", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(10), { speed: 30 }), false);
    await tick(u, 11, first(true));
    u.uplinkOfferFix(fix(at(12), { speed: 28 }), false); // sampled out: travels as head
    u.uplinkSetContext(running({ run: null }), at(13));
    await u.uplinkEvent({ t: at(13), type: "reset" });
    expect(lastBody()).toMatchObject({ run: null, ev: [{ t: at(13), type: "reset" }] });
    expect(lastBody().head?.[0]).toBe(at(12));
    expect(lastBody().st?.lastFixT).toBe(at(12));
    // The run after the Reset starts clean too.
    u.uplinkSetContext(second(), at(600));
    await u.uplinkEvent({ t: at(600), type: "start" });
    expect(lastBody().head).toBeNull();
    expect(lastBody().st?.lastFixT).toBeNull();
    await tick(u, 601, second());
    expect(u.uplinkAlert(at(601))).toBeNull();
  });
});

// ───────────────────────────── a run that was started before sharing ─────────────────────────────
//
// The server begins the public run from the Start press. Events are ignored while the
// switch is off. Say a run is started first and shared second. Unless the app keeps the
// press and sends it once sharing is on, the server has no start on record at all, and
// once the car has left the garage the page waits for an operator to set one by hand.

describe("Share live switched on while a run is under way", () => {
  /** Start is pressed at T0 with the switch off, then `seconds` of driving. */
  async function startedUnshared(seconds: number): Promise<Uplink> {
    const u = boot();
    u.uplinkSetContext(running({ run: null }), T0 - 1000);
    u.uplinkSetContext(running(), T0);
    await u.uplinkEvent({ t: T0, type: "start" });
    for (let s = 1; s <= seconds; s++) {
      u.uplinkOfferFix(fix(at(s)), false);
      await tick(u, s);
    }
    expect(mockPost).not.toHaveBeenCalled(); // off means off
    return u;
  }

  const startsSent = () =>
    bodies()
      .flatMap((b) => b.ev ?? [])
      .filter((e) => e.type === "start");

  test("the Start press goes out with the message that registers the phone", async () => {
    const u = await startedUnshared(59);
    u.uplinkSetContext(running(), at(60));
    await u.uplinkSetEnabled(true, at(60));
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(lastBody()).toMatchObject({
      share: true,
      run: { id: T0, active: true },
      // Stamped with the moment it was made (the run id), not with the switch.
      ev: [{ t: T0, type: "start" }],
      pts: [],
      head: null,
    });

    // Sent once: 140 s of fixes follow and none of those messages repeats it.
    for (let s = 61; s <= 200; s++) {
      u.uplinkOfferFix(fix(at(s)), false);
      await tick(u, s);
    }
    expect(mockPost.mock.calls.length).toBeGreaterThan(10);
    expect(startsSent()).toEqual([{ t: T0, type: "start" }]);
    expect(storedQueue().ev).toEqual([]); // acknowledged, and storage agrees
  });

  test("it is kept until the server takes it, across a restart too", async () => {
    const u = await startedUnshared(5);
    mockPost.mockImplementation(failing(0));
    u.uplinkSetContext(running(), at(60));
    await u.uplinkSetEnabled(true, at(60)); // no signal in the garage
    expect(lastBody().ev).toEqual([{ t: T0, type: "start" }]);
    expect(storedQueue().ev).toEqual([{ t: T0, type: "start" }]); // durable straight away

    const again = boot(true);
    // The server answers, but this phone is not approved yet: nothing is acknowledged.
    mockPost.mockImplementation(async () => reply({ pub: "unapproved" }));
    await again.uplinkTick(at(100));
    expect(lastBody().ev).toEqual([{ t: T0, type: "start" }]);
    expect(storedQueue().ev).toEqual([{ t: T0, type: "start" }]);
    // Approved: the next heartbeat delivers it.
    mockPost.mockImplementation(server("armed"));
    await again.uplinkTick(at(130));
    expect(lastBody().ev).toEqual([{ t: T0, type: "start" }]);
    await again.uplinkTick(at(160));
    expect(lastBody().ev).toEqual([]);
    expect(storedQueue().ev).toEqual([]);
  });

  test("a tick that slips in while the switch is being saved does not hold the Start back", async () => {
    const u = await startedUnshared(5);
    // The settings write is slow, and the hook's 1 Hz tick runs in the middle of it.
    const write = storage().setItem.getMockImplementation() as (...args: unknown[]) => unknown;
    const gate = deferred<void>();
    storage().setItem.mockImplementationOnce(async (...args: unknown[]) => {
      await gate.promise;
      return write(...args);
    });
    u.uplinkSetContext(running(), at(60));
    const switchedOn = u.uplinkSetEnabled(true, at(60));
    await turn();
    await tick(u, 61); // this tick sends the registration message, before the press is queued
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(lastBody()).toMatchObject({ share: true, ev: [] });
    gate.resolve();
    await switchedOn;
    // The press follows at once, not at the next 10 s slot.
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(lastBody().ev).toEqual([{ t: T0, type: "start" }]);
    // Its caller read the clock a second before the tick's did, but it is the later
    // message, and it is stamped as such.
    expect(bodies().map((b) => b.sentAt)).toEqual([at(61), at(61) + 1]);
  });

  test("no run, or a run that has already stopped: nothing to report", async () => {
    const idle = boot();
    idle.uplinkSetContext(running({ run: null }), T0);
    await idle.uplinkSetEnabled(true, T0);
    expect(lastBody().ev).toEqual([]);

    const stopped = boot();
    stopped.uplinkSetContext(running({ run: { id: T0, active: false } }), at(900));
    await stopped.uplinkSetEnabled(true, at(900));
    expect(lastBody()).toMatchObject({ run: { id: T0, active: false }, ev: [] });
  });

  test("off and on again mid-run reports the same Start again (the server ignores a repeat)", async () => {
    const u = await start();
    await u.uplinkEvent({ t: T0, type: "start" }); // the press itself: sent and acknowledged
    u.uplinkSetContext(running(), at(600));
    await u.uplinkSetEnabled(false, at(600));
    u.uplinkSetContext(running(), at(900));
    await u.uplinkSetEnabled(true, at(900));
    expect(lastBody()).toMatchObject({ share: true, ev: [{ t: T0, type: "start" }] });
    // The press, then once more for the switch-on: same time, same type, same event.
    expect(startsSent()).toEqual([
      { t: T0, type: "start" },
      { t: T0, type: "start" },
    ]);
  });

  test("with no context in hand, the run is read from the stored trip", async () => {
    boot();
    disk()[TRIP_KEY] = JSON.stringify({
      active: true,
      startedAt: at(7),
      drivers: [],
      segments: [],
      currentDriverId: null,
    });
    const u = boot(true); // a fresh runtime: nobody has set the context
    await u.uplinkSetEnabled(true, at(60));
    expect(lastBody()).toMatchObject({
      run: { id: at(7), active: true },
      ev: [{ t: at(7), type: "start" }],
    });
  });
});

// ───────────────────────────── "the server has the start" ─────────────────────────────

describe("the status says whether the server has the Start press", () => {
  const run = (seconds: number): Context =>
    running({ run: { id: at(seconds), active: true } });

  test("pending until the server acknowledges it, then when that was", async () => {
    const u = boot();
    u.uplinkSetContext(running({ run: null }), T0);
    await u.uplinkSetEnabled(true, T0);
    expect(u.uplinkStatus()).toMatchObject({ startPending: false, startAckAt: null }); // no run

    // Start at at(5), with no signal.
    mockPost.mockImplementation(failing(0));
    u.uplinkSetContext(run(5), at(5));
    await u.uplinkEvent({ t: at(5), type: "start" });
    expect(u.uplinkStatus()).toMatchObject({ startPending: true, startAckAt: null });

    // The server answers but acknowledges nothing (this phone is not approved yet).
    mockPost.mockImplementation(async () => reply({ pub: "unapproved" }));
    await tick(u, 15, run(5));
    expect(u.uplinkStatus()).toMatchObject({
      pub: "unapproved",
      startPending: true,
      startAckAt: null,
    });

    // Approved, and the Start press is taken.
    mockPost.mockImplementation(server("armed"));
    await tick(u, 45, run(5));
    expect(lastBody().ev).toEqual([{ t: at(5), type: "start" }]);
    expect(u.uplinkStatus()).toMatchObject({
      pub: "armed",
      startPending: false,
      startAckAt: at(45),
    });
    // It stays put while later messages are acknowledged.
    await tick(u, 75, run(5));
    expect(u.uplinkStatus().startAckAt).toBe(at(45));

    // A new run: its Start is a different press, and the server does not have it yet.
    mockPost.mockImplementation(failing(0));
    u.uplinkSetContext(run(500), at(500));
    await u.uplinkEvent({ t: at(500), type: "start" });
    expect(u.uplinkStatus()).toMatchObject({ startPending: true, startAckAt: null });
  });

  test("several presses delivered in one message: the status follows the current run", async () => {
    const u = await start();
    mockPost.mockImplementation(failing(0)); // no signal: a false start, a stop, the real start
    u.uplinkSetContext(run(5), at(5));
    await u.uplinkEvent({ t: at(5), type: "start" });
    u.uplinkSetContext(running({ run: { id: at(5), active: false } }), at(6));
    await u.uplinkEvent({ t: at(6), type: "stop" });
    u.uplinkSetContext(run(7), at(7));
    await u.uplinkEvent({ t: at(7), type: "start" });
    expect(u.uplinkStatus()).toMatchObject({ startPending: true, startAckAt: null });

    mockPost.mockImplementation(server());
    await tick(u, 100, run(7));
    expect(lastBody().ev).toEqual([
      { t: at(5), type: "start" },
      { t: at(6), type: "stop" },
      { t: at(7), type: "start" },
    ]);
    expect(u.uplinkStatus()).toMatchObject({ startPending: false, startAckAt: at(100) });
  });

  test("a Start the server refused is never shown as registered", async () => {
    const u = await start();
    mockPost.mockImplementation(failing(400));
    u.uplinkSetContext(run(5), at(5));
    await u.uplinkEvent({ t: at(5), type: "start" });
    // The message was dropped (the frozen rule), and the press with it.
    expect(u.uplinkStatus()).toMatchObject({
      startPending: false,
      startAckAt: null,
      lastError: "HTTP 400",
    });
  });

  // A 404 is a missing route, not a refusal. Read as a refusal, it would delete the Start
  // press: the panel would show no start line at all, and the press would never reach the
  // server.
  test.each([404, 403])("a Start answered %i stays queued until the server takes it", async (status) => {
    const u = await start("armed");
    mockPost.mockImplementation(failing(status));
    u.uplinkSetContext(run(5), at(5));
    await u.uplinkEvent({ t: at(5), type: "start" });
    expect(u.uplinkStatus()).toMatchObject({
      startPending: true,
      startAckAt: null,
      lastError: `HTTP ${status}`,
    });
    expect(storedQueue().ev).toEqual([{ t: at(5), type: "start" }]); // and it is durable

    // Backing off like any failure: nothing at 14 s, the retry at 15 s.
    await tick(u, 14, run(5));
    expect(mockPost).toHaveBeenCalledTimes(1);
    mockPost.mockImplementation(server());
    await tick(u, 15, run(5));
    expect(lastBody().ev).toEqual([{ t: at(5), type: "start" }]);
    expect(u.uplinkStatus()).toMatchObject({
      startPending: false,
      startAckAt: at(15),
      lastError: null,
    });
    await u.uplinkPersistNow();
    expect(storedQueue().ev).toEqual([]);
  });

  test("switching off forgets it", async () => {
    const u = await start();
    await u.uplinkEvent({ t: T0, type: "start" });
    expect(u.uplinkStatus()).toMatchObject({ startPending: false, startAckAt: T0 });
    u.uplinkSetContext(running(), at(60));
    await u.uplinkSetEnabled(false, at(60));
    expect(u.uplinkStatus()).toMatchObject({ startPending: false, startAckAt: null });
  });

  test("a restart does not invent it: the answer was seen by the old runtime", async () => {
    const u = await start();
    await u.uplinkEvent({ t: T0, type: "start" });
    expect(u.uplinkStatus().startAckAt).toBe(T0);
    await u.uplinkPersistNow(); // the acknowledged press is off the phone's storage too
    const again = boot(true); // the app was restarted mid-run
    again.uplinkSetContext(running(), at(50));
    await again.uplinkTick(at(50));
    expect(again.uplinkStatus()).toMatchObject({
      enabled: true,
      startPending: false,
      startAckAt: null,
    });
  });
});

// ───────────────────────────── restarts and the background task ─────────────────────────────

describe("restarts", () => {
  test("the queue survives a restart", async () => {
    const u = await start();
    for (const s of [1, 6, 11]) u.uplinkOfferFix(fix(at(s)), true);
    mockPost.mockImplementation(failing(0));
    await u.uplinkEvent({ t: at(12), type: "driver", name: "Tom" });
    expect(u.uplinkStatus().queued).toBe(3);

    const again = boot(true); // the app was killed and started again
    mockPost.mockImplementation(server());
    await again.uplinkTick(at(60));
    expect(times(lastBody().pts)).toEqual([at(1), at(6), at(11)]);
    expect(lastBody().pts[0][6]).toBe(1);
    expect(lastBody().ev).toEqual([{ t: at(12), type: "driver", name: "Tom" }]);
    expect(lastBody().head).toBeNull(); // the head is this runtime's newest fix: none yet
    expect(again.uplinkStatus()).toMatchObject({ enabled: true, queued: 0 });
  });

  test("the queue is written at most every 10 s while it changes", async () => {
    // Unapproved, so fixes pile up and no send (which would also write) happens before 30 s.
    const u = await start("unapproved");
    expect(disk()[QUEUE_KEY]).toBeUndefined();
    u.uplinkOfferFix(fix(at(2)), false);
    await tick(u, 3);
    expect(times(storedQueue().pts)).toEqual([at(2)]); // first write
    u.uplinkOfferFix(fix(at(8)), false);
    await tick(u, 9);
    await tick(u, 12);
    expect(times(storedQueue().pts)).toEqual([at(2)]); // 9 s since the last write
    await tick(u, 13);
    expect(times(storedQueue().pts)).toEqual([at(2), at(8)]);
    // uplinkPersistNow does not wait for the 10 s.
    u.uplinkOfferFix(fix(at(14)), false);
    await u.uplinkPersistNow();
    expect(times(storedQueue().pts)).toEqual([at(2), at(8), at(14)]);
    expect(mockPost).not.toHaveBeenCalled();
  });

  test("a damaged stored queue is cleaned up, not trusted", async () => {
    await start();
    disk()[QUEUE_KEY] = JSON.stringify({
      pts: [
        [at(6), 40.75, -73.97, 30, 5, 270, 0],
        "junk",
        [at(1), 40.75, -73.97, null, null, null, 1],
        [at(6), 40.75, -73.97, 30, 5, 270, 0], // duplicate timestamp
        [at(9), 40.75, -73.97],
      ],
      ev: [{ t: at(2), type: "start" }, { t: at(3), type: "lunch" }, null],
    });
    const again = boot(true);
    await again.uplinkTick(at(60));
    expect(times(lastBody().pts)).toEqual([at(1), at(6)]); // valid, in time order
    expect(lastBody().ev).toEqual([{ t: at(2), type: "start" }]);
  });

  test("in a runtime the background task just started, run and driver come from the stored trip", async () => {
    await start(); // an earlier runtime turned sharing on
    disk()[TRIP_KEY] = JSON.stringify({
      active: true,
      startedAt: T0,
      miles: 12.5,
      maxMph: 81,
      lastCoord: null,
      lastFixAt: null,
      routeState: {},
      drivers: [{ id: "d1", phone: "+19175550100", name: "Joe Example", fromContact: true }],
      segments: [{ driverId: "d1", startedAt: at(5), endedAt: null, miles: 12.5, maxMph: 81 }],
      currentDriverId: "d1",
    });

    const task = boot(true); // iOS relaunched the app: nothing is in memory
    // What the background task does: offer the delivered fixes, then tick.
    task.uplinkOfferFix(fix(at(100)), true);
    task.uplinkOfferFix(fix(at(101)), true);
    await task.uplinkTick(at(102));
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(lastBody()).toMatchObject({
      share: true,
      run: { id: T0, active: true },
      driver: { name: "Joe", since: at(5) },
      st: { fg: false, awake: false, bg: "unknown", lastFixT: at(101) },
    });
    expect(lastBody().pts).toEqual([[at(100), 40.75, -73.97, 30, 5, 270, 1]]);
    expect(lastBody().head?.[0]).toBe(at(101));
  });

  test("a context older than 30 s is refreshed from the stored trip", async () => {
    const u = await start(); // the hook's context says: run active, app in front
    disk()[TRIP_KEY] = JSON.stringify({
      active: true,
      startedAt: T0,
      drivers: [{ id: "d2", phone: null, name: "Tom", fromContact: false }],
      segments: [{ driverId: "d2", startedAt: at(20), endedAt: null, miles: 0, maxMph: 0 }],
      currentDriverId: "d2",
    });
    await u.uplinkTick(at(30)); // exactly 30 s old: still the hook's word
    expect(lastBody()).toMatchObject({ driver: { name: "Joe" }, st: { fg: true } });
    u.uplinkOfferFix(fix(at(35)), true);
    await u.uplinkTick(at(41)); // the hook has gone quiet: the app is in the background
    expect(lastBody()).toMatchObject({
      run: { id: T0, active: true },
      driver: { name: "Tom", since: at(20) },
      st: { fg: false, awake: false, bg: "always" }, // the permission level is remembered
    });
    expect(times(lastBody().pts)).toEqual([at(35)]);
  });

  test("with no stored trip a stale context means: no run", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    await u.uplinkTick(at(31));
    expect(lastBody()).toMatchObject({ run: null, driver: null });
    expect(times(lastBody().pts)).toEqual([at(1)]); // what was queued still goes
    u.uplinkOfferFix(fix(at(40)), true);
    expect(u.uplinkStatus().queued).toBe(0);
  });
});

// ───────────────────────────── in-car alerts ─────────────────────────────

describe("uplinkAlert", () => {
  test("uploads failing for three minutes; at most one alert every five", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1), { speed: 2 }), false); // crawling: this is not about GPS
    mockPost.mockImplementation(failing(0));
    await tick(u, 10); // the first failure
    for (const s of [20, 40, 80, 140]) await tick(u, s);
    expect(u.uplinkAlert(at(189))).toBeNull(); // 179 s of failing
    await tick(u, 190);
    expect(u.uplinkAlert(at(190))).toBe("Live map upload has been failing for three minutes");
    expect(u.uplinkAlert(at(191))).toBeNull();
    expect(u.uplinkAlert(at(489))).toBeNull();
    await tick(u, 490);
    expect(u.uplinkAlert(at(490))).toBe("Live map upload has been failing for three minutes");

    // One reply from the server ends it.
    mockPost.mockImplementation(server());
    await tick(u, 800);
    expect(u.uplinkAlert(at(801))).toBeNull();
  });

  test("GPS stopped: app in front, last fix at speed, nothing for two minutes", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1), { speed: 30 }), false);
    await tick(u, 10);
    await tick(u, 120);
    expect(u.uplinkAlert(at(120))).toBeNull(); // 119 s
    await tick(u, 121);
    expect(u.uplinkAlert(at(121))).toBe("GPS has stopped updating");
    await tick(u, 122);
    expect(u.uplinkAlert(at(122))).toBeNull(); // not again for five minutes
    await tick(u, 421);
    expect(u.uplinkAlert(at(421))).toBe("GPS has stopped updating");
    // A fix arrives: all is well again.
    u.uplinkOfferFix(fix(at(800), { speed: 30 }), false);
    await tick(u, 801);
    expect(u.uplinkAlert(at(801))).toBeNull();
  });

  test("no GPS alert when the car simply stopped, is in the background, or has no run", async () => {
    const parked = await start();
    parked.uplinkOfferFix(fix(at(1), { speed: 2 }), false);
    await tick(parked, 300);
    expect(parked.uplinkAlert(at(300))).toBeNull();

    const unknownSpeed = await start();
    unknownSpeed.uplinkOfferFix(fix(at(1), { speed: -1 }), false);
    await tick(unknownSpeed, 300);
    expect(unknownSpeed.uplinkAlert(at(300))).toBeNull();

    const background = await start();
    background.uplinkOfferFix(fix(at(1), { speed: 30 }), false);
    await tick(background, 300, running({ fg: false }));
    expect(background.uplinkAlert(at(300))).toBeNull();

    const stopped = await start();
    stopped.uplinkOfferFix(fix(at(1), { speed: 30 }), false);
    await tick(stopped, 300, running({ run: { id: T0, active: false } }));
    expect(stopped.uplinkAlert(at(300))).toBeNull();
  });
});

// ───────────────────────────── never throws ─────────────────────────────

describe("no exported function ever throws or rejects", () => {
  async function exerciseEverything(u: Uplink): Promise<void> {
    expect(() => u.uplinkSetContext(running(), T0)).not.toThrow();
    expect(() => u.uplinkSetContext(null as never, T0)).not.toThrow();
    expect(() => u.uplinkSetContext({} as never, Number.NaN)).not.toThrow();
    expect(() => u.uplinkOfferFix(fix(at(1)), false)).not.toThrow();
    expect(() => u.uplinkOfferFix(undefined as never, true)).not.toThrow();
    await expect(u.uplinkSetEnabled(true, T0)).resolves.toBeUndefined();
    await expect(u.uplinkEvent({ t: at(2), type: "start" })).resolves.toBeUndefined();
    await expect(u.uplinkEvent(undefined as never)).resolves.toBeUndefined();
    for (const s of [3, 13, 43, 400]) {
      expect(() => u.uplinkOfferFix(fix(at(s)), true)).not.toThrow();
      await expect(u.uplinkTick(at(s))).resolves.toBeUndefined();
    }
    await expect(u.uplinkTick(Number.NaN)).resolves.toBeUndefined();
    await expect(u.uplinkReady()).resolves.toBeUndefined();
    await expect(u.uplinkPersistNow()).resolves.toBeUndefined();
    expect(() => u.uplinkStatus()).not.toThrow();
    expect(() => u.uplinkAlert(at(500))).not.toThrow();
    expect(() => u.uplinkAlert(Number.NaN)).not.toThrow();
    await expect(u.uplinkSetEnabled(false, at(501))).resolves.toBeUndefined();
    await expect(u.uplinkTick(at(600))).resolves.toBeUndefined();
    expect(() => u.displayCode("")).not.toThrow();
    expect(() => u.publicDriverName(undefined)).not.toThrow();
    expect(() => u.tripContext({} as never)).not.toThrow();
  }

  test("when storage throws", async () => {
    const u = boot();
    storage().getItem.mockImplementation(() => Promise.reject(new Error("disk")));
    storage().setItem.mockImplementation(() => Promise.reject(new Error("disk")));
    await exerciseEverything(u);
    expect(mockPost).not.toHaveBeenCalled(); // no settings, so no sharing
    expect(u.uplinkStatus()).toMatchObject({ enabled: false, code: "" });
  });

  test("when storage throws synchronously", async () => {
    const u = boot();
    const broken = () => {
      throw new Error("disk");
    };
    storage().getItem.mockImplementation(broken);
    storage().setItem.mockImplementation(broken);
    await exerciseEverything(u);
    expect(mockPost).not.toHaveBeenCalled();
  });

  test("when only writes fail, sharing still works from memory", async () => {
    const u = boot();
    storage().setItem.mockImplementation(() => Promise.reject(new Error("full")));
    await exerciseEverything(u);
    expect(mockPost).toHaveBeenCalled();
    expect(bodies()[0]).toMatchObject({ share: true });
  });

  test("when the network rejects", async () => {
    const u = boot();
    mockPost.mockImplementation(() => Promise.reject(new Error("offline")));
    await exerciseEverything(u);
    expect(mockPost).toHaveBeenCalled();
  });

  test("when the network throws synchronously", async () => {
    const u = boot();
    mockPost.mockImplementation(() => {
      throw new Error("boom");
    });
    await exerciseEverything(u);
    expect(mockPost).toHaveBeenCalled();
  });

  test("when the network answers with nonsense", async () => {
    const replies = [undefined, null, 7, "ok", {}, { status: "200" }, { status: 200, json: [] }];
    for (const nonsense of replies) {
      const u = boot();
      mockPost.mockImplementation(async () => nonsense);
      await exerciseEverything(u);
    }
  });

  test("a thrown network error is treated like no connection: the batch is kept", async () => {
    const u = await start();
    u.uplinkOfferFix(fix(at(1)), false);
    mockPost.mockImplementation(() => {
      throw new Error("boom");
    });
    await tick(u, 10);
    expect(u.uplinkStatus()).toMatchObject({
      queued: 1,
      lastError: "no connection",
      sending: false,
    });
    mockPost.mockImplementation(server());
    await tick(u, 20);
    expect(u.uplinkStatus()).toMatchObject({ queued: 0, lastError: null });
  });
});

// ───────────────────────────── the callers: hook and background task ─────────────────────────────
//
// The two callers that feed the uplink, run against the real uplink module with only the
// native modules replaced (inside these blocks only; the tests above never load them).
// What is pinned here is the wiring: which fields of a location reach the wire, that
// Start / Stop / a driver change go out at once, and the two fixes this update makes to
// tracking itself (below).

const FG_KEY = "flightradius:cannonball:fg";
const mockWatchPosition = jest.fn(async (..._args: unknown[]) => ({ remove: jest.fn() }));
const mockKeepAwake = {
  activate: jest.fn(async (_tag: string) => true),
  deactivate: jest.fn(async (_tag: string) => true),
};
const mockDefineTask = jest.fn();

/** Replace the native modules the hook and the task import. Call after resetModules(). */
function mockNativeModules(): void {
  jest.doMock("expo-location", () => ({
    Accuracy: { High: 4 },
    ActivityType: { AutomotiveNavigation: 2 },
    watchPositionAsync: mockWatchPosition,
    getForegroundPermissionsAsync: async () => ({ status: "granted", ios: { scope: "always" } }),
    getBackgroundPermissionsAsync: async () => ({ status: "granted" }),
    requestForegroundPermissionsAsync: async () => ({ status: "granted" }),
    requestBackgroundPermissionsAsync: async () => ({ status: "granted" }),
    hasStartedLocationUpdatesAsync: async () => true,
    startLocationUpdatesAsync: jest.fn(async () => undefined),
    stopLocationUpdatesAsync: jest.fn(async () => undefined),
  }));
  jest.doMock("expo-task-manager", () => ({ defineTask: mockDefineTask }));
  jest.doMock("expo-notifications", () => ({
    scheduleNotificationAsync: jest.fn(async () => "id"),
  }));
  jest.doMock("expo-speech", () => ({ speak: jest.fn() }));
  jest.doMock("expo", () => ({ requireOptionalNativeModule: () => mockKeepAwake }));
}

/** A fresh runtime that keeps the phone's storage, with the native modules replaced. */
function restartWithNativeMocks(): void {
  const saved = { ...disk() };
  jest.resetModules();
  Object.assign(disk(), saved);
  mockNativeModules();
}

/** The trip as cannonballStore persists it: Joe at the wheel, 120 miles in. */
function seedTrip(over: Record<string, unknown> = {}): void {
  disk()[TRIP_KEY] = JSON.stringify({
    active: true,
    startedAt: T0,
    miles: 120,
    maxMph: 82,
    lastCoord: { lat: 40.75, lon: -73.97 },
    lastFixAt: at(5000),
    routeState: {},
    drivers: [
      { id: "d1", phone: "+19175550100", name: "Joe Example", fromContact: true },
      { id: "d2", phone: "+19175550101", name: "+1 917 555 0101", fromContact: false },
    ],
    segments: [{ driverId: "d1", startedAt: T0, endedAt: null, miles: 120, maxMph: 82 }],
    currentDriverId: "d1",
    ...over,
  });
}

const storedTrip = () => JSON.parse(disk()[TRIP_KEY]);

/** A location as expo-location delivers it. */
function location(t: number, over: Record<string, number | null> = {}) {
  return {
    timestamp: t,
    coords: {
      latitude: 40.75,
      longitude: -73.97,
      altitude: 12,
      accuracy: 6,
      altitudeAccuracy: 4,
      heading: 265,
      speed: 31,
      ...over,
    },
  };
}

beforeEach(() => {
  mockWatchPosition.mockClear();
  mockKeepAwake.activate.mockClear();
  mockKeepAwake.deactivate.mockClear();
  mockDefineTask.mockClear();
});

afterAll(() => {
  const replaced = ["expo-location", "expo-task-manager", "expo-notifications", "expo-speech", "expo"];
  for (const name of replaced) jest.dontMock(name);
});

describe("tracker hook", () => {
  const NO_ROUTES: never[] = [];

  /** Start a fresh runtime in the given app state and mount the hook. */
  async function mountTracker(
    appState: "active" | "background",
    opts: { routes?: unknown[]; onRunComplete?: (observation: unknown) => void } = {}
  ) {
    restartWithNativeMocks();
    const { AppState } = require("react-native");
    AppState.currentState = appState;
    // The "pure" entry: it registers no afterEach hook from inside a running test.
    const { renderHook, act } = require("@testing-library/react-native/pure");
    const { useCannonballTracker } = require("./useCannonballTracker");
    /** Let effects, storage and the (mock) network run, inside act(). */
    const settle = (work?: () => unknown) =>
      act(async () => {
        await work?.();
        for (let i = 0; i < 5; i++) await turn();
      });
    const routes = opts.routes ?? NO_ROUTES;
    const hook = await renderHook(() =>
      useCannonballTracker(routes, undefined, opts.onRunComplete)
    );
    await settle();
    /** What iOS does when the user opens the app: the state changes, listeners hear it. */
    const bringToFront = () =>
      settle(() => {
        AppState.currentState = "active";
        for (const [, listener] of AppState.addEventListener.mock.calls) listener("active");
      });
    return { hook, settle, bringToFront, uplink: require("./cannonballUplink") as Uplink };
  }

  // Before 1.3.4 the hook claimed the "foreground" flag on every mount. When iOS relaunched
  // the app behind a locked screen, the background task then skipped every fix (no miles
  // until the app was opened). The flag is now claimed only when the app really is in front.
  test("relaunched in the background: the foreground flag is NOT claimed, so the task keeps counting", async () => {
    boot();
    seedTrip();
    disk()[FG_KEY] = "true"; // left behind by a process that was killed while in front
    const { hook, bringToFront } = await mountTracker("background");
    try {
      expect(disk()[FG_KEY]).toBe("false"); // even the stale "true" is cleared
      expect(mockWatchPosition).not.toHaveBeenCalled();
      // Nothing is written over the trip the background task is accumulating into.
      expect(storedTrip().miles).toBe(120);

      // The user opens the app: now the foreground watch takes over.
      await bringToFront();
      expect(disk()[FG_KEY]).toBe("true");
      expect(mockWatchPosition).toHaveBeenCalledTimes(1);
      expect(hook.result.current).toMatchObject({ active: true, startedAt: T0, miles: 120 });
    } finally {
      await hook.unmount();
    }
  });

  test("opened in the foreground: the flag is claimed and the watch starts, as before", async () => {
    boot();
    seedTrip();
    const { hook } = await mountTracker("active");
    try {
      expect(disk()[FG_KEY]).toBe("true");
      expect(mockWatchPosition).toHaveBeenCalledTimes(1);
      expect(hook.result.current).toMatchObject({ active: true, startedAt: T0, miles: 120 });
      expect(mockKeepAwake.activate).toHaveBeenCalledWith("cannonball"); // screen stays on
    } finally {
      await hook.unmount();
    }
  });

  test("with sharing on, a background relaunch tells the server the run is active and the app is not in front", async () => {
    await start(); // an earlier runtime turned the switch on
    seedTrip();
    const { hook } = await mountTracker("background");
    try {
      expect(mockPost).toHaveBeenCalledTimes(1);
      expect(lastBody()).toMatchObject({
        share: true,
        run: { id: T0, active: true },
        driver: { name: "Joe", since: T0 }, // first name only, from the roster
        st: { fg: false, awake: false },
        pts: [],
        head: null,
      });
      expect(hook.result.current.live).toMatchObject({ enabled: true, pub: "live" });
    } finally {
      await hook.unmount();
    }
  });

  test("no run in progress and sharing off: mounting sends nothing and holds nothing awake", async () => {
    boot();
    const { hook } = await mountTracker("active");
    try {
      expect(mockPost).not.toHaveBeenCalled();
      expect(mockWatchPosition).not.toHaveBeenCalled();
      expect(mockKeepAwake.activate).not.toHaveBeenCalled();
      expect(hook.result.current).toMatchObject({ active: false, live: { enabled: false } });
    } finally {
      await hook.unmount();
    }
  });

  test("with sharing on and no run, opening the app says hello at once (the Armed heartbeat)", async () => {
    await start("armed");
    seedTrip({ active: false, startedAt: null, segments: [] });
    const { hook } = await mountTracker("active");
    try {
      expect(mockPost).toHaveBeenCalledTimes(1);
      expect(lastBody()).toMatchObject({
        share: true,
        run: null,
        driver: { name: "Joe" },
        st: { fg: true, awake: false },
        pts: [],
        head: null,
      });
      expect(hook.result.current.live).toMatchObject({ enabled: true, pub: "armed" });
    } finally {
      await hook.unmount();
    }
  });

  test("a fix from the foreground watch reaches the queue with the right fields", async () => {
    await start();
    seedTrip();
    const { hook, uplink } = await mountTracker("active");
    try {
      const onFix = mockWatchPosition.mock.calls[0][1] as (loc: unknown) => void;
      const t = Date.now(); // the hook stamps its context with the real clock
      onFix(location(t));
      onFix(location(t + 1000, { speed: -1, heading: -1 })); // too soon to queue: head only
      await uplink.uplinkPersistNow();
      expect(storedQueue().pts).toEqual([[t, 40.75, -73.97, 31, 6, 265, 0]]);
    } finally {
      await hook.unmount();
    }
  });

  test("Start, a driver change, Stop and Reset each go out at once", async () => {
    await start();
    seedTrip({ active: false, startedAt: null, segments: [] });
    const { hook, settle } = await mountTracker("active");
    const withEvent = (type: string) =>
      bodies().find((b) => (b.ev ?? []).some((e) => e.type === type)) as Body;
    try {
      await settle(() => hook.result.current.start());
      const started = withEvent("start");
      expect(started).toMatchObject({ share: true, driver: { name: "Joe" } });
      expect(started.run).toEqual({ id: started.ev?.[0].t, active: true });
      expect(started.driver?.since).toBe(started.run?.id); // the leg opened with the run
      expect(mockKeepAwake.activate).toHaveBeenCalledWith("cannonball");
      expect(hook.result.current.active).toBe(true);

      // The second driver is in the roster by phone number only: it must not leave the phone.
      await settle(() => hook.result.current.setCurrentDriver("d2"));
      const swapped = withEvent("driver");
      expect(swapped.ev?.find((e) => e.type === "driver")?.name).toBe("Driver");
      expect(swapped.driver?.name).toBe("Driver");
      expect(swapped.run).toEqual(started.run);
      for (const body of bodies()) {
        expect(body.driver?.name ?? "").not.toMatch(/\d/);
        for (const e of body.ev ?? []) expect(e.name ?? "").not.toMatch(/\d/);
      }

      await settle(() => hook.result.current.stop());
      const stopped = withEvent("stop");
      expect(stopped.run).toEqual({ id: started.run?.id, active: false });
      expect(mockKeepAwake.deactivate).toHaveBeenCalledWith("cannonball");
      expect(hook.result.current.active).toBe(false);

      await settle(() => hook.result.current.reset());
      expect(withEvent("reset").run).toBeNull();
    } finally {
      await hook.unmount();
    }
  });

  test("setLiveEnabled flips the switch: on registers, off hides", async () => {
    boot();
    seedTrip({ active: false, startedAt: null, segments: [] });
    const { hook, settle } = await mountTracker("active");
    try {
      expect(mockPost).not.toHaveBeenCalled();
      await settle(() => hook.result.current.setLiveEnabled(true));
      expect(lastBody()).toMatchObject({ share: true, run: null, driver: { name: "Joe" } });
      expect(hook.result.current.live).toMatchObject({ enabled: true, pub: "live" });
      expect(hook.result.current.live.code).toMatch(/^[0-9A-F]{6}$/);

      await settle(() => hook.result.current.setLiveEnabled(false));
      expect(lastBody()).toMatchObject({ share: false, pts: [], head: null });
      expect(hook.result.current.live.enabled).toBe(false);
      expect(mockPost).toHaveBeenCalledTimes(2);
    } finally {
      await hook.unmount();
    }
  });

  // Start first, switch second: the Start press must still reach the server (it begins
  // the public run from it), and the panel must be able to say that it has.
  test("Start with sharing off, then the switch on: the Start press reaches the server", async () => {
    boot();
    seedTrip({ active: false, startedAt: null, segments: [] });
    const { hook, settle } = await mountTracker("active");
    try {
      await settle(() => hook.result.current.start());
      expect(hook.result.current.active).toBe(true);
      expect(mockPost).not.toHaveBeenCalled(); // sharing is off
      const startedAt = hook.result.current.startedAt as number;

      await settle(() => hook.result.current.setLiveEnabled(true));
      expect(bodies()[0]).toMatchObject({
        share: true,
        run: { id: startedAt, active: true },
        ev: [{ t: startedAt, type: "start" }],
      });
      expect(hook.result.current.live).toMatchObject({ enabled: true, startPending: false });
      expect(hook.result.current.live.startAckAt).not.toBeNull();
    } finally {
      await hook.unmount();
    }
  });

  // The Start confirmation's "Share live and start" button does exactly this, in one tap.
  test("the switch and Start in the same tap: the phone registers and the Start press follows", async () => {
    boot();
    seedTrip({ active: false, startedAt: null, segments: [] });
    const { hook, settle } = await mountTracker("active");
    try {
      await settle(() => {
        hook.result.current.setLiveEnabled(true);
        return hook.result.current.start();
      });
      const startedAt = hook.result.current.startedAt as number;
      expect(hook.result.current.active).toBe(true);
      expect(bodies()[0]).toMatchObject({ share: true });
      // One press, whichever message carried it (and however the two calls interleaved).
      const starts = bodies()
        .flatMap((b) => b.ev ?? [])
        .filter((e) => e.type === "start");
      expect(starts.length).toBeGreaterThan(0);
      for (const e of starts) expect(e).toEqual({ t: startedAt, type: "start" });
      const carrier = bodies().find((b) => (b.ev ?? []).length > 0) as Body;
      expect(carrier.run).toEqual({ id: startedAt, active: true });
      expect(hook.result.current.live).toMatchObject({ enabled: true, startPending: false });
      expect(hook.result.current.live.startAckAt).not.toBeNull();
    } finally {
      await hook.unmount();
    }
  });

  test("Start with sharing already on: the panel hears when the server has the Start press", async () => {
    await start("armed");
    seedTrip({ active: false, startedAt: null, segments: [] });
    const { hook, settle } = await mountTracker("active");
    try {
      expect(hook.result.current.live).toMatchObject({ startPending: false, startAckAt: null });
      mockPost.mockImplementation(failing(0)); // no signal as the car pulls out
      await settle(() => hook.result.current.start());
      expect(hook.result.current.live).toMatchObject({ startPending: true, startAckAt: null });
    } finally {
      await hook.unmount();
    }
  });

  // With no run active, say the panel's only refresh waited for the hello request to
  // settle. That can take up to 12 s, and all that time the panel would show "Off" (and a
  // dash for the code) with sharing on, just when a crew checks it at the garage. A Start
  // pressed in that time would be told the run will not be shown.
  test("a cold start shows the saved switch and code before the first upload is answered", async () => {
    await start("armed"); // an earlier runtime turned the switch on
    seedTrip({ active: false, startedAt: null, segments: [] });
    const gate = deferred<Reply>();
    mockPost.mockImplementation(() => gate.promise); // a weak signal: the hello takes its time
    const { hook, settle } = await mountTracker("active");
    try {
      expect(mockPost).toHaveBeenCalledTimes(1); // the hello is in the air...
      // ...and the panel already knows that sharing is on, and its code.
      expect(hook.result.current.live).toMatchObject({
        enabled: true,
        pub: null,
        lastError: null,
      });
      expect(hook.result.current.live.code).toMatch(/^[0-9A-F]{6}$/);
      await settle(() => gate.resolve(reply({ pub: "armed" })));
      expect(hook.result.current.live).toMatchObject({ enabled: true, pub: "armed" });
    } finally {
      await hook.unmount();
    }
  });

  test("switching off shows the hide as owed until the server has it", async () => {
    await start(); // an earlier runtime turned the switch on
    seedTrip({ active: false, startedAt: null, segments: [] });
    const { hook, settle } = await mountTracker("active");
    try {
      expect(hook.result.current.live).toMatchObject({ enabled: true, hidePending: false });
      mockPost.mockClear();
      const gate = deferred<Reply>();
      mockPost.mockImplementation(() => gate.promise);
      await settle(() => hook.result.current.setLiveEnabled(false));
      // The hide is in the air. Nothing has answered yet, so it is not a plain "off".
      expect(mockPost).toHaveBeenCalledTimes(1);
      expect(lastBody()).toMatchObject({ share: false });
      expect(hook.result.current.live).toMatchObject({
        enabled: false,
        hidePending: true,
        hideFailed: false,
      });
      // No connection: still owed, and now with a reason.
      await settle(() => gate.resolve({ status: 0, json: null }));
      expect(hook.result.current.live).toMatchObject({
        enabled: false,
        hidePending: true,
        lastError: "no connection",
      });
      // Back on before it got through: nothing is owed any more.
      mockPost.mockImplementation(server("armed"));
      await settle(() => hook.result.current.setLiveEnabled(true));
      expect(hook.result.current.live).toMatchObject({
        enabled: true,
        hidePending: false,
        hideFailed: false,
        lastError: null,
      });
      // Off again, with a connection: delivered, and plain "off".
      mockPost.mockImplementation(server("hidden"));
      await settle(() => hook.result.current.setLiveEnabled(false));
      expect(lastBody()).toMatchObject({ share: false });
      expect(hook.result.current.live).toMatchObject({
        enabled: false,
        hidePending: false,
        hideFailed: false,
        lastError: null,
      });
    } finally {
      await hook.unmount();
    }
  });

  // A stopped run stays on the panel until the next Start. Picking or adding a driver
  // recomputes the readout. If that measured "elapsed" up to the moment of the tap, a tap
  // ten minutes after the finish would add ten minutes to the final time.
  test("after Stop the clock stays stopped, whatever is tapped afterwards", async () => {
    boot();
    seedTrip({ active: false, startedAt: null, miles: 0, segments: [] });
    let now = at(0);
    const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
    const { hook, settle } = await mountTracker("active");
    try {
      await settle(() => hook.result.current.start());
      expect(hook.result.current).toMatchObject({ active: true, startedAt: at(0) });
      now = at(3600);
      await settle(() => hook.result.current.stop());
      expect(hook.result.current.active).toBe(false);

      now = at(4200); // ten minutes after the finish, someone taps a name
      await settle(() => hook.result.current.setCurrentDriver("d2"));
      expect(hook.result.current).toMatchObject({
        active: false,
        startedAt: at(0),
        elapsedSec: 3600,
        currentDriverId: "d2",
      });
      now = at(5000);
      await settle(() => {
        hook.result.current.addDriver("Sam", null, false);
      });
      expect(hook.result.current.elapsedSec).toBe(3600);

      // The next run counts from its own Start.
      now = at(6000);
      await settle(() => hook.result.current.start());
      now = at(6090);
      await settle(() => {
        hook.result.current.addDriver("Alex", null, false);
      });
      expect(hook.result.current).toMatchObject({
        active: true,
        startedAt: at(6000),
        elapsedSec: 90,
      });
      // And a Reset forgets the stop time along with the run.
      now = at(6100);
      await settle(() => hook.result.current.reset());
      expect(hook.result.current).toMatchObject({ active: false, startedAt: null, elapsedSec: 0 });
    } finally {
      clock.mockRestore();
      await hook.unmount();
    }
  });

  // After Stop a name on the panel is one tap, with no question, and it is uploaded like
  // any other change of driver. Keeping the finished page on whoever drove the run in is
  // the server's job (it reads who was driving as of the finish). The phone's half is
  // what lets it: the tap goes up as a change made THEN, and nothing sent after Stop
  // dates another name at the wheel at or before the Stop. The phone cannot be corrected
  // once the car has left, so that half is pinned here.
  test("a driver tapped after Stop is reported as a change made then, never as who drove the run in", async () => {
    await start(); // an earlier runtime turned the switch on
    seedTrip({
      active: false,
      startedAt: null,
      miles: 0,
      segments: [],
      drivers: [
        { id: "d1", phone: null, name: "Joe", fromContact: false },
        { id: "d2", phone: null, name: "Bob", fromContact: false },
        { id: "d3", phone: null, name: "Sam", fromContact: false },
      ],
      currentDriverId: "d1",
    });
    let now = at(60);
    const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
    const { hook, settle } = await mountTracker("active");
    const driverEvents = (sent: Body[]) =>
      sent.flatMap((b) => b.ev ?? []).filter((e) => e.type === "driver");
    /** The message that carried the driver change made at `t`. */
    const carrying = (t: number) =>
      bodies().find((b) => driverEvents([b]).some((e) => e.t === t)) as Body;
    /**
     * Who everything sent so far puts at the wheel at `t`: of every name the phone has
     * given a time (the driver in a message with the start of their leg, a driver event
     * with its own time), the latest at or before `t`.
     */
    const atTheWheel = (t: number) =>
      bodies()
        .flatMap((b) => [
          ...(b.driver ? [{ t: b.driver.since, name: b.driver.name }] : []),
          ...driverEvents([b]).map((e) => ({ t: e.t, name: e.name })),
        ])
        .filter((said) => said.t <= t)
        .sort((a, b) => a.t - b.t)
        .pop()?.name;
    try {
      now = at(100);
      await settle(() => hook.result.current.start()); // Joe drives first
      now = at(3700);
      await settle(() => hook.result.current.setCurrentDriver("d2")); // Bob takes over
      now = at(7300);
      await settle(() => hook.result.current.setCurrentDriver("d1")); // Joe drives it in
      // During a run a switch opens a leg, and the event and the leg carry one clock
      // reading: the two can never disagree about when the wheel changed hands.
      expect(carrying(at(3700))).toMatchObject({
        run: { id: at(100), active: true },
        driver: { name: "Bob", since: at(3700) },
      });
      now = at(9000);
      await settle(() => hook.result.current.stop());
      const stopped = bodies().find((b) => (b.ev ?? []).some((e) => e.type === "stop")) as Body;
      expect(stopped).toMatchObject({
        run: { id: at(100), active: false },
        driver: { name: "Joe", since: at(7300) },
      });
      expect(stopped.ev).toContainEqual({ t: at(9000), type: "stop" });
      expect(atTheWheel(at(9000))).toBe("Joe");
      const sentByStop = bodies().length;

      // Ten minutes later, at the hotel, two names are tapped.
      now = at(9600);
      await settle(() => hook.result.current.setCurrentDriver("d2")); // Bob drove a leg earlier
      now = at(9700);
      await settle(() => hook.result.current.setCurrentDriver("d3")); // Sam never drove
      const late = bodies().slice(sentByStop);
      // Each tap goes up as an event stamped with the tap, and every message says the run
      // is over.
      expect(driverEvents(late)).toContainEqual({ t: at(9600), type: "driver", name: "Bob" });
      expect(driverEvents(late)).toContainEqual({ t: at(9700), type: "driver", name: "Sam" });
      for (const body of late) expect(body.run).toEqual({ id: at(100), active: false });
      // The driver those messages name comes with the start of a leg of their own (old
      // news: it went up when that leg began) or, with no leg, with the tap itself.
      expect(carrying(at(9600)).driver).toEqual({ name: "Bob", since: at(3700) });
      expect(carrying(at(9700)).driver).toEqual({ name: "Sam", since: at(9700) });
      // So the run was still driven in by Joe, and the taps are changes made afterwards.
      expect(atTheWheel(at(9000))).toBe("Joe");
      expect(atTheWheel(at(9600))).toBe("Bob");
      expect(atTheWheel(at(9700))).toBe("Sam");
    } finally {
      clock.mockRestore();
      await hook.unmount();
    }
  });

  // Unlikely, since the permission was granted a moment earlier. But if it happens, it
  // happens at the garage, where the simplest answer to anything odd is to press Start
  // again. So a second press must finish the job.
  test("a Start that failed at the GPS watch is finished by pressing Start again", async () => {
    boot();
    seedTrip({ active: false, startedAt: null, miles: 0, segments: [] });
    const { hook, settle } = await mountTracker("active");
    try {
      mockWatchPosition.mockRejectedValueOnce(new Error("location unavailable"));
      let failure: unknown = null;
      await settle(() =>
        hook.result.current.start().catch((e: unknown) => {
          failure = e;
        })
      );
      expect(failure).toBeInstanceOf(Error);
      // By then the run had been marked active and saved, but nothing is running, and the
      // panel (which follows `active`) still shows Start.
      expect(hook.result.current.active).toBe(false);
      expect(storedTrip().active).toBe(true);
      const startedAt = storedTrip().startedAt as number;
      expect(mockWatchPosition).toHaveBeenCalledTimes(1);

      let result: unknown = null;
      await settle(async () => {
        result = await hook.result.current.start();
      });
      expect(result).toEqual({ ok: true });
      expect(mockWatchPosition).toHaveBeenCalledTimes(2); // the watch is running now
      // The same run, with its original start time: the server already has that press.
      expect(hook.result.current).toMatchObject({ active: true, startedAt });
      expect(storedTrip()).toMatchObject({ active: true, startedAt });
    } finally {
      await hook.unmount();
    }
  });

  test("a second Stop does not report the finished run to the ETA calibrator again", async () => {
    boot();
    seedTrip(); // 120 miles in, started long ago, last seen in Manhattan
    const onRunComplete = jest.fn();
    const central = {
      id: "central",
      name: "Central",
      waypoints: [],
      polyline: [
        { lat: 40.76, lon: -74.0 },
        { lat: 39.96, lon: -83.0 },
      ],
      distanceMeters: 2800 * 1609.344,
      builtAt: T0,
      events: [],
    };
    const { hook, settle } = await mountTracker("active", { routes: [central], onRunComplete });
    try {
      await settle(() => hook.result.current.stop());
      expect(onRunComplete).toHaveBeenCalledTimes(1);
      expect(onRunComplete.mock.calls[0][0]).toMatchObject({ routeId: "central", miles: 120 });
      // A second "Stop the run?" (a double tap opened two) is confirmed as well.
      await settle(() => hook.result.current.stop());
      expect(onRunComplete).toHaveBeenCalledTimes(1);
    } finally {
      await hook.unmount();
    }
  });
});

describe("background location task", () => {
  type Task = (body: { data?: unknown; error?: unknown }) => Promise<void>;

  /** A fresh runtime (as when iOS wakes the app) with the task defined. */
  function loadTask(): Task {
    restartWithNativeMocks();
    require("./cannonballBackgroundTask");
    expect(mockDefineTask).toHaveBeenCalledTimes(1);
    expect(mockDefineTask.mock.calls[0][0]).toBe("flightradius-bg-cannonball");
    return mockDefineTask.mock.calls[0][1] as Task;
  }

  test("uploads the delivered fixes in EVERY app state, even while the foreground owns the odometer", async () => {
    await start();
    seedTrip();
    disk()[FG_KEY] = "true"; // the app is open: the odometer below skips this delivery
    const run = loadTask();
    mockPost.mockClear();
    const t = Date.now(); // the task ticks the uplink with the real clock
    await run({ data: { locations: [location(t - 2000), location(t - 1000, { speed: 29 })] } });
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(lastBody()).toMatchObject({
      share: true,
      run: { id: T0, active: true },
      driver: { name: "Joe", since: T0 },
      st: { fg: false },
    });
    expect(lastBody().pts).toEqual([[t - 2000, 40.75, -73.97, 31, 6, 265, 1]]); // flag 1
    expect(lastBody().head).toEqual([t - 1000, 40.75, -73.97, 29, 6, 265, 1]);
    expect(storedTrip().miles).toBe(120); // the foreground watch is counting, not the task
  });

  test("counts the miles without waiting for the upload", async () => {
    await start();
    const t = Date.now();
    seedTrip({ lastFixAt: t - 10_000 });
    disk()[FG_KEY] = "false";
    const run = loadTask();
    const gate = deferred<Reply>();
    mockPost.mockReset();
    mockPost.mockImplementation(() => gate.promise); // a slow network
    // About 300 m north of the last anchor, 10 s later: roughly 67 mph.
    const done = run({ data: { locations: [location(t, { latitude: 40.7527 })] } });
    let finished = false;
    void done.then(() => {
      finished = true;
    });
    for (let i = 0; i < 5; i++) await turn();
    expect(mockPost).toHaveBeenCalledTimes(1); // the upload is still in the air...
    expect(finished).toBe(false); // ...and the task stays alive for it...
    expect(storedTrip().miles).toBeGreaterThan(120.1); // ...but the miles are already in
    expect(storedTrip().miles).toBeLessThan(120.3);
    gate.resolve(reply({ ack: t }));
    await done;
    expect(finished).toBe(true);
  });

  test("a failing or throwing upload never disturbs the odometer", async () => {
    await start();
    const t = Date.now();
    seedTrip({ lastFixAt: t - 10_000 });
    disk()[FG_KEY] = "false";
    const run = loadTask();
    mockPost.mockReset();
    mockPost.mockImplementation(() => {
      throw new Error("boom");
    });
    await expect(
      run({ data: { locations: [location(t, { latitude: 40.7527 })] } })
    ).resolves.toBeUndefined();
    expect(storedTrip().miles).toBeGreaterThan(120.1);
  });

  test("with sharing off the task uploads nothing and counts miles as before", async () => {
    boot();
    const t = Date.now();
    seedTrip({ lastFixAt: t - 10_000 });
    disk()[FG_KEY] = "false";
    const run = loadTask();
    await run({ data: { locations: [location(t, { latitude: 40.7527 })] } });
    expect(mockPost).not.toHaveBeenCalled();
    expect(storedTrip().miles).toBeGreaterThan(120.1);
    expect(disk()[QUEUE_KEY]).toBeUndefined();
  });

  test("an error or an empty delivery is ignored", async () => {
    await start();
    seedTrip();
    const run = loadTask();
    mockPost.mockClear();
    await run({ error: { code: 1, message: "denied" } });
    await run({ data: { locations: [] } });
    await run({ data: {} });
    await run({});
    expect(mockPost).not.toHaveBeenCalled();
    expect(storedTrip().miles).toBe(120);
  });
});
