/**
 * The access rules of access.ts, with plain objects for the environment: no server here.
 * Every key below is made up for these tests.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  accessFrom,
  createOperatorGate,
  devMode,
  ingestKeyFrom,
  INGEST_KEY_MIN,
  operatorKeyFrom,
  OPERATOR_KEY_MIN,
  trustProxyFrom,
  type Access,
} from "./access.js";

const APP = "app-key-made-up-for-these-tests";
const OPERATOR = "operator-key-made-up-for-these-tests".padEnd(40, "0");
const INGEST = "upload-key-made-up-for-these-tests".padEnd(40, "1");
const WRONG = "a-wrong-key-made-up-for-these-tests".padEnd(40, "2");

const modes = (a: Access) => [a.api.mode, a.uploads.mode];

describe("devMode", () => {
  test("only development and test count, trimmed and in lower case as written", () => {
    for (const NODE_ENV of [undefined, "", "production", "staging", "Development", "dev", "TEST", "development1"]) {
      assert.equal(devMode(NODE_ENV === undefined ? {} : { NODE_ENV }), false, String(NODE_ENV));
    }
    for (const NODE_ENV of ["development", "test", " development ", "test\n"]) {
      assert.equal(devMode({ NODE_ENV }), true, JSON.stringify(NODE_ENV));
    }
  });
});

describe("accessFrom", () => {
  test("modes: a key that is set is required; with none, open in development mode and closed anywhere else", () => {
    const rows: [string, NodeJS.ProcessEnv, [string, string], [string, string]][] = [
      // name, keys, [api, uploads] in development mode, the same on any other server
      ["no key", {}, ["open", "open"], ["closed", "closed"]],
      ["app key only", { API_ACCESS_KEY: APP }, ["key", "key"], ["key", "key"]],
      ["upload key only", { TRACK_INGEST_KEY: INGEST }, ["open", "key"], ["closed", "key"]],
      ["both keys", { API_ACCESS_KEY: APP, TRACK_INGEST_KEY: INGEST }, ["key", "key"], ["key", "key"]],
    ];
    for (const [name, keys, dev, deployed] of rows) {
      for (const NODE_ENV of ["development", "test"]) {
        const a = accessFrom({ ...keys, NODE_ENV });
        assert.deepEqual(modes(a), dev, `${name}, ${NODE_ENV}`);
        assert.equal(a.dev, true);
      }
      for (const NODE_ENV of [undefined, "", "production", "staging"]) {
        const a = accessFrom(NODE_ENV === undefined ? { ...keys } : { ...keys, NODE_ENV });
        assert.deepEqual(modes(a), deployed, `${name}, ${NODE_ENV}`);
        assert.equal(a.dev, false);
      }
    }
  });

  test("which keys the uploads take is said without the keys themselves", () => {
    const flags = (env: NodeJS.ProcessEnv) => {
      const u = accessFrom(env).uploads;
      return [u.appKey, u.ingestKey];
    };
    assert.deepEqual(flags({}), [false, false]);
    assert.deepEqual(flags({ API_ACCESS_KEY: APP }), [true, false]);
    assert.deepEqual(flags({ TRACK_INGEST_KEY: INGEST }), [false, true]);
    assert.deepEqual(flags({ API_ACCESS_KEY: APP, TRACK_INGEST_KEY: INGEST }), [true, true]);
    assert.deepEqual(flags({ TRACK_INGEST_KEY: "short" }), [false, false]);
    const text = JSON.stringify(accessFrom({ API_ACCESS_KEY: APP, TRACK_INGEST_KEY: INGEST, TRACK_ADMIN_KEY: OPERATOR }));
    for (const key of [APP, INGEST, OPERATOR]) assert.ok(!text.includes(key));
  });

  test("allows: the app key opens both, the upload key only uploads, a wrong key or none neither", () => {
    for (const NODE_ENV of ["production", "test"]) {
      const a = accessFrom({ NODE_ENV, API_ACCESS_KEY: APP, TRACK_INGEST_KEY: INGEST, TRACK_ADMIN_KEY: OPERATOR });
      assert.deepEqual([a.api.allows(APP), a.uploads.allows(APP)], [true, true], NODE_ENV);
      assert.deepEqual([a.api.allows(INGEST), a.uploads.allows(INGEST)], [false, true], NODE_ENV);
      for (const offered of [WRONG, "", OPERATOR, ` ${APP}`, APP.toUpperCase()]) {
        assert.deepEqual([a.api.allows(offered), a.uploads.allows(offered)], [false, false], `${NODE_ENV}: ${offered}`);
      }
    }
    // An upload key alone: never an API key, whatever the mode.
    for (const NODE_ENV of ["production", "test"]) {
      const a = accessFrom({ NODE_ENV, TRACK_INGEST_KEY: INGEST });
      assert.equal(a.uploads.allows(INGEST), true);
      assert.equal(a.uploads.allows(""), false);
      assert.equal(a.uploads.allows(APP), false);
    }
  });

  test("allows: open lets anything in, closed lets nothing in", () => {
    const open = accessFrom({ NODE_ENV: "development" });
    const closed = accessFrom({ NODE_ENV: "production" });
    for (const offered of ["", APP, INGEST, WRONG]) {
      assert.deepEqual([open.api.allows(offered), open.uploads.allows(offered)], [true, true], offered);
      assert.deepEqual([closed.api.allows(offered), closed.uploads.allows(offered)], [false, false], offered);
    }
  });

  test("the app's key is trimmed: a request's header cannot carry a space or a line break at either end", () => {
    for (const API_ACCESS_KEY of [" k ", "k\n", "\tk\r\n"]) {
      const a = accessFrom({ API_ACCESS_KEY, NODE_ENV: "production" });
      assert.deepEqual(modes(a), ["key", "key"]);
      assert.deepEqual([a.api.allows("k"), a.uploads.allows("k")], [true, true], JSON.stringify(API_ACCESS_KEY));
      for (const offered of [API_ACCESS_KEY, " k", "k ", ""]) {
        assert.deepEqual([a.api.allows(offered), a.uploads.allows(offered)], [false, false], JSON.stringify(offered));
      }
      assert.deepEqual(a.warnings, ["API_ACCESS_KEY starts or ends with a space or a line break. No request can carry those, so they were removed."]);
    }
    // Only spaces: no key at all, so the API is closed on a deployment, as with none.
    const blank = accessFrom({ API_ACCESS_KEY: "  \n", NODE_ENV: "production" });
    assert.deepEqual([modes(blank), blank.warnings], [["closed", "closed"], []]);
    // A key is compared as it is otherwise: what is inside it counts.
    assert.equal(accessFrom({ API_ACCESS_KEY: "k k", NODE_ENV: "production" }).api.allows("k k"), true);
  });

  test("REQUIRE_API_KEY changes nothing, whatever it says, and the start-up log says it can go", () => {
    const notice = "REQUIRE_API_KEY is no longer used and can be removed: a key that is set is always required.";
    const rows: NodeJS.ProcessEnv[] = [{}, { API_ACCESS_KEY: APP }, { TRACK_INGEST_KEY: INGEST }, { API_ACCESS_KEY: APP, TRACK_INGEST_KEY: INGEST }];
    for (const keys of rows) {
      for (const NODE_ENV of ["development", "production"]) {
        const without = accessFrom({ ...keys, NODE_ENV });
        assert.deepEqual(without.warnings, []);
        for (const REQUIRE_API_KEY of ["true", "false", "TRUE", ""]) {
          const a = accessFrom({ ...keys, NODE_ENV, REQUIRE_API_KEY });
          assert.deepEqual(modes(a), modes(without), `${JSON.stringify(keys)} ${NODE_ENV} ${REQUIRE_API_KEY}`);
          for (const offered of ["", APP, INGEST]) {
            assert.equal(a.api.allows(offered), without.api.allows(offered));
            assert.equal(a.uploads.allows(offered), without.uploads.allows(offered));
          }
          assert.deepEqual(a.warnings, [notice]);
        }
      }
    }
  });

  test("the upload key: 32 characters or more, trimmed, never the operator key", () => {
    const at = (TRACK_INGEST_KEY: string, more: NodeJS.ProcessEnv = {}) =>
      accessFrom({ NODE_ENV: "production", TRACK_ADMIN_KEY: OPERATOR, TRACK_INGEST_KEY, ...more });

    const short = "k".repeat(INGEST_KEY_MIN - 1);
    const s = at(short);
    assert.deepEqual([s.uploads.mode, s.uploads.ingestKey, s.uploads.allows(short)], ["closed", false, false]);
    assert.deepEqual(s.warnings, ["TRACK_INGEST_KEY is shorter than 32 characters and is ignored."]);
    assert.ok(!s.warnings.join(" ").includes(String(INGEST_KEY_MIN - 1)), "the length of the key is not told");

    const enough = "k".repeat(INGEST_KEY_MIN);
    const e = at(enough);
    assert.deepEqual([e.uploads.mode, e.uploads.ingestKey, e.uploads.allows(enough), e.warnings], ["key", true, true, []]);

    // Spaces around it are a slip of the pen, not part of the key, and do not count toward the 32.
    // The start-up log says they were removed.
    const t = at(`  ${INGEST}\t`);
    assert.deepEqual(
      [t.uploads.allows(INGEST), t.uploads.allows(`  ${INGEST}\t`), t.warnings],
      [true, false, ["TRACK_INGEST_KEY starts or ends with a space or a line break. No request can carry those, so they were removed."]]
    );
    assert.equal(at(`  ${short} `).uploads.ingestKey, false);

    const same = at(OPERATOR);
    assert.deepEqual([same.uploads.mode, same.uploads.ingestKey, same.uploads.allows(OPERATOR)], ["closed", false, false]);
    assert.deepEqual(same.warnings, ["TRACK_INGEST_KEY is the same as TRACK_ADMIN_KEY and is ignored: a phone must never hold the operator key."]);

    // The same as the app's key: taken (nothing is lost by it), with a word about it.
    const app = at(APP.padEnd(40, "x"), { API_ACCESS_KEY: APP.padEnd(40, "x") });
    assert.deepEqual([app.uploads.ingestKey, app.uploads.allows(APP.padEnd(40, "x"))], [true, true]);
    assert.deepEqual(app.warnings, ["TRACK_INGEST_KEY is the same as API_ACCESS_KEY, so it opens the paid look-ups too. Use a different value."]);

    // Not set, or set to nothing at all: nothing to say.
    assert.deepEqual(at("").warnings, []);
    assert.deepEqual(at("   ").warnings, []);
  });

  test("an app key equal to the operator key is a warning and nothing else", () => {
    const a = accessFrom({ NODE_ENV: "production", API_ACCESS_KEY: OPERATOR, TRACK_ADMIN_KEY: OPERATOR });
    assert.deepEqual(modes(a), ["key", "key"]);
    assert.equal(a.api.allows(OPERATOR), true);
    assert.deepEqual(a.warnings, ["API_ACCESS_KEY is the same as TRACK_ADMIN_KEY. The app's key can be read out of the app, so use a different operator key."]);
  });

  test("the warnings come in their order and never contain a key", () => {
    const a = accessFrom({
      NODE_ENV: "production",
      REQUIRE_API_KEY: "true",
      API_ACCESS_KEY: OPERATOR,
      TRACK_ADMIN_KEY: OPERATOR,
      TRACK_INGEST_KEY: OPERATOR,
    });
    assert.deepEqual(
      a.warnings.map((w) => w.split(" ").slice(0, 6).join(" ")),
      ["REQUIRE_API_KEY is no longer used and", "TRACK_INGEST_KEY is the same as TRACK_ADMIN_KEY", "API_ACCESS_KEY is the same as TRACK_ADMIN_KEY."]
    );
    const envs: NodeJS.ProcessEnv[] = [
      { TRACK_INGEST_KEY: "abcdefghijklmnop" },
      { TRACK_INGEST_KEY: INGEST, API_ACCESS_KEY: INGEST },
      { TRACK_INGEST_KEY: OPERATOR, TRACK_ADMIN_KEY: OPERATOR },
      { API_ACCESS_KEY: OPERATOR, TRACK_ADMIN_KEY: OPERATOR, REQUIRE_API_KEY: APP },
    ];
    for (const env of envs) {
      const told = accessFrom(env).warnings.join("\n");
      assert.ok(told !== "");
      for (const value of Object.values(env)) assert.ok(!told.includes(String(value)), `${told} has a key in it`);
    }
  });

  test("each key that had to be trimmed is named at start-up, after REQUIRE_API_KEY and before what is wrong with the keys", () => {
    const a = accessFrom({
      NODE_ENV: "production",
      REQUIRE_API_KEY: "true",
      API_ACCESS_KEY: `${APP}\n`,
      TRACK_INGEST_KEY: ` ${OPERATOR}`,
      TRACK_ADMIN_KEY: `${OPERATOR}\r\n`,
    });
    assert.deepEqual(a.warnings, [
      "REQUIRE_API_KEY is no longer used and can be removed: a key that is set is always required.",
      "API_ACCESS_KEY starts or ends with a space or a line break. No request can carry those, so they were removed.",
      "TRACK_INGEST_KEY starts or ends with a space or a line break. No request can carry those, so they were removed.",
      "TRACK_ADMIN_KEY starts or ends with a space or a line break. No request can carry those, so they were removed.",
      "TRACK_INGEST_KEY is the same as TRACK_ADMIN_KEY and is ignored: a phone must never hold the operator key.",
    ]);
    assert.deepEqual([a.api.allows(APP), operatorKeyFrom({ TRACK_ADMIN_KEY: `${OPERATOR}\r\n` })], [true, OPERATOR]);
    for (const key of [APP, OPERATOR]) assert.ok(!a.warnings.join("\n").includes(key), "no key in the log");
    // Keys set as they should be, or not set at all: nothing about trimming.
    assert.deepEqual(accessFrom({ API_ACCESS_KEY: APP, TRACK_INGEST_KEY: INGEST, TRACK_ADMIN_KEY: OPERATOR }).warnings, []);
    assert.deepEqual(accessFrom({ API_ACCESS_KEY: "", TRACK_INGEST_KEY: " ", TRACK_ADMIN_KEY: "\n" }).warnings, []);
  });

  test("only the variables it uses are read: the environment is never looped over or copied", () => {
    const named = new Set(["NODE_ENV", "API_ACCESS_KEY", "TRACK_ADMIN_KEY", "TRACK_INGEST_KEY", "REQUIRE_API_KEY", "TRUST_PROXY"]);
    const values: Record<string, string> = { NODE_ENV: "production", API_ACCESS_KEY: APP, TRACK_ADMIN_KEY: OPERATOR, TRACK_INGEST_KEY: INGEST };
    const env = new Proxy(values, {
      get(target, name) {
        if (typeof name === "string" && !named.has(name)) throw new Error(`read ${name}`);
        return Reflect.get(target, name);
      },
      ownKeys() {
        throw new Error("looped over");
      },
      getOwnPropertyDescriptor() {
        throw new Error("looped over");
      },
    }) as NodeJS.ProcessEnv;
    const a = accessFrom(env);
    assert.deepEqual(modes(a), ["key", "key"]);
    assert.equal(a.uploads.allows(INGEST), true);
    assert.equal(ingestKeyFrom(env), INGEST);
    assert.equal(operatorKeyFrom(env), OPERATOR);
    assert.deepEqual(trustProxyFrom(env), { hops: 1, warning: null });
    assert.equal(devMode(env), false);
  });
});

describe("ingestKeyFrom and operatorKeyFrom", () => {
  test("the upload key as every upload route takes it, or nothing", () => {
    assert.equal(ingestKeyFrom({}), "");
    assert.equal(ingestKeyFrom({ TRACK_INGEST_KEY: ` ${INGEST} ` }), INGEST);
    assert.equal(ingestKeyFrom({ TRACK_INGEST_KEY: INGEST.slice(0, INGEST_KEY_MIN - 1) }), "");
    assert.equal(ingestKeyFrom({ TRACK_INGEST_KEY: INGEST.slice(0, INGEST_KEY_MIN) }), INGEST.slice(0, INGEST_KEY_MIN));
    assert.equal(ingestKeyFrom({ TRACK_INGEST_KEY: OPERATOR, TRACK_ADMIN_KEY: ` ${OPERATOR}` }), "");
  });

  test("the operator key, trimmed", () => {
    assert.equal(operatorKeyFrom({}), "");
    assert.equal(operatorKeyFrom({ TRACK_ADMIN_KEY: `\t${OPERATOR} ` }), OPERATOR);
  });
});

describe("createOperatorGate", () => {
  const clock = (start = 1_000_000) => {
    let t = start;
    return { now: () => t, advance: (ms: number) => (t += ms) };
  };

  test("a key shorter than 32 characters is no key: 404 for everything, the key itself included", () => {
    const key = "k".repeat(OPERATOR_KEY_MIN - 1);
    const gate = createOperatorGate(key);
    assert.equal(gate.ready, false);
    for (const offered of [key, "", WRONG]) assert.deepEqual(gate.check(offered), { ok: false, status: 404 });
    assert.equal(createOperatorGate("").ready, false);
    assert.equal(createOperatorGate("k".repeat(OPERATOR_KEY_MIN)).ready, true);
  });

  test("no key offered is refused and is not a guess: it never locks", () => {
    const c = clock();
    const gate = createOperatorGate(OPERATOR, c.now);
    for (let i = 0; i < 12; i++) assert.deepEqual(gate.check(""), { ok: false, status: 401 }, `request ${i + 1}`);
    assert.deepEqual(gate.check(OPERATOR), { ok: true });
    assert.deepEqual(gate.check(WRONG), { ok: false, status: 401 });
  });

  test("ten wrong keys in a minute lock wrong keys out for a minute; the right key is never locked out", () => {
    const c = clock();
    const gate = createOperatorGate(OPERATOR, c.now);
    for (let i = 0; i < 10; i++) {
      assert.deepEqual(gate.check(`${WRONG}${i}`), { ok: false, status: 401 }, `attempt ${i + 1}`);
      assert.deepEqual(gate.check(OPERATOR), { ok: true });
    }
    assert.deepEqual(gate.check(WRONG), { ok: false, status: 429, retryAfterS: 60 });
    assert.deepEqual(gate.check(""), { ok: false, status: 429, retryAfterS: 60 });
    assert.deepEqual(gate.check(OPERATOR), { ok: true });
    c.advance(59_000);
    assert.deepEqual(gate.check(WRONG), { ok: false, status: 429, retryAfterS: 1 });
    c.advance(1_000);
    assert.deepEqual(gate.check(WRONG), { ok: false, status: 401 });
  });

  test("wrong keys spread over more than a minute never lock", () => {
    const c = clock();
    const gate = createOperatorGate(OPERATOR, c.now);
    for (let i = 0; i < 9; i++) assert.deepEqual(gate.check(WRONG), { ok: false, status: 401 });
    c.advance(61_000);
    for (let i = 0; i < 9; i++) assert.deepEqual(gate.check(WRONG), { ok: false, status: 401 });
    assert.deepEqual(gate.check(OPERATOR), { ok: true });
  });

  test("two gates made from one key do not share a lock", () => {
    const c = clock();
    const one = createOperatorGate(OPERATOR, c.now);
    const two = createOperatorGate(OPERATOR, c.now);
    for (let i = 0; i < 10; i++) one.check(WRONG);
    assert.deepEqual(one.check(WRONG), { ok: false, status: 429, retryAfterS: 60 });
    assert.deepEqual(two.check(WRONG), { ok: false, status: 401 });
  });

  test("allows: the key check lets in, asked ahead of it, counting nothing toward the lock", () => {
    let reads = 0;
    const c = clock();
    const gate = createOperatorGate(OPERATOR, () => (reads++, c.now()));
    for (let i = 0; i < 20; i++) assert.equal(gate.allows(`${WRONG}${i}`), false);
    assert.deepEqual([gate.allows(OPERATOR), gate.allows(""), gate.allows(` ${OPERATOR}`), reads], [true, false, false, 0]);
    // Twenty wrong keys asked ahead were no guesses: the lock is where it was.
    assert.deepEqual(gate.check(WRONG), { ok: false, status: 401 });
    // Locked out, wrong keys are refused, and the right one is let in, as check() does.
    for (let i = 0; i < 10; i++) gate.check(`${WRONG}${i}`);
    assert.deepEqual(gate.check(WRONG), { ok: false, status: 429, retryAfterS: 60 });
    assert.deepEqual([gate.allows(OPERATOR), gate.allows(WRONG)], [true, false]);
    // No key of real length: nothing is let in, the key itself included.
    const short = "k".repeat(OPERATOR_KEY_MIN - 1);
    assert.equal(createOperatorGate(short).allows(short), false);
  });

  test("the clock is read only for a wrong key", () => {
    let reads = 0;
    const gate = createOperatorGate(OPERATOR, () => (reads++, 0));
    gate.check(OPERATOR);
    createOperatorGate("short", () => (reads++, 0)).check(WRONG);
    assert.equal(reads, 0);
    gate.check(WRONG);
    assert.equal(reads, 1);
  });
});

describe("trustProxyFrom", () => {
  test("a whole number from 0 to 10, or false; not set means 1", () => {
    const rows: [string | undefined, number][] = [
      [undefined, 1],
      ["", 1],
      ["  ", 1],
      ["1", 1],
      [" 2 ", 2],
      ["10", 10],
      ["0", 0],
      ["false", 0],
      ["FALSE", 0],
      [" False ", 0],
    ];
    for (const [TRUST_PROXY, hops] of rows) {
      const env = TRUST_PROXY === undefined ? {} : { TRUST_PROXY };
      assert.deepEqual(trustProxyFrom(env), { hops, warning: null }, String(TRUST_PROXY));
    }
  });

  test("anything else is not taken: 1, and a warning that does not repeat the value", () => {
    for (const TRUST_PROXY of ["true", "TRUE", "banana", "-1", "1.5", "11", "1e1", "loopback", "10.0.0.0/8", "1, 2", "two"]) {
      const t = trustProxyFrom({ TRUST_PROXY });
      assert.equal(t.hops, 1, TRUST_PROXY);
      assert.equal(t.warning, 'TRUST_PROXY is not a whole number from 0 to 10 or the word "false", so 1 is used.', TRUST_PROXY);
    }
    const t = trustProxyFrom({ TRUST_PROXY: "my-secret-value-pasted-by-mistake" });
    assert.ok(t.warning !== null && !t.warning.includes("my-secret"));
  });
});
