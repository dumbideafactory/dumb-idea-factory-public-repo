import { test } from "node:test";
import assert from "node:assert/strict";
import {
  inRange,
  validLat,
  validLon,
  parseRadiusNm,
  cleanIdent,
  parseMode,
  parseWhole,
  safeEqual,
} from "./validate.js";

test("inRange: finite within bounds, rejects NaN/Infinity/out-of-range", () => {
  assert.equal(inRange(5, 0, 10), true);
  assert.equal(inRange(0, 0, 10), true);
  assert.equal(inRange(10, 0, 10), true);
  assert.equal(inRange(-1, 0, 10), false);
  assert.equal(inRange(11, 0, 10), false);
  assert.equal(inRange(NaN, 0, 10), false);
  assert.equal(inRange(Infinity, 0, 10), false);
});

test("validLat / validLon: range + NaN guard", () => {
  assert.equal(validLat(90), true);
  assert.equal(validLat(-90), true);
  assert.equal(validLat(90.1), false);
  assert.equal(validLat(999), false);
  assert.equal(validLat(NaN), false);
  assert.equal(validLon(180), true);
  assert.equal(validLon(-180), true);
  assert.equal(validLon(180.1), false);
  assert.equal(validLon(NaN), false);
});

test("parseRadiusNm: non-finite → default, clamps to [1,250], rounds", () => {
  assert.equal(parseRadiusNm("abc"), 25); // the NaN-escape this guards against
  assert.equal(parseRadiusNm(undefined), 25);
  assert.equal(parseRadiusNm(""), 1); // Number("") === 0 is finite → clamps up to min
  assert.equal(parseRadiusNm("25"), 25);
  assert.equal(parseRadiusNm("0"), 1); // clamp up
  assert.equal(parseRadiusNm("1000"), 250); // clamp down
  assert.equal(parseRadiusNm("12.6"), 13); // round
  assert.equal(Number.isFinite(parseRadiusNm(NaN)), true);
});

test("cleanIdent: accepts callsigns/tails, rejects junk/over-long/empty", () => {
  assert.equal(cleanIdent("UAL123"), "UAL123");
  assert.equal(cleanIdent("  N123AB  "), "N123AB"); // trims
  assert.equal(cleanIdent("G-ABCD"), "G-ABCD");
  assert.equal(cleanIdent(""), null);
  assert.equal(cleanIdent("   "), null);
  assert.equal(cleanIdent("bad ident"), null); // space
  assert.equal(cleanIdent("../../etc/passwd"), null); // path chars
  assert.equal(cleanIdent("A".repeat(17)), null); // too long
  assert.equal(cleanIdent("A".repeat(16)), "A".repeat(16)); // boundary
});

test("parseMode: whitelist, default Automobile for anything else", () => {
  assert.equal(parseMode("Automobile"), "Automobile");
  assert.equal(parseMode("Walking"), "Walking");
  assert.equal(parseMode("Cycling"), "Cycling");
  assert.equal(parseMode("Transit"), "Automobile"); // not supported here
  assert.equal(parseMode("automobile"), "Automobile"); // case-sensitive → default
  assert.equal(parseMode(undefined), "Automobile");
  assert.equal(parseMode("'; DROP TABLE"), "Automobile");
});

test("safeEqual: true only on exact match, handles unequal lengths", () => {
  assert.equal(safeEqual("secret", "secret"), true);
  assert.equal(safeEqual("secret", "Secret"), false);
  assert.equal(safeEqual("secret", "secre"), false); // shorter — must not throw
  assert.equal(safeEqual("secret", "secretx"), false); // longer
  assert.equal(safeEqual("", ""), true);
  assert.equal(safeEqual("a", ""), false);
});

test("parseWhole: 1 to 9 digits within [min, max], spaces around allowed; anything else is null", () => {
  assert.equal(parseWhole("0", 0, 10), 0);
  assert.equal(parseWhole("7", 0, 10), 7);
  assert.equal(parseWhole("10", 0, 10), 10);
  assert.equal(parseWhole(" 7 ", 0, 10), 7);
  assert.equal(parseWhole("007", 0, 10), 7);
  assert.equal(parseWhole("999999999", 0, 1e9), 999_999_999);
  // Out of range.
  assert.equal(parseWhole("11", 0, 10), null);
  assert.equal(parseWhole("0", 1, 10), null);
  // Not a whole number written out, though Number() would take most of these. (\u0661 is a
  // digit one of another script: only 0-9 count.)
  for (const raw of ["", "  ", "1.5", "-1", "+1", "1e3", "0x10", "abc", "1 2", "\u0661", "1000000000"]) {
    assert.equal(parseWhole(raw, 0, 2e9), null, JSON.stringify(raw));
  }
  // Not text at all.
  for (const raw of [undefined, null, 7, {}]) assert.equal(parseWhole(raw, 0, 10), null, String(raw));
});
