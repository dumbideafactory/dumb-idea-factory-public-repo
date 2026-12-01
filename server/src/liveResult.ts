/**
 * How each driver did, for the page after the finish (Feed.result): their moving time and
 * average speed with the stops left out, and where their top speed ranks. Worked out from the
 * published legs and from what the engine kept of the drive. Pure: no clock, no I/O.
 *
 * The top speeds stay in here: only their order leaves, as a rank.
 */
import type { FeedDriverResult, FeedLeg } from "./liveTypes.js";

/** An average needs at least this much moving time, seconds, */
const AVG_MIN_S = 300;
/** and at least this many miles. */
const AVG_MIN_MI = 2;
const HOUR_S = 3600;

export interface DriverResultInput {
  /** The finish, epoch ms: the last leg ends there. */
  finish: number;
  /** As published: oldest first, each ending where (and when) the next begins. */
  legs: readonly FeedLeg[];
  /** The stationary intervals the engine left out of the moving time: [stopT0[k], stopT1[k]], epoch ms. */
  stopT0: readonly number[];
  stopT1: readonly number[];
  /** Speeds held for a minute (mph), each at the time of the fix that ended that minute (epoch ms). */
  topT: readonly number[];
  topV: readonly number[];
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/** One per driver, in order of first appearance; names matched trimmed and case-blind, as the page does. */
export function driverResult(input: DriverResultInput): FeedDriverResult[] {
  const { finish, legs } = input;
  const order: { name: string; mi: number; movingS: number; top: number | null }[] = [];
  const index = new Map<string, number>();

  // Each stretch: from its own start to the next one's (the last to the finish).
  const spans = legs.map((leg, i) => {
    const from = leg.since;
    const end = i + 1 < legs.length ? legs[i + 1].since : finish;
    return { from, to: Math.max(from, end) };
  });

  legs.forEach((leg, i) => {
    const name = typeof leg.name === "string" && leg.name.trim() !== "" ? leg.name.trim() : "Driver";
    const key = name.toLowerCase();
    let k = index.get(key);
    if (k === undefined) {
      k = order.length;
      index.set(key, k);
      order.push({ name, mi: 0, movingS: 0, top: null });
    }
    const d = order[k];
    const span = spans[i];
    let stoppedMs = 0;
    for (let s = 0; s < input.stopT0.length; s++) {
      const a = Math.max(span.from, input.stopT0[s]);
      const b = Math.min(span.to, input.stopT1[s]);
      if (b > a) stoppedMs += b - a;
    }
    d.mi += Math.max(0, leg.toMi - leg.fromMi);
    d.movingS += Math.max(0, span.to - span.from - stoppedMs) / 1000;
  });

  // Each speed held for a minute counts for the stretch it ended in.
  for (let j = 0; j < input.topT.length; j++) {
    const t = input.topT[j];
    const v = input.topV[j];
    if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
    for (let i = 0; i < spans.length; i++) {
      if (t >= spans[i].from && t < spans[i].to) {
        const name = typeof legs[i].name === "string" && legs[i].name.trim() !== "" ? legs[i].name.trim() : "Driver";
        const d = order[index.get(name.toLowerCase()) as number];
        if (d.top === null || v > d.top) d.top = v;
        break;
      }
    }
  }

  const tops = order.map((d) => (d.top === null ? null : round1(d.top)));
  return order.map((d, k) => {
    const top = tops[k];
    const movingS = Math.round(d.movingS);
    return {
      name: d.name,
      movingS,
      avgMph: movingS >= AVG_MIN_S && d.mi >= AVG_MIN_MI ? round1(d.mi / (movingS / HOUR_S)) : null,
      topRank: top === null ? null : 1 + tops.filter((o) => o !== null && o > top).length,
    };
  });
}
