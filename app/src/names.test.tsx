/**
 * Names the phone has already stored things under. A build that replaces an installed one
 * finds its trip, its device id and its running background tasks only under these names.
 */
jest.mock("@react-native-async-storage/async-storage", () =>
  require("@react-native-async-storage/async-storage/jest/async-storage-mock")
);
jest.mock("expo-file-system", () => require("./testing/fakeFileSystem").fakeModule());
const mockDefineTask = jest.fn();
jest.mock("expo-task-manager", () => ({ defineTask: (...a: unknown[]) => mockDefineTask(...a) }));
jest.mock("expo-location", () => ({}));
jest.mock("expo-notifications", () => ({}));

import AsyncStorage from "@react-native-async-storage/async-storage";
import { saveJSON } from "./storage";
import { FG_KEY, TRIP_KEY } from "./cannonballStore";

test("storage keys keep their prefix and names", async () => {
  await saveJSON("onboarded", true);
  expect(await AsyncStorage.getItem("flightradius:onboarded")).toBe("true");
  expect(TRIP_KEY).toBe("cannonball:trip");
  expect(FG_KEY).toBe("cannonball:fg");
});

test("background tasks keep their names", () => {
  const alerts = require("./backgroundAircraftTask");
  const trip = require("./cannonballBackgroundTask");
  expect(alerts.BG_LOCATION_TASK).toBe("flightradius-bg-aircraft");
  expect(trip.BG_CANNONBALL_TASK).toBe("flightradius-bg-cannonball");
  expect(mockDefineTask.mock.calls.map((c) => c[0]).sort()).toEqual([
    "flightradius-bg-aircraft",
    "flightradius-bg-cannonball",
  ]);
});
