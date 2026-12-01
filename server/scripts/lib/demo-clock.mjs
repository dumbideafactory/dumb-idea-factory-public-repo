/**
 * The demo's clock (scripts/demo.mjs): the time of day as the demo's server, its phone and its
 * page see it. A drive of a day and a half has to fit in minutes, and the tracker reads every
 * time from the clock: a car that covered 2,800 miles in twenty minutes of the computer's time
 * would be thrown out as impossible. So the clock runs fast instead, in three stretches:
 *
 *   until `at` (the departure)    the computer's own time, so the countdown on the page is real;
 *   for `span` ms of demo time    `rate` times faster than the computer's clock: the drive;
 *   after that                    the computer's pace again, `span` ahead of where it started.
 *
 * Pure: the caller gives the computer's time. Plain Node, no dependencies.
 */

/** The clock as one setting (DEMO_CLOCK), for the server's process. */
export function clockSetting({ at, rate, span }) {
  return JSON.stringify({ at, rate, span });
}

/** DEMO_CLOCK read back: { at, rate, span }, or null when it is not set or not one. */
export function readClockSetting(text) {
  if (typeof text !== "string" || text.trim() === "") return null;
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  const ok = v && Number.isFinite(v.at) && Number.isFinite(v.rate) && v.rate >= 1 && Number.isFinite(v.span) && v.span >= 0;
  return ok ? { at: v.at, rate: v.rate, span: v.span } : null;
}

/**
 * The clock: now(computer's ms) gives the demo's ms, and realAt(demo ms) the computer's ms at
 * which the demo's clock shows it. Both never run backwards.
 */
export function demoClock({ at, rate, span }) {
  // The computer's time at which the fast stretch ends.
  const fastUntil = at + span / rate;
  return {
    now(real) {
      if (real <= at) return real;
      if (real <= fastUntil) return Math.floor(at + (real - at) * rate);
      return Math.floor(at + span + (real - fastUntil));
    },
    realAt(demo) {
      if (demo <= at) return demo;
      if (demo <= at + span) return at + (demo - at) / rate;
      return fastUntil + (demo - at - span);
    },
  };
}
