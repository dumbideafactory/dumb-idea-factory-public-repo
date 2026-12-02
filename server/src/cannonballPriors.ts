/**
 * Reference figures from public records of past New York to Los Angeles runs, filtered to
 * the MODERN era (2010+) on the SAME route as this app's target — a garage in Manhattan →
 * a hotel in Redondo Beach (n = 12). The trip planner shows them beside its estimate, and they give a plausibility
 * band to check any prediction against. They are reference only: the planner asks the user
 * for a pace and assumes none.
 *
 * Derived stats (from the records, modern same-route runs):
 *   • Elapsed time:        median 33h32m, range 25h39m – 39h37m  (the 25h39m is the record)
 *   • Avg speed (overall): median 87.5 mph, range 79.8 – 112.06 mph
 *   • Avg speed w/o stops: ~105 mph (only three records give it: 95 / 105 / 112)
 *   • Miles driven:        median 2816
 *   • Fuel stops:          median 5, typical 3–6
 *   • MPG / time-stopped:  mostly blank in the records, so not given here
 *
 * Stored as documented constants (NOT fetched at runtime — robust, no live Google-sheet
 * dependency), all env-overridable. Update if the records' modern distribution shifts.
 */
const num = (env: string, d: number) => {
  const v = Number(process.env[env]);
  return Number.isFinite(v) ? v : d;
};

export interface CannonballPriors {
  routeMiles: number; // median miles for the route
  // Average speed while moving: the median of the three records that give one. Reference
  // only; the planner never uses it as a pace.
  drivingMph: number;
  overallMphMedian: number; // overall avg incl. stops (median modern run)
  overallMphRange: [number, number];
  elapsedHoursMedian: number;
  elapsedHoursRange: [number, number]; // plausibility band (record → slowest modern run)
  recordHours: number; // fastest modern run
  fuelStopsMedian: number;
  fuelStopsRange: [number, number];
  sampleSize: number;
  source: string;
}

/** The derived priors (env-overridable). Pure getter. */
export function cannonballPriors(): CannonballPriors {
  return {
    routeMiles: num("CB_ROUTE_MILES", 2816),
    drivingMph: num("CB_DRIVING_MPH", 105),
    overallMphMedian: num("CB_OVERALL_MPH", 87.5),
    overallMphRange: [num("CB_OVERALL_MPH_MIN", 79.8), num("CB_OVERALL_MPH_MAX", 112.06)],
    elapsedHoursMedian: num("CB_ELAPSED_H", 33.53),
    elapsedHoursRange: [num("CB_ELAPSED_H_MIN", 25.65), num("CB_ELAPSED_H_MAX", 39.62)],
    recordHours: num("CB_RECORD_H", 25.65),
    fuelStopsMedian: num("CB_FUEL_STOPS", 5),
    fuelStopsRange: [num("CB_FUEL_STOPS_MIN", 3), num("CB_FUEL_STOPS_MAX", 6)],
    sampleSize: 12,
    source: "Cannonball records (modern 2010+, Manhattan → Redondo Beach)",
  };
}

/** Is a predicted total drive time (seconds) within the records' plausibility band (× a slack
 *  factor each side)? Used to flag an implausible prediction. Pure. */
export function withinPlausibility(totalSec: number, slack = 0.15): "ok" | "fast" | "slow" {
  const p = cannonballPriors();
  const lo = p.elapsedHoursRange[0] * 3600 * (1 - slack);
  const hi = p.elapsedHoursRange[1] * 3600 * (1 + slack);
  if (totalSec < lo) return "fast";
  if (totalSec > hi) return "slow";
  return "ok";
}
