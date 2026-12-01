/**
 * Live tracker — stand-in engine.
 *
 * liveHttp.ts talks to the LiveEngine interface (liveTypes.ts) only. Until the real
 * engine lands (start and finish latches, route choice, pace, the path), this stub fills
 * the seam: it remembers the config it is given, answers "armed" for an approved, visible
 * device, and serves a feed that only ever says "before the start". It never publishes a
 * position, so nothing a rehearsal drive uploads can reach the public page through it.
 *
 * Swapping in the real engine is one line in liveHttp.ts (the `createStubEngine(plan)`
 * call). `blankFeed` stays in use after that: it is what the HTTP layer serves when the
 * module is switched off or hidden, without asking any engine.
 */
import type { Feed, FeedState, LiveEngine, PathChunk, PubState, TrackPlan } from "./liveTypes.js";

/** How often the page is told to poll, in seconds, when nothing says otherwise. */
export const DEFAULT_POLL_S = 10;

/**
 * The plan block every feed carries, as the engine knows it (the departure is withheld on the
 * way out, livePublic.ts). Without a plan it says nothing: a tracker with no plan is not
 * configured and serves no feed (liveHttp.ts), so this is only ever an engine's own fallback.
 */
export function planSummary(plan: TrackPlan): Feed["plan"] & { depart: number };
export function planSummary(plan: TrackPlan | null): Feed["plan"];
export function planSummary(plan: TrackPlan | null): Feed["plan"] {
  if (!plan) return { depart: null, totalS: 0, route: "central", rev: "none" };
  return { depart: plan.depart, totalS: plan.totalS, route: plan.planRoute, rev: plan.rev };
}

/** The plan's average speed in mph, stops included (the rim mark on the speedometer); 0 without a plan. */
export function planSpeedMph(plan: TrackPlan | null): number {
  const miles = plan?.routes.find((r) => r.id === plan.planRoute)?.miles;
  if (!plan || miles === undefined || !(plan.totalS > 0)) return 0;
  return Math.round((miles / (plan.totalS / 3600)) * 10) / 10;
}

/**
 * A feed with nothing positional in it: no start, no position, no miles, no times, no
 * driver, an empty path. `page` is left empty; liveHttp.ts stamps it.
 */
export function blankFeed(
  plan: TrackPlan | null,
  now: number,
  state: FeedState,
  opts: { note: string | null; showSpeed: boolean; pathEpoch?: number }
): Feed {
  return {
    v: 1,
    page: "",
    now,
    pollSec: DEFAULT_POLL_S,
    state,
    plan: planSummary(plan),
    start: null,
    finish: null,
    pos: null,
    heard: null,
    route: null,
    mi: null,
    speed: { avg: null, now: null, plan: planSpeedMph(plan), show: opts.showSpeed },
    time: null,
    driver: null,
    next: null,
    near: null,
    path: { epoch: opts.pathEpoch ?? 0, n: 0, tail: [] },
    note: opts.note,
  };
}

type EngineConfig = Parameters<LiveEngine["onConfig"]>[0];

export function createStubEngine(plan: TrackPlan | null): LiveEngine {
  let config: EngineConfig | null = null;
  // Bumped by reset() so a page that is open across an admin reset starts over.
  let pathEpoch = 0;

  function pubState(dev: string): PubState {
    if (!config) return "off";
    if (!config.approved.includes(dev)) return "unapproved";
    if (config.overrides.hidden || config.sharingOff.includes(dev)) return "hidden";
    return "armed";
  }

  function feedState(now: number, preview: boolean): FeedState {
    if (!config) return "off";
    // Preview ignores the public gates, and "hidden" is one of them.
    if (config.overrides.hidden && !preview) return "paused";
    // With no departure known, nothing is overdue.
    const depart = planSummary(plan).depart;
    return depart !== null && now >= depart ? "overdue" : "pre";
  }

  return {
    // Fixes are stored durably by liveStore.ts before this is called; the stub has no
    // use for them, and the real engine will get them again from the boot replay.
    onBatch() {},
    onConfig(cfg) {
      config = cfg;
    },
    pubState: (dev) => pubState(dev),
    feed(now, opts) {
      return blankFeed(plan, now, feedState(now, opts.preview), {
        note: config?.overrides.note ?? null,
        // In doubt, not shown.
        showSpeed: config?.overrides.showSpeed ?? false,
        pathEpoch,
      });
    },
    path(): PathChunk {
      return { epoch: pathEpoch, from: 0, pts: [] };
    },
    diag() {
      return { start: null, finish: null, foldMs: null, liveSilentS: null };
    },
    reset() {
      pathEpoch++;
    },
  };
}
