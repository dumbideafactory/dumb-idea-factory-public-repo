/**
 * What a build was made with shows on screen:
 *  - no server address: the trip panel offers no sharing and says why;
 *  - no contacts lookup (the default): Driver Info has no contacts button and adds a
 *    driver as typed, without asking contacts.ts for anything.
 */
import type { ComponentProps } from "react";
import { render, screen, fireEvent, act } from "@testing-library/react-native";
import { Alert } from "react-native";

// The panel's import graph reaches AsyncStorage and expo-file-system, whose native halves
// are not there under jest (see CannonballPanel.test.tsx).
jest.mock("@react-native-async-storage/async-storage", () =>
  require("@react-native-async-storage/async-storage/jest/async-storage-mock")
);
jest.mock("expo-file-system", () => require("../testing/fakeFileSystem").fakeModule());
const mockResolve = jest.fn();
const mockPick = jest.fn();
jest.mock("../contacts", () => ({
  resolveContactByPhone: (...a: unknown[]) => mockResolve(...a),
  pickContact: (...a: unknown[]) => mockPick(...a),
}));

import CannonballPanel from "./CannonballPanel";
import DriversPanel from "./DriversPanel";
import type { UplinkStatus } from "../cannonballUplink";
import type { CannonballStats } from "../useCannonballTracker";

const LIVE: UplinkStatus = {
  enabled: false,
  code: "ABC123",
  pub: null,
  lastOkAt: null,
  lastAttemptAt: null,
  lastError: null,
  queued: 0,
  sending: false,
  startPending: false,
  startAckAt: null,
  hidePending: false,
  hideFailed: false,
};
const STATS: CannonballStats = {
  active: false,
  startedAt: null,
  miles: 0,
  maxMph: 0,
  avgMph: null,
  paceMph: null,
  elapsedSec: 0,
  routes: [],
  drivers: [],
  currentDriverId: null,
  live: LIVE,
};

type PanelProps = ComponentProps<typeof CannonballPanel>;
function panel(over: Partial<PanelProps> = {}): PanelProps {
  return {
    visible: true,
    onClose: jest.fn(),
    stats: STATS,
    onStart: jest.fn(async () => ({ ok: true })),
    onStop: jest.fn(),
    onReset: jest.fn(),
    onOpenRoutes: jest.fn(),
    onOpenDrivers: jest.fn(),
    onOpenPlanner: jest.fn(),
    live: LIVE,
    onToggleLive: jest.fn(),
    onSetCurrentDriver: jest.fn(),
    onAddDriver: jest.fn(() => "new"),
    ...over,
  };
}

afterEach(() => {
  jest.restoreAllMocks();
  mockResolve.mockReset();
  mockPick.mockReset();
});

describe("a build with no server", () => {
  test("Share live cannot be switched on, and the panel says why", async () => {
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    const props = panel({ serverConfigured: false });
    await render(<CannonballPanel {...props} />);
    expect(screen.getByText("Not available: this build has no server")).toBeTruthy();
    await fireEvent(screen.getByLabelText("Share live"), "valueChange", true);
    expect(props.onToggleLive).not.toHaveBeenCalled();
    expect(alert.mock.calls[0][0]).toBe("No server in this build");
  });

  // The label is today's (CannonballPanel.tsx). If its wording changes, rename it here.
  test("Start offers one way to start, with no sharing on offer", async () => {
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    const props = panel({ serverConfigured: false });
    await render(<CannonballPanel {...props} />);
    await fireEvent.press(screen.getByLabelText("Start Cannonball trip"));
    const buttons = alert.mock.calls[0][2] as { text: string; onPress?: () => void }[];
    expect(buttons.map((b) => b.text)).toEqual(["Cancel", "Start now"]);
    await act(async () => {
      buttons[1].onPress?.();
    });
    expect(props.onStart).toHaveBeenCalledTimes(1);
    expect(props.onToggleLive).not.toHaveBeenCalled();
  });

  test("with a server nothing changes: the switch asks the tracker", async () => {
    const props = panel();
    await render(<CannonballPanel {...props} />);
    expect(screen.getByText("Off")).toBeTruthy();
    await fireEvent(screen.getByLabelText("Share live"), "valueChange", true);
    expect(props.onToggleLive).toHaveBeenCalledWith(true);
  });
});

describe("Driver Info and the contacts lookup", () => {
  type DriversProps = ComponentProps<typeof DriversPanel>;
  function drivers(over: Partial<DriversProps> = {}): DriversProps {
    return {
      visible: true,
      onClose: jest.fn(),
      drivers: [],
      runActive: false,
      onAddDriver: jest.fn(() => "new"),
      onRemoveDriver: jest.fn(),
      onSetCurrentDriver: jest.fn(),
      ...over,
    };
  }

  test("off (the default): no contacts button, and a typed number is added as typed", async () => {
    const props = drivers();
    await render(<DriversPanel {...props} />);
    expect(screen.queryByLabelText("Pick a driver from contacts")).toBeNull();
    await fireEvent.changeText(screen.getByPlaceholderText("First name"), "555 010 0199");
    await fireEvent.press(screen.getByLabelText("Add driver"));
    expect(props.onAddDriver).toHaveBeenCalledWith("555 010 0199", null, false);
    expect(mockResolve).not.toHaveBeenCalled();
    expect(mockPick).not.toHaveBeenCalled();
  });

  test("on: the button is there and a number is looked up", async () => {
    mockResolve.mockResolvedValue({ name: "Alex Example", phone: "555 010 0199", fromContact: true, denied: false });
    const props = drivers({ contactsLookup: true });
    await render(<DriversPanel {...props} />);
    expect(screen.getByLabelText("Pick a driver from contacts")).toBeTruthy();
    await fireEvent.changeText(screen.getByPlaceholderText("Phone number or name"), "555 010 0199");
    await fireEvent.press(screen.getByLabelText("Add driver"));
    expect(mockResolve).toHaveBeenCalledWith("555 010 0199");
    expect(props.onAddDriver).toHaveBeenCalledWith("Alex Example", "555 010 0199", true);
  });
});
