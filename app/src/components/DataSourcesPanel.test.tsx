/**
 * The "Data sources and licences" screen: the app's own credits show at once, the server's
 * list when it sends one, an honest line when it does not (an older server, or no answer),
 * the packages with their licences, and only https links open.
 */
import { render, screen, fireEvent } from "@testing-library/react-native";
import { Linking } from "react-native";

const mockFetchVersion = jest.fn();
jest.mock("../api", () => ({ fetchVersion: () => mockFetchVersion() }));
jest.mock("../licences.json", () => ({
  basis: "bundle",
  packages: [
    { name: "first-package", version: "1.2.3", licence: "ISC", url: "https://github.com/example/first-package" },
    { name: "second-package", version: "4.5.6", licence: "BSD-3-Clause", url: null },
  ],
}));

import DataSourcesPanel from "./DataSourcesPanel";

const UNSAID = "This server did not say which providers it uses. Ask whoever runs it.";

function show(serverConfigured = true) {
  return render(<DataSourcesPanel visible onClose={jest.fn()} serverConfigured={serverConfigured} />);
}

beforeEach(() => {
  mockFetchVersion.mockReset();
});
afterEach(() => {
  jest.restoreAllMocks();
});

test("the app's own credits show while the server is asked", async () => {
  mockFetchVersion.mockReturnValue(new Promise(() => {})); // never answers
  await show();
  expect(screen.getByText(/plane-alert-db/)).toBeTruthy();
  expect(screen.getByText(/OpenStreetMap contributors/)).toBeTruthy();
  expect(screen.getByText(/Planespotters\.net/)).toBeTruthy();
  expect(screen.getByText(/Apple Maps on iPhone and Google Maps on Android/)).toBeTruthy();
  expect(screen.getByText("Asking your team's server…")).toBeTruthy();
});

test("the server's own list shows each provider and what it is used for", async () => {
  mockFetchVersion.mockResolvedValue({
    serverVersion: "1.0.0",
    changelog: [],
    credits: [{ id: "adsbx", name: "ADS-B Exchange", use: "Live aircraft positions", url: "https://www.adsbexchange.com" }],
  });
  await show();
  expect(await screen.findByText("ADS-B Exchange")).toBeTruthy();
  expect(screen.getByText("Live aircraft positions")).toBeTruthy();
  expect(screen.queryByText(UNSAID)).toBeNull();
});

test("a server that sends no list, and one that does not answer, are not credited with anything", async () => {
  mockFetchVersion.mockResolvedValue({ serverVersion: "1.0.0", changelog: [] });
  const first = await show();
  expect(await screen.findByText(UNSAID)).toBeTruthy();
  await first.unmount();

  mockFetchVersion.mockRejectedValue(new Error("Network request failed"));
  await show();
  expect(await screen.findByText(UNSAID)).toBeTruthy();
});

test("a build with no server asks nobody and says so", async () => {
  await show(false);
  expect(screen.getByText("This build has no server set up.")).toBeTruthy();
  expect(mockFetchVersion).not.toHaveBeenCalled();
});

test("the packages show with their licences", async () => {
  mockFetchVersion.mockReturnValue(new Promise(() => {}));
  await show();
  expect(screen.getByText(/This app contains these open-source packages\./)).toBeTruthy();
  expect(screen.getByText("first-package 1.2.3")).toBeTruthy();
  expect(screen.getByText("ISC")).toBeTruthy();
  expect(screen.getByText("second-package 4.5.6")).toBeTruthy();
  expect(screen.getByText("BSD-3-Clause")).toBeTruthy();
  expect(screen.getByText(/is open-source software under the MIT licence\./)).toBeTruthy();
});

test("only an https link opens", async () => {
  const open = jest.spyOn(Linking, "openURL").mockResolvedValue(true);
  mockFetchVersion.mockResolvedValue({
    serverVersion: "1.0.0",
    changelog: [],
    credits: [
      { id: "plain", name: "Plain Provider", use: "", url: "http://plain.example.org" },
      { id: "script", name: "Script Provider", use: "", url: "javascript:alert(1)" },
      { id: "safe", name: "Safe Provider", use: "", url: "https://safe.example.org" },
    ],
  });
  await show();
  await fireEvent.press(await screen.findByText("Plain Provider"));
  await fireEvent.press(screen.getByText("Script Provider"));
  expect(open).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByText("Safe Provider"));
  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith("https://safe.example.org");
});
