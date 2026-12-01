import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseGoogleDuration,
  googleRoutesConfigured,
  nearestInHorizonSlot,
} from "./providers/googleRoutes.js";

test("parseGoogleDuration: parses protobuf duration strings to seconds", () => {
  assert.equal(parseGoogleDuration("123s"), 123);
  assert.equal(parseGoogleDuration("123.4s"), 123.4);
  assert.equal(parseGoogleDuration(456), 456); // already numeric
});

test("parseGoogleDuration: rejects malformed / missing values → null", () => {
  assert.equal(parseGoogleDuration("123"), null); // no trailing s
  assert.equal(parseGoogleDuration("abc"), null);
  assert.equal(parseGoogleDuration(null), null);
  assert.equal(parseGoogleDuration(undefined), null);
  assert.equal(parseGoogleDuration(NaN), null);
});

test("googleRoutesConfigured: false without GOOGLE_ROUTES_KEY (clean degrade)", () => {
  // The integration tests strip provider keys; this confirms the absent-key path.
  if (!process.env.GOOGLE_ROUTES_KEY) assert.equal(googleRoutesConfigured(), false);
});

// ── nearestInHorizonSlot: far-future date → nearest matching weekday/hour proxy ──
const DAY = 86_400_000;
test("nearestInHorizonSlot: a target within the horizon is returned unchanged", () => {
  const now = Date.UTC(2026, 5, 25, 12, 0); // Thu Jun 25 2026 12:00Z
  const target = now + 10 * DAY; // 10 days out, inside the 60-day horizon
  const r = nearestInHorizonSlot(target, now, 60);
  assert.equal(r.proxy, false);
  assert.equal(r.ms, target);
});

test("nearestInHorizonSlot: a far target maps to the nearest matching UTC weekday+hour, ≤7 days out", () => {
  const now = Date.UTC(2026, 5, 25, 12, 0); // Thu Jun 25 2026 12:00Z
  // Thanksgiving departure: Thu Nov 26 2026 15:00-05:00 == 20:00Z (≈154 days out).
  const target = Date.parse("2026-11-26T15:00:00-05:00");
  const r = nearestInHorizonSlot(target, now, 60);
  assert.equal(r.proxy, true);
  const d = new Date(r.ms);
  assert.equal(d.getUTCDay(), new Date(target).getUTCDay()); // same weekday (Thursday)
  assert.equal(d.getUTCHours(), new Date(target).getUTCHours()); // same hour (20:00Z)
  assert.ok(r.ms > now && r.ms - now <= 7 * DAY, "proxy slot is the next matching weekday (≤7d out)");
});

test("nearestInHorizonSlot: non-finite target is passed through (proxy:false)", () => {
  const r = nearestInHorizonSlot(NaN, Date.UTC(2026, 5, 25), 60);
  assert.equal(r.proxy, false);
});
