/**
 * Regression guard: the Time & Fuel planner's stat labels/values and the input
 * unit labels ("mph"/"mpg"/"gal") must stay on one line.
 *
 * IMPORTANT — these are *contract* tests, not visual ones. RN's test renderer does
 * NO layout, so it cannot see text wrap. A previous "fix" (1.2.5) added the no-wrap
 * props and tests like these passed, yet the labels still wrapped on-device because
 * the real cause was layout/width, not the props. So: keep these to lock the props,
 * but the REAL guard is running the app and eyeballing the panel. Do not trust green
 * here as proof the wrap is gone.
 */
import { render, screen, fireEvent, act } from "@testing-library/react-native";

// The component file pulls in the cannonball store → AsyncStorage, whose native
// module isn't present under jest. Use the library's official jest mock so the
// import graph loads (StatCell itself never touches storage).
jest.mock("@react-native-async-storage/async-storage", () =>
  require("@react-native-async-storage/async-storage/jest/async-storage-mock")
);

import AsyncStorage from "@react-native-async-storage/async-storage";
import CannonballPlannerPanel, {
  StatCell,
  computePredictions,
  planningRangeMi,
} from "./CannonballPlannerPanel";
import type { CannonballPriors, SavedRoute } from "../types";

// The panel saves what is typed into it. Each test starts from an empty store, so a pace
// typed in one test is not the next test's starting value.
beforeEach(async () => {
  await AsyncStorage.clear();
});

/** Types a pace into the speed field, as a user would. The planner has none until then. */
async function enterPace(mph: string) {
  await act(async () => {
    fireEvent.changeText(screen.getByLabelText("Average speed in mph"), mph);
  });
}

// One built route at id `id`; miles come from distanceMeters + a small hop, but exact
// miles don't matter for the delta-line presence tests (only that the route is built).
function builtRoute(id: string): SavedRoute {
  return {
    id,
    name: id,
    waypoints: [],
    polyline: [
      { lat: 40.7, lon: -74 },
      { lat: 34, lon: -118 },
    ],
    distanceMeters: 4_000_000,
    builtAt: 0,
    events: [],
  };
}
const rm = (id: string, miles: number | null, built = true) => ({
  id,
  name: id,
  color: "#000",
  miles,
  built,
});
const baseOpts = {
  speed: 75,
  speedValid: true,
  fuel: null,
  gpsActive: false,
  now: 0,
};
// A tank/economy pair at the planner's own reserve fraction (10%).
const tankMpg = (tankGal: number, mpg: number) => ({ tankGal, mpg, reserveFrac: 0.1 });

test("StatCell label is single-line (Fuel stops does not wrap)", async () => {
  await render(<StatCell value="3" label="Fuel stops" />);
  expect(screen.getByText("Fuel stops").props.numberOfLines).toBe(1);
});

test("StatCell value stays single-line and auto-shrinks to fit its column", async () => {
  await render(<StatCell value="1d 13h 12m" label="Total" />);
  const value = screen.getByText("1d 13h 12m");
  expect(value.props.numberOfLines).toBe(1);
  // adjustsFontSizeToFit + minimumFontScale is what lets a long duration fit the
  // narrow 4-up column instead of tail-ellipsizing to "1d 13...".
  expect(value.props.adjustsFontSizeToFit).toBe(true);
  expect(value.props.minimumFontScale).toBe(0.8);
});

test("input unit labels (mph / mpg / gal) are all single-line", async () => {
  await render(
    <CannonballPlannerPanel
      visible
      onClose={() => {}}
      savedRoutes={[]}
      gpsAvgMph={null}
      onOpenRoutes={() => {}}
    />
  );
  for (const unit of ["mph", "mpg", "gal"]) {
    expect(screen.getByText(unit).props.numberOfLines).toBe(1);
  }
});

// ── Conditions-adjusted ETAs (computePredictions is the pure core) ──

test("no factors → drive time equals free-flow (cold-start = today's behavior)", () => {
  const { predictions } = computePredictions([rm("central", 750)], {
    ...baseOpts,
    etaFactors: {},
  });
  expect(predictions.central.driveSec).toBeCloseTo(predictions.central.freeFlowDriveSec!);
  expect(predictions.central.driveSec).toBeCloseTo((750 / 75) * 3600); // 36000s
});

test("manual speed applies the factor as an ABSOLUTE multiplier", () => {
  const { predictions } = computePredictions([rm("central", 750)], {
    ...baseOpts,
    etaFactors: { central: 1.2 },
  });
  expect(predictions.central.freeFlowDriveSec).toBeCloseTo(36000);
  expect(predictions.central.driveSec).toBeCloseTo(36000 * 1.2); // 43200
});

test("fastest route flips off the shortest when its factor is high enough", () => {
  const routes = [rm("central", 600), rm("northern", 900)];
  // No factors: the shorter route wins on raw distance.
  expect(computePredictions(routes, { ...baseOpts, etaFactors: {} }).fastestId).toBe(
    "central"
  );
  // Heavy traffic/weather on the short route pushes its ETA past the longer-but-clear one.
  expect(
    computePredictions(routes, { ...baseOpts, etaFactors: { central: 1.8 } }).fastestId
  ).toBe("northern");
});

test("GPS average uses a RELATIVE tilt (factor ÷ route-mean), not the absolute factor", () => {
  // Same miles both routes; factors 1.1 & 1.3 → mean 1.2 (neither hits the clamp).
  const { predictions } = computePredictions([rm("central", 750), rm("northern", 750)], {
    ...baseOpts,
    gpsActive: true,
    etaFactors: { central: 1.1, northern: 1.3 },
  });
  // Below-average route is pulled IN (faster than free-flow); above-average pushed OUT.
  expect(predictions.central.driveSec!).toBeLessThan(predictions.central.freeFlowDriveSec!);
  expect(predictions.northern.driveSec!).toBeGreaterThan(
    predictions.northern.freeFlowDriveSec!
  );
  expect(predictions.central.driveSec!).toBeLessThan(predictions.northern.driveSec!);
});

test("departEpoch anchors etaMs to the departure, not now", () => {
  const departEpoch = 1_700_000_000_000;
  const { predictions } = computePredictions([rm("central", 750)], {
    ...baseOpts, // now: 0, rangeMi: null → 0 stops
    etaFactors: {},
    departEpoch,
  });
  // 750 mi / 75 mph = 36000 s = 36_000_000 ms after the departure base.
  expect(predictions.central.etaMs).toBe(departEpoch + 36_000_000);
});

test("omitting departEpoch falls back to `now` (leave-now behavior)", () => {
  const { predictions } = computePredictions([rm("central", 750)], {
    ...baseOpts, // now: 0
    etaFactors: {},
  });
  expect(predictions.central.etaMs).toBe(0 + 36_000_000);
});

test("ETA copy is departure-anchored when a departAt is passed", async () => {
  await render(
    <CannonballPlannerPanel
      visible
      onClose={() => {}}
      savedRoutes={[builtRoute("central")]}
      gpsAvgMph={null}
      etaFactors={{}}
      departAt={new Date("2026-07-02T15:30:00")}
      onOpenRoutes={() => {}}
    />
  );
  await enterPace("75");
  expect(screen.getByText(/Leave .* → arrive ~/)).toBeTruthy();
  expect(screen.queryByText(/if you leave now/)).toBeNull();
});

test("ETA copy reads 'if you leave now' when no departure is set", async () => {
  await render(
    <CannonballPlannerPanel
      visible
      onClose={() => {}}
      savedRoutes={[builtRoute("central")]}
      gpsAvgMph={null}
      etaFactors={{}}
      onOpenRoutes={() => {}}
    />
  );
  await enterPace("75");
  expect(screen.getByText(/if you leave now/)).toBeTruthy();
});

test("delta line renders when a route carries a conditions factor", async () => {
  await render(
    <CannonballPlannerPanel
      visible
      onClose={() => {}}
      savedRoutes={[builtRoute("central")]}
      gpsAvgMph={null}
      etaFactors={{ central: 1.5 }}
      onOpenRoutes={() => {}}
    />
  );
  await enterPace("75");
  expect(screen.getByText(/for traffic & weather/)).toBeTruthy();
});

test("no delta line when there are no factors (looks like before)", async () => {
  await render(
    <CannonballPlannerPanel
      visible
      onClose={() => {}}
      savedRoutes={[builtRoute("central")]}
      gpsAvgMph={null}
      etaFactors={{}}
      onOpenRoutes={() => {}}
    />
  );
  await enterPace("75");
  // There is an estimate to compare with: the route has a predicted arrival.
  expect(screen.getByText(/if you leave now/)).toBeTruthy();
  expect(screen.queryByText(/for traffic & weather/)).toBeNull();
  expect(screen.queryByText(/lighter conditions/)).toBeNull();
});

// ── Fuel model: reserve + the figures that move continuously ──

test("planning range holds back the reserve instead of running the tank dry", () => {
  // 16 gal × 28 mpg = 448 mi of fuel, but only 403.2 mi is plannable at a 10% reserve.
  expect(planningRangeMi(tankMpg(16, 28))).toBeCloseTo(403.2);
  expect(planningRangeMi({ tankGal: 16, mpg: 28, reserveFrac: 0 })).toBeCloseTo(448);
});

test("the reserve can add a stop the dry-tank model missed", () => {
  // 2800 mi on a 560 mi full range: the old model planned exactly 5 dry tanks → 4 stops.
  const dry = computePredictions([rm("central", 2800)], {
    ...baseOpts,
    etaFactors: {},
    fuel: { tankGal: 16, mpg: 35, reserveFrac: 0 },
  });
  expect(dry.predictions.central.stops).toBe(4);
  // Holding 10% back, five tanks no longer reach — a sixth (so a 5th stop) is needed.
  const withReserve = computePredictions([rm("central", 2800)], {
    ...baseOpts,
    etaFactors: {},
    fuel: tankMpg(16, 35),
  });
  expect(withReserve.predictions.central.stops).toBe(5);
});

test("stop time is reported separately and is what the total adds", () => {
  const { predictions } = computePredictions([rm("central", 2800)], {
    ...baseOpts,
    etaFactors: {},
    fuel: tankMpg(16, 28),
  });
  const p = predictions.central;
  expect(p.stops).toBe(6); // 2800 / 403.2 → 7 tanks
  expect(p.stopSec).toBe(6 * 10 * 60);
  expect(p.totalSec).toBeCloseTo(p.driveSec! + p.stopSec!);
});

test("gallons used tracks mpg continuously, where the stop count does not", () => {
  const at = (mpg: number) =>
    computePredictions([rm("central", 2800)], {
      ...baseOpts,
      etaFactors: {},
      fuel: tankMpg(16, mpg),
    }).predictions.central;
  const a = at(28);
  const b = at(29);
  // The old complaint: a 1-mpg change left every visible number alone.
  expect(b.stops).toBe(a.stops);
  expect(b.gallonsUsed!).toBeLessThan(a.gallonsUsed!);
  expect(a.gallonsUsed!).toBeCloseTo(2800 / 28);
  expect(b.gallonsUsed!).toBeCloseTo(2800 / 29);
});

test("the quoted 'one fewer stop' threshold actually drops a stop", () => {
  const route = [rm("central", 2800)];
  const base = computePredictions(route, {
    ...baseOpts,
    etaFactors: {},
    fuel: tankMpg(16, 28),
  }).predictions.central;
  expect(base.stops).toBe(6);

  // Re-run at exactly the advertised mpg (tank unchanged) → one fewer stop.
  const atMpg = computePredictions(route, {
    ...baseOpts,
    etaFactors: {},
    fuel: tankMpg(16, base.nextDropMpg!),
  }).predictions.central;
  expect(atMpg.stops).toBe(base.stops! - 1);

  // And at the advertised tank size (mpg unchanged) → likewise.
  const atTank = computePredictions(route, {
    ...baseOpts,
    etaFactors: {},
    fuel: tankMpg(base.nextDropTankGal!, 28),
  }).predictions.central;
  expect(atTank.stops).toBe(base.stops! - 1);
});

test("no threshold is offered once the route needs no stops", () => {
  const { predictions } = computePredictions([rm("central", 300)], {
    ...baseOpts,
    etaFactors: {},
    fuel: tankMpg(16, 28), // 403 mi plannable → one tank covers it
  });
  expect(predictions.central.stops).toBe(0);
  expect(predictions.central.stopSec).toBe(0);
  expect(predictions.central.nextDropMpg).toBeNull();
  expect(predictions.central.nextDropTankGal).toBeNull();
});

test("no fuel entered → stops unknown, and no fuel line to render", () => {
  const { predictions } = computePredictions([rm("central", 2800)], {
    ...baseOpts, // fuel: null
    etaFactors: {},
  });
  expect(predictions.central.stops).toBeNull();
  expect(predictions.central.gallonsUsed).toBeNull();
  // Total falls back to driving time alone.
  expect(predictions.central.totalSec).toBeCloseTo(predictions.central.driveSec!);
});

test("the panel renders the per-route fuel line once tank and mpg are set", async () => {
  await render(
    <CannonballPlannerPanel
      visible
      onClose={() => {}}
      savedRoutes={[builtRoute("central")]}
      gpsAvgMph={null}
      etaFactors={{}}
      onOpenRoutes={() => {}}
    />
  );
  // Default inputs leave tank/mpg blank → the prompt, not a range.
  expect(screen.getByText(/Enter tank size and MPG/)).toBeTruthy();

  await act(async () => {
    fireEvent.changeText(screen.getByLabelText("Fuel tank size in gallons"), "16");
  });
  await act(async () => {
    fireEvent.changeText(
      screen.getByLabelText("Vehicle fuel economy in miles per gallon"),
      "28"
    );
  });

  // Reserve is spelled out, and the per-route line carries gallons + stop time.
  expect(screen.getByText(/holding back a 10% reserve/)).toBeTruthy();
  expect(screen.getByText(/gal · .* in stops/)).toBeTruthy();
  expect(screen.getByText(/drop a stop at .* mpg or .* gal/)).toBeTruthy();
});

// ── No default pace: the planner asks for one ──

// Reference figures as the server sends them (server/src/cannonballPriors.ts).
const PRIORS: CannonballPriors = {
  routeMiles: 2816,
  drivingMph: 105,
  overallMphMedian: 87.5,
  overallMphRange: [79.8, 112.06],
  elapsedHoursMedian: 33.53,
  elapsedHoursRange: [25.65, 39.62],
  recordHours: 25.65,
  fuelStopsMedian: 5,
  fuelStopsRange: [3, 6],
  sampleSize: 12,
  source: "records",
};
const ASK = /Enter the average speed you expect to hold, door to door\. The planner does not assume one\./;
// The records show as elapsed times and fuel stops only, under "Predicted finish".
const RECORDS =
  "📊 Records (modern, same route, n=12): median 1d 9h 32m · range 1d 1h 39m–1d 15h 37m · ~5 fuel stops";

function planner(priors: CannonballPriors | null) {
  return render(
    <CannonballPlannerPanel
      visible
      onClose={() => {}}
      savedRoutes={[builtRoute("central")]}
      gpsAvgMph={null}
      etaFactors={{}}
      cannonballPriors={priors}
      onOpenRoutes={() => {}}
    />
  );
}

test("with no pace entered it assumes none: it asks, offers no speed, and predicts nothing", async () => {
  await planner(PRIORS);
  expect(screen.getByLabelText("Average speed in mph").props.value).toBe("");
  expect(screen.getByText(ASK)).toBeTruthy();
  // No speed is offered in place of the user's own, not even one from the records.
  expect(screen.queryAllByText(/\d\s*mph/)).toHaveLength(0);
  expect(screen.getByText(RECORDS)).toBeTruthy();
  // No drive time, no total and no arrival: nothing was assumed in place of a pace.
  expect(screen.getByText("Enter an average speed to estimate")).toBeTruthy();
  expect(screen.queryByText(/Arrive ~/)).toBeNull();
  expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(2);
});

test("once a pace is entered, the estimate takes the place of the question", async () => {
  await planner(PRIORS);
  await enterPace("70");
  expect(screen.getByText(/Arrive ~ .* if you leave now/)).toBeTruthy();
  expect(screen.getByText("Your door-to-door average, including ordinary slowdowns.")).toBeTruthy();
  expect(screen.queryByText(ASK)).toBeNull();
  // Clearing the field brings the question back.
  await enterPace("");
  expect(screen.getByText(ASK)).toBeTruthy();
  expect(screen.getByText("Enter an average speed to estimate")).toBeTruthy();
});

test("without the records (an older server, or no answer yet) it still asks", async () => {
  await planner(null);
  expect(screen.getByText(ASK)).toBeTruthy();
  expect(screen.queryByText(/Records/)).toBeNull();
  expect(screen.getByText("Enter an average speed to estimate")).toBeTruthy();
});

test("GPS average switched on before there is one: it asks for a speed meanwhile", async () => {
  await planner(PRIORS);
  await act(async () => {
    fireEvent(screen.getByLabelText("Use GPS average speed"), "valueChange", true);
  });
  expect(screen.getByText(/No GPS average yet.*Until then, enter a speed below\./)).toBeTruthy();
  await enterPace("60");
  expect(screen.getByText(/No GPS average yet.*Using your entered speed for now\./)).toBeTruthy();
});
