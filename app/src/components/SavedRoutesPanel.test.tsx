/**
 * The routes panel: the weighting profile that puts the police axis first is called
 * "Police-weighted", and the police score is described by what feeds it. Drivers' Waze
 * reports are mentioned only while the server says Waze is on (serverFeatures.ts).
 */
import { render, screen, fireEvent } from "@testing-library/react-native";

jest.mock("@react-native-async-storage/async-storage", () =>
  require("@react-native-async-storage/async-storage/jest/async-storage-mock")
);
jest.mock("@react-native-community/datetimepicker", () => "DateTimePicker");
const mockRecommendation = jest.fn();
jest.mock("../api", () => ({
  putRoute: jest.fn(),
  deleteRoute: jest.fn(),
  fetchRouteRecommendation: (...args: unknown[]) => mockRecommendation(...args),
  fetchRouteTrend: () => Promise.resolve({ snaps: [], trend: "flat" }),
}));

import SavedRoutesPanel from "./SavedRoutesPanel";
import type { AxisScore, RouteRecommendation, SavedRoute } from "../types";

const AXIS: AxisScore = { scoreIndex: 40, expected: 1, confidence: 50, confidenceLabel: "Med" };
const ROUTE: SavedRoute = {
  id: "central",
  name: "Central",
  waypoints: [],
  polyline: [
    { lat: 40.7, lon: -74 },
    { lat: 34, lon: -118 },
  ],
  distanceMeters: 4_000_000,
  builtAt: 0,
  events: [],
};
const RECOMMENDATION: RouteRecommendation = {
  recommended: "central",
  routes: [
    {
      id: "central",
      name: "Central",
      distanceMeters: 4_000_000,
      score: 1,
      scoreIndex: 40,
      expectedEncounters: 1,
      confidence: 50,
      confidenceLabel: "Med",
      coverage: 0.5,
      samples: { air: 10, ground: 0 },
      hits: { air: 1, ground: 0 },
      rate: { air: 0.1, ground: 0 },
      segCount: 10,
      sampledSegCount: 5,
      axes: { police: AXIS, accident: AXIS, construction: AXIS },
      overall: { scoreIndex: 40, expectedEncounters: 1, confidence: 50, confidenceLabel: "Med" },
    },
  ],
};

function panel(wazeOn: boolean) {
  return render(
    <SavedRoutesPanel
      visible
      onClose={jest.fn()}
      routes={[ROUTE]}
      onChanged={jest.fn()}
      visibleRouteIds={[]}
      onToggleVisible={jest.fn()}
      departAt={null}
      onChangeDepartAt={jest.fn()}
      wazeOn={wazeOn}
    />
  );
}

/** Opens the "what do these numbers mean" dialog from the route's Overall row. */
async function openExplainer() {
  await fireEvent.press(await screen.findByText(/^Overall 40\/100$/));
}

beforeEach(() => {
  mockRecommendation.mockReset();
  mockRecommendation.mockResolvedValue(RECOMMENDATION);
});

test("the profile that weighs police most is offered as Police-weighted", async () => {
  await panel(false);
  expect(screen.getByText("Police-weighted")).toBeTruthy();
  expect(screen.queryByText(/Radar/)).toBeNull();
  await openExplainer();
  expect(screen.getByText(/\(Fastest \/\s+Balanced \/ Police-weighted\)/)).toBeTruthy();
});

test("Waze off: the police score is described without Waze, and not as aircraft only", async () => {
  await panel(false);
  await openExplainer();
  // Reports recorded while Waze was on still count in the score after it is switched off.
  expect(
    screen.getByText(/Police aircraft seen along the route, plus any police reports recorded earlier\./)
  ).toBeTruthy();
  expect(screen.queryByText(/Waze/)).toBeNull();
});

test("Waze on: the description adds the drivers' Waze reports", async () => {
  await panel(true);
  await openExplainer();
  expect(screen.getByText(/Police aircraft seen along the route, plus past Waze police reports\./)).toBeTruthy();
});
