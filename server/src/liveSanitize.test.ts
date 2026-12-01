import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  sanitizeDriverName,
  sanitizeNote,
  displayCode,
  validateIngest,
  validateSettings,
  cleanPoint,
  fixesOf,
  isDeviceId,
  MAX_POINTS,
  MAX_EVENTS,
  MAX_FUTURE_MS,
  MAX_DELAY_S,
  type IngestMessage,
} from "./liveSanitize.js";
import type { WirePoint } from "./liveTypes.js";

// A fixed "server clock". Nothing in this file reads the real one, so the suite gives the
// same answer before, during and after the trip.
const NOW = 1_795_700_000_000;
const DEV = "abcdefghijklmnop";

const pt = (t: number, over: Partial<Record<1 | 2 | 3 | 4 | 5 | 6, unknown>> = {}): unknown[] => {
  const p: unknown[] = [t, 39.96123, -82.99877, 36.7, 5, 265, 0];
  for (const [i, v] of Object.entries(over)) p[Number(i)] = v;
  return p;
};

const body = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1,
  dev: DEV,
  app: "1.3.4",
  sentAt: NOW,
  share: true,
  run: null,
  driver: null,
  pts: [],
  head: null,
  ...over,
});

/** Validate and insist the message was accepted. */
function accept(b: unknown): IngestMessage {
  const r = validateIngest(b, NOW);
  assert.equal(r.ok, true, r.ok ? "" : r.error);
  return (r as { ok: true; value: IngestMessage }).value;
}

describe("sanitizeDriverName", () => {
  test("keeps the first word only", () => {
    assert.equal(sanitizeDriverName("Joe Example"), "Joe");
    assert.equal(sanitizeDriverName("  Joe  "), "Joe");
    assert.equal(sanitizeDriverName("Joe\tExample"), "Joe");
    assert.equal(sanitizeDriverName("Joe\nExample"), "Joe");
    assert.equal(sanitizeDriverName("Joe 2nd"), "Joe"); // a digit in a LATER word is irrelevant
  });

  test("a first word with any digit becomes 'Driver' (no phone numbers on the page)", () => {
    assert.equal(sanitizeDriverName("+1 917 555 0100"), "Driver");
    assert.equal(sanitizeDriverName("Tom2"), "Driver");
    assert.equal(sanitizeDriverName("9175550100"), "Driver");
    assert.equal(sanitizeDriverName("Tom２"), "Driver"); // full-width digit
    assert.equal(sanitizeDriverName("Tom٣"), "Driver"); // Arabic-Indic digit
  });

  test("empty, blank and non-string input becomes 'Driver'", () => {
    for (const v of ["", "   ", "\n\t", null, undefined, 42, {}, ["Joe"], true]) {
      assert.equal(sanitizeDriverName(v), "Driver", JSON.stringify(v));
    }
  });

  test("markup never survives", () => {
    const name = sanitizeDriverName("<img onerror=x>");
    assert.ok(!name.includes("<"), name);
    assert.equal(name, "img");
    assert.equal(sanitizeDriverName('"><script>alert()</script>'), "scriptalertscrip"); // letters only, 16
    assert.equal(sanitizeDriverName('"><script>alert(1)</script>'), "Driver"); // ...and it has a digit
  });

  test("bidi and zero-width characters are removed", () => {
    assert.equal(sanitizeDriverName("‮eoJ‬"), "eoJ"); // right-to-left override
    assert.equal(sanitizeDriverName("⁧Joe⁩"), "Joe"); // isolates
    assert.equal(sanitizeDriverName("J​o‍e"), "Joe"); // zero-width space / joiner
    assert.equal(sanitizeDriverName("​ Joe"), "Joe"); // an invisible "first word" is not a word
    assert.equal(sanitizeDriverName("﻿Joe"), "Joe");
    assert.equal(sanitizeDriverName("​⁠﻿"), "Driver");
    assert.equal(sanitizeDriverName("ㅤㅤ"), "Driver"); // Hangul filler: a blank "letter"
    assert.equal(sanitizeDriverName("Jo\u0000e\u0007"), "Joe"); // control codes
  });

  test("letters of any script, apostrophe and hyphen are kept", () => {
    assert.equal(sanitizeDriverName("O'Brien"), "O'Brien");
    assert.equal(sanitizeDriverName("O’Brien"), "O'Brien"); // the apostrophe iOS types
    assert.equal(sanitizeDriverName("Jean-Luc Picard"), "Jean-Luc");
    assert.equal(sanitizeDriverName("José"), "José"); // composed, so the accent is a letter
    assert.equal(sanitizeDriverName("Ｊｏｅ"), "Joe"); // full-width letters fold
    assert.equal(sanitizeDriverName("李雷"), "李雷");
    assert.equal(sanitizeDriverName("Joe!!!"), "Joe");
    assert.equal(sanitizeDriverName("---"), "Driver"); // punctuation alone is not a name
    assert.equal(sanitizeDriverName("'"), "Driver");
  });

  test("is capped at 16 characters without splitting a surrogate pair", () => {
    assert.equal(sanitizeDriverName("A".repeat(40)), "A".repeat(16));
    const gothic = "\u{10330}".repeat(20); // letters outside the BMP: two UTF-16 units each
    const out = sanitizeDriverName(gothic);
    assert.equal(Array.from(out).length, 16);
    assert.equal(out, "\u{10330}".repeat(16));
  });

  test("whatever goes in, only letters, apostrophe and hyphen come out", () => {
    const nasty = [
      "<b>Joe</b>",
      "Joe&amp;",
      "javascript:alert(1)",
      "‮‭⁦",
      "J̸̶oe",
      "{{7*7}}",
      "Joe\u0000<script>",
      "\uD800Joe", // lone surrogate
      "a".repeat(5000),
    ];
    for (const raw of nasty) {
      const out = sanitizeDriverName(raw);
      assert.match(out, /^[\p{L}'-]{1,32}$/u, JSON.stringify(raw));
      assert.ok(Array.from(out).length <= 16, JSON.stringify(raw));
    }
  });
});

describe("sanitizeNote", () => {
  test("collapses whitespace to one line and trims", () => {
    assert.equal(sanitizeNote("  Fuel stop,\n back   soon\t"), "Fuel stop, back soon");
  });

  test("strips control, zero-width and bidi characters", () => {
    assert.equal(sanitizeNote("a‮b​c\u0007d⁦e­f"), "abcdef");
  });

  test("keeps markup characters as plain text (the page writes it with textContent)", () => {
    assert.equal(sanitizeNote("ETA < 10 min & counting"), "ETA < 10 min & counting");
  });

  test("is capped at 140 characters without splitting a surrogate pair", () => {
    assert.equal(sanitizeNote("x".repeat(200)), "x".repeat(140));
    const out = sanitizeNote("a".repeat(139) + "\u{1F600}" + "tail");
    assert.equal(Array.from(out ?? "").length, 140);
    assert.ok(out?.endsWith("\u{1F600}"));
  });

  test("nothing visible left → null", () => {
    for (const v of ["", "   ", "​ \n", null, undefined, 7, {}]) {
      assert.equal(sanitizeNote(v), null, JSON.stringify(v));
    }
  });
});

describe("displayCode", () => {
  test("pinned vector: the app's panel must show the same code for the same id", () => {
    // FNV-1a 32-bit over the UTF-16 code units, first six hex digits, upper case
    // (rule in liveTypes.ts). The app has a test pinning the same literal.
    assert.equal(displayCode("abcdefghijklmnop"), "068BB1");
  });

  test("the offset basis and a one-unit id follow the published FNV-1a constants", () => {
    assert.equal(displayCode(""), "811C9D"); // 0x811c9dc5, no rounds
    assert.equal(displayCode("a"), "E40C29"); // FNV-1a("a") = 0xe40c292c
  });

  test("is always six upper-case hex digits", () => {
    for (const id of ["x", "A1_b-2", "é\u{1F600}", "z".repeat(64)]) {
      assert.match(displayCode(id), /^[0-9A-F]{6}$/);
    }
  });
});

describe("validateIngest — envelope", () => {
  test("accepts the contract's example message", () => {
    const m = accept({
      v: 1,
      dev: "Zk3-device_id-0123456789",
      app: "1.3.4",
      sentAt: NOW,
      share: true,
      run: { id: NOW - 23_000_000, active: true },
      driver: { name: "Joe", since: NOW - 9_000_000 },
      st: { fg: true, q: 3, bg: "always", awake: true, lastFixT: NOW - 2400 },
      ev: [{ t: NOW - 23_000_000, type: "start" }],
      pts: [[NOW - 2400, 39.96123, -82.99877, 36.7, 5, 265, 0]],
      head: [NOW - 2400, 39.96123, -82.99877, 36.7, 5, 265, 0],
    });
    assert.equal(m.dev, "Zk3-device_id-0123456789");
    assert.equal(m.app, "1.3.4");
    assert.deepEqual(m.run, { id: NOW - 23_000_000, active: true });
    assert.deepEqual(m.driver, { name: "Joe", since: NOW - 9_000_000 });
    assert.deepEqual(m.st, { fg: true, q: 3, bg: "always", awake: true, lastFixT: NOW - 2400 });
    assert.deepEqual(m.ev, [{ t: NOW - 23_000_000, type: "start" }]);
    assert.deepEqual(m.pts, [[NOW - 2400, 39.96123, -82.99877, 36.7, 5, 265, 0]]);
    assert.deepEqual(m.head, [NOW - 2400, 39.96123, -82.99877, 36.7, 5, 265, 0]);
    assert.equal(m.ack, NOW - 2400);
    assert.equal(m.ackEv, NOW - 23_000_000);
    assert.deepEqual(m.dropped, { pts: 0, future: 0, ev: 0, over: 0, fields: [] });
  });

  test("a heartbeat (no points, no head, no run) is accepted and acknowledges nothing", () => {
    const m = accept(body());
    assert.deepEqual([m.pts, m.ev, m.head, m.ack, m.ackEv], [[], [], null, null, null]);
  });

  test("fields JSON.stringify would omit read as null / empty", () => {
    const m = accept({ v: 1, dev: DEV, sentAt: NOW, share: false });
    assert.deepEqual([m.run, m.driver, m.st, m.app, m.pts, m.ev, m.head], [null, null, undefined, undefined, [], [], null]);
    assert.equal(m.share, false);
    assert.deepEqual(m.dropped.fields, []);
  });

  test("400 for a body that cannot be attributed or understood", () => {
    const cases: [string, unknown][] = [
      ["not an object", "hello"],
      ["null", null],
      ["an array", [body()]],
      ["a later protocol version", body({ v: 2 })],
      ["version as a string", body({ v: "1" })],
      ["no dev", body({ dev: undefined })],
      ["dev too short", body({ dev: "abc" })],
      ["dev too long", body({ dev: "a".repeat(65) })],
      ["dev with a bad character", body({ dev: "abcdefghijklmno/" })],
      ["dev not a string", body({ dev: 1234567890123456 })],
      ["sentAt missing", body({ sentAt: undefined })],
      ["sentAt not a number", body({ sentAt: "now" })],
      ["sentAt null (what NaN becomes in JSON)", body({ sentAt: null })],
      ["share missing", body({ share: undefined })],
      ["share not a boolean", body({ share: "false" })],
      ["pts not an array", body({ pts: { 0: pt(NOW) } })],
      ["ev not an array", body({ ev: "start" })],
    ];
    for (const [name, b] of cases) {
      const r = validateIngest(b, NOW);
      assert.equal(r.ok, false, name);
      if (!r.ok) {
        assert.equal(r.status, 400, name);
        assert.equal(typeof r.error, "string", name);
      }
    }
  });

  test("an error message never echoes the input", () => {
    const r = validateIngest(body({ dev: "<script>alert(1)</script>" }), NOW);
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(!r.error.includes("<"));
  });

  test("isDeviceId: 16..64 of [A-Za-z0-9_-]", () => {
    assert.equal(isDeviceId("a".repeat(16)), true);
    assert.equal(isDeviceId("A1_b-2".repeat(4)), true);
    assert.equal(isDeviceId("a".repeat(64)), true);
    assert.equal(isDeviceId("a".repeat(15)), false);
    assert.equal(isDeviceId("a".repeat(65)), false);
    assert.equal(isDeviceId("a".repeat(15) + " "), false);
    assert.equal(isDeviceId(null), false);
  });
});

describe("validateIngest — points", () => {
  test("cleanPoint: a good fix passes through unchanged", () => {
    const p: WirePoint = [NOW, 39.96123, -82.99877, 36.7, 5, 265, 1];
    assert.deepEqual(cleanPoint(p), p);
    assert.deepEqual(cleanPoint([NOW, 0, 0, null, null, null, 0]), [NOW, 0, 0, null, null, null, 0]);
  });

  test("cleanPoint: extra trailing fields from a later app version are ignored", () => {
    assert.deepEqual(cleanPoint([...pt(NOW), 123.4, "x"]), pt(NOW));
  });

  test("cleanPoint: speed below zero → null, above 100 m/s → 100", () => {
    assert.equal(cleanPoint(pt(NOW, { 3: -1 }))?.[3], null);
    assert.equal(cleanPoint(pt(NOW, { 3: 250 }))?.[3], 100);
    assert.equal(cleanPoint(pt(NOW, { 3: 0 }))?.[3], 0);
  });

  test("cleanPoint: a heading outside 0..360 only loses the heading", () => {
    assert.equal(cleanPoint(pt(NOW, { 5: -1 }))?.[5], null); // iOS "course unknown"
    assert.equal(cleanPoint(pt(NOW, { 5: 361 }))?.[5], null);
    assert.equal(cleanPoint(pt(NOW, { 5: 360 }))?.[5], 360);
    assert.equal(cleanPoint(pt(NOW, { 5: 0 }))?.[5], 0);
  });

  test("cleanPoint: unusable fixes are refused", () => {
    const bad: [string, unknown][] = [
      ["not an array", { t: NOW }],
      ["too short", pt(NOW).slice(0, 6)],
      ["t not finite", pt(NOW, {}).map((v, i) => (i === 0 ? null : v))],
      ["t zero", [0, 39.9, -82.9, 1, 5, 0, 0]],
      ["t as a string", [String(NOW), 39.9, -82.9, 1, 5, 0, 0]],
      ["lat out of range", pt(NOW, { 1: 90.01 })],
      ["lat null", pt(NOW, { 1: null })],
      ["lat as a string", pt(NOW, { 1: "39.9" })],
      ["lon out of range", pt(NOW, { 2: -180.5 })],
      ["speed as a string", pt(NOW, { 3: "36.7" })],
      ["negative accuracy (iOS: position invalid)", pt(NOW, { 4: -1 })],
      ["accuracy as a string", pt(NOW, { 4: "5" })],
      ["heading as a boolean", pt(NOW, { 5: true })],
      ["flags not an integer", pt(NOW, { 6: 1.5 })],
      ["flags null", pt(NOW, { 6: null })],
    ];
    for (const [name, raw] of bad) assert.equal(cleanPoint(raw), null, name);
  });

  test("an invalid point is dropped and counted; the rest of the message survives", () => {
    const m = accept(body({ pts: [pt(NOW - 3000), pt(NOW - 2000, { 1: 999 }), pt(NOW - 1000)] }));
    assert.deepEqual(m.pts.map((p) => p[0]), [NOW - 3000, NOW - 1000]);
    assert.equal(m.dropped.pts, 1);
    assert.equal(m.ack, NOW - 1000);
  });

  test("points come out ascending by time, one per timestamp", () => {
    const m = accept(body({ pts: [pt(NOW - 1000), pt(NOW - 3000), pt(NOW - 1000, { 3: 9 }), pt(NOW - 2000)] }));
    assert.deepEqual(m.pts.map((p) => p[0]), [NOW - 3000, NOW - 2000, NOW - 1000]);
    assert.equal(m.pts[2][3], 36.7); // the first of two same-time fixes wins
  });

  test("a fix more than 120 s ahead of the server clock is dropped, counted and NOT acknowledged", () => {
    const m = accept(body({ pts: [pt(NOW - 1000), pt(NOW + MAX_FUTURE_MS - 1000), pt(NOW + MAX_FUTURE_MS + 1000)] }));
    assert.deepEqual(m.pts.map((p) => p[0]), [NOW - 1000, NOW + MAX_FUTURE_MS - 1000]);
    assert.equal(m.dropped.future, 1);
    assert.equal(m.ack, NOW + MAX_FUTURE_MS - 1000); // the phone keeps the future one and retries
  });

  test("a message of only future-stamped fixes acknowledges nothing", () => {
    const m = accept(body({ pts: [pt(NOW + 600_000), pt(NOW + 601_000)] }));
    assert.deepEqual([m.pts, m.ack, m.dropped.future], [[], null, 2]);
  });

  test("ack covers an unusable point, so one bad fix can never block the queue behind it", () => {
    const m = accept(body({ pts: [pt(NOW - 1000, { 1: null })] }));
    assert.deepEqual([m.pts, m.ack, m.dropped.pts], [[], NOW - 1000, 1]);
  });

  test("ack is the largest queued time and ignores head (head is the NEWEST fix, not a sent backlog)", () => {
    const m = accept(body({ pts: [pt(NOW - 900_000), pt(NOW - 895_000)], head: pt(NOW - 1000) }));
    assert.equal(m.ack, NOW - 895_000);
    assert.deepEqual(m.head, pt(NOW - 1000));
    assert.deepEqual(m.pts.map((p) => p[0]), [NOW - 900_000, NOW - 895_000]); // head is not merged in
  });

  test("head is validated like any point", () => {
    assert.equal(accept(body({ head: pt(NOW, { 2: 500 }) })).head, null);
    assert.equal(accept(body({ head: pt(NOW, { 2: 500 }) })).dropped.pts, 1);
    const future = accept(body({ head: pt(NOW + MAX_FUTURE_MS + 1) }));
    assert.deepEqual([future.head, future.dropped.future], [null, 1]);
    assert.equal(accept(body({ head: "nope" })).head, null);
  });

  test("more than 300 points: the oldest 300 are taken and only those are acknowledged", () => {
    const n = MAX_POINTS + 25;
    // Newest first on purpose: "oldest" must mean by time, not by position in the array.
    const pts = Array.from({ length: n }, (_, i) => pt(NOW - 1000 * (i + 1)));
    const m = accept(body({ pts }));
    assert.equal(m.pts.length, MAX_POINTS);
    assert.equal(m.dropped.over, 25);
    assert.equal(m.pts[0][0], NOW - 1000 * n); // the very oldest is kept
    assert.equal(m.ack, NOW - 1000 * 26); // the 25 newest stay on the phone
  });

  test("exactly 300 points are all accepted", () => {
    const pts = Array.from({ length: MAX_POINTS }, (_, i) => pt(NOW - 300_000 + 1000 * i));
    const m = accept(body({ pts }));
    assert.deepEqual([m.pts.length, m.dropped.over], [MAX_POINTS, 0]);
  });
});

// What a message offers for storing. The operator's "duplicates" readout is this list
// minus what was new, so it has to hold each fix once.
describe("fixesOf — the queue plus head", () => {
  const times = (m: IngestMessage): number[] => fixesOf(m).map((p) => p[0]);

  test("a normal upload: head repeats the last queued fix and is not a fix of its own", () => {
    const m = accept(body({ pts: [pt(NOW - 3000), pt(NOW - 2000), pt(NOW - 1000)], head: pt(NOW - 1000) }));
    assert.deepEqual(times(m), [NOW - 3000, NOW - 2000, NOW - 1000]);
    assert.equal(fixesOf(m), m.pts, "nothing to add, so the queue itself");
  });

  test("head repeats an EARLIER queued fix (the newest fixes were not sampled into the queue yet): still once", () => {
    const m = accept(body({ pts: [pt(NOW - 3000), pt(NOW - 2000)], head: pt(NOW - 3000) }));
    assert.deepEqual(times(m), [NOW - 3000, NOW - 2000]);
  });

  test("a backlog: head is newer than everything queued and is a fix of its own, in time order", () => {
    const m = accept(body({ pts: [pt(NOW - 900_000), pt(NOW - 895_000)], head: pt(NOW - 1000) }));
    assert.deepEqual(times(m), [NOW - 900_000, NOW - 895_000, NOW - 1000]);
    // Wherever its time falls, the list stays ascending.
    const older = accept(body({ pts: [pt(NOW - 3000), pt(NOW - 1000)], head: pt(NOW - 2000) }));
    assert.deepEqual(times(older), [NOW - 3000, NOW - 2000, NOW - 1000]);
  });

  test("head alone is one fix; a heartbeat offers none", () => {
    assert.deepEqual(times(accept(body({ head: pt(NOW - 1000) }))), [NOW - 1000]);
    assert.deepEqual(fixesOf(accept(body())), []);
  });
});

describe("validateIngest — events, run, driver, health", () => {
  test("events: known types kept in time order, names sanitised, bad ones dropped and counted", () => {
    const m = accept(
      body({
        ev: [
          { t: NOW - 100, type: "driver", name: "Tom Smith" },
          { t: NOW - 300, type: "start" },
          { t: NOW - 200, type: "teleport" },
          { t: "soon", type: "stop" },
          "stop",
          { t: NOW - 50, type: "stop", name: "ignored" },
        ],
      })
    );
    assert.deepEqual(m.ev, [
      { t: NOW - 300, type: "start" },
      { t: NOW - 100, type: "driver", name: "Tom" },
      { t: NOW - 50, type: "stop" },
    ]);
    assert.equal(m.dropped.ev, 3);
    assert.equal(m.ackEv, NOW - 50);
  });

  test("events: a driver event with an unusable name still counts, as 'Driver'", () => {
    const m = accept(body({ ev: [{ t: NOW, type: "driver", name: "+1 917 555 0100" }, { t: NOW - 1, type: "driver" }] }));
    assert.deepEqual(m.ev.map((e) => e.name), ["Driver", "Driver"]);
  });

  test("events: one per (t, type); the same instant may carry two different types", () => {
    const m = accept(body({ ev: [{ t: NOW, type: "start" }, { t: NOW, type: "start" }, { t: NOW, type: "driver", name: "Joe" }] }));
    assert.deepEqual(m.ev.map((e) => e.type).sort(), ["driver", "start"]);
  });

  test("events: more than 50 → the oldest 50, and only those are acknowledged", () => {
    const ev = Array.from({ length: MAX_EVENTS + 5 }, (_, i) => ({ t: NOW - 1000 * i, type: "stop" }));
    const m = accept(body({ ev }));
    assert.equal(m.ev.length, MAX_EVENTS);
    assert.equal(m.dropped.over, 5);
    assert.equal(m.ackEv, NOW - 5000);
  });

  test("run: a valid run is kept; a malformed one reads as null and costs nothing else", () => {
    assert.deepEqual(accept(body({ run: { id: NOW - 5, active: false } })).run, { id: NOW - 5, active: false });
    for (const run of [{ id: -1, active: true }, { id: "x", active: true }, { id: NOW }, { active: true }, "run", 5]) {
      const m = accept(body({ run, pts: [pt(NOW - 1000)] }));
      assert.equal(m.run, null, JSON.stringify(run));
      assert.deepEqual(m.dropped.fields, ["run"], JSON.stringify(run));
      assert.equal(m.pts.length, 1, "the fixes are still accepted");
    }
  });

  test("driver: the name is sanitised here too", () => {
    assert.deepEqual(accept(body({ driver: { name: "Joe Example", since: NOW - 60_000 } })).driver, {
      name: "Joe",
      since: NOW - 60_000,
    });
    assert.equal(accept(body({ driver: { name: "9175550100", since: NOW } })).driver?.name, "Driver");
  });

  test("driver: a name without a usable start time keeps the name (since → null) and the fixes", () => {
    for (const since of [undefined, null, "08:02", -5]) {
      const m = accept(body({ driver: { name: "Joe", since }, pts: [pt(NOW - 1000)] }));
      assert.deepEqual(m.driver, { name: "Joe", since: null }, JSON.stringify(since));
      assert.deepEqual(m.dropped.fields, ["driver.since"]);
      assert.equal(m.pts.length, 1);
    }
  });

  test("driver: anything that is not {name: string} reads as null", () => {
    for (const driver of ["Joe", 7, { name: 7, since: NOW }, { since: NOW }, []]) {
      const m = accept(body({ driver }));
      assert.equal(m.driver, null, JSON.stringify(driver));
      assert.deepEqual(m.dropped.fields, ["driver"]);
    }
  });

  test("st: kept only in the documented shape", () => {
    const st = { fg: false, q: 12.9, bg: "wheninuse", awake: false, lastFixT: null };
    assert.deepEqual(accept(body({ st })).st, { ...st, q: 12 });
    assert.deepEqual(accept(body({ st: { fg: true, q: 0, bg: "always", awake: true } })).st?.lastFixT, null);
    const badOnes = [
      { ...st, fg: "yes" },
      { ...st, q: -1 },
      { ...st, q: null },
      { ...st, bg: "sometimes" },
      { ...st, awake: 1 },
      { ...st, lastFixT: "then" },
      "fine",
    ];
    for (const b of badOnes) {
      const m = accept(body({ st: b }));
      assert.equal(m.st, undefined, JSON.stringify(b));
      assert.ok(!("st" in m), "no st key at all, so a stored batch round-trips through JSON");
      assert.deepEqual(m.dropped.fields, ["st"]);
    }
  });

  test("app: a short label of safe characters, or nothing", () => {
    assert.equal(accept(body({ app: "1.3.4" })).app, "1.3.4");
    assert.equal(accept(body({ app: "1.3.4 <b>" })).app, "1.3.4b");
    assert.equal(accept(body({ app: "x".repeat(100) })).app?.length, 24);
    assert.ok(!("app" in accept(body({ app: 134 }))));
    assert.ok(!("app" in accept(body({ app: "<>" }))));
  });
});

describe("validateSettings (admin `set`)", () => {
  const set = (fields: Record<string, unknown>) => validateSettings({ action: "set", ...fields }, NOW);
  const refused = (fields: Record<string, unknown>): string => {
    const r = set(fields);
    assert.equal(r.ok, false, JSON.stringify(fields));
    return r.ok ? "" : r.error;
  };

  test("accepts every documented field and returns only what was asked for", () => {
    const r = set({
      liveFrom: NOW - 3_600_000,
      liveUntil: NOW + 3_600_000,
      start: NOW,
      finish: null,
      driver: "Tom",
      showSpeed: false,
      delayS: 90.4,
      etaMode: "paced",
      note: "Fuel stop",
      cfg: { sampleS: 4.6, hbS: 60 },
    });
    assert.deepEqual(r, {
      ok: true,
      overrides: {
        liveFrom: NOW - 3_600_000,
        liveUntil: NOW + 3_600_000,
        start: NOW,
        finish: null,
        driver: "Tom",
        showSpeed: false,
        delayS: 90,
        etaMode: "paced",
        note: "Fuel stop",
      },
      cfg: { sampleS: 5, hbS: 60 },
    });
    assert.deepEqual(set({ showSpeed: true }), { ok: true, overrides: { showSpeed: true }, cfg: {} });
  });

  test("driver and banner go through the same sanitisers as phone input", () => {
    const r = set({ driver: "Tom Smith <script>", note: "  <b>Back</b>\u202E soon\n\n " });
    assert.deepEqual(r, { ok: true, overrides: { driver: "Tom", note: "<b>Back</b> soon" }, cfg: {} });
    assert.deepEqual(set({ driver: "+1 917 555 0100" }), { ok: true, overrides: { driver: "Driver" }, cfg: {} });
    const long = set({ note: "n".repeat(500) });
    assert.equal(long.ok && long.overrides.note?.length, 140);
  });

  test("null (or blank text) clears an override", () => {
    assert.deepEqual(set({ start: null, finish: null, liveFrom: null, liveUntil: null, driver: null, note: null }), {
      ok: true,
      overrides: { start: null, finish: null, liveFrom: null, liveUntil: null, driver: null, note: null },
      cfg: {},
    });
    assert.deepEqual(set({ driver: "  ", note: "" }), { ok: true, overrides: { driver: null, note: null }, cfg: {} });
  });

  test("unfinish clears a forced finish, stamps the moment it was issued, and cannot be combined with a finish", () => {
    // The stamp is what undoes a finish the engine detected by itself: automatic finish
    // detection ignores every fix at or before it (liveTypes.ts, LiveOverrides).
    const undone = { ok: true, overrides: { finish: null, noAutoFinishBefore: NOW }, cfg: {} };
    assert.deepEqual(set({ unfinish: true }), undone);
    assert.deepEqual(set({ unfinish: true, finish: null }), undone);
    assert.deepEqual(set({ finish: null, unfinish: true }), undone);
    assert.deepEqual(validateSettings({ action: "set", unfinish: true }, NOW + 90_000), {
      ok: true,
      overrides: { finish: null, noAutoFinishBefore: NOW + 90_000 },
      cfg: {},
    });
    assert.match(refused({ unfinish: true, finish: NOW }), /cannot be combined/);
    assert.match(refused({ finish: NOW, unfinish: true }), /cannot be combined/);
    assert.match(refused({ unfinish: false }), /unfinish/);
  });

  test("only unfinish stamps the moment: clearing or forcing a finish leaves the stamp alone", () => {
    for (const fields of [{ finish: null }, { finish: NOW }, { start: NOW }, { note: "x" }]) {
      const r = set(fields);
      assert.ok(r.ok && !("noAutoFinishBefore" in r.overrides), JSON.stringify(fields));
    }
    // It is not a setting of its own either: the operator undoes a finish, the server stamps it.
    assert.match(refused({ noAutoFinishBefore: NOW }), /unknown setting/);
  });

  test("a typo is refused, not ignored, and the echo is harmless", () => {
    assert.equal(refused({ showspeed: false }), "unknown setting: showspeed");
    assert.equal(refused({ "<img src=x onerror=alert(1)>": 1 }), "unknown setting: imgsrcxonerroralert1");
    assert.equal(refused({}), "nothing to set");
    assert.equal(refused({ cfg: {} }), "nothing to set");
  });

  test("types and ranges are enforced", () => {
    const bad: Record<string, unknown>[] = [
      { start: "2026-11-26" },
      { start: 1_795_676_400 }, // seconds instead of milliseconds
      { finish: Number.MAX_SAFE_INTEGER },
      { liveFrom: -1 },
      { liveUntil: true },
      { driver: 7 },
      { note: ["x"] },
      { showSpeed: "false" },
      { delayS: -1 },
      { delayS: MAX_DELAY_S + 1 },
      { delayS: "30" },
      { etaMode: "fast" },
      { cfg: "5" },
      { cfg: { sampleS: 1 } },
      { cfg: { sampleS: 31 } },
      { cfg: { flushS: 4 } },
      { cfg: { flushS: 61 } },
      { cfg: { hbS: 14 } },
      { cfg: { hbS: 121 } },
      { cfg: { hbS: "30" } },
      { cfg: { pollS: 10 } },
    ];
    for (const fields of bad) assert.equal(typeof refused(fields), "string");
    // The limits themselves are allowed.
    assert.equal(set({ delayS: 0 }).ok, true);
    assert.equal(set({ delayS: MAX_DELAY_S }).ok, true);
    assert.equal(set({ cfg: { sampleS: 2, flushS: 60, hbS: 15 } }).ok, true);
  });
});
