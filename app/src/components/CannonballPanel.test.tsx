/**
 * Regression guard: a Driver-tab route that is eliminated (or not yet built)
 * must "gray out" — muted color — rather than render with a strikethrough.
 * Strikethrough wrongly implied the route was deleted; these routes are just
 * inactive. This is a real, deterministic style assertion (the test renderer can
 * read the resolved style), unlike the layout-only wrap guards.
 */
import type { ComponentProps } from "react";
import { render, screen, fireEvent, act } from "@testing-library/react-native";
import { Alert, Platform, Share, StyleSheet } from "react-native";

// The panel uses the live map's name rule (cannonballUplink.ts), and that module's import
// graph reaches AsyncStorage, whose native module isn't present under jest. Use the
// library's official jest mock so the graph loads (nothing here touches storage).
jest.mock("@react-native-async-storage/async-storage", () =>
  require("@react-native-async-storage/async-storage/jest/async-storage-mock")
);
// Driver Info (tested at the bottom of this file) can add drivers from Contacts. None of
// these tests does, and the native contacts module isn't needed to render the screen.
jest.mock("../contacts", () => ({
  resolveContactByPhone: jest.fn(),
  pickContact: jest.fn(),
}));
// "Share log" puts the activity log together through expo-file-system: in memory here.
jest.mock("expo-file-system", () => require("../testing/fakeFileSystem").fakeModule());

import CannonballPanel, {
  RouteRow,
  confirmDriverSwitch,
  liveStatusText,
  startConfirmText,
  startNoteText,
} from "./CannonballPanel";
import DriversPanel from "./DriversPanel";
import { fmtArrivalTime } from "../format";
import { color, hit, maxFontScale } from "../theme";
import type {
  CannonballDriver,
  CannonballRouteEta,
  CannonballStats,
} from "../useCannonballTracker";
import type { UplinkStatus } from "../cannonballUplink";
import { SHARE_DIR_URI, disk, resetDisk, seedLogFile } from "../testing/fakeFileSystem";

function makeRoute(over: Partial<CannonballRouteEta> = {}): CannonballRouteEta {
  return {
    id: "central",
    name: "North",
    color: "#ff0000",
    remainingMiles: 100,
    etaEpochMs: 1_700_000_000_000,
    eliminated: false,
    built: true,
    ...over,
  };
}

function nameStyle(node: { props: Record<string, unknown> }) {
  return StyleSheet.flatten(node.props.style as never) as {
    color?: string;
    textDecorationLine?: string;
  };
}

test("eliminated route grays out (muted color, no strikethrough)", async () => {
  await render(<RouteRow route={makeRoute({ eliminated: true })} onOpenRoutes={() => {}} />);
  const style = nameStyle(screen.getByText("North"));
  expect(style.textDecorationLine).not.toBe("line-through");
  expect(style.color).toBe(color.text.muted);
});

test("not-yet-built route also grays out without strikethrough", async () => {
  await render(<RouteRow route={makeRoute({ built: false })} onOpenRoutes={() => {}} />);
  const style = nameStyle(screen.getByText("North"));
  expect(style.textDecorationLine).not.toBe("line-through");
  expect(style.color).toBe(color.text.muted);
});

test("active route keeps primary color and no strikethrough", async () => {
  await render(
    <RouteRow
      route={makeRoute({ eliminated: false, built: true })}
      onOpenRoutes={() => {}}
    />
  );
  const style = nameStyle(screen.getByText("North"));
  expect(style.color).toBe(color.text.primary);
  expect(style.textDecorationLine).toBeUndefined();
});

// ── Conditions tag (live ETA already tilted; the tag explains the comparison) ──

test("conditions tag reads 'heavier' when this route's tilt is above the others", async () => {
  await render(<RouteRow route={makeRoute({ conditionsTilt: 1.15 })} onOpenRoutes={() => {}} />);
  expect(screen.getByText(/heavier/)).toBeTruthy();
});

test("conditions tag reads 'lighter' when below the others", async () => {
  await render(<RouteRow route={makeRoute({ conditionsTilt: 0.85 })} onOpenRoutes={() => {}} />);
  expect(screen.getByText(/lighter/)).toBeTruthy();
});

test("no conditions tag when tilt is ~1 / absent (today's behavior)", async () => {
  await render(<RouteRow route={makeRoute({})} onOpenRoutes={() => {}} />);
  expect(screen.queryByText(/heavier|lighter/)).toBeNull();
  expect(screen.getByText(/100 mi to go/)).toBeTruthy();
});

// ── "Share live" (public live map) + the Stop / Reset confirmation ──

function makeLive(over: Partial<UplinkStatus> = {}): UplinkStatus {
  return {
    enabled: false,
    code: "068BB1",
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
    ...over,
  };
}

function makeDriver(over: Partial<CannonballDriver> = {}): CannonballDriver {
  return {
    id: "d1",
    name: "Joe",
    phone: null,
    fromContact: false,
    isCurrent: false,
    overall: { miles: 0, maxMph: 0, elapsedSec: 0, avgMph: null },
    last: null,
    ...over,
  };
}

/** Joe at the wheel, Tom and Sam in the car. */
const CREW: CannonballDriver[] = [
  makeDriver({ id: "d1", name: "Joe", isCurrent: true }),
  makeDriver({ id: "d2", name: "Tom" }),
  makeDriver({ id: "d3", name: "Sam" }),
];

function makeStats(over: Partial<CannonballStats> = {}): CannonballStats {
  return {
    active: false,
    startedAt: null,
    miles: 0,
    maxMph: 0,
    avgMph: null,
    paceMph: null,
    elapsedSec: 0,
    routes: [makeRoute()],
    drivers: [],
    currentDriverId: null,
    live: makeLive(),
    ...over,
  };
}

type PanelProps = ComponentProps<typeof CannonballPanel>;

function panelProps(over: Partial<PanelProps> = {}): PanelProps {
  return {
    visible: true,
    onClose: jest.fn(),
    stats: makeStats(),
    onStart: jest.fn(async () => ({ ok: true })),
    onStop: jest.fn(),
    onReset: jest.fn(),
    onOpenRoutes: jest.fn(),
    onOpenDrivers: jest.fn(),
    onOpenPlanner: jest.fn(),
    live: makeLive(),
    onToggleLive: jest.fn(),
    onSetCurrentDriver: jest.fn(),
    onAddDriver: jest.fn(() => "new-driver"),
    ...over,
  };
}

async function renderPanel(over: Partial<PanelProps> = {}): Promise<PanelProps> {
  const props = panelProps(over);
  await render(<CannonballPanel {...props} />);
  return props;
}

type AlertButtonSpec = {
  text: string;
  style?: string;
  isPreferred?: boolean;
  onPress?: (value?: string) => void;
};

/** The buttons of the most recent Alert.alert (or Alert.prompt) call. */
function alertButtons(spy: jest.SpyInstance) {
  const [title, message, buttons] = spy.mock.calls[spy.mock.calls.length - 1] as [
    string,
    string | undefined,
    AlertButtonSpec[],
  ];
  return { title, message, buttons };
}

/** Press one button of the most recent alert, letting what it starts settle. */
async function pressAlertButton(spy: jest.SpyInstance, text: string, value?: string) {
  const button = alertButtons(spy).buttons.find((b) => b.text === text);
  expect(button).toBeDefined();
  await act(async () => {
    button?.onPress?.(value);
  });
}

afterEach(() => {
  jest.restoreAllMocks();
});

test("Share live: the switch, one status line and the device code render", async () => {
  await renderPanel({ live: makeLive({ enabled: true, pub: "armed" }) });
  expect(screen.getByText("Share live")).toBeTruthy();
  expect(screen.getByLabelText("Share live").props.value).toBe(true);
  expect(screen.getByText("Armed — goes live at the garage")).toBeTruthy();
  expect(screen.getByText("Device code 068BB1")).toBeTruthy();
});

test("Share live is off by default and says so", async () => {
  await renderPanel();
  expect(screen.getByLabelText("Share live").props.value).toBe(false);
  expect(screen.getByText("Off")).toBeTruthy();
});

test("flipping the switch reports the new value", async () => {
  const props = await renderPanel();
  await fireEvent(screen.getByLabelText("Share live"), "valueChange", true);
  expect(props.onToggleLive).toHaveBeenCalledTimes(1);
  expect(props.onToggleLive).toHaveBeenCalledWith(true);
});

test("the device code shows a dash until the uplink has loaded its settings", async () => {
  await renderPanel({ live: makeLive({ code: "" }) });
  expect(screen.getByText("Device code —")).toBeTruthy();
});

// Contract tests only (the renderer does no layout): wrapped labels have shipped green
// before, so the REAL guard is looking at the panel on a phone.
test("the live lines are single-line and shrink to fit", async () => {
  await renderPanel({
    live: makeLive({ enabled: true, pub: "unapproved" }),
  });
  for (const text of [
    "Share live",
    "Waiting for approval — code 068BB1",
    "Device code 068BB1",
  ]) {
    const node = screen.getByText(text);
    expect(node.props.numberOfLines).toBe(1);
    expect(node.props.adjustsFontSizeToFit).toBe(true);
    expect(node.props.minimumFontScale).toBeGreaterThan(0);
    expect(node.props.minimumFontScale).toBeLessThan(1);
  }
});

// The app-wide text-size ceiling (Text.defaultProps in App.tsx) does not reach a function
// component, so without a ceiling of their own these lines grow up to 3.5x at the larger
// accessibility sizes and are cut off: shrink-to-fit only goes down to 0.75.
test("the live lines carry the text-size ceiling themselves", async () => {
  await renderPanel({
    stats: makeStats({ active: true, startedAt: 1_000_000_000_000 }),
    live: makeLive({ enabled: true, pub: "live", startAckAt: 1_000_000_004_000 }),
  });
  for (const text of [
    "Share live",
    "Live on site",
    /^Start .* — registered by server$/,
    "Device code 068BB1",
  ]) {
    expect(screen.getByText(text).props.maxFontSizeMultiplier).toBe(maxFontScale.default);
  }
});

test("liveStatusText covers every state the server can report", () => {
  const now = 1_000_000;
  const on = (over: Partial<UplinkStatus>) => makeLive({ enabled: true, ...over });
  expect(liveStatusText(makeLive(), now)).toBe("Off");
  // Off, with nothing owed: whatever the server said before the switch went off is history.
  expect(liveStatusText(makeLive({ pub: "live" }), now)).toBe("Off");
  expect(liveStatusText(on({}), now)).toBe("Connecting…");
  expect(liveStatusText(on({ pub: "unapproved" }), now)).toBe(
    "Waiting for approval — code 068BB1"
  );
  expect(liveStatusText(on({ pub: "armed" }), now)).toBe("Armed — goes live at the garage");
  expect(liveStatusText(on({ pub: "live", lastOkAt: now - 4_200 }), now)).toBe(
    "Live on site — sent 4 s ago"
  );
  expect(liveStatusText(on({ pub: "live", lastOkAt: now + 900 }), now)).toBe(
    "Live on site — sent 0 s ago" // a clock that stepped back never shows a negative age
  );
  expect(liveStatusText(on({ pub: "live" }), now)).toBe("Live on site");
  expect(liveStatusText(on({ pub: "hidden" }), now)).toBe("Hidden");
  expect(liveStatusText(on({ pub: "finished" }), now)).toBe("Finished");
  expect(liveStatusText(on({ pub: "off" }), now)).toBe("Live map off on server");
  // A failing upload outranks what the server last said.
  expect(liveStatusText(on({ pub: "live", lastError: "no connection", queued: 37 }), now)).toBe(
    "Not sending — 37 queued, retrying"
  );
});

// "Off" has to mean the server knows. Until the hide message has been accepted, the live
// map still shows the car where it last was.
test("liveStatusText: switched off, but the hide has not reached the server", () => {
  const now = 1_000_000;
  const retrying = "Off — hide not sent yet, retrying";
  // In the air (no answer yet), failed and waiting to be retried, or just restarted.
  expect(liveStatusText(makeLive({ hidePending: true }), now)).toBe(retrying);
  expect(liveStatusText(makeLive({ hidePending: true, lastError: "no connection" }), now)).toBe(
    retrying
  );
  // With the switch off, the only message that can have failed is the hide.
  expect(liveStatusText(makeLive({ pub: "live", lastError: "HTTP 503" }), now)).toBe(retrying);
  // Given up on (refused, or six hours of retries ran out): say so, and what to do.
  expect(liveStatusText(makeLive({ hideFailed: true, lastError: "HTTP 400" }), now)).toBe(
    "Off — hide not sent. Switch on, then off."
  );
  expect(liveStatusText(makeLive({ hideFailed: true }), now)).toBe(
    "Off — hide not sent. Switch on, then off."
  );
  // None of this applies once the switch is back on.
  expect(liveStatusText(makeLive({ enabled: true, pub: "armed" }), now)).toBe(
    "Armed — goes live at the garage"
  );
});

test("liveStatusText: 'Armed' reads differently once a run is under way", () => {
  const armed = makeLive({ enabled: true, pub: "armed" });
  expect(liveStatusText(armed, 0)).toBe("Armed — goes live at the garage");
  expect(liveStatusText(armed, 0, false)).toBe("Armed — goes live at the garage");
  // Start has been pressed, and the server has no public run for it yet.
  expect(liveStatusText(armed, 0, true)).toBe("Armed — not on the map yet");
  // The other states do not depend on it.
  expect(liveStatusText(makeLive({ enabled: true, pub: "live" }), 0, true)).toBe("Live on site");
  expect(liveStatusText(makeLive(), 0, true)).toBe("Off");
});

test("during a run the panel shows 'Armed' as not on the map yet", async () => {
  await renderPanel({
    stats: makeStats({ active: true, startedAt: 1 }),
    live: makeLive({ enabled: true, pub: "armed" }),
  });
  expect(screen.getByText("Armed — not on the map yet")).toBeTruthy();
  expect(screen.queryByText("Armed — goes live at the garage")).toBeNull();
});

test("a failing upload is shown in the danger color", async () => {
  await renderPanel({
    live: makeLive({ enabled: true, pub: "live", lastError: "HTTP 503", queued: 12 }),
  });
  expect(nameStyle(screen.getByText("Not sending — 12 queued, retrying")).color).toBe(
    color.text.danger
  );
});

test("a hide that is on its way is shown, without alarm", async () => {
  // Just switched off: the hide is in the air and nothing has failed.
  await renderPanel({ live: makeLive({ hidePending: true }) });
  expect(screen.queryByText("Off")).toBeNull(); // not a plain "Off" yet
  expect(nameStyle(screen.getByText("Off — hide not sent yet, retrying")).color).toBe(
    color.text.muted
  );
});

test("a hide that has failed and is being retried is shown in the danger color", async () => {
  await renderPanel({ live: makeLive({ hidePending: true, lastError: "no connection" }) });
  expect(nameStyle(screen.getByText("Off — hide not sent yet, retrying")).color).toBe(
    color.text.danger
  );
});

test("a hide that was given up on is shown in the danger color", async () => {
  await renderPanel({ live: makeLive({ hideFailed: true }) });
  const line = screen.getByText("Off — hide not sent. Switch on, then off.");
  expect(nameStyle(line).color).toBe(color.text.danger);
  expect(line.props.numberOfLines).toBe(1);
  expect(line.props.adjustsFontSizeToFit).toBe(true);
});

test("a car that is live on the site is shown in the success color", async () => {
  await renderPanel({ live: makeLive({ enabled: true, pub: "live" }) });
  expect(nameStyle(screen.getByText("Live on site")).color).toBe(color.text.success);
});

test("Stop asks for confirmation while a run is active", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel({ stats: makeStats({ active: true, startedAt: 1 }) });
  await fireEvent.press(screen.getByLabelText("Stop trip"));
  expect(props.onStop).not.toHaveBeenCalled();
  expect(alert).toHaveBeenCalledTimes(1);
  const { title, buttons } = alertButtons(alert);
  expect(title).toBe("Stop the run?");
  // Cancelling does nothing; only the destructive button stops the run.
  expect(buttons.map((b) => b.style)).toEqual(["cancel", "destructive"]);
  buttons[0].onPress?.();
  expect(props.onStop).not.toHaveBeenCalled();
  buttons[1].onPress?.();
  expect(props.onStop).toHaveBeenCalledTimes(1);
  expect(props.onReset).not.toHaveBeenCalled();
});

test("Reset asks for confirmation while a run is active", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel({ stats: makeStats({ active: true, startedAt: 1 }) });
  await fireEvent.press(screen.getByLabelText("Reset trip"));
  expect(props.onReset).not.toHaveBeenCalled();
  const { title, message, buttons } = alertButtons(alert);
  expect(title).toBe("Reset the run?");
  // Mid-run a Reset is not just zeroing the counters: it ends the run.
  expect(message).toBe(
    "This ends the run and clears miles and time. The live map stops until you press Start again."
  );
  buttons.find((b) => b.style === "cancel")?.onPress?.();
  expect(props.onReset).not.toHaveBeenCalled();
  buttons.find((b) => b.style === "destructive")?.onPress?.();
  expect(props.onReset).toHaveBeenCalledTimes(1);
  expect(props.onStop).not.toHaveBeenCalled();
});

// ── A double tap opens a question once ──
//
// iOS shows every alert in a window of its own, so two taps could stack two copies of the
// same question, and the second would still be there after the first had been answered.

test("a double tap on a button that asks first opens one question, not two", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const clock = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
  const props = await renderPanel({ stats: makeStats({ active: true, startedAt: 1 }) });
  await fireEvent.press(screen.getByLabelText("Stop trip"));
  clock.mockReturnValue(1_000_300); // the second tap, 0.3 s later
  await fireEvent.press(screen.getByLabelText("Stop trip"));
  expect(alert).toHaveBeenCalledTimes(1);
  // A stray tap on the neighbouring button in the same moment does not stack either.
  await fireEvent.press(screen.getByLabelText("Reset trip"));
  expect(alert).toHaveBeenCalledTimes(1);
  // The one question still works.
  await pressAlertButton(alert, "Stop");
  expect(props.onStop).toHaveBeenCalledTimes(1);
});

test("answering a question lets the next one open at once", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  jest.spyOn(Date, "now").mockReturnValue(1_000_000); // the clock does not move at all
  const props = await renderPanel({ stats: makeStats({ active: true, startedAt: 1 }) });
  await fireEvent.press(screen.getByLabelText("Stop trip"));
  await pressAlertButton(alert, "Cancel");
  await fireEvent.press(screen.getByLabelText("Reset trip"));
  expect(alert).toHaveBeenCalledTimes(2);
  expect(alertButtons(alert).title).toBe("Reset the run?");
  await pressAlertButton(alert, "Reset");
  expect(props.onReset).toHaveBeenCalledTimes(1);
});

test("an unanswered question never keeps a button dead: it can be asked again after a moment", async () => {
  // The guard is a time, not a flag, so an alert whose answer never came back (whatever
  // the reason) cannot leave Start or Stop unusable.
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const clock = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
  await renderPanel({ live: makeLive({ enabled: true, pub: "armed" }) });
  await fireEvent.press(screen.getByLabelText("Start Cannonball trip"));
  clock.mockReturnValue(1_000_799);
  await fireEvent.press(screen.getByLabelText("Start Cannonball trip"));
  expect(alert).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(1_000_800);
  await fireEvent.press(screen.getByLabelText("Start Cannonball trip"));
  expect(alert).toHaveBeenCalledTimes(2);
  // Nor does a phone clock that was set back.
  clock.mockReturnValue(900_000);
  await fireEvent.press(screen.getByLabelText("Start Cannonball trip"));
  expect(alert).toHaveBeenCalledTimes(3);
});

// ── Start asks first: the time, who drives first, and what the live map will do ──

test("Start asks first, showing the time, the first driver and the live-map state", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel({
    stats: makeStats({ drivers: CREW, currentDriverId: "d1" }),
    live: makeLive({ enabled: true, pub: "armed" }),
  });
  await fireEvent.press(screen.getByLabelText("Start Cannonball trip"));
  expect(props.onStart).not.toHaveBeenCalled(); // nothing starts on the first tap
  expect(alert).toHaveBeenCalledTimes(1);
  const { title, message, buttons } = alertButtons(alert);
  expect(title).toBe("Start the run now?");
  const lines = (message ?? "").split("\n");
  expect(lines).toHaveLength(4);
  expect(lines[0]).toMatch(/^Time now: \S/); // the clock when Start was pressed
  expect(lines[1]).toBe("First driver: Joe");
  expect(lines[2]).toBe("Live map: Armed — goes live at the garage");
  // "Time now" goes stale if the check is opened early: the run is stamped on the answer.
  expect(lines[3]).toBe("The clock starts when you confirm.");
  // Sharing is already on: just Cancel and Start, with Start the emphasised one.
  expect(buttons.map((b) => b.text)).toEqual(["Cancel", "Start now"]);
  expect(buttons[0].style).toBe("cancel");
  expect(buttons[1].isPreferred).toBe(true);

  await pressAlertButton(alert, "Cancel");
  expect(props.onStart).not.toHaveBeenCalled();
  await pressAlertButton(alert, "Start now");
  expect(props.onStart).toHaveBeenCalledTimes(1);
  expect(props.onToggleLive).not.toHaveBeenCalled();
});

test("Start with Share live off offers one tap to switch it on and start", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const order: string[] = [];
  const props = await renderPanel({
    stats: makeStats({ drivers: CREW, currentDriverId: "d1" }),
    onToggleLive: jest.fn((on: boolean) => void order.push(`share:${on}`)),
    onStart: jest.fn(async () => {
      order.push("start");
      return { ok: true };
    }),
  });
  await fireEvent.press(screen.getByLabelText("Start Cannonball trip"));
  const { message, buttons } = alertButtons(alert);
  expect((message ?? "").split("\n")[2]).toBe("Live map: off. This run will not be shown.");
  expect(buttons.map((b) => b.text)).toEqual([
    "Cancel",
    "Share live and start",
    "Start without sharing",
  ]);
  // Three buttons that would otherwise look alike: the one that puts the forgotten switch
  // right is the emphasised one (a driver is set, so nothing else is missing).
  expect(buttons.map((b) => b.isPreferred === true)).toEqual([false, true, false]);
  await pressAlertButton(alert, "Share live and start");
  // The switch goes on first, so the Start press is queued like any other.
  expect(order).toEqual(["share:true", "start"]);
  expect(props.onStart).toHaveBeenCalledTimes(1);
});

test("Start with Share live off and no driver set: nothing is emphasised over Cancel", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  await renderPanel({ stats: makeStats({ drivers: CREW.map((d) => ({ ...d, isCurrent: false })) }) });
  await fireEvent.press(screen.getByLabelText("Start Cannonball trip"));
  expect(alertButtons(alert).buttons.map((b) => [b.text, b.isPreferred === true])).toEqual([
    ["Cancel", false],
    ["Share live and start", false],
    ["Start without sharing", false],
  ]);
});

test("Start with Share live off can still start without sharing", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel();
  await fireEvent.press(screen.getByLabelText("Start Cannonball trip"));
  await pressAlertButton(alert, "Start without sharing");
  expect(props.onStart).toHaveBeenCalledTimes(1);
  expect(props.onToggleLive).not.toHaveBeenCalled();
});

test("Start with no driver set prompts to pick one", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const noneDriving = CREW.map((d) => ({ ...d, isCurrent: false }));
  const props = await renderPanel({
    stats: makeStats({ drivers: noneDriving }),
    live: makeLive({ enabled: true, pub: "armed" }),
  });
  await fireEvent.press(screen.getByLabelText("Start Cannonball trip"));
  const { message, buttons } = alertButtons(alert);
  expect((message ?? "").split("\n")[1]).toBe(
    "First driver: not set. Cancel and tap a name under “Driving now”."
  );
  // Starting anyway is still possible (a driver is optional), but it is not the
  // emphasised answer: that stays with Cancel.
  expect(buttons.map((b) => [b.text, b.isPreferred === true])).toEqual([
    ["Cancel", false],
    ["Start now", false],
  ]);
  await pressAlertButton(alert, "Start now");
  expect(props.onStart).toHaveBeenCalledTimes(1);
});

test("Start with nobody in the crew yet says to add a driver, not to tap a name", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  await renderPanel({ live: makeLive({ enabled: true, pub: "armed" }) }); // no drivers at all
  await fireEvent.press(screen.getByLabelText("Start Cannonball trip"));
  expect((alertButtons(alert).message ?? "").split("\n")[1]).toBe(
    "First driver: not set. Cancel and add one under “Driving now”."
  );
});

test("startConfirmText: time, first driver, live-map state and when the clock starts", () => {
  const now = 1_000_000_000_000;
  const liveOnSite = makeLive({ enabled: true, pub: "live", lastOkAt: now - 4_000 });
  expect(startConfirmText("Joe", liveOnSite, now)).toBe(
    [
      `Time now: ${fmtArrivalTime(now)}`,
      "First driver: Joe",
      "Live map: Live on site — sent 4 s ago",
      "The clock starts when you confirm.",
    ].join("\n")
  );
  expect(startConfirmText(null, makeLive(), now).split("\n").slice(1)).toEqual([
    "First driver: not set. Cancel and tap a name under “Driving now”.",
    "Live map: off. This run will not be shown.",
    "The clock starts when you confirm.",
  ]);
  // With an empty crew there is no name to tap.
  expect(startConfirmText(null, makeLive(), now, false).split("\n")[1]).toBe(
    "First driver: not set. Cancel and add one under “Driving now”."
  );
  // Sharing on but not getting through: the crew sees that before they pull out.
  expect(
    startConfirmText("Joe", makeLive({ enabled: true, lastError: "no connection", queued: 3 }), now)
      .split("\n")[2]
  ).toBe("Live map: Not sending — 3 queued, retrying");
});

test("a failed start shows its reason and leaves the Start button usable", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const onStart = jest
    .fn<Promise<{ ok: boolean; error?: string }>, []>()
    .mockResolvedValueOnce({ ok: false, error: "Location permission is required to start." })
    .mockRejectedValueOnce(new Error("native module threw"))
    .mockResolvedValue({ ok: true });
  await renderPanel({ onStart, live: makeLive({ enabled: true, pub: "armed" }) });
  const start = () => screen.getByLabelText("Start Cannonball trip");

  await fireEvent.press(start());
  await pressAlertButton(alert, "Start now");
  expect(screen.getByText("Location permission is required to start.")).toBeTruthy();

  // Even a start that throws must not leave the button stuck on its spinner.
  await fireEvent.press(start());
  await pressAlertButton(alert, "Start now");
  expect(screen.getByText("Couldn't start the trip.")).toBeTruthy();

  await fireEvent.press(start());
  await pressAlertButton(alert, "Start now");
  expect(onStart).toHaveBeenCalledTimes(3);
  expect(screen.queryByText("Couldn't start the trip.")).toBeNull();
});

test("two confirmations answered together start one run, not two", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  let finish: (result: { ok: boolean }) => void = () => {};
  const onStart = jest.fn(
    () => new Promise<{ ok: boolean }>((resolve) => (finish = resolve))
  );
  await renderPanel({ onStart, live: makeLive({ enabled: true, pub: "armed" }) });
  await fireEvent.press(screen.getByLabelText("Start Cannonball trip"));
  await pressAlertButton(alert, "Start now");
  // A second dialog (a double tap on Start), confirmed while the first start still runs.
  await pressAlertButton(alert, "Start now");
  expect(onStart).toHaveBeenCalledTimes(1);
  await act(async () => finish({ ok: true }));
});

// ── After Start: has the server got the Start press? ──

test("startNoteText: registered, still sending, or nothing to say", () => {
  const t = 1_000_000_000_000;
  const clockAt = (ms: number) =>
    new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
  const on = (over: Partial<UplinkStatus>) => makeLive({ enabled: true, ...over });
  // The time shown is the run's own start (the press the server stored), not the time of
  // the answer. Here the answer comes minutes later, as it might with no signal in the
  // garage.
  const answeredLate = on({ startAckAt: t + 218_000 });
  expect(startNoteText(answeredLate, true, t)).toBe(`Start ${clockAt(t)} — registered by server`);
  expect(startNoteText(answeredLate, true, t)).not.toContain(clockAt(t + 218_000));
  // Hours later (sharing switched off and back on mid-run): still the run's start.
  expect(startNoteText(on({ startAckAt: t + 3 * 3_600_000 }), true, t)).toBe(
    `Start ${clockAt(t)} — registered by server`
  );
  // No start time in hand: no time is better than a wrong one.
  expect(startNoteText(on({ startAckAt: t }), true)).toBe("Start registered by server");
  expect(startNoteText(on({ startAckAt: t }), true, null)).toBe("Start registered by server");
  expect(startNoteText(on({ startPending: true }), true, t)).toBe(
    "Start not registered yet — still sending"
  );
  // Not known (the app was restarted mid-run): say nothing rather than guess.
  expect(startNoteText(on({}), true, t)).toBeNull();
  // No run, or sharing off: nothing to say.
  expect(startNoteText(on({ startAckAt: t }), false, t)).toBeNull();
  expect(startNoteText(makeLive({ startAckAt: t, startPending: true }), true, t)).toBeNull();
});

test("after Start the panel says the server has registered it, with the run's start time", async () => {
  const t = 1_000_000_000_000;
  const started = new Date(t).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
  await renderPanel({
    stats: makeStats({ active: true, startedAt: t }),
    live: makeLive({ enabled: true, pub: "live", startAckAt: t + 218_000 }),
  });
  const note = screen.getByText(`Start ${started} — registered by server`);
  expect(nameStyle(note).color).toBe(color.text.success);
  // Single-line and shrink-to-fit, like the other live lines.
  expect(note.props.numberOfLines).toBe(1);
  expect(note.props.adjustsFontSizeToFit).toBe(true);
  expect(note.props.minimumFontScale).toBeLessThan(1);
});

test("until then it says the Start press is still on its way", async () => {
  await renderPanel({
    stats: makeStats({ active: true, startedAt: 1 }),
    live: makeLive({ enabled: true, pub: "armed", startPending: true }),
  });
  const note = screen.getByText("Start not registered yet — still sending");
  expect(nameStyle(note).color).toBe(color.text.muted);
});

test("no Start line before a run", async () => {
  await renderPanel({
    live: makeLive({ enabled: true, pub: "armed", startAckAt: 1_000_000_000_000 }),
  });
  expect(screen.queryByText(/^Start .*registered/)).toBeNull();
});

test("no Start line with sharing off", async () => {
  await renderPanel({
    stats: makeStats({ active: true, startedAt: 1_000_000_000_000 }),
    live: makeLive({ startAckAt: 1_000_000_000_000, startPending: true }),
  });
  expect(screen.queryByText(/^Start .*registered/)).toBeNull();
});

// ── "Driving now": pick the driver on the panel itself ──

test("Driving now lists the crew, with the one at the wheel marked", async () => {
  await renderPanel({ stats: makeStats({ drivers: CREW, currentDriverId: "d1" }) });
  expect(screen.getByText("Driving now")).toBeTruthy();
  const joe = screen.getByLabelText("Joe, driving now");
  expect(joe.props.accessibilityState).toEqual({ selected: true });
  for (const name of ["Tom", "Sam"]) {
    const chip = screen.getByLabelText(`Make ${name} the driver`);
    expect(chip.props.accessibilityState).toEqual({ selected: false });
  }
  // A chip's name is one line; chips wrap as a whole, never their text.
  for (const name of ["Joe", "Tom", "Sam", "+ Add"]) {
    expect(screen.getByText(name).props.numberOfLines).toBe(1);
  }
  expect(screen.queryByText(/No driver/)).toBeNull();
});

// If "+ Add" came after the drivers, every name added would push it one chip to the right,
// and the next tap in the same place would land on the driver just added. Before a run,
// that would make them the driver without a question.
test("'+ Add' is the first chip, so it stays put while the crew grows", async () => {
  const chipLabels = () =>
    screen
      .getAllByLabelText(/^(Add a driver|Make .+ the driver|.+, driving now)$/)
      .map((chip) => chip.props.accessibilityLabel);
  const view = await render(
    <CannonballPanel {...panelProps({ stats: makeStats({ drivers: CREW.slice(0, 1) }) })} />
  );
  expect(chipLabels()).toEqual(["Add a driver", "Joe, driving now"]);
  await view.rerender(<CannonballPanel {...panelProps({ stats: makeStats({ drivers: CREW }) })} />);
  expect(chipLabels()).toEqual([
    "Add a driver",
    "Joe, driving now",
    "Make Tom the driver",
    "Make Sam the driver",
  ]);
});

test("the Driver Info link and every chip are full-size touch targets", async () => {
  await renderPanel({ stats: makeStats({ drivers: CREW, currentDriverId: "d1" }) });
  for (const label of ["Open Driver Info", "Add a driver", "Joe, driving now", "Make Tom the driver"]) {
    const style = StyleSheet.flatten(screen.getByLabelText(label).props.style as never) as {
      minHeight?: number;
    };
    expect(style.minHeight).toBeGreaterThanOrEqual(hit.min);
  }
  // Named like the screen it opens (and like the menu row).
  expect(screen.getByText("Driver Info ›")).toBeTruthy();
});

test("before a run, tapping a name makes them the driver at once", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel({ stats: makeStats({ drivers: CREW, currentDriverId: "d1" }) });
  await fireEvent.press(screen.getByLabelText("Make Tom the driver"));
  expect(props.onSetCurrentDriver).toHaveBeenCalledTimes(1);
  expect(props.onSetCurrentDriver).toHaveBeenCalledWith("d2");
  expect(alert).not.toHaveBeenCalled();
});

test("during a run, a driver change asks first", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel({
    stats: makeStats({ active: true, startedAt: 1, drivers: CREW, currentDriverId: "d1" }),
  });
  await fireEvent.press(screen.getByLabelText("Make Sam the driver"));
  expect(props.onSetCurrentDriver).not.toHaveBeenCalled();
  const { title, message, buttons } = alertButtons(alert);
  expect(title).toBe("Switch driver to Sam?");
  expect(message).toBe("Their leg starts now.");
  expect(buttons.map((b) => b.text)).toEqual(["Cancel", "Switch"]);
  // "Switch" is the answer the crew wants, so it is the emphasised one.
  expect(buttons.map((b) => b.isPreferred === true)).toEqual([false, true]);
  await pressAlertButton(alert, "Cancel");
  expect(props.onSetCurrentDriver).not.toHaveBeenCalled();
  await pressAlertButton(alert, "Switch");
  expect(props.onSetCurrentDriver).toHaveBeenCalledTimes(1);
  expect(props.onSetCurrentDriver).toHaveBeenCalledWith("d3");
});

test("tapping the driver who is already at the wheel does nothing", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel({
    stats: makeStats({ active: true, startedAt: 1, drivers: CREW, currentDriverId: "d1" }),
  });
  await fireEvent.press(screen.getByLabelText("Joe, driving now"));
  expect(props.onSetCurrentDriver).not.toHaveBeenCalled();
  expect(alert).not.toHaveBeenCalled();
});

test("with nobody at the wheel the panel says so", async () => {
  await renderPanel();
  expect(screen.getByText("No drivers yet. Add the crew by first name.")).toBeTruthy();
});

test("with a crew but nobody picked, it asks who is driving", async () => {
  await renderPanel({
    stats: makeStats({ drivers: CREW.map((d) => ({ ...d, isCurrent: false })) }),
  });
  expect(screen.getByText("No driver set. Tap who is driving.")).toBeTruthy();
});

test("Add takes just a first name", async () => {
  const prompt = jest.spyOn(Alert, "prompt").mockImplementation(() => {});
  const props = await renderPanel({ stats: makeStats({ drivers: CREW, currentDriverId: "d1" }) });
  await fireEvent.press(screen.getByLabelText("Add a driver"));
  expect(prompt).toHaveBeenCalledTimes(1);
  const [title, , , type] = prompt.mock.calls[0];
  expect(title).toBe("Add a driver");
  expect(type).toBe("plain-text");
  expect(alertButtons(prompt).buttons.map((b) => b.text)).toEqual(["Cancel", "Add"]);

  await pressAlertButton(prompt, "Add", "  Alex  ");
  expect(props.onAddDriver).toHaveBeenCalledTimes(1);
  expect(props.onAddDriver).toHaveBeenCalledWith("Alex", null, false);
  // Adding never changes who is driving: that takes a tap on the name.
  expect(props.onSetCurrentDriver).not.toHaveBeenCalled();
});

test("Add ignores an empty name without a word", async () => {
  const prompt = jest.spyOn(Alert, "prompt").mockImplementation(() => {});
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel({ stats: makeStats({ drivers: CREW, currentDriverId: "d1" }) });
  await fireEvent.press(screen.getByLabelText("Add a driver"));
  await pressAlertButton(prompt, "Add", "   ");
  await pressAlertButton(prompt, "Add", undefined);
  await pressAlertButton(prompt, "Cancel");
  expect(props.onAddDriver).not.toHaveBeenCalled();
  expect(alert).not.toHaveBeenCalled();
});

// The live map shows the first word, letters only, at most 16 of them, and "Driver" for
// anything with a digit in it. A quick-added driver is stored in exactly that form, so
// the chip, the Start check and the public page never disagree.
test("Add stores the name the live map will show", async () => {
  const prompt = jest.spyOn(Alert, "prompt").mockImplementation(() => {});
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel({ stats: makeStats({ drivers: CREW, currentDriverId: "d1" }) });
  await fireEvent.press(screen.getByLabelText("Add a driver"));
  for (const typed of ["Mary Ann", "O’Brien", "Bartholomew-Maximilian", "Driver", "alex."]) {
    await pressAlertButton(prompt, "Add", typed);
  }
  expect((props.onAddDriver as jest.Mock).mock.calls).toEqual([
    ["Mary", null, false],
    ["O'Brien", null, false],
    ["Bartholomew-Maxi", null, false],
    ["Driver", null, false], // someone really called that
    ["alex", null, false],
  ]);
  expect(alert).not.toHaveBeenCalled();
});

test("Add turns down a name the live map could only show as 'Driver', and says why", async () => {
  const prompt = jest.spyOn(Alert, "prompt").mockImplementation(() => {});
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel({ stats: makeStats({ drivers: CREW, currentDriverId: "d1" }) });
  await fireEvent.press(screen.getByLabelText("Add a driver"));
  const unusable = ["Tom2", "12345", "+1 (917) 555-0100", "😀 Alex", "..."];
  for (const typed of unusable) await pressAlertButton(prompt, "Add", typed);
  expect(props.onAddDriver).not.toHaveBeenCalled();
  expect(alert).toHaveBeenCalledTimes(unusable.length);
  for (const call of alert.mock.calls) {
    expect(call.slice(0, 2)).toEqual([
      "Name not added",
      "Use a first name, letters only. It is what the live map shows.",
    ]);
  }
});

test("Add turns down a name the live map could not tell from one already in the crew", async () => {
  const prompt = jest.spyOn(Alert, "prompt").mockImplementation(() => {});
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  // Joe was added from Contacts under his full name: on the live map he is "Joe".
  const crew = [makeDriver({ id: "d1", name: "Joe Example", fromContact: true, isCurrent: true })];
  const props = await renderPanel({ stats: makeStats({ drivers: [...crew, ...CREW.slice(1)] }) });
  await fireEvent.press(screen.getByLabelText("Add a driver"));
  await pressAlertButton(prompt, "Add", " tom "); // two "Tom" chips could not be told apart
  expect(alert.mock.calls[0].slice(0, 2)).toEqual([
    "Name not added",
    "Tom is already in the crew. The live map shows first names only.",
  ]);
  await pressAlertButton(prompt, "Add", "Joe B"); // publicly just "Joe", like Joe Example
  expect(alert.mock.calls[1].slice(0, 2)).toEqual([
    "Name not added",
    "Joe is already in the crew. The live map shows first names only.",
  ]);
  expect(props.onAddDriver).not.toHaveBeenCalled();
});

test("a double tap on '+ Add' opens one prompt", async () => {
  const prompt = jest.spyOn(Alert, "prompt").mockImplementation(() => {});
  await renderPanel();
  jest.spyOn(Date, "now").mockReturnValue(1_000_000);
  await fireEvent.press(screen.getByLabelText("Add a driver"));
  await fireEvent.press(screen.getByLabelText("Add a driver"));
  expect(prompt).toHaveBeenCalledTimes(1);
});

test("where the system prompt does not exist, Add opens Driver Info instead", async () => {
  const prompt = jest.spyOn(Alert, "prompt").mockImplementation(() => {});
  const os = Platform.OS;
  Platform.OS = "android";
  try {
    const props = await renderPanel();
    await fireEvent.press(screen.getByLabelText("Add a driver"));
    expect(prompt).not.toHaveBeenCalled();
    expect(props.onOpenDrivers).toHaveBeenCalledTimes(1);
  } finally {
    Platform.OS = os;
  }
});

test("Driver info still opens the full roster", async () => {
  const props = await renderPanel();
  await fireEvent.press(screen.getByLabelText("Open Driver Info"));
  expect(props.onOpenDrivers).toHaveBeenCalledTimes(1);
});

// ── Share live: switching OFF mid-run asks first (it hides the car, drops the backlog) ──

test("switching Share live off during a run asks first", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel({
    stats: makeStats({ active: true, startedAt: 1 }),
    live: makeLive({ enabled: true, pub: "live", queued: 720 }),
  });
  await fireEvent(screen.getByLabelText("Share live"), "valueChange", false);
  expect(props.onToggleLive).not.toHaveBeenCalled(); // one stray tap is not enough
  expect(alert).toHaveBeenCalledTimes(1);
  const { title, message, buttons } = alertButtons(alert);
  expect(title).toBe("Hide the car?");
  expect(message).toBe(
    "The live map stops showing this car and its run until Share live is back on. Positions not yet sent are dropped."
  );
  expect(buttons.map((b) => b.style)).toEqual(["cancel", "destructive"]);
  // The switch itself has not moved: it follows the tracker, which was not told.
  expect(screen.getByLabelText("Share live").props.value).toBe(true);

  await pressAlertButton(alert, "Cancel");
  expect(props.onToggleLive).not.toHaveBeenCalled();
  await pressAlertButton(alert, "Hide");
  expect(props.onToggleLive).toHaveBeenCalledTimes(1);
  expect(props.onToggleLive).toHaveBeenCalledWith(false);
});

test("after a run, switching off still asks while fixes are waiting to be sent", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel({
    stats: makeStats({ active: false, startedAt: 1, miles: 2800 }),
    live: makeLive({ enabled: true, pub: "live", lastError: "no connection", queued: 14 }),
  });
  await fireEvent(screen.getByLabelText("Share live"), "valueChange", false);
  expect(props.onToggleLive).not.toHaveBeenCalled();
  expect(alertButtons(alert).title).toBe("Hide the car?");
});

// Say a car has reached the finish and Stop is pressed, with every position sent.
// Switching off then looks harmless. If it took a single tap, it would replace the finished
// result on the public page with "paused", and a Stop press still waiting to be sent would be
// thrown away with it.
test("after the finish, switching off still asks: the run is on the phone and on the page", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel({
    stats: makeStats({ active: false, startedAt: 1, miles: 2817 }),
    live: makeLive({ enabled: true, pub: "finished", queued: 0 }),
  });
  await fireEvent(screen.getByLabelText("Share live"), "valueChange", false);
  expect(props.onToggleLive).not.toHaveBeenCalled();
  expect(alertButtons(alert).title).toBe("Hide the car?");
  await pressAlertButton(alert, "Cancel");
  expect(props.onToggleLive).not.toHaveBeenCalled();
});

test.each(["live", "finished"] as const)(
  "with no run on this phone but the server showing the car (%s), switching off asks",
  async (pub) => {
    // The app was restarted since the run (the panel no longer shows it), or the run was Reset.
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    const props = await renderPanel({ live: makeLive({ enabled: true, pub }) });
    await fireEvent(screen.getByLabelText("Share live"), "valueChange", false);
    expect(props.onToggleLive).not.toHaveBeenCalled();
    expect(alertButtons(alert).title).toBe("Hide the car?");
    await pressAlertButton(alert, "Hide");
    expect(props.onToggleLive).toHaveBeenCalledWith(false);
  }
);

test.each(["armed", "unapproved", "hidden", "off", null] as const)(
  "with no run, nothing waiting and the car not on the map (%s), switching off needs no confirmation",
  async (pub) => {
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    const props = await renderPanel({ live: makeLive({ enabled: true, pub }) });
    await fireEvent(screen.getByLabelText("Share live"), "valueChange", false);
    expect(props.onToggleLive).toHaveBeenCalledWith(false);
    expect(alert).not.toHaveBeenCalled();
  }
);

test("switching Share live ON never asks, even during a run", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderPanel({ stats: makeStats({ active: true, startedAt: 1 }) });
  await fireEvent(screen.getByLabelText("Share live"), "valueChange", true);
  expect(props.onToggleLive).toHaveBeenCalledWith(true);
  expect(alert).not.toHaveBeenCalled();
});

// ── Driver Info (DriversPanel) asks the same questions during a run ──
//
// The panel's chips ask before a driver change mid-run. One screen away the same change
// was a single tap on "Drive", with a red "Remove" a few points beside it. Tested here,
// next to the panel, because the question comes from one helper that both screens use.

type DriversProps = ComponentProps<typeof DriversPanel>;

async function renderDrivers(over: Partial<DriversProps> = {}): Promise<DriversProps> {
  const props: DriversProps = {
    visible: true,
    onClose: jest.fn(),
    drivers: CREW,
    runActive: false,
    onAddDriver: jest.fn(() => "new-driver"),
    onRemoveDriver: jest.fn(),
    onSetCurrentDriver: jest.fn(),
    ...over,
  };
  await render(<DriversPanel {...props} />);
  return props;
}

test("confirmDriverSwitch: one question, with Cancel and an emphasised Switch", () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const onConfirm = jest.fn();
  confirmDriverSwitch("Sam", onConfirm);
  const { title, message, buttons } = alertButtons(alert);
  expect([title, message]).toEqual(["Switch driver to Sam?", "Their leg starts now."]);
  expect(buttons.map((b) => [b.text, b.style, b.isPreferred === true])).toEqual([
    ["Cancel", "cancel", false],
    ["Switch", undefined, true],
  ]);
  buttons[0].onPress?.();
  expect(onConfirm).not.toHaveBeenCalled();
  buttons[1].onPress?.();
  expect(onConfirm).toHaveBeenCalledTimes(1);
});

test("Driver Info: outside a run, Drive and Remove act at once", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderDrivers({ runActive: false });
  await fireEvent.press(screen.getByLabelText("Make Tom the driver"));
  expect(props.onSetCurrentDriver).toHaveBeenCalledWith("d2");
  await fireEvent.press(screen.getByLabelText("Remove Sam"));
  expect(props.onRemoveDriver).toHaveBeenCalledWith("d3");
  await fireEvent.press(screen.getByLabelText("Remove Joe")); // the one at the wheel, too
  expect(props.onRemoveDriver).toHaveBeenCalledWith("d1");
  expect(alert).not.toHaveBeenCalled();
});

test("Driver Info: during a run, Drive asks the panel's question first", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderDrivers({ runActive: true });
  await fireEvent.press(screen.getByLabelText("Make Sam the driver"));
  expect(props.onSetCurrentDriver).not.toHaveBeenCalled();
  expect(alert).toHaveBeenCalledTimes(1);
  const fromDriverInfo = alertButtons(alert);
  await pressAlertButton(alert, "Cancel");
  expect(props.onSetCurrentDriver).not.toHaveBeenCalled();
  await pressAlertButton(alert, "Switch");
  expect(props.onSetCurrentDriver).toHaveBeenCalledTimes(1);
  expect(props.onSetCurrentDriver).toHaveBeenCalledWith("d3");
  expect(props.onRemoveDriver).not.toHaveBeenCalled();

  // Word for word what the Cannonball panel's chip asks.
  await renderPanel({
    stats: makeStats({ active: true, startedAt: 1, drivers: CREW, currentDriverId: "d1" }),
  });
  await fireEvent.press(screen.getAllByLabelText("Make Sam the driver").slice(-1)[0]);
  const fromPanel = alertButtons(alert);
  expect([fromPanel.title, fromPanel.message]).toEqual([
    fromDriverInfo.title,
    fromDriverInfo.message,
  ]);
  expect(fromPanel.buttons.map((b) => [b.text, b.style, b.isPreferred])).toEqual(
    fromDriverInfo.buttons.map((b) => [b.text, b.style, b.isPreferred])
  );
});

test("Driver Info: during a run, removing the driver at the wheel asks first", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderDrivers({ runActive: true });
  await fireEvent.press(screen.getByLabelText("Remove Joe"));
  expect(props.onRemoveDriver).not.toHaveBeenCalled();
  const { title, message, buttons } = alertButtons(alert);
  expect([title, message]).toEqual(["Remove Joe?", "Nobody will be marked as driving."]);
  expect(buttons.map((b) => [b.text, b.style])).toEqual([
    ["Cancel", "cancel"],
    ["Remove", "destructive"],
  ]);
  await pressAlertButton(alert, "Cancel");
  expect(props.onRemoveDriver).not.toHaveBeenCalled();
  await pressAlertButton(alert, "Remove");
  expect(props.onRemoveDriver).toHaveBeenCalledTimes(1);
  expect(props.onRemoveDriver).toHaveBeenCalledWith("d1");
});

test("Driver Info: during a run, removing anyone else asks too", async () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const props = await renderDrivers({ runActive: true });
  await fireEvent.press(screen.getByLabelText("Remove Tom"));
  expect(props.onRemoveDriver).not.toHaveBeenCalled();
  const { title, message } = alertButtons(alert);
  expect([title, message]).toEqual(["Remove Tom?", "They come off the crew list."]);
  await pressAlertButton(alert, "Remove");
  expect(props.onRemoveDriver).toHaveBeenCalledWith("d2");
  expect(props.onSetCurrentDriver).not.toHaveBeenCalled();
});

// ── "Share log" (the phone's activity log) ──

describe("Share log", () => {
  const NAME = "CannonballTracker-log-068BB1-2026-11-25-to-2026-11-26.log";

  /** Press the row and let the share (an async chain) run to its end. */
  async function pressShareLog() {
    await act(async () => {
      fireEvent.press(screen.getByLabelText("Share activity log"));
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }

  beforeEach(() => {
    resetDisk();
  });

  test("hands every day of the log, as one file named for this phone, to the share sheet", async () => {
    seedLogFile("2026-11-25.log", '{"ev":"a"}\n');
    seedLogFile("2026-11-26.log", '{"ev":"b"}\n');
    const share = jest
      .spyOn(Share, "share")
      .mockResolvedValue({ action: Share.sharedAction } as never);
    await renderPanel({ live: makeLive({ code: "068BB1" }) });
    expect(screen.getByText("Share log ›")).toBeTruthy();
    await pressShareLog();
    expect(share).toHaveBeenCalledTimes(1);
    expect(share).toHaveBeenCalledWith({ url: SHARE_DIR_URI + NAME }, { subject: NAME });
    // One file, oldest day first: what iOS sends is exactly the days on the phone.
    expect(disk().files.get(SHARE_DIR_URI + NAME)?.data).toBe('{"ev":"a"}\n{"ev":"b"}\n');
  });

  test("with nothing logged yet it says so and opens no share sheet", async () => {
    const share = jest.spyOn(Share, "share");
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    await renderPanel();
    await pressShareLog();
    expect(share).not.toHaveBeenCalled();
    expect(alertButtons(alert).title).toBe("No activity log yet");
  });

  test("a share sheet that fails says so, and the row works again afterwards", async () => {
    seedLogFile("2026-11-26.log", '{"ev":"b"}\n');
    const share = jest.spyOn(Share, "share").mockRejectedValueOnce(new Error("no sheet"));
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    await renderPanel();
    await pressShareLog();
    expect(alertButtons(alert).title).toBe("Couldn't share the log");
    share.mockResolvedValueOnce({ action: Share.dismissedAction } as never);
    await pressShareLog();
    expect(share).toHaveBeenCalledTimes(2);
  });

  test("off iPhone it explains instead of sharing", async () => {
    const os = Platform.OS;
    Object.defineProperty(Platform, "OS", { get: () => "android", configurable: true });
    try {
      const share = jest.spyOn(Share, "share");
      const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
      await renderPanel();
      await pressShareLog();
      expect(share).not.toHaveBeenCalled();
      expect(alertButtons(alert).message).toMatch(/iPhone only/);
    } finally {
      Object.defineProperty(Platform, "OS", { get: () => os, configurable: true });
    }
  });
});
