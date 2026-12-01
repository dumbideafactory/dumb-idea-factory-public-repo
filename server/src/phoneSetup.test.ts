/**
 * The operator page's "Set up a phone" maker (public/track/phone-setup.js): the links it makes
 * for OwnTracks and Traccar Client, read back the way each app and the server read them; its
 * rules for names and keys; its steps; and the QR code it draws with the vendored library.
 *
 * phone-setup.js and the library are plain scripts, run here in a sandbox as admin.html loads
 * them. The keys are made-up test keys.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { basicAuth, bridgeDeviceId, keyFitsAddress, owntracksIdentity, readTraccar, traccarPathKey } from "./liveBridge.js";

const DIR = new URL("../public/track/", import.meta.url);
const LIB_FILE = new URL("vendor/qrcodegen-v1.8.0.js", DIR);
const SETUP_FILE = new URL("phone-setup.js", DIR);

const ORIGIN = "https://tracker.example.org";
const KEY = "unit-test-upload-key-0123456789abcdef";
const ADMIN = "unit-test-admin-key-0123456789abcdef";

/** The two scripts as admin.html loads them, in one sandbox; or phone-setup.js alone. */
function load(o: { lib?: boolean } = {}): { PS: any; qr: any } {
  const context: Record<string, unknown> = {};
  vm.createContext(context);
  if (o.lib !== false) vm.runInContext(readFileSync(LIB_FILE, "utf8"), context);
  vm.runInContext(readFileSync(SETUP_FILE, "utf8"), context);
  return { PS: context.PhoneSetup, qr: context.qrcodegen };
}

/** A value from the sandbox, as plain JSON: its arrays and objects come from another realm. */
const plain = (v: unknown): any => JSON.parse(JSON.stringify(v));

const { PS, qr } = load();

/** How OwnTracks for Android reads its link: URLDecoder (a "+" becomes a space), then strict Base64. */
function androidReads(link: string): string | null {
  const m = /^owntracks:\/\/\/config\?inline=(.*)$/.exec(link);
  if (!m) return null;
  let b64: string;
  try {
    b64 = decodeURIComponent(m[1].replace(/\+/g, " "));
  } catch {
    return null;
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) return null;
  return Buffer.from(b64, "base64").toString("utf8");
}

/** The setup address as Traccar Client's scanner takes it: the server address and the settings. */
function traccarScans(addr: string): { server: string; settings: Record<string, string> } {
  const u = new URL(addr);
  return { server: u.origin + u.pathname, settings: Object.fromEntries(u.searchParams) };
}

describe("the Traccar Client link", () => {
  const made = plain(PS.make({ app: "traccar", os: "android", name: "van-rear", key: KEY, origin: ORIGIN }));

  test("the exact address and app link", () => {
    assert.equal(made.ok, true, made.problems.join("; "));
    assert.equal(
      made.link,
      `${ORIGIN}/api/track/traccar/${KEY}?id=van-rear&accuracy=highest&interval=10&distance=0&angle=0&heartbeat=0&stop_detection=false&buffer=true&wakelock=true`,
    );
    assert.equal(
      made.openLink,
      `org.traccar.client://config?url=${encodeURIComponent(`${ORIGIN}/api/track/traccar/${KEY}`)}&id=van-rear&accuracy=highest&interval=10&distance=0&angle=0&heartbeat=0&stop_detection=false&buffer=true&wakelock=true`,
    );
  });

  test("what the server makes of it: the key from the path, the name as the phone's id", () => {
    const scanned = traccarScans(made.link);
    assert.equal(traccarPathKey(new URL(scanned.server).pathname), KEY);
    assert.deepEqual(scanned.settings.id, "van-rear");
    // Version 10 posts its form with the device identifier the scanner set, and no query.
    const form = `id=${scanned.settings.id}&lat=40.7128&lon=-74.006&timestamp=1700000000&accuracy=8.5&speed=0.0&bearing=0.0&batt=80&charge=true`;
    const r = readTraccar("application/x-www-form-urlencoded", Buffer.from(form), "");
    assert.deepEqual([r.id, r.pts.length], ["van-rear", 1]);
    const id = bridgeDeviceId(KEY, "traccar", "van-rear");
    assert.equal(made.idHead, "tc-van-rear-");
    assert.ok(id.startsWith(made.idHead) && /^[0-9a-f]{32}$/.test(id.slice(made.idHead.length)), id);
    assert.equal(PS.sameName(id, "traccar", "van-rear"), true);
    assert.equal(PS.sameName(bridgeDeviceId(KEY, "traccar", "van-rear-2"), "traccar", "van-rear"), false);
  });

  test("a key an address cannot carry is refused for Traccar Client, by the server's own rule", () => {
    // Made-up keys of 32 characters or more, each with one kind of character in its head.
    const tail = "-made-up-key-0123456789";
    const keys = [KEY, ...["abc.DEF_ghi~jkl", "has space in it", "slash/in/it", "plus+in+it", "pct%41", "accented-é"].map((head) => head + tail + "abcdefghij")];
    for (const k of keys) {
      assert.equal(PS.fitsAddress(k), keyFitsAddress(k), k);
      const t = plain(PS.make({ app: "traccar", name: "van-rear", key: k, origin: ORIGIN }));
      assert.equal(t.ok, keyFitsAddress(k), k);
      // OwnTracks carries the key in its configuration, so any key goes.
      assert.equal(plain(PS.make({ app: "owntracks", name: "van-rear", key: k, origin: ORIGIN })).ok, true, k);
    }
  });
});

describe("the OwnTracks link", () => {
  const made = plain(PS.make({ app: "owntracks", os: "android", name: "van-front", key: KEY, origin: ORIGIN }));
  const CONFIG =
    `{"_type":"configuration","mode":3,"url":"${ORIGIN}/api/track/owntracks","auth":true,"username":"van-front","password":"${KEY}",` +
    `"deviceId":"phone","tid":"VF","monitoring":2,"moveModeLocatorInterval":10,"locatorInterval":10,"locatorDisplacement":500,` +
    `"pegLocatorFastestIntervalToInterval":true}`;

  test("the exact configuration and link, worked out on their own here", () => {
    assert.equal(made.ok, true, made.problems.join("; "));
    assert.equal(made.config, CONFIG);
    assert.equal(made.link, `owntracks:///config?inline=${encodeURIComponent(Buffer.from(CONFIG).toString("base64"))}`);
    assert.equal(made.openLink, made.link);
    assert.equal(PS.base64(CONFIG), Buffer.from(CONFIG).toString("base64"));
  });

  test("OwnTracks for Android reads it back exactly; the old recipe, without percent-encoding, breaks on a '+'", () => {
    assert.equal(androidReads(made.link), CONFIG);
    // A Base64 "+" comes from a "~" or ">" in the configuration at the right place: a run of
    // three "~" in the key always makes one. The server takes such a key, and so does an address.
    for (const key of [KEY, "unit-test-upload-key~~~0123456789abcdef", "unit-test~upload~key~~0123456789abcdef"]) {
      const m = plain(PS.make({ app: "owntracks", name: "van-front", key, origin: ORIGIN }));
      assert.equal(androidReads(m.link), m.config, key);
      const b64 = Buffer.from(m.config).toString("base64");
      if (key.includes("~~~")) assert.ok(b64.includes("+"), key);
      if (key === KEY) assert.ok(!b64.includes("+"), "a key of letters, digits and dashes gives no +");
      // The old recipe put the Base64 in as it is: a "+" in it became a space, and the link broke.
      if (b64.includes("+")) assert.equal(androidReads(`owntracks:///config?inline=${b64}`), null, key);
      else assert.equal(androidReads(`owntracks:///config?inline=${b64}`), m.config, key);
    }
  });

  test("a key with awkward characters survives, and the server reads the phone the page predicts", () => {
    const odd = "unit-test key+with/odd=chars&?#%-0123456789";
    const m = plain(PS.make({ app: "owntracks", name: "van-front", key: odd, origin: ORIGIN }));
    const cfg = JSON.parse(androidReads(m.link) ?? "null");
    assert.deepEqual([cfg.username, cfg.password, cfg.deviceId], ["van-front", odd, "phone"]);
    // OwnTracks signs in with Basic: the server reads the same user and key back.
    const header = `Basic ${Buffer.from(`${cfg.username}:${cfg.password}`, "latin1").toString("base64")}`;
    assert.deepEqual(basicAuth(header), { user: "van-front", password: odd });
    const identity = owntracksIdentity(cfg.username, { header: cfg.deviceId, query: undefined, topic: null, tid: cfg.tid });
    assert.equal(identity, "van-front\nphone");
    const id = bridgeDeviceId(odd, "owntracks", identity as string);
    assert.equal(m.idHead, "ot-van-front-phone-");
    assert.ok(id.startsWith(m.idHead) && PS.sameName(id, "owntracks", "van-front"), id);
    // Text beyond ASCII goes through UTF-8 and back.
    assert.equal(androidReads(PS.owntracksLink('{"k":"café 車 😀"}')), '{"k":"café 車 😀"}');
  });
});

describe("names, keys and the page's address", () => {
  test("names: tidied, refused when they cannot be used, and the two letters OwnTracks shows", () => {
    assert.deepEqual([PS.normalName("  Van Rear "), PS.normalName("lead_car"), PS.normalName(42)], ["van-rear", "lead-car", ""]);
    for (const bad of ["", "-van", "van-", "van--rear", "café", "車", "a".repeat(17), "van.rear"]) assert.notEqual(PS.nameProblem(bad), "", bad);
    for (const good of ["van-rear", "a", "x1", "a".repeat(16), "car-2-spare"]) assert.equal(PS.nameProblem(good), "", good);
    assert.deepEqual(["van-front", "van", "a", "car-2-spare", ""].map((n) => PS.tidOf(n)), ["VF", "VA", "A", "C2", ""]);
  });

  test("the id head is the server's own, where the cut falls on a dash too", () => {
    for (const name of ["van-rear", "abcdefghijklmno", "abcdefghijklmnop", "abcdefghijk-mnop", "abcdefghijklmno-p", "car-2-spare"]) {
      for (const app of ["traccar", "owntracks"] as const) {
        const identity = app === "owntracks" ? `${name}\nphone` : name;
        const id = bridgeDeviceId(KEY, app, identity);
        const head = PS.idHead(app, name);
        assert.ok(id.startsWith(head) && /^[0-9a-f]{32}$/.test(id.slice(head.length)), `${app} ${name}: ${id} / ${head}`);
      }
    }
    assert.equal(PS.idHead("other", "x"), "");
  });

  test("keys: missing, short, the operator's own; trimmed first", () => {
    const k = (key: unknown, extra: Record<string, unknown> = {}) => plain(PS.make({ app: "owntracks", name: "van", key, origin: ORIGIN, ...extra }));
    assert.match(k("").problems.join(" "), /Paste the upload key/);
    assert.match(k("short-key").problems.join(" "), /at least 32 characters/);
    assert.equal(k(`  ${KEY}\n`).ok, true);
    assert.equal(JSON.parse(k(`  ${KEY}\n`).config).password, KEY);
    const same = k(ADMIN, { adminKey: ` ${ADMIN} ` });
    assert.equal(same.ok, false);
    assert.match(same.problems.join(" "), /operator key/);
    assert.equal(k(KEY, { adminKey: ADMIN }).ok, true);
  });

  test("the page's address: http and this computer's own are noted; one that cannot be used stops it", () => {
    assert.deepEqual(plain(PS.originNotes("https://tracker.example.org")), []);
    assert.match(plain(PS.originNotes("http://tracker.example.org")).join(" "), /not on https/);
    for (const o of ["http://127.0.0.1:8899", "http://localhost:8787", "http://[::1]:8899", "https://app.localhost"]) {
      assert.match(plain(PS.originNotes(o)).join(" "), /cannot reach/, o);
    }
    assert.equal(PS.cleanOrigin("https://tracker.example.org/"), "https://tracker.example.org");
    for (const o of ["", "file://", "ftp://x", "https://a/b", "https://user@host", null, 7]) assert.equal(PS.cleanOrigin(o), "", String(o));
    const m = plain(PS.make({ app: "traccar", name: "van", key: KEY, origin: "null" }));
    assert.equal(m.ok, false);
    assert.equal(m.link, "");
  });

  test("notes from the last status: the doors shut, a key the server cannot put in an address, a name already used", () => {
    const seen = [bridgeDeviceId(KEY, "traccar", "van-rear")];
    const m = plain(PS.make({ app: "traccar", name: "van-rear", key: KEY, origin: ORIGIN, bridge: { on: false, urlSafe: false }, seen }));
    assert.equal(m.ok, true);
    assert.equal(m.notes.length, 3, m.notes.join(" | "));
    assert.equal(plain(PS.make({ app: "traccar", name: "van-rear-2", key: KEY, origin: ORIGIN, bridge: { on: true, urlSafe: true }, seen })).notes.length, 0);
  });
});

describe("the steps on the phone", () => {
  const steps = (app: string, os: string): string[] => plain(PS.make({ app, os, name: "van-rear", key: KEY, origin: ORIGIN })).steps;

  test("OwnTracks on Android switches on loading a configuration first; an iPhone needs no such step", () => {
    const android = steps("owntracks", "android");
    const advanced = android.findIndex((s) => /Settings, Advanced/.test(s));
    const link = android.findIndex((s) => /Open in OwnTracks/.test(s));
    assert.ok(advanced >= 0 && advanced < link, android.join("\n"));
    assert.ok(!steps("owntracks", "iphone").some((s) => /Advanced/.test(s)));
  });

  test("each phone gets its own settings, and every list ends with the phone's approval", () => {
    for (const app of ["traccar", "owntracks"]) {
      const a = steps(app, "android").join("\n");
      const i = steps(app, "iphone").join("\n");
      assert.match(a, /Allow all the time/);
      assert.match(a, /Unrestricted/);
      assert.match(a, /Never sleeping apps/);
      assert.match(i, /"Always"/);
      assert.match(i, /Low Power Mode/);
      assert.doesNotMatch(i, /Allow all the time|Google Play/);
      assert.doesNotMatch(a, /App Store|Low Power Mode/);
      for (const os of ["android", "iphone"]) assert.ok(steps(app, os).some((s) => /approve the phone whose id begins (tc|ot)-van-rear-/.test(s)), `${app} ${os}`);
    }
    assert.match(steps("traccar", "android").join("\n"), /own scanner, never the camera/);
  });

  test("the settings to type by hand", () => {
    const t = plain(PS.make({ app: "traccar", name: "van-rear", key: KEY, origin: ORIGIN })).byHand;
    assert.deepEqual(t[0], ["Server URL", `${ORIGIN}/api/track/traccar/${KEY}`]);
    assert.deepEqual(t[1], ["Device identifier", "van-rear"]);
    const o = plain(PS.make({ app: "owntracks", name: "van-rear", key: KEY, origin: ORIGIN })).byHand;
    assert.deepEqual(o.slice(1, 5), [["URL", `${ORIGIN}/api/track/owntracks`], ["User name", "van-rear"], ["Password", KEY], ["Device ID", "phone"]]);
  });
});

describe("the QR code", () => {
  /** The cells a drawing's path paints, as "x,y". */
  function painted(d: string): Set<string> {
    const cells = new Set<string>();
    for (const m of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)) {
      const [x, y, w, back] = [m[1], m[2], m[3], m[4]].map(Number);
      assert.equal(w, back);
      for (let i = 0; i < w; i++) cells.add(`${x + i},${y}`);
    }
    assert.equal(d.replace(/M\d+ \d+h\d+v1h-\d+z/g, ""), "", "nothing else in the path");
    return cells;
  }

  test("the drawing paints exactly the dark modules, inside a white border of four", () => {
    for (const app of ["traccar", "owntracks"]) {
      const link = plain(PS.make({ app, name: "van-rear", key: KEY, origin: ORIGIN })).link;
      const drawing = plain(PS.qrDrawing(link, qr));
      const code = qr.QrCode.encodeText(link, qr.QrCode.Ecc.LOW);
      assert.deepEqual([drawing.size, drawing.version, drawing.view], [code.size, code.version, code.size + 8]);
      const cells = painted(drawing.d);
      let dark = 0;
      for (let y = 0; y < code.size; y++) {
        for (let x = 0; x < code.size; x++) {
          if (code.getModule(x, y)) dark++;
          assert.equal(cells.has(`${x + 4},${y + 4}`), code.getModule(x, y), `${app} ${x},${y}`);
        }
      }
      assert.equal(cells.size, dark);
      // Small enough to scan from a screen.
      assert.ok(drawing.version <= (app === "traccar" ? 10 : 17), `${app}: version ${drawing.version}`);
    }
  });

  test("without the library, or with nothing to draw, there is no drawing and nothing throws", () => {
    const alone = load({ lib: false });
    assert.equal(alone.PS.qrDrawing("text", undefined), null);
    for (const lib of [null, {}, { QrCode: {} }, { QrCode: { Ecc: {}, encodeText: () => { throw new Error("x"); } } }]) assert.equal(PS.qrDrawing("text", lib), null);
    assert.equal(PS.qrDrawing("", qr), null);
    assert.equal(PS.qrDrawing(42, qr), null);
  });
});

describe("odd input and the page around it", () => {
  test("nothing throws on odd input", () => {
    for (const o of [undefined, null, 5, "x", [], { app: 5, os: {}, name: {}, key: [], origin: 7, adminKey: null, bridge: 3, seen: "x" }]) {
      const m = plain(PS.make(o));
      assert.equal(m.ok, false);
      assert.ok(m.problems.length > 0);
    }
    for (const f of ["normalName", "nameProblem", "tidOf", "fitsAddress", "cleanOrigin", "base64"]) {
      for (const v of [undefined, null, 1, {}, []]) assert.doesNotThrow(() => PS[f](v), f);
    }
    assert.equal(PS.sameName(null, "traccar", "van"), false);
  });

  test("admin.html loads the library and the maker before admin.js, and has every element admin.js asks for; the public page loads neither", () => {
    const html = readFileSync(new URL("admin.html", DIR), "utf8");
    const at = (s: string): number => html.indexOf(`<script src="${s}"`);
    assert.ok(at("vendor/qrcodegen-v1.8.0.js") > 0 && at("vendor/qrcodegen-v1.8.0.js") < at("phone-setup.js") && at("phone-setup.js") < at("admin.js"));
    const js = readFileSync(new URL("admin.js", DIR), "utf8");
    const ids = [...js.matchAll(/\$\('(ps-[a-z0-9-]+)'\)/g)].map((m) => m[1]);
    assert.ok(ids.length >= 10, ids.join(" "));
    for (const id of ids) assert.ok(html.includes(`id="${id}"`), id);
    const index = readFileSync(new URL("index.html", DIR), "utf8");
    assert.ok(!index.includes("qrcodegen") && !index.includes("phone-setup"));
  });

  test("the vendored library is the file vendor/README.txt describes", () => {
    const readme = readFileSync(new URL("vendor/README.txt", DIR), "utf8");
    const sum = createHash("sha256").update(readFileSync(LIB_FILE)).digest("hex");
    assert.ok(readme.includes(`qrcodegen-v1.8.0.js, sha256 ${sum}`), sum);
    assert.ok(readFileSync(LIB_FILE, "utf8").startsWith("/*\n * QR Code generator library (TypeScript)\n *\n * Copyright (c) Project Nayuki. (MIT License)"));
  });
});
