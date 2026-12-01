/**
 * The doors for two free GPS apps, OwnTracks (HTTP mode) and Traccar Client (liveBridge.ts and
 * the bridge in liveHttp.ts): what each app sends, read field by field with its units; who gets
 * in; what each kind of message is answered (200 for everything read, usable or not; 503 for
 * "keep it and try again"; 401 for a wrong key; never 400, 413 or 429); and short drives through
 * each door to the public feed.
 *
 * The messages are the apps' own, as their source code and documents give them. The HTTP tests
 * mount the tracker with an operator key, an upload key and the app's key, in production mode,
 * on the frozen plan (testing/track-plan.fixture.json) and the real engine, with a clock the
 * test moves.
 */
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { gzipSync } from "node:zlib";
import {
  basicAuth,
  bearerToken,
  bridgeBody,
  bridgeDeviceId,
  cleanName,
  keyFitsAddress,
  owntracksIdentity,
  owntracksPoint,
  readOwnTracks,
  readTraccar,
  traccarPathKey,
  traccarTime,
} from "./liveBridge.js";
import { simulateDrive } from "./liveEngineSim.js";
import { mountTrack } from "./liveHttp.js";
import { SHOW_ALL } from "./testing/showAll.js";
import { loadTrackPlan } from "./livePlan.js";
import { displayCode, isDeviceId, validateIngest } from "./liveSanitize.js";
import type { TrackPlan, WirePoint } from "./liveTypes.js";

const ADMIN_KEY = "unit-test-admin-key-0123456789abcdef";
const UPLOAD_KEY = "unit-test-upload-key-0123456789abcdef";
const APP_KEY = "unit-test-app-key";
const SEC = 1000;
const MIN = 60 * SEC;
const H = 60 * MIN;
const MPS_TO_MPH = 3600 / 1609.344;

const loaded = loadTrackPlan({ file: new URL("./testing/track-plan.fixture.json", import.meta.url) });
if (!loaded || loaded.rev !== "2026-11-30T16:52:16.149Z") throw new Error("these tests run on the frozen fixture");
const PLAN: TrackPlan = loaded;
const DEPART = PLAN.depart;
const WINDOW_OPENS = DEPART - 3 * H;

const buf = (s: string): Buffer => Buffer.from(s, "utf8");
const near = (a: number | null, b: number, eps = 1e-6): void => assert.ok(a !== null && Math.abs(a - b) < eps, `${a} is not ${b}`);

// ───────────────────────────── OwnTracks ─────────────────────────────

describe("OwnTracks messages", () => {
  // The OwnTracks documents' own example of what an app produces (features/traccar.md).
  const DOC =
    '{"cog":271,"batt":41,"lon":2.29513,"acc":5,"vel":61,"vac":21,"lat":48.85833,"t":"u","tst":1497508651,"alt":167,"_type":"location","topic":"owntracks/jane/iphone","p":71,"tid":"JJ"}';

  test("the documented location: seconds to ms, km/h to m/s, the rest dropped", () => {
    const r = readOwnTracks(buf(DOC));
    assert.equal(r.pts.length, 1);
    const [t, lat, lon, spd, acc, hdg, flags] = r.pts[0];
    assert.deepEqual([t, lat, lon, acc, hdg, flags], [1497508651000, 48.85833, 2.29513, 5, 271, 0]);
    near(spd, 61 / 3.6);
    near(spd, 16.944, 1e-3);
    assert.deepEqual([r.tid, r.topicDevice, r.beats, r.ignored, r.encrypted], ["JJ", "iphone", 0, 0, 0]);
  });

  test("a location as OwnTracks for Android 2.6 sends it: the same fields read, the Android-only ones dropped, the time from tst", () => {
    // Made-up values in the shape of MessageLocation.kt: an automatic fix leaves out t, and adds
    // _id, bs, conn, created_at, m, source and vac. created_at is when the message was made, not the fix.
    const android =
      '{"_type":"location","_id":"3c9e1f2a","acc":9,"alt":41,"batt":76,"bs":2,"cog":184,"conn":"m","created_at":1700000042,"lat":40.7128,"lon":-74.006,"m":2,"source":"fused","tid":"VF","tst":1700000040,"vac":4,"vel":97}';
    const r = readOwnTracks(buf(android));
    assert.equal(r.pts.length, 1);
    const [t, lat, lon, spd, acc, hdg, flags] = r.pts[0];
    assert.deepEqual([t, lat, lon, acc, hdg, flags], [1700000040000, 40.7128, -74.006, 9, 184, 0]);
    near(spd, 97 / 3.6);
    assert.deepEqual([r.tid, r.topicDevice, r.beats, r.ignored, r.encrypted], ["VF", null, 0, 0, 0]);
  });

  test("the documents' test message (no vel, acc or cog): those are not said", () => {
    // tech/http.md: _type=location t=u batt=11 lat=48.856826 lon=2.292713 tid=JJ tst=... topic=owntracks/$user/$device
    const r = readOwnTracks(buf('{"_type":"location","t":"u","batt":11,"lat":48.856826,"lon":2.292713,"tid":"JJ","tst":1700000000,"topic":"owntracks/jane/phone"}'));
    assert.deepEqual(r.pts, [[1700000000000, 48.856826, 2.292713, null, null, null, 0]]);
  });

  test("the mapping, field by field, with its units", () => {
    const at = (more: Record<string, unknown>): WirePoint | null => owntracksPoint({ lat: 40, lon: -74, tst: 1700000000, ...more });
    const rows: [string, Record<string, unknown>, (p: WirePoint) => unknown, unknown][] = [
      ["tst is seconds", {}, (p) => p[0], 1700000000000],
      ["tst with a fraction rounds to the ms", { tst: 1700000000.4567 }, (p) => p[0], 1700000000457],
      ["vel is km/h: 36 km/h is 10 m/s", { vel: 36 }, (p) => p[3], 10],
      ["vel 0 is standing", { vel: 0 }, (p) => p[3], 0],
      ["no vel: not said", {}, (p) => p[3], null],
      ["a negative vel: not said", { vel: -4 }, (p) => p[3], null],
      ["acc is metres", { acc: 12 }, (p) => p[4], 12],
      ["acc 0: not said", { acc: 0 }, (p) => p[4], null],
      ["a negative acc is passed on, for the sanitiser to drop the point", { acc: -1 }, (p) => p[4], -1],
      ["cog is degrees", { cog: 90 }, (p) => p[5], 90],
      ["no cog: not said", {}, (p) => p[5], null],
      ["flags are 0", {}, (p) => p[6], 0],
    ];
    for (const [what, more, field, want] of rows) {
      const p = at(more);
      assert.ok(p, what);
      assert.equal(field(p), want, what);
    }
    for (const bad of [{ tst: 0 }, { tst: -5 }, { tst: "1700000000" }, { lat: "40" }, { lon: null }, { tst: undefined }]) {
      assert.equal(at(bad), null, JSON.stringify(bad));
    }
  });

  test("what is not a position", () => {
    const one = (o: unknown) => readOwnTracks(buf(JSON.stringify(o)));
    // A ping repeats the last known place under the current time.
    const ping = one({ _type: "location", t: "p", lat: 1, lon: 2, tst: 1700000000 });
    assert.deepEqual([ping.pts.length, ping.beats], [0, 1]);
    for (const type of ["transition", "waypoint", "waypoints", "card", "status", "steps", "beacon", "request", "configuration", "cmd"]) {
      const r = one({ _type: type, tst: 1700000000 });
      assert.deepEqual([r.pts.length, r.beats, r.ignored], [0, 1, 0], type);
    }
    for (const o of [{ _type: "lwt", tst: 1 }, { _type: "banana" }, { lat: 1, lon: 2, tst: 3 }, 7, "x", null]) {
      const r = one(o);
      assert.deepEqual([r.pts.length, r.beats, r.ignored], [0, 0, 1], JSON.stringify(o));
    }
    const enc = one({ _type: "encrypted", data: "abc" });
    assert.deepEqual([enc.encrypted, enc.ignored, enc.pts.length], [1, 0, 0]);
    for (const o of [{ _type: "location", lat: 1, lon: 2 }, { _type: "location", lat: "1", lon: 2, tst: 5 }, { _type: "location", lat: 1, lon: 2, tst: 0 }]) {
      assert.deepEqual([one(o).pts.length, one(o).ignored], [0, 1], JSON.stringify(o));
    }
    // "It is best to ignore zero-length payloads": not even counted.
    const empty = readOwnTracks(Buffer.alloc(0));
    assert.deepEqual([empty.pts.length, empty.beats, empty.ignored], [0, 0, 0]);
    assert.equal(readOwnTracks(buf("{not json")).ignored, 1);
    // A byte-order mark in front is not a reason to lose a position.
    assert.equal(readOwnTracks(buf(`﻿${DOC}`)).pts.length, 1);
  });

  test("an array is read message by message, 300 at most", () => {
    const loc = (i: number) => ({ _type: "location", lat: 40 + i / 1e4, lon: -74, tst: 1700000000 + i });
    const three = readOwnTracks(buf(JSON.stringify([loc(1), { _type: "card" }, loc(2)])));
    assert.deepEqual([three.pts.length, three.beats], [2, 1]);
    const many = readOwnTracks(buf(JSON.stringify(Array.from({ length: 305 }, (_, i) => loc(i)))));
    assert.deepEqual([many.pts.length, many.ignored], [300, 5]);
  });

  test("who it is from: the user name, then the device from the header, ?d=, the topic or the tracker id", () => {
    assert.equal(owntracksIdentity("van", { header: "phone", query: undefined, topic: "x", tid: "VA" }), "van\nphone");
    assert.equal(owntracksIdentity("van", { header: undefined, query: "tablet", topic: "x", tid: "VA" }), "van\ntablet");
    assert.equal(owntracksIdentity("van", { header: undefined, query: undefined, topic: "iphone", tid: "VA" }), "van\niphone");
    assert.equal(owntracksIdentity("van", { header: undefined, query: undefined, topic: null, tid: "VA" }), "van\nVA");
    assert.equal(owntracksIdentity("van", { header: undefined, query: undefined, topic: null, tid: null }), "van\n");
    // ?d[x]=1 reads as an object: not a name.
    assert.equal(owntracksIdentity("van", { header: undefined, query: { x: "1" }, topic: null, tid: "VA" }), "van\nVA");
    for (const user of ["", "  ", "\u0000\u0007"]) assert.equal(owntracksIdentity(user, { header: "phone", query: undefined, topic: null, tid: null }), null, JSON.stringify(user));
    assert.deepEqual([cleanName(" a\tb\u0000 "), cleanName(12345678), cleanName("x".repeat(80))?.length, cleanName({}), cleanName("")], ["ab", "12345678", 64, null, null]);
  });
});

// ───────────────────────────── Traccar Client ─────────────────────────────

describe("Traccar Client messages", () => {
  // What the current app posts (traccar-client-sdk, HttpUploader.kt): a form, speed in knots.
  const FORM = "id=12345678&lat=40.7128&lon=-74.006&timestamp=1700000000&accuracy=8.5&altitude=12.0&speed=58.32&bearing=270.0&batt=87&charge=true";

  test("the form the current app posts: seconds to ms, knots to m/s", () => {
    const r = readTraccar("application/x-www-form-urlencoded", buf(FORM), "");
    assert.equal(r.id, "12345678");
    const [t, lat, lon, spd, acc, hdg, flags] = r.pts[0];
    assert.deepEqual([t, lat, lon, acc, hdg, flags], [1700000000000, 40.7128, -74.006, 8.5, 270, 0]);
    near(spd, 58.32 * (1852 / 3600));
    near(spd, 30.0024, 1e-3);
  });

  test("the mapping, field by field, with its units", () => {
    const pt = (form: string): WirePoint => {
      const r = readTraccar(undefined, buf(`id=1&lat=40&lon=-74&timestamp=1700000000${form}`), "");
      assert.equal(r.pts.length, 1, form);
      return r.pts[0];
    };
    const rows: [string, string, (p: WirePoint) => unknown, unknown][] = [
      ["timestamp in seconds", "", (p) => p[0], 1700000000000],
      ["speed is knots: 10 kn is 5.144 m/s", "&speed=10", (p) => Math.round((p[3] ?? NaN) * 1000) / 1000, 5.144],
      ["speed 0.0 is standing", "&speed=0.0", (p) => p[3], 0],
      ["no speed: not said", "", (p) => p[3], null],
      ["a negative speed: not said", "&speed=-1", (p) => p[3], null],
      ["accuracy is metres", "&accuracy=8.5", (p) => p[4], 8.5],
      ["accuracy 0: not said", "&accuracy=0", (p) => p[4], null],
      ["a negative accuracy (iOS: invalid) is passed on, for the sanitiser to drop the point", "&accuracy=-1", (p) => p[4], -1],
      ["bearing is degrees", "&bearing=270.0", (p) => p[5], 270],
      ["or heading", "&heading=45", (p) => p[5], 45],
      ["no bearing: not said", "", (p) => p[5], null],
      ["flags are 0", "", (p) => p[6], 0],
    ];
    for (const [what, form, field, want] of rows) assert.equal(field(pt(form)), want, what);
    // The timestamp in milliseconds, which some clients send, is taken as such.
    assert.equal(readTraccar(undefined, buf("id=1&lat=40&lon=-74&timestamp=1700000000123"), "").pts[0][0], 1700000000123);
    // Kotlin writes small numbers as 1.0E-5; a place may come as location=lat,lon; the id as deviceid.
    assert.equal(readTraccar(undefined, buf("id=1&lat=1.0E-5&lon=-2.5E-4&timestamp=1700000000"), "").pts[0][1], 0.00001);
    const other = readTraccar(undefined, buf("deviceid=77&location=40.5,-74.25&timestamp=1700000000"), "");
    assert.deepEqual([other.id, other.pts[0][1], other.pts[0][2]], ["77", 40.5, -74.25]);
  });

  test("the query string, as the older Android app sent it, and with a body both are read, the body first", () => {
    const r = readTraccar(undefined, Buffer.alloc(0), FORM);
    assert.deepEqual([r.id, r.pts.length], ["12345678", 1]);
    // A name in both: the body's wins, as the body is this fix. A name only in the query string is still read.
    const both = readTraccar("application/x-www-form-urlencoded", buf(FORM), "id=77&accuracy=highest");
    assert.deepEqual([both.id, both.pts.length, both.pts[0][1], both.pts[0][4]], ["12345678", 1, 40.7128, 8.5]);
    const idInQuery = readTraccar("application/x-www-form-urlencoded", buf(FORM.replace("id=12345678&", "")), "id=77");
    assert.deepEqual([idInQuery.id, idInQuery.pts.length], ["77", 1]);
  });

  test("no position: a heartbeat, the notification token; and nothing at all", () => {
    // Traccar Client 10 sends its heartbeat with battery fields and no place.
    for (const form of ["id=12345678&timestamp=1700000000&batt=87", "id=12345678&timestamp=1700000000&batt=81.0&charge=true", "id=12345678&notificationToken=abc"]) {
      const r = readTraccar("application/x-www-form-urlencoded", buf(form), "");
      assert.deepEqual([r.id, r.pts.length, r.beats, r.ignored], ["12345678", 0, 1, 0], form);
    }
    assert.deepEqual([readTraccar(undefined, Buffer.alloc(0), "").ignored, readTraccar(undefined, buf("lat=1&lon=2"), "").ignored], [1, 1]);
    // An alarm rides on a position, which stays a position.
    const sos = readTraccar("application/x-www-form-urlencoded", buf(`${FORM}&alarm=sos`), "");
    assert.deepEqual([sos.id, sos.pts.length, sos.beats], ["12345678", 1, 0]);
    // A place without a time is not a fix, nor is one at a time that cannot be read.
    for (const form of ["id=1&lat=1&lon=2", "id=1&lat=1&lon=2&timestamp=yesterday", "id=1&lat=1&lon=2&timestamp=2023-11-14%2022:13:20"]) {
      assert.deepEqual([readTraccar(undefined, buf(form), "").ignored, readTraccar(undefined, buf(form), "").pts.length], [1, 0], form);
    }
  });

  test("the JSON body of version 9 (the server's decoder is the reference): speed in m/s as it is", () => {
    const body = {
      device_id: "12345678",
      location: {
        timestamp: "2023-11-14T22:13:20.000Z",
        coords: { latitude: 40.7128, longitude: -74.006, speed: 30, heading: -1, accuracy: 8.5, altitude: 12 },
        is_moving: true,
        battery: { level: 0.87, is_charging: true },
      },
    };
    const r = readTraccar("application/json; charset=utf-8", buf(JSON.stringify(body)), "");
    assert.equal(r.id, "12345678");
    assert.deepEqual(r.pts, [[Date.UTC(2023, 10, 14, 22, 13, 20), 40.7128, -74.006, 30, 8.5, null, 0]]);
    const still = readTraccar("application/json", buf(JSON.stringify({ device_id: "1", location: { timestamp: "2023-11-14T22:13:20Z", coords: { latitude: 1, longitude: 2, speed: -1, heading: 90, accuracy: 0 } } })), "");
    assert.deepEqual(still.pts[0].slice(3), [null, null, 90, 0]);
    assert.equal(readTraccar("application/json", buf(JSON.stringify({ device_id: 5, location: { timestamp: "2023-11-14T22:13:20Z" } })), "").beats, 1);
    const two = readTraccar("application/json", buf(JSON.stringify({ device_id: "1", location: [body.location, body.location] })), "");
    assert.equal(two.pts.length, 2);
    assert.equal(readTraccar("application/json", buf("nope"), "").ignored, 1);
    assert.equal(readTraccar("application/json", buf("[1,2]"), "").ignored, 1);
  });

  test("times: seconds, milliseconds, ISO with its zone; nothing else", () => {
    assert.equal(traccarTime("1700000000"), 1700000000000);
    assert.equal(traccarTime(1700000000), 1700000000000);
    assert.equal(traccarTime("1700000000123"), 1700000000123);
    assert.equal(traccarTime("2023-11-14T22:13:20Z"), Date.UTC(2023, 10, 14, 22, 13, 20));
    assert.equal(traccarTime("2023-11-14T23:13:20+01:00"), Date.UTC(2023, 10, 14, 22, 13, 20));
    assert.equal(traccarTime("2023-11-14T23:13:20+0100"), Date.UTC(2023, 10, 14, 22, 13, 20));
    // Without a zone a time could be read in any zone, the server's own included.
    for (const bad of ["2023-11-14T22:13:20", "2023-11-14 22:13:20", "", "abc", "0", null, undefined, "-5", -5, 0]) {
      assert.equal(traccarTime(bad), null, String(bad));
    }
  });
});

// ───────────────────────────── keys and ids ─────────────────────────────

describe("keys and ids", () => {
  test("Basic and Bearer, and the key in Traccar Client's address", () => {
    const b64 = (s: string) => Buffer.from(s, "latin1").toString("base64");
    assert.deepEqual(basicAuth(`Basic ${b64("van:secret")}`), { user: "van", password: "secret" });
    assert.deepEqual(basicAuth(`basic ${b64("van:a:b")}`), { user: "van", password: "a:b" });
    assert.deepEqual(basicAuth(`Basic ${b64(":secret")}`), { user: "", password: "secret" });
    for (const h of [undefined, "", "Bearer abc", `Basic ${b64("nocolon")}`, "Basic !!!", "Basic"]) assert.equal(basicAuth(h), null, String(h));
    assert.equal(bearerToken("Bearer abc.def"), "abc.def");
    assert.equal(bearerToken("bearer abc"), "abc");
    for (const h of [undefined, "Basic abc", "Bearer", "Bearer a b"]) assert.equal(bearerToken(h), null, String(h));
    assert.equal(traccarPathKey("/api/track/traccar/abc"), "abc");
    assert.equal(traccarPathKey("/api/track/traccar/abc/"), "abc");
    assert.equal(traccarPathKey("/api/track/traccar/a%20b"), "a b");
    // A broken percent sign is no key: the door answers it as a wrong one.
    assert.equal(traccarPathKey("/api/track/traccar/%zz"), "");
    for (const p of ["/api/track/traccar", "/api/track/traccar/", "/api/track/traccar/a/b", "/api/track/owntracks"]) assert.equal(traccarPathKey(p), null, p);
    assert.deepEqual([keyFitsAddress(UPLOAD_KEY), keyFitsAddress("a.b_c~d-e"), keyFitsAddress("has space"), keyFitsAddress("a+b"), keyFitsAddress("")], [true, true, false, false, false]);
  });

  test("a device id: stable, within the rule, different for every phone, app and key", () => {
    const id = bridgeDeviceId(UPLOAD_KEY, "owntracks", "van\nphone");
    // The vectors of the design, and the display codes the operator page shows for them.
    assert.equal(id, "ot-van-phone-d7778289d345ca3af57bc4a0bccdba5d");
    assert.equal(displayCode(id), "FAC1A6");
    assert.equal(bridgeDeviceId(UPLOAD_KEY, "traccar", "12345678"), "tc-12345678-ea39ee8f1773af5b090b1f962840ba21");
    assert.equal(displayCode(bridgeDeviceId(UPLOAD_KEY, "traccar", "12345678")), "895414");
    assert.equal(id, bridgeDeviceId(UPLOAD_KEY, "owntracks", "van\nphone"));
    assert.ok(isDeviceId(id));
    const others = [
      bridgeDeviceId(UPLOAD_KEY, "owntracks", "van\ntablet"),
      bridgeDeviceId(UPLOAD_KEY, "owntracks", "Van\nphone"),
      bridgeDeviceId(UPLOAD_KEY, "traccar", "van\nphone"),
      bridgeDeviceId(`${UPLOAD_KEY}x`, "owntracks", "van\nphone"),
      // The names cut down are the same; the ids are not.
      bridgeDeviceId(UPLOAD_KEY, "owntracks", "van phone\n"),
    ];
    assert.equal(new Set([id, ...others].map((x) => x.slice(-32))).size, 6);
    for (const x of others) assert.ok(isDeviceId(x), x);
    // Names of any length and script stay within 16..64.
    for (const name of ["", "é", "車", "x".repeat(200), "---", "A Very Long Device Name Indeed 123456"]) {
      const d = bridgeDeviceId(UPLOAD_KEY, "traccar", name);
      assert.ok(isDeviceId(d) && d.length <= 64, `${name} -> ${d}`);
    }
    assert.match(bridgeDeviceId(UPLOAD_KEY, "traccar", "車"), /^tc-[0-9a-f]{32}$/);
  });

  test("the upload the bridge builds passes the app's own sanitiser, which has the last word", () => {
    const at = 1700000100000;
    const dev = bridgeDeviceId(UPLOAD_KEY, "owntracks", "van\nphone");
    const good: WirePoint = [at - 5000, 40.7, -74, 12.5, 8, 271, 0];
    const negative: WirePoint = [at - 4000, 40.7, -74, 12.5, -1, 271, 0];
    const future: WirePoint = [at + 121_000, 40.7, -74, null, null, null, 0];
    const wild: WirePoint = [at - 3000, 40.7, -74, 400, 8, 400, 0];
    const checked = validateIngest(bridgeBody(dev, "owntracks", at, [good, negative, future, wild]), at);
    assert.ok(checked.ok);
    assert.deepEqual(checked.value.pts, [good, [at - 3000, 40.7, -74, 100, 8, null, 0]]);
    const v = checked.value;
    assert.deepEqual([v.app, v.share, v.run, v.driver, v.head, v.ev, v.dropped.pts, v.dropped.future, v.dropped.fields], ["owntracks", true, null, null, null, [], 1, 1, []]);
  });
});

// ───────────────────────────── over HTTP ─────────────────────────────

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
  const d = mkdtempSync(join(tmpdir(), "track-bridge-"));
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
  banner: string;
  at(ms: number): void;
  now(): number;
  call(path: string, init?: RequestInit): Promise<Reply>;
  admin(body: Record<string, unknown>): Promise<Reply>;
  status(): Promise<any>;
  feed(): Promise<any>;
  /** One OwnTracks message, signed in as `user` (default "van") with the upload key. */
  ot(message: unknown, o?: { user?: string; password?: string; device?: string; raw?: string | Buffer; noAuth?: boolean; headers?: Record<string, string> }): Promise<Reply>;
  /** One Traccar Client form, at /api/track/traccar/<key>. */
  tc(form: string, o?: { key?: string; json?: unknown; query?: string; headers?: Record<string, string>; raw?: Buffer }): Promise<Reply>;
}

async function listen(app: express.Express): Promise<string> {
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function call(base: string, path: string, init?: RequestInit): Promise<Reply> {
  const r = await fetch(base + path, init);
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: r.status, text, json, headers: r.headers };
}

const basic = (user: string, password: string): string => `Basic ${Buffer.from(`${user}:${password}`, "latin1").toString("base64")}`;

async function site(o: { at?: number; env?: NodeJS.ProcessEnv } = {}): Promise<Site> {
  let t = o.at ?? WINDOW_OPENS - 24 * H;
  const dataDir = tempDir();
  const app = express();
  app.set("trust proxy", 1);
  const banner = mountTrack(app, {
    // These drives check what the bridged phones put on the page, current speed included, so
    // the page shows everything it can (testing/showAll.ts); a tracker with no settings is quiet.
    env: o.env ?? { DATA_DIR: dataDir, TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_INGEST_KEY: UPLOAD_KEY, API_ACCESS_KEY: APP_KEY, NODE_ENV: "production", ...SHOW_ALL },
    now: () => t,
    plan: PLAN,
    publicDir: tempDir(),
  });
  const base = await listen(app);
  const get = (path: string, init?: RequestInit) => call(base, path, init);
  const admin = (body: Record<string, unknown>): Promise<Reply> =>
    get("/api/track/admin", { method: "POST", headers: { "content-type": "application/json", "x-track-admin": ADMIN_KEY }, body: JSON.stringify(body) });
  return {
    base,
    dataDir,
    banner,
    at(ms) {
      t = ms;
    },
    now: () => t,
    call: get,
    admin,
    status: async () => (await admin({ action: "status" })).json,
    feed: async () => (await get("/track/feed.json")).json,
    ot(message, x = {}) {
      const headers: Record<string, string> = { "content-type": "application/json", ...x.headers };
      if (!x.noAuth) {
        headers.authorization = basic(x.user ?? "van", x.password ?? UPLOAD_KEY);
        headers["x-limit-u"] = x.user ?? "van";
      }
      if (x.device !== undefined) headers["x-limit-d"] = x.device;
      return get("/api/track/owntracks", { method: "POST", headers, body: (x.raw ?? JSON.stringify(message)) as BodyInit });
    },
    tc(form, x = {}) {
      const path = `/api/track/traccar/${x.key ?? UPLOAD_KEY}${x.query ? `?${x.query}` : ""}`;
      if (x.json !== undefined) return get(path, { method: "POST", headers: { "content-type": "application/json", ...x.headers }, body: JSON.stringify(x.json) });
      return get(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...x.headers }, body: (x.raw ?? form) as BodyInit });
    },
  };
}

const loc = (tMs: number, lat = PLAN.start.lat, lon = PLAN.start.lon, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  _type: "location",
  lat,
  lon,
  tst: Math.round(tMs / 1000),
  acc: 8,
  tid: "VA",
  ...more,
});
const form = (id: string, tMs: number, lat = PLAN.start.lat, lon = PLAN.start.lon, knots = 0): string =>
  `id=${id}&lat=${lat}&lon=${lon}&timestamp=${Math.round(tMs / 1000)}&accuracy=8.0&speed=${knots}&bearing=270.0&batt=80`;

const OT_ID = bridgeDeviceId(UPLOAD_KEY, "owntracks", "van\nphone");
const TC_ID = bridgeDeviceId(UPLOAD_KEY, "traccar", "12345678");

describe("the two doors", () => {
  test("who gets in: the upload key and nothing else, and a user name for OwnTracks", async () => {
    const s = await site();
    const t = s.now();
    // OwnTracks: the upload key as the Basic password, and a user name.
    assert.deepEqual([(await s.ot(loc(t), { noAuth: true })).status, (await s.ot(loc(t), { password: "wrong" })).status], [401, 401]);
    assert.deepEqual([(await s.ot(loc(t), { password: APP_KEY })).status, (await s.ot(loc(t), { password: ADMIN_KEY })).status], [401, 401]);
    const noName = await s.ot(loc(t), { user: "" });
    assert.deepEqual([noName.status, noName.json, noName.headers.get("www-authenticate")], [401, { ok: false, error: "no user name" }, null]);
    const ok = await s.ot(loc(t), { device: "phone" });
    assert.deepEqual(
      [ok.status, ok.text, ok.headers.get("content-type"), ok.headers.get("cache-control"), ok.headers.get("x-track-result"), ok.headers.get("x-content-type-options")],
      [200, "[]", "application/json; charset=utf-8", "no-store", "unapproved", "nosniff"]
    );
    // Traccar Client: the key in the address.
    assert.deepEqual([(await s.tc(form("12345678", t), { key: "wrong" })).status, (await s.tc(form("12345678", t), { key: APP_KEY })).status], [401, 401]);
    const tc = await s.tc(form("12345678", t));
    assert.deepEqual([tc.status, tc.json, tc.headers.get("x-track-result")], [200, { ok: true }, "unapproved"]);
    // Or, for a client that can send headers, without it there: Bearer, or Basic with the key as password.
    const headed = (authorization?: string) =>
      s.call("/api/track/traccar", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...(authorization ? { authorization } : {}) },
        body: form("12345678", t),
      });
    assert.deepEqual([(await headed(`Bearer ${UPLOAD_KEY}`)).status, (await headed(basic("any", UPLOAD_KEY))).status, (await headed()).status], [200, 200, 401]);
    // A broken percent sign in the address is a wrong key (401), never the router's 400.
    const broken = await s.tc(form("12345678", t), { key: "%zz" });
    assert.deepEqual([broken.status, broken.json], [401, { ok: false, error: "unauthorized" }]);
    // Only POST.
    for (const path of ["/api/track/owntracks", `/api/track/traccar/${UPLOAD_KEY}`, "/api/track/traccar"]) {
      const get = await s.call(path);
      assert.deepEqual([get.status, get.headers.get("allow"), get.json], [405, "POST", { ok: false, error: "method not allowed" }], path);
    }
    // An address with one part too many is answered here: an address that may hold the key goes no further.
    for (const path of [`/api/track/traccar/${UPLOAD_KEY}/x`, `/api/track/traccar/${UPLOAD_KEY}/%zz`]) {
      const deeper = await s.call(path, { method: "POST", body: "id=1" });
      assert.deepEqual([deeper.status, deeper.json], [404, { ok: false, error: "not found" }], path);
    }
    const st = await s.status();
    assert.equal(st.sinceBoot.unauthorized, 9);
    assert.deepEqual([st.bridge.on, st.bridge.urlSafe], [true, true]);
    assert.deepEqual([st.bridge.owntracks.unauthorized, st.bridge.traccar.unauthorized, st.bridge.owntracks.requests, st.bridge.traccar.requests], [5, 4, 1, 3]);
    assert.deepEqual(
      st.devices.map((d: any) => [d.id, d.code, d.app, d.approved, d.points, d.share, d.run, d.driver, d.st]),
      [
        [OT_ID, "FAC1A6", "owntracks", false, 0, true, null, null, undefined],
        [TC_ID, "895414", "traccar", false, 0, true, null, null, undefined],
      ]
    );
    // The status says what the doors received, and never a key or a device id.
    const told = JSON.stringify(st.bridge);
    for (const secret of [UPLOAD_KEY, OT_ID, TC_ID, OT_ID.slice(-32), TC_ID.slice(-32)]) assert.ok(!told.includes(secret), secret);
    assert.match(s.banner, / · ingest: app key or upload key required · admin: on · OwnTracks and Traccar Client: on · 0\/0 devices approved · /);
    assert.ok(!s.banner.includes(UPLOAD_KEY));
    // The upload key opens nothing else; and the app's route still takes it, as before.
    const asAdmin = await s.call("/api/track/admin", { method: "POST", headers: { "content-type": "application/json", "x-track-admin": UPLOAD_KEY }, body: JSON.stringify({ action: "status" }) });
    assert.equal(asAdmin.status, 401);
    const upload = await s.call("/api/track/ingest", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": UPLOAD_KEY },
      body: JSON.stringify({ v: 1, dev: "device-A-00000000001", sentAt: t, share: true, run: null, driver: null, pts: [], head: null }),
    });
    assert.deepEqual([upload.status, upload.json.ok, upload.json.pub], [200, true, "unapproved"]);
  });

  test("a key with characters an address cannot take: OwnTracks works, and the start-up line and the status say so", async () => {
    const key = "an upload key with spaces in it, 0123456789";
    const s = await site({ env: { DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_INGEST_KEY: key, NODE_ENV: "production" } });
    assert.match(s.banner, /OwnTracks and Traccar Client: on \(⚠ the upload key has characters that do not go into a web address: Traccar Client needs a key of letters and digits\)/);
    assert.deepEqual([(await s.status()).bridge.on, (await s.status()).bridge.urlSafe], [true, false]);
    assert.equal((await s.ot(loc(s.now()), { password: key, device: "phone" })).status, 200);
    // Written into the address with percent signs, it is read as it is meant.
    assert.equal((await s.tc(form("1", s.now()), { key: encodeURIComponent(key) })).status, 200);
    assert.ok(!s.banner.includes(key));
  });

  test("without a usable upload key both doors stay shut and say 'later' (503), in development mode too", async () => {
    for (const [key, mode] of [[undefined, "production"], ["short", "production"], [ADMIN_KEY, "production"], [undefined, "test"]] as const) {
      const env: NodeJS.ProcessEnv = { DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY, API_ACCESS_KEY: APP_KEY, NODE_ENV: mode };
      if (key !== undefined) env.TRACK_INGEST_KEY = key;
      const s = await site({ at: DEPART, env });
      const a = await s.ot(loc(DEPART), { password: key ?? APP_KEY });
      const b = await s.tc(form("1", DEPART), { key: key ?? APP_KEY });
      const c = await s.call("/api/track/traccar", { method: "POST", headers: { authorization: `Bearer ${key ?? APP_KEY}` }, body: form("1", DEPART) });
      for (const r of [a, b, c]) assert.deepEqual([r.status, r.json, r.headers.get("retry-after")], [503, { ok: false, error: "bridge not configured" }, "60"], `${key} ${mode}`);
      assert.match(s.banner, /OwnTracks and Traccar Client: off \(set TRACK_INGEST_KEY, 32\+ characters\)/);
      const st = await s.status();
      assert.deepEqual([st.bridge.on, st.bridge.urlSafe, st.bridge.owntracks.requests, st.devices.length], [false, false, 0, 0]);
    }
  });

  test("with the tracker not mounted (TRACK_ENABLED=false) or unable to start, the phones are told 'later', not 404 or 401", async () => {
    const off = express();
    assert.match(mountTrack(off, { env: { TRACK_ENABLED: "false", TRACK_INGEST_KEY: UPLOAD_KEY } }), /^off \(TRACK_ENABLED=false\); uploads get 503/);
    const broken: NodeJS.ProcessEnv = { DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_INGEST_KEY: UPLOAD_KEY };
    Object.defineProperty(broken, "TRACK_HOST", {
      enumerable: true,
      get() {
        throw new Error("no host today");
      },
    });
    const failed = express();
    assert.match(mountTrack(failed, { env: broken, plan: PLAN }), /not started \(no host today\).*uploads get 503/);
    for (const base of [await listen(off), await listen(failed)]) {
      for (const path of ["/api/track/owntracks", `/api/track/traccar/${UPLOAD_KEY}`, "/api/track/traccar", "/api/track/ingest"]) {
        const r = await call(base, path, { method: "POST", headers: { authorization: basic("van", UPLOAD_KEY) }, body: "x" });
        assert.deepEqual([r.status, r.json, r.headers.get("cache-control")], [503, { ok: false, error: "tracker off" }, "no-store"], path);
      }
    }
  });

  test("with the tracker not mounted or unable to start, the doors take POST only, and nothing below Traccar Client's door goes on, nor is logged", async () => {
    const said: string[] = [];
    const saved = [console.log, console.warn, console.error] as const;
    console.log = console.warn = console.error = (...words: unknown[]) => void said.push(words.join(" "));
    try {
      const off = express();
      mountTrack(off, { env: { TRACK_ENABLED: "false", TRACK_INGEST_KEY: UPLOAD_KEY } });
      const broken: NodeJS.ProcessEnv = { DATA_DIR: tempDir(), TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_INGEST_KEY: UPLOAD_KEY };
      Object.defineProperty(broken, "TRACK_HOST", {
        enumerable: true,
        get() {
          throw new Error("no host today");
        },
      });
      const failed = express();
      mountTrack(failed, { env: broken, plan: PLAN });
      for (const app of [off, failed]) {
        // What reaches the rest of the app: here, a marker, where the server has its API.
        app.use((_req, res) => void res.status(418).json({ reached: "the API" }));
        const base = await listen(app);
        for (const path of ["/api/track/owntracks", "/api/track/traccar", `/api/track/traccar/${UPLOAD_KEY}`]) {
          for (const method of ["GET", "HEAD", "PUT", "DELETE", "OPTIONS", "PATCH"]) {
            const r = await call(base, path, { method });
            assert.deepEqual(
              [r.status, r.headers.get("allow"), r.headers.get("cache-control"), r.headers.get("x-content-type-options")],
              [405, "POST", "no-store", "nosniff"],
              `${method} ${path}`
            );
            if (method !== "HEAD") assert.deepEqual(r.json, { ok: false, error: "method not allowed" });
          }
          // POST is still the upload, and still "later".
          const up = await call(base, path, { method: "POST", headers: { authorization: basic("van", UPLOAD_KEY) }, body: "x" });
          assert.deepEqual([up.status, up.json], [503, { ok: false, error: "tracker off" }], path);
        }
        for (const method of ["GET", "POST", "HEAD", "PUT"]) {
          for (const path of [`/api/track/traccar/${UPLOAD_KEY}/more`, `/api/track/traccar/${UPLOAD_KEY}//more`, "/api/track/traccar/a/b/c"]) {
            const r = await call(base, path, { method });
            assert.deepEqual([r.status, r.headers.get("cache-control")], [404, "no-store"], `${method} ${path}`);
            if (method !== "HEAD") assert.deepEqual(r.json, { ok: false, error: "not found" }, `${method} ${path}`);
          }
        }
        // The ingest route's other methods stay the API's, as they always were.
        assert.deepEqual((await call(base, "/api/track/ingest")).json, { reached: "the API" });
      }
    } finally {
      [console.log, console.warn, console.error] = saved;
    }
    for (const line of said) assert.ok(!line.includes(UPLOAD_KEY) && !line.includes("/api/track/"), line);
  });

  test("not configured (a setting that cannot be used): 503 before the key and the body, and nothing is stored", async () => {
    const dataDir = tempDir();
    const app = express();
    const line = mountTrack(app, {
      env: { DATA_DIR: dataDir, TRACK_ADMIN_KEY: ADMIN_KEY, TRACK_INGEST_KEY: UPLOAD_KEY, NODE_ENV: "production", TRACK_SHOW_STOPS: "sometimes" },
      plan: PLAN,
      publicDir: tempDir(),
    });
    assert.match(line, /^⚠ NOT CONFIGURED: TRACK_SHOW_STOPS: /);
    const base = await listen(app);
    const want = [503, { ok: false, error: "tracker not configured" }];
    for (const [path, init] of [
      ["/api/track/owntracks", { headers: { authorization: basic("van", UPLOAD_KEY), "content-type": "application/json" }, body: JSON.stringify(loc(DEPART)) }],
      ["/api/track/owntracks", { body: "x".repeat(300_000) }],
      [`/api/track/traccar/${UPLOAD_KEY}`, { body: form("12345678", DEPART) }],
      ["/api/track/traccar/wrong-key", { body: form("12345678", DEPART) }],
      ["/api/track/traccar", { headers: { authorization: `Bearer ${UPLOAD_KEY}` }, body: form("12345678", DEPART) }],
    ] as [string, RequestInit][]) {
      const r = await call(base, path, { method: "POST", ...init });
      assert.deepEqual([r.status, r.json], want, path);
      assert.deepEqual([r.headers.get("cache-control"), r.headers.get("x-content-type-options")], ["no-store", "nosniff"]);
    }
    assert.equal((await call(base, "/api/track/owntracks")).status, 405);
    assert.equal((await call(base, `/api/track/traccar/${UPLOAD_KEY}/x`, { method: "POST" })).status, 404);
    assert.deepEqual(readdirSync(dataDir), [], "nothing stored");
  });
});

describe("what becomes of a message", () => {
  test("a phone that is not approved, outside the public window: 200 and nothing stored; once approved, stored", async () => {
    const s = await site({ at: WINDOW_OPENS - 2 * H });
    const t = s.now();
    const first = await s.ot(loc(t - 5000), { device: "phone" });
    assert.deepEqual([first.status, first.text, first.headers.get("x-track-result")], [200, "[]", "unapproved"]);
    let st = await s.status();
    assert.deepEqual([st.devices.length, st.devices[0].code, st.devices[0].points, st.store.points, st.bridge.owntracks.unapproved], [1, displayCode(OT_ID), 0, 0, 1]);
    assert.equal((await s.admin({ action: "approve", id: OT_ID })).status, 200);
    // What it sent before is gone; what it sends now is kept.
    const again = await s.ot(loc(t - 5000), { device: "phone" });
    assert.deepEqual([again.status, again.headers.get("x-track-result")], [200, "stored"]);
    // The same position again (an answer lost on its way): heard, nothing written.
    const dup = await s.ot(loc(t - 5000), { device: "phone" });
    assert.deepEqual([dup.status, dup.headers.get("x-track-result")], [200, "heard"]);
    // A message with no position from an approved phone: heard.
    assert.equal((await s.ot({ _type: "location", t: "p", lat: 1, lon: 2, tst: Math.round(t / 1000) }, { device: "phone" })).headers.get("x-track-result"), "heard");
    st = await s.status();
    assert.deepEqual([st.devices[0].points, st.devices[0].primary, st.sinceBoot.points, st.sinceBoot.duplicates, st.sinceBoot.rejected], [1, true, 1, 1, 0]);
    assert.equal(st.devices[0].lastFixT, Math.round((t - 5000) / 1000) * 1000);
  });

  test("inside the public window a phone that is not approved is told to keep its positions (503), and delivers them once approved", async () => {
    const s = await site({ at: WINDOW_OPENS + 10 * MIN });
    const t = s.now();
    const held = await s.tc(form("12345678", t - 5000));
    assert.deepEqual([held.status, held.json, held.headers.get("retry-after")], [503, { ok: false, error: "not approved" }, "30"]);
    const heldOt = await s.ot(loc(t - 5000), { device: "phone" });
    assert.deepEqual([heldOt.status, heldOt.json, heldOt.headers.get("retry-after")], [503, { ok: false, error: "not approved" }, "30"]);
    // A message with no position has nothing to keep.
    assert.equal((await s.tc("id=12345678&timestamp=1&batt=80")).status, 200);
    assert.equal((await s.ot({ _type: "status" }, { device: "phone" })).status, 200);
    let st = await s.status();
    assert.deepEqual(st.devices.map((d: any) => [d.app, d.approved, d.points]), [["traccar", false, 0], ["owntracks", false, 0]]);
    assert.deepEqual([st.bridge.traccar.held, st.bridge.traccar.unapproved, st.bridge.owntracks.held, st.store.points], [1, 2, 1, 0]);
    await s.admin({ action: "approve", id: TC_ID, force: true });
    const sent = await s.tc(form("12345678", t - 5000));
    assert.deepEqual([sent.status, sent.headers.get("x-track-result")], [200, "stored"]);
    st = await s.status();
    assert.equal(st.devices.find((d: any) => d.id === TC_ID).points, 1);
  });

  test("messages nothing can be made of are taken (200), never refused: a refusal would stop the phone for good", async () => {
    const s = await site();
    const t = s.now();
    await s.ot(loc(t - 9000), { device: "phone" });
    await s.admin({ action: "approve", id: OT_ID });
    const replies = [
      await s.ot(null, { device: "phone", raw: "{not json" }),
      await s.ot({ _type: "banana" }, { device: "phone" }),
      // lat 91 looks like a position, and the sanitiser drops it.
      await s.ot({ _type: "location", lat: 91, lon: 0, tst: Math.round(t / 1000) }, { device: "phone" }),
      await s.ot({ _type: "location", lat: 1, lon: 2 }, { device: "phone" }),
      await s.ot(null, { device: "phone", raw: "" }),
      await s.ot(null, { device: "phone", raw: Buffer.alloc(300 * 1024, 0x20) }),
      await s.ot(null, { device: "phone", raw: Buffer.from("not gzip at all"), headers: { "content-encoding": "gzip" } }),
      await s.tc("lat=1&lon=2"),
      await s.tc(""),
      await s.tc(`id=12345678&lat=1&lon=2&timestamp=${"x".repeat(20 * 1024)}`),
      await s.tc("", { json: { nothing: true } }),
      await s.tc(form("12345678", t), { headers: { "content-encoding": "br" } }),
    ];
    assert.deepEqual(replies.map((r) => r.status), new Array(replies.length).fill(200));
    assert.deepEqual(replies.slice(0, 7).map((r) => r.text), new Array(7).fill("[]"));
    assert.deepEqual(replies.map((r) => r.headers.get("x-track-result")), ["ignored", "ignored", "heard", "ignored", "ignored", "ignored", "ignored", "ignored", "ignored", "ignored", "ignored", "ignored"]);
    const st = await s.status();
    assert.deepEqual([st.sinceBoot.rejected, st.sinceBoot.badFields, st.sinceBoot.droppedPoints, st.store.points], [0, 0, 1, 0]);
    assert.deepEqual([st.bridge.owntracks.ignored, st.bridge.traccar.ignored, st.bridge.owntracks.positions], [5, 5, 2]);
    // A gzipped location is read like any other.
    const zipped = await s.ot(null, { device: "phone", raw: gzipSync(JSON.stringify(loc(t - 1000))), headers: { "content-encoding": "gzip" } });
    assert.deepEqual([zipped.status, zipped.headers.get("x-track-result")], [200, "stored"]);
  });

  test("a position stamped more than two minutes ahead is taken (200), dropped and counted; an encrypted message is counted", async () => {
    const s = await site();
    const t = s.now();
    await s.ot(loc(t - 9000), { device: "phone" });
    await s.tc(form("12345678", t - 9000));
    await s.admin({ action: "approve", id: OT_ID });
    await s.admin({ action: "approve", id: TC_ID });
    // These apps cannot hold a position back and offer it again later, as the project's app does.
    const ahead = await s.ot(loc(t + 121_000), { device: "phone" });
    assert.deepEqual([ahead.status, ahead.text, ahead.headers.get("x-track-result")], [200, "[]", "heard"]);
    const aheadTc = await s.tc(form("12345678", t + 121_000));
    assert.deepEqual([aheadTc.status, aheadTc.json, aheadTc.headers.get("x-track-result")], [200, { ok: true }, "heard"]);
    const ok = await s.ot(loc(t + 119_000), { device: "phone" });
    assert.equal(ok.headers.get("x-track-result"), "stored");
    const enc = await s.ot({ _type: "encrypted", data: "AAAA" }, { device: "phone" });
    assert.deepEqual([enc.status, enc.text, enc.headers.get("x-track-result")], [200, "[]", "heard"]);
    const st = await s.status();
    assert.deepEqual(
      [st.sinceBoot.futurePoints, st.bridge.owntracks.encrypted, st.store.points, st.bridge.owntracks.requests, st.sinceBoot.rejected, st.sinceBoot.badFields],
      [2, 1, 1, 4, 0, 0]
    );
  });

  test("the phone keeps what the server cannot store, and what comes while the tracker is switched off (503)", async () => {
    const s = await site();
    const t = s.now();
    await s.tc(form("12345678", t - 9000));
    await s.admin({ action: "approve", id: TC_ID });
    mkdirSync(join(s.dataDir, "track", "fixes.ndjson"));
    const failed = await s.tc(form("12345678", t - 8000));
    assert.deepEqual([failed.status, failed.json, failed.headers.get("retry-after")], [503, { ok: false, error: "store unavailable" }, "5"]);
    rmSync(join(s.dataDir, "track", "fixes.ndjson"), { recursive: true });
    assert.equal((await s.tc(form("12345678", t - 8000))).headers.get("x-track-result"), "stored");
    await s.admin({ action: "disable" });
    const off = await s.tc(form("12345678", t - 7000));
    assert.deepEqual([off.status, off.json], [503, { ok: false, error: "tracker off" }]);
    const offOt = await s.ot(loc(t - 7000), { device: "phone" });
    assert.deepEqual([offOt.status, offOt.json], [503, { ok: false, error: "tracker off" }]);
    await s.admin({ action: "enable" });
    assert.equal((await s.tc(form("12345678", t - 7000))).status, 200);
    const st = await s.status();
    assert.deepEqual([st.store.points, st.sinceBoot.storeFailed, st.bridge.traccar.held, st.bridge.owntracks.held], [2, 1, 2, 1]);
  });

  test("its own budget: 30 a second, then 'later' (503, never 429); the app's uploads are not counted in it", async () => {
    const s = await site();
    const t = s.now();
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await s.tc(form("12345678", t - 60_000 + i * 1000))).status);
    assert.deepEqual([statuses.slice(0, 30).every((x) => x === 200), statuses[30]], [true, 503]);
    const busy = await s.ot(loc(t), { device: "phone" });
    assert.deepEqual([busy.status, busy.json, busy.headers.get("retry-after")], [503, { ok: false, error: "busy" }, "1"]);
    const app = await s.call("/api/track/ingest", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": APP_KEY },
      body: JSON.stringify({ v: 1, dev: "device-A-00000000001", sentAt: t, share: true, run: null, driver: null, pts: [], head: null }),
    });
    assert.equal(app.status, 200);
    s.at(t + 1000);
    assert.equal((await s.tc(form("12345678", t))).status, 200);
    assert.equal((await s.status()).sinceBoot.ingestBusy, 2);
  });

  test("two phones are two devices; the same names are one", async () => {
    const s = await site();
    const t = s.now();
    await s.ot(loc(t - 3000), { user: "van", device: "phone" });
    await s.ot(loc(t - 2000), { user: "van", device: "tablet" });
    await s.ot(loc(t - 1000), { user: "chase", device: "phone" });
    await s.ot(loc(t - 500), { user: "van", device: "phone" });
    // With no X-Limit-D, the device comes from ?d=, then from the topic.
    await s.call("/api/track/owntracks?d=phone", { method: "POST", headers: { authorization: basic("van", UPLOAD_KEY) }, body: JSON.stringify(loc(t - 400)) });
    await s.ot(loc(t - 300, undefined, undefined, { topic: "owntracks/van/phone" }));
    await s.tc(form("12345678", t));
    await s.tc(form("87654321", t));
    const ids = (await s.status()).devices.map((d: any) => d.id);
    assert.deepEqual(
      ids.map((id: string) => id.slice(0, -33)),
      ["ot-van-phone", "ot-van-tablet", "ot-chase-phone", "tc-12345678", "tc-87654321"]
    );
  });

  test("the QR address typed into Traccar Client's Server URL field: its query comes with every request, and the body's fields win", async () => {
    const s = await site();
    const t = s.now();
    // The settings query of the QR address in liveBridge.ts. Its accuracy is a level, not metres.
    const query = "id=van-rear&accuracy=highest&interval=10&distance=0&angle=0&heartbeat=0&stop_detection=false&buffer=true&wakelock=true";
    // An indoor cell fix 1500 m wide, from an app whose own device identifier is 12345678.
    const indoor = (tMs: number): string => form("12345678", tMs).replace("accuracy=8.0", "accuracy=1500.0");
    assert.equal((await s.tc(indoor(t - 5000), { query })).status, 200);
    // The phone is the one the body names.
    assert.deepEqual((await s.status()).devices.map((d: any) => d.id), [TC_ID]);
    assert.equal((await s.admin({ action: "approve", id: TC_ID })).status, 200);
    const r = await s.tc(indoor(t - 4000), { query });
    assert.deepEqual([r.status, r.headers.get("x-track-result")], [200, "stored"]);
    // The fix keeps its width: the engine's guard against coarse fixes reads it.
    const lines = readFileSync(join(s.dataDir, "track", "fixes.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.flatMap((l) => l.pts.map((p: WirePoint) => [l.dev, p[4]])), [[TC_ID, 1500]]);
  });

  test("what the server logs names no key, no address and no phone", async () => {
    const said: string[] = [];
    const warn = console.warn;
    const error = console.error;
    console.warn = (...words: unknown[]) => void said.push(words.join(" "));
    console.error = (...words: unknown[]) => void said.push(words.join(" "));
    try {
      const s = await site();
      const t = s.now();
      await s.ot({ _type: "encrypted", data: "AAAA" }, { user: "secret-user", device: "secret-device" });
      await s.ot({ _type: "banana" }, { user: "secret-user", device: "secret-device" });
      await s.ot(null, { user: "secret-user", device: "secret-device", raw: Buffer.alloc(300 * 1024, 0x20) });
      await s.tc("lat=1&lon=2&id=");
      await s.tc(`id=secret-id&lat=1&lon=2&timestamp=${Math.round((t + 600_000) / 1000)}`);
      await s.tc(form("secret-id", t), { key: "wrong-key-in-the-address" });
    } finally {
      console.warn = warn;
      console.error = error;
    }
    assert.ok(said.some((l) => /^\[track\] an OwnTracks phone sends encrypted messages/.test(l)), said.join("\n"));
    assert.ok(said.some((l) => /^\[track\] OwnTracks: 1 message\(s\) that nothing could be made of were dropped$/.test(l)), said.join("\n"));
    assert.ok(said.some((l) => /^\[track\] OwnTracks: a request body was too large or oddly encoded, and was dropped$/.test(l)), said.join("\n"));
    for (const l of said) {
      for (const secret of [UPLOAD_KEY, "secret-user", "secret-device", "secret-id", "wrong-key-in-the-address", "/api/track/"]) assert.ok(!l.includes(secret), `${secret} in ${l}`);
    }
  });
});

// ───────────────────────────── Android phones ─────────────────────────────

describe("Android phones, set up as the operator page sets them up", () => {
  // OwnTracks: the user name is the phone's name and the device is "phone", as the page's
  // configuration sets them. Traccar Client: its own scanner makes the name the phone's id and
  // keeps only the address, so the form names the phone and no query comes with it.
  const androidLoc = (tMs: number, more: Record<string, unknown> = {}): Record<string, unknown> => ({
    _type: "location",
    _id: "3c9e1f2a",
    acc: 9,
    alt: 41,
    batt: 76,
    bs: 2,
    cog: 184,
    conn: "m",
    created_at: Math.round(tMs / 1000) + 2,
    lat: PLAN.start.lat,
    lon: PLAN.start.lon,
    m: 2,
    source: "fused",
    tid: "VF",
    tst: Math.round(tMs / 1000),
    vac: 4,
    vel: 0,
    ...more,
  });
  const OT_ANDROID = bridgeDeviceId(UPLOAD_KEY, "owntracks", "van-front\nphone");
  const TC_ANDROID = bridgeDeviceId(UPLOAD_KEY, "traccar", "van-rear");

  test("the ids begin with the phone's name, so the operator can find them", () => {
    assert.match(OT_ANDROID, /^ot-van-front-phone-[0-9a-f]{32}$/);
    assert.match(TC_ANDROID, /^tc-van-rear-[0-9a-f]{32}$/);
  });

  test("OwnTracks for Android: unapproved, then stored once approved; the same message again is heard", async () => {
    const s = await site({ at: WINDOW_OPENS - 2 * H });
    const t = s.now();
    const send = (tMs: number) => s.ot(androidLoc(tMs), { user: "van-front", device: "phone", headers: { "user-agent": "Owntracks-Android/420600" } });
    const first = await send(t - 5000);
    assert.deepEqual([first.status, first.text, first.headers.get("x-track-result")], [200, "[]", "unapproved"]);
    assert.deepEqual((await s.status()).devices.map((d: any) => [d.id, d.app]), [[OT_ANDROID, "owntracks"]]);
    assert.equal((await s.admin({ action: "approve", id: OT_ANDROID })).status, 200);
    const stored = await send(t - 4000);
    assert.deepEqual([stored.status, stored.headers.get("x-track-result")], [200, "stored"]);
    assert.equal((await send(t - 4000)).headers.get("x-track-result"), "heard");
  });

  test("Traccar Client 10: its form at the scanned address, stored once approved; its heartbeat is heard", async () => {
    const s = await site({ at: WINDOW_OPENS - 2 * H });
    const t = s.now();
    const tcForm = (tMs: number): string => `${form("van-rear", tMs)}&altitude=12.0&charge=true`;
    assert.equal((await s.tc(tcForm(t - 5000))).headers.get("x-track-result"), "unapproved");
    assert.deepEqual((await s.status()).devices.map((d: any) => [d.id, d.app]), [[TC_ANDROID, "traccar"]]);
    assert.equal((await s.admin({ action: "approve", id: TC_ANDROID })).status, 200);
    const stored = await s.tc(tcForm(t - 4000));
    assert.deepEqual([stored.status, stored.json, stored.headers.get("x-track-result")], [200, { ok: true }, "stored"]);
    const beat = await s.tc(`id=van-rear&timestamp=${Math.round(t / 1000)}&batt=81.0&charge=true`);
    assert.deepEqual([beat.status, beat.headers.get("x-track-result")], [200, "heard"]);
  });

  test("approved late inside the public window: the phone is told to keep its positions (503), and all of them are stored once it is approved", async () => {
    const s = await site({ at: WINDOW_OPENS + 10 * MIN });
    const t = s.now();
    const times = [t - 30 * SEC, t - 20 * SEC, t - 10 * SEC];
    for (const tMs of times) {
      const r = await s.ot(androidLoc(tMs), { user: "van-front", device: "phone" });
      assert.deepEqual([r.status, r.json, r.headers.get("retry-after")], [503, { ok: false, error: "not approved" }, "30"]);
    }
    assert.equal((await s.admin({ action: "approve", id: OT_ANDROID, force: true })).status, 200);
    // The app sends what it kept, oldest first.
    for (const tMs of times) assert.equal((await s.ot(androidLoc(tMs), { user: "van-front", device: "phone" })).headers.get("x-track-result"), "stored");
    const st = await s.status();
    assert.equal(st.devices.find((d: any) => d.id === OT_ANDROID).points, 3);
  });
});

// ───────────────────────────── drives ─────────────────────────────

/** The median of the speeds the simulator drove over the engine's speed window before `t`, in mph. */
function speedAt(fixes: WirePoint[], t: number): number {
  const v = fixes.filter((p) => p[0] <= t && p[0] > t - 20 * SEC).map((p) => (p[3] ?? 0) * MPS_TO_MPH).sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)];
}

describe("a short drive through the doors to the public page", () => {
  test("OwnTracks as the primary phone, Traccar Client as the second; the operator starts the run and names the drivers", async () => {
    const s = await site({ at: WINDOW_OPENS - 1 * H });
    // The first 40 miles of the plan route, a fix every 10 s, no Start press on any phone.
    const drive = simulateDrive({ plan: PLAN, pressT: null, toMile: 40, fixEveryS: 10, flushS: 10, hbS: 30, driver: null, stops: [] });
    const fixes = drive.fixes;
    assert.ok(fixes.length > 100, `${fixes.length} fixes`);

    // Both phones report from the garage an hour before the window opens, and are approved.
    await s.ot(loc(s.now() - 2000), { device: "phone" });
    await s.tc(form("12345678", s.now() - 2000));
    assert.equal((await s.admin({ action: "approve", id: OT_ID })).status, 200);
    assert.equal((await s.admin({ action: "approve", id: TC_ID })).status, 200);
    // The operator sets the planned start and the first driver before the window opens.
    assert.equal((await s.admin({ action: "set", start: DEPART, driver: "Alex" })).status, 200);

    // Parked at the garage with the window open: nothing is public, though positions come in.
    s.at(WINDOW_OPENS + 30 * MIN);
    assert.equal((await s.ot(loc(s.now() - 1000), { device: "phone" })).headers.get("x-track-result"), "stored");
    let f = await s.feed();
    assert.deepEqual([f.state, f.start, f.pos], ["pre", null, null]);

    // The drive: each fix goes up as one request, OwnTracks in whole km/h, Traccar Client in knots.
    let changed = false;
    for (const p of fixes) {
      s.at(p[0] + 1500);
      const mps = p[3] ?? 0;
      const a = await s.ot(loc(p[0], p[1], p[2], { vel: Math.round(mps * 3.6), cog: Math.round(p[5] ?? 0) }), { device: "phone" });
      assert.equal(a.status, 200);
      const b = await s.tc(form("12345678", p[0], p[1] + 0.00002, p[2] + 0.00002, Math.round(mps * 1.94384 * 100) / 100));
      assert.equal(b.status, 200);
      // Twenty miles in, the operator names the next driver.
      if (!changed && drive.mileAt(p[0]) >= 20) {
        changed = true;
        assert.equal((await s.admin({ action: "set", driver: "Sam" })).status, 200);
      }
    }
    s.at(drive.arriveT + 20 * SEC);
    f = await s.feed();
    assert.deepEqual([f.state, f.start, f.route.id], ["live", DEPART, PLAN.planRoute]);
    assert.ok(Math.abs(f.mi.done - 40) < 1.5, `miles done ${f.mi.done}`);
    assert.equal(f.driver.name, "Sam");
    assert.deepEqual(f.legs.map((l: any) => l.name), ["Alex", "Sam"]);
    assert.ok(Math.abs(f.legs[1].fromMi - 20) < 1, `Sam took over at mile ${f.legs[1].fromMi}`);
    assert.ok(f.pos && Math.abs(f.pos.lat - fixes[fixes.length - 1][1]) < 0.01);
    // km/h, read as km/h: the page's speed is the one driven (whole km/h are within 0.4 mph).
    const want = speedAt(fixes, fixes[fixes.length - 1][0]);
    assert.ok(f.speed.now !== null && Math.abs(f.speed.now - want) < 1.5, `speed on the page ${f.speed.now}, driven ${want}`);
    const path = (await s.call("/track/path.json")).json;
    assert.ok(path.pts.length > 20, `${path.pts.length} path points`);
    const st = await s.status();
    assert.deepEqual([st.start, st.startKind, st.sinceBoot.rejected, st.sinceBoot.futurePoints, st.sinceBoot.badFields], [DEPART, "admin", 0, 0, 0]);
    const ot = st.devices.find((d: any) => d.id === OT_ID);
    const tc = st.devices.find((d: any) => d.id === TC_ID);
    assert.deepEqual([ot.primary, ot.app, ot.driver, ot.st, ot.run, tc.app, tc.driver], [true, "owntracks", "Sam", undefined, null, "traccar", "Sam"]);
    // These apps stamp a position to the second: two fixes within one second are one.
    assert.equal(ot.points, new Set(fixes.map((p) => Math.round(p[0] / 1000))).size + 1); // the one sent before approval is gone
    assert.deepEqual([st.bridge.owntracks.requests, st.bridge.traccar.requests], [fixes.length + 2, fixes.length + 1]);
    // The log holds what the app's own uploads would: one line per message, with the bridged device ids.
    const lines = readFileSync(join(s.dataDir, "track", "fixes.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(lines.every((l) => l.dev === OT_ID || l.dev === TC_ID));
    assert.ok(lines.every((l) => l.share === true && l.run === null && Array.isArray(l.ev) && l.ev.length === 0 && l.st === undefined));
  });

  test("Traccar Client alone, as the primary phone: its positions and its knots make the public page", async () => {
    const s = await site({ at: WINDOW_OPENS - 1 * H });
    const drive = simulateDrive({ plan: PLAN, pressT: null, toMile: 15, fixEveryS: 10, flushS: 10, hbS: 30, driver: null, stops: [] });
    await s.tc(form("12345678", s.now() - 2000));
    assert.equal((await s.admin({ action: "approve", id: TC_ID })).status, 200);
    assert.equal((await s.admin({ action: "set", start: DEPART, driver: "Kim" })).status, 200);
    for (const p of drive.fixes) {
      s.at(p[0] + 1500);
      const r = await s.tc(form("12345678", p[0], p[1], p[2], Math.round((p[3] ?? 0) * 1.94384 * 100) / 100));
      assert.deepEqual([r.status, r.headers.get("x-track-result")], [200, "stored"]);
    }
    s.at(drive.arriveT + 20 * SEC);
    const f = await s.feed();
    const last = drive.fixes[drive.fixes.length - 1];
    assert.deepEqual([f.state, f.start, f.driver.name], ["live", DEPART, "Kim"]);
    assert.ok(Math.abs(f.mi.done - 15) < 1, `miles done ${f.mi.done}`);
    assert.ok(f.pos && Math.abs(f.pos.lat - last[1]) < 1e-4 && Math.abs(f.pos.lon - last[2]) < 1e-4);
    const want = speedAt(drive.fixes, last[0]);
    assert.ok(f.speed.now !== null && Math.abs(f.speed.now - want) < 0.5, `speed on the page ${f.speed.now}, driven ${want}`);
    const st = await s.status();
    assert.deepEqual([st.devices[0].primary, st.devices[0].points, st.bridge.traccar.positions], [true, drive.fixes.length, drive.fixes.length + 1]);
  });

  test("with no start set by hand, a phone seen at the garage puts the car on the page as soon as the window opens", async () => {
    const s = await site({ at: WINDOW_OPENS - 10 * MIN });
    await s.ot(loc(s.now() - 2000), { device: "phone" });
    await s.admin({ action: "approve", id: OT_ID });
    s.at(WINDOW_OPENS + 60 * SEC);
    await s.ot(loc(s.now() - 1000), { device: "phone" });
    s.at(WINDOW_OPENS + 70 * SEC);
    const f = await s.feed();
    assert.notEqual(f.state, "pre");
    assert.equal(f.start, Math.round((WINDOW_OPENS + 59 * SEC) / 1000) * 1000);
  });
});

describe("the driver the operator names", () => {
  test("a stretch begins when the operator names the driver, also when the phone's positions come in late", async () => {
    const s = await site({ at: WINDOW_OPENS - 1 * H });
    const drive = simulateDrive({ plan: PLAN, pressT: null, toMile: 60, fixEveryS: 10, flushS: 10, hbS: 30, driver: null, stops: [] });
    await s.ot(loc(s.now() - 2000), { device: "phone" });
    await s.admin({ action: "approve", id: OT_ID });
    await s.admin({ action: "set", start: DEPART, driver: "Alex" });
    const changeT = drive.timeAtMile(30);
    // Through a dead zone from mile 25 to mile 45 the phone holds its positions, and sends them afterwards.
    const from = drive.timeAtMile(25);
    const until = drive.timeAtMile(45);
    let named = false;
    const held: WirePoint[] = [];
    const send = async (p: WirePoint): Promise<void> => {
      const r = await s.ot(loc(p[0], p[1], p[2], { vel: Math.round((p[3] ?? 0) * 3.6) }), { device: "phone" });
      assert.equal(r.status, 200);
    };
    for (const p of drive.fixes) {
      if (!named && p[0] >= changeT) {
        named = true;
        s.at(changeT);
        assert.equal((await s.admin({ action: "set", driver: "Sam" })).status, 200);
      }
      if (p[0] >= from && p[0] < until) {
        held.push(p);
        continue;
      }
      s.at(p[0] + 1500);
      // What it held goes up one request at a time, ten a second.
      for (const h of held.splice(0)) {
        await send(h);
        s.at(s.now() + 100);
      }
      await send(p);
    }
    s.at(drive.arriveT + 20 * SEC);
    const f = await s.feed();
    assert.deepEqual(f.legs.map((l: any) => l.name), ["Alex", "Sam"]);
    assert.ok(Math.abs(f.legs[1].fromMi - 30) < 0.5, `Sam took over at mile ${f.legs[1].fromMi}, named at mile 30`);
    assert.equal(f.legs[1].since, changeT);
    // Named again with the same name: nothing moves.
    await s.admin({ action: "set", driver: "Sam" });
    s.at(drive.arriveT + 40 * SEC);
    await s.ot(loc(drive.arriveT + 30 * SEC, drive.fixes.at(-1)![1], drive.fixes.at(-1)![2]), { device: "phone" });
    s.at(drive.arriveT + 50 * SEC);
    assert.equal((await s.feed()).legs[1].since, changeT);
  });
});

// ───────────────────────────── the operator page ─────────────────────────────

/**
 * What the operator page shows for a status: its own script, public/track/admin.js, run against a
 * stand-in for the few parts of a page it touches (as api.integration.test.ts does). The script
 * asks for the status as it loads, because a key is remembered.
 */
async function operatorPage(status: unknown): Promise<{ rows: Record<string, string>; devices: string; startPlain: { hidden: unknown; text: string } }> {
  type Part = { textContent: string };
  class El implements Part {
    nodeType = 1;
    childNodes: Part[] = [];
    value = "";
    hidden: unknown = undefined;
    private text = "";
    private attrs: Record<string, string> = {};
    get textContent(): string {
      return this.text + this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v: string) {
      this.childNodes = [];
      this.text = String(v);
    }
    get firstChild(): Part | null {
      return this.childNodes[0] ?? null;
    }
    appendChild(c: Part): Part {
      this.childNodes.push(c);
      return c;
    }
    removeChild(c: Part): Part {
      this.childNodes.splice(this.childNodes.indexOf(c), 1);
      return c;
    }
    setAttribute(k: string, v: string): void {
      this.attrs[k] = String(v);
    }
    getAttribute(k: string): string | null {
      return this.attrs[k] ?? null;
    }
    hasAttribute(k: string): boolean {
      return k in this.attrs;
    }
    removeAttribute(k: string): void {
      delete this.attrs[k];
    }
    addEventListener(): void {}
  }
  const els = new Map<string, El>();
  const document = {
    getElementById(id: string): El {
      let e = els.get(id);
      if (!e) els.set(id, (e = new El()));
      return e;
    },
    createElement: (): El => new El(),
    createTextNode: (text: string): Part => ({ textContent: String(text) }),
    querySelectorAll: (): El[] => [],
    addEventListener(): void {},
    activeElement: null,
  };
  const window = {
    localStorage: { getItem: () => "a-remembered-key", setItem(): void {}, removeItem(): void {} },
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(status) }),
  };
  const script = readFileSync(new URL("../public/track/admin.js", import.meta.url), "utf8");
  vm.runInNewContext(script, { document, window, setInterval: () => 0, clearInterval(): void {} });
  await new Promise((resolve) => setImmediate(resolve)); // the reply is taken in over a few promise turns
  const rows: Record<string, string> = {};
  for (const list of ["summary", "store"]) {
    const cells = els.get(list)?.childNodes ?? [];
    for (let i = 0; i + 1 < cells.length; i += 2) rows[cells[i].textContent] = cells[i + 1].textContent;
  }
  const plain = els.get("start-plain");
  return { rows, devices: els.get("devices")?.textContent ?? "", startPlain: { hidden: plain?.hidden, text: plain?.textContent ?? "" } };
}

describe("the operator page", () => {
  test("a phone with OwnTracks or Traccar Client is a plain client: no health report, no Start button; the page asks for a start set by hand", async () => {
    const s = await site({ at: WINDOW_OPENS - 1 * H });
    await s.ot(loc(s.now() - 2000), { device: "phone" });
    await s.tc(form("12345678", s.now() - 1000));
    await s.tc(form("12345678", s.now() - 500), { key: "wrong" });
    await s.admin({ action: "approve", id: OT_ID });
    await s.ot(loc(s.now() - 400), { device: "phone" });
    let page = await operatorPage(await s.status());
    assert.match(page.devices, /OwnTracks/);
    assert.match(page.devices, /Traccar Client/);
    // Each with the name it was set up with, taken from its id.
    assert.match(page.devices, /OwnTracks "van-phone"/);
    assert.match(page.devices, /Traccar Client "12345678"/);
    assert.doesNotMatch(page.devices, /app owntracks|app traccar/);
    assert.match(page.devices, /Run started and finished from this page \(this app has no Start button\)/);
    assert.match(page.devices, /Phone positions only: no health report, no Start button, no Share live switch · its driver is the one set on this page/);
    assert.match(page.devices, /longest gap 0 s \(over everything stored\)/);
    assert.match(page.devices, new RegExp(OT_ID));
    assert.match(
      page.rows["Other apps"],
      /^OwnTracks and Traccar Client can report · OwnTracks: 2 requests, 2 positions, 1 from a phone not approved, the last .+ · Traccar Client: 1 request, 1 position, 1 from a phone not approved, 1 refused \(401\), the last .+$/
    );
    assert.equal(page.startPlain.hidden, false);
    assert.match(page.startPlain.text, /^The primary phone runs OwnTracks, which has no Start button\. Set the start time before the public window opens/);
    // With a start set by hand, there is nothing to say; nor with the project's app as the primary.
    await s.admin({ action: "set", start: DEPART });
    page = await operatorPage(await s.status());
    assert.deepEqual([page.startPlain.hidden, page.startPlain.text], [true, ""]);
    const st = await s.status();
    st.overrides.start = null;
    for (const d of st.devices) delete d.app;
    page = await operatorPage(st);
    assert.equal(page.startPlain.hidden, true);
    assert.doesNotMatch(page.devices, /this app has no Start button/);
    // Without an upload key, and from a server that does not know these doors.
    st.bridge = { on: false, urlSafe: false };
    assert.equal((await operatorPage(st)).rows["Other apps"], "off: no upload key (TRACK_INGEST_KEY)");
    delete st.bridge;
    assert.equal((await operatorPage(st)).rows["Other apps"], undefined);
  });
});
