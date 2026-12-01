/**
 * Regression guard: the Alert-mode segmented control must keep its button labels
 * on a single line. "Approaching" was wrapping to "Approachin\ng".
 *
 * IMPORTANT — this is a *contract* test, not a visual one. RN's test renderer does
 * NO layout. The 1.2.5 fix added numberOfLines={1}+adjustsFontSizeToFit and a test
 * like this passed, yet "Approaching" still broke on-device — adjustsFontSizeToFit
 * does nothing without a minimumFontScale floor + enough width. So we now also lock
 * minimumFontScale, but the REAL guard is running the app. Green here is necessary,
 * not sufficient.
 *
 * Also: what the drawer offers while the server has Waze off (serverFeatures.ts).
 */
import type { ComponentProps } from "react";
import { render, screen, fireEvent } from "@testing-library/react-native";
import MenuDrawer, { Segmented } from "./MenuDrawer";
import { DEFAULT_INCIDENT_KINDS } from "../config";

const ALERT_MODES = [
  { key: "radius", label: "In range" },
  { key: "approaching", label: "Approaching" },
  { key: "route", label: "On route" },
];

test("segmented labels are single-line (Approaching does not wrap)", async () => {
  await render(<Segmented options={ALERT_MODES} value="radius" onChange={() => {}} />);
  const label = screen.getByText("Approaching");
  expect(label.props.numberOfLines).toBe(1);
  expect(label.props.adjustsFontSizeToFit).toBe(true);
  expect(label.props.minimumFontScale).toBe(0.75);
});

test("every segment label carries the no-wrap props", async () => {
  await render(<Segmented options={ALERT_MODES} value="approaching" onChange={() => {}} />);
  for (const { label } of ALERT_MODES) {
    expect(screen.getByText(label).props.numberOfLines).toBe(1);
  }
});

// ── Waze-derived items show only while the server says Waze is on ──


type DrawerProps = ComponentProps<typeof MenuDrawer>;
function drawer(wazeOn: boolean): DrawerProps {
  return {
    visible: true,
    onClose: jest.fn(),
    filters: {
      hideOnGround: false,
      minAltFt: 0,
      classes: [],
      search: "",
      incidentKinds: DEFAULT_INCIDENT_KINDS,
      fuelEnabled: false,
      fuelBrands: [],
    },
    onFiltersChange: jest.fn(),
    radiusNm: 25,
    onRadiusChange: jest.fn(),
    watchClasses: ["police"],
    onToggleWatch: jest.fn(),
    alertDistanceNm: 15,
    onAlertDistanceChange: jest.fn(),
    alertMode: "approaching",
    onAlertModeChange: jest.fn(),
    audioMode: "voice",
    onAudioModeChange: jest.fn(),
    alertExtras: { road: false, waze: true, hotspot: true },
    onToggleAlertExtra: jest.fn(),
    bgAlerts: false,
    onToggleBackground: jest.fn(),
    wazeOn,
    heatOn: true,
    onToggleHeat: jest.fn(),
    trailsMode: "selected",
    onTrailsModeChange: jest.fn(),
    routeCount: 0,
    onOpenRoutes: jest.fn(),
    onOpenCannonball: jest.fn(),
    onOpenDrivers: jest.fn(),
    onOpenPlanner: jest.fn(),
    sourceKey: "gps",
    onSelectSource: jest.fn(),
    onOpenSources: jest.fn(),
  };
}

/** Opens one group of the drawer by its title. */
async function openGroup(name: string) {
  await fireEvent.press(screen.getByText(name));
}

describe("menu: Waze items only while the server says Waze is on", () => {
  test("Waze off: the alerts offer police aircraft only", async () => {
    await render(<MenuDrawer {...drawer(false)} />);
    await openGroup("Alerts");
    expect(screen.getByText("🚓 Police aircraft")).toBeTruthy();
    expect(screen.queryByText("📡 Waze police reports")).toBeNull();
    expect(screen.queryByText("📍 Areas with very frequent police reports")).toBeNull();
  });

  test("Waze on: the Waze and very-frequent-reports alerts are offered too", async () => {
    await render(<MenuDrawer {...drawer(true)} />);
    await openGroup("Alerts");
    expect(screen.getByText("🚓 Police aircraft")).toBeTruthy();
    expect(screen.getByText("📡 Waze police reports")).toBeTruthy();
    expect(screen.getByText("📍 Areas with very frequent police reports")).toBeTruthy();
    // The same band the key calls "Very frequent": the red cells of the patrol heat.
    expect(screen.getByText(/very frequent police reports are the red cells of the patrol heat/)).toBeTruthy();
  });

  test("Waze off: no patrol heat, no heat key and no Police incident chip in Layers", async () => {
    await render(<MenuDrawer {...drawer(false)} />);
    expect(screen.getByText("Trails · incidents · key")).toBeTruthy();
    await openGroup("Layers");
    expect(screen.queryByText("🔥 Patrol heat")).toBeNull();
    expect(screen.queryByText(/Patrol heat \(Waze police reports\)/)).toBeNull();
    expect(screen.queryByText(/Very frequent/)).toBeNull();
    expect(screen.queryByText("🚓 Police")).toBeNull();
    expect(screen.getByText("💥 Accident")).toBeTruthy();
  });

  test("Waze on: the patrol heat, its key and the Police chip are there", async () => {
    await render(<MenuDrawer {...drawer(true)} />);
    expect(screen.getByText("Heat · trails · incidents · key")).toBeTruthy();
    await openGroup("Layers");
    expect(screen.getByText("🔥 Patrol heat")).toBeTruthy();
    expect(screen.getByText(/so red means police are reported there very often/)).toBeTruthy();
    expect(screen.getByText("Patrol heat (Waze police reports):")).toBeTruthy();
    expect(screen.getByText(/Very frequent · 5\+\/day/)).toBeTruthy();
    expect(screen.getByText("🚓 Police")).toBeTruthy();
  });

  test("the trip timer reads neutrally", async () => {
    await render(<MenuDrawer {...drawer(false)} />);
    expect(screen.getByText("Time your drive to the finish")).toBeTruthy();
  });
});
