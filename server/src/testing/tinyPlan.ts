/**
 * A small plan for the tests that need a tracker and do not care which plan it runs: one route,
 * a straight line between two made-up doors, no stops, no places. Not used by the server.
 *
 * Every tracker has a plan now (a tracker without a usable one says it is not configured), so a
 * test that wants "a tracker with no engine" hands in this plan and the stub engine on it.
 */
import type { TrackPlan } from "../liveTypes.js";

export function tinyPlan(depart: number): TrackPlan {
  return {
    v: 1,
    rev: "tiny",
    builtAt: "2026-01-01T00:00:00.000Z",
    depart,
    planRoute: "central",
    totalS: 126_000,
    start: { name: "East Door", lat: 40.7, lon: -74.0 },
    finish: { name: "West Door", lat: 33.8, lon: -118.4 },
    routes: [
      {
        id: "central",
        name: "Central",
        color: "#4a87de",
        miles: 2817,
        line: [
          [-74.0, 40.7],
          [-118.4, 33.8],
        ],
        mi: [0, 2817],
        moving: [
          [0, 0],
          [2817, 126_000],
        ],
        stops: [],
        totalS: 126_000,
      },
    ],
    places: [],
  };
}
