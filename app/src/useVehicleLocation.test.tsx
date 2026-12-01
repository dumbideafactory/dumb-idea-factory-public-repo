/**
 * The first location request waits until the welcome screen has been read
 * (useVehicleLocation(false) asks the phone for nothing).
 */
const mockRequest = jest.fn(async () => ({ status: "granted" }));
const mockWatch = jest.fn(async (..._a: unknown[]) => ({ remove: jest.fn() }));
jest.mock("expo-location", () => ({
  requestForegroundPermissionsAsync: () => mockRequest(),
  watchPositionAsync: (...a: unknown[]) => mockWatch(...a),
  Accuracy: { Balanced: 3 },
}));

import { renderHook, act } from "@testing-library/react-native";
import { useVehicleLocation } from "./useVehicleLocation";

test("asks for location only once it is enabled", async () => {
  const hook = await renderHook(({ on }: { on: boolean }) => useVehicleLocation(on), {
    initialProps: { on: false },
  });
  await act(async () => {});
  expect(mockRequest).not.toHaveBeenCalled();
  expect(hook.result.current.status).toBe("idle");

  await hook.rerender({ on: true });
  await act(async () => {});
  expect(mockRequest).toHaveBeenCalledTimes(1);
  expect(mockWatch).toHaveBeenCalledTimes(1);
  await hook.unmount();
});
