/**
 * RateGuard, the rolling-hour counter behind every provider's hourly cap and the budget of
 * the provider checks at /api/monitor/diag. A clock the test moves.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { RateGuard } from "./cache.js";

const HOUR = 3_600_000;

function clock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("RateGuard", () => {
  test("takes as many as the cap in an hour, then refuses; remaining counts down to 0 and no further", () => {
    const c = clock();
    const guard = new RateGuard(3, c.now);
    assert.equal(guard.remaining, 3);
    for (const left of [2, 1, 0]) {
      assert.equal(guard.tryConsume(), true);
      assert.equal(guard.remaining, left);
      c.advance(10_000);
    }
    assert.equal(guard.tryConsume(), false);
    assert.equal(guard.remaining, 0);
  });

  test("a refused call records nothing, and a slot comes back an hour after the hit that took it", () => {
    const c = clock();
    const t0 = c.now();
    const guard = new RateGuard(3, c.now);
    for (let i = 0; i < 3; i++) {
      assert.equal(guard.tryConsume(), true);
      c.advance(10_000); // hits at t0, t0 + 10 s, t0 + 20 s
    }
    c.advance(30 * 60_000);
    for (let i = 0; i < 20; i++) assert.equal(guard.tryConsume(), false);
    assert.equal(guard.remaining, 0);

    c.advance(t0 + HOUR - 1 - c.now()); // a millisecond short of an hour after the first hit
    assert.equal(guard.tryConsume(), false);
    c.advance(2); // an hour and a millisecond: the first hit has left the window
    assert.equal(guard.remaining, 1); // had the refused calls counted, there would be none
    assert.equal(guard.tryConsume(), true);
    assert.equal(guard.tryConsume(), false);
    c.advance(20_000); // past the second and the third hit
    assert.equal(guard.remaining, 2);
  });

  test("a cap of 0 refuses everything", () => {
    const c = clock();
    const guard = new RateGuard(0, c.now);
    for (let i = 0; i < 5; i++) {
      assert.equal(guard.tryConsume(), false);
      c.advance(HOUR);
    }
    assert.equal(guard.remaining, 0);
  });
});
