/**
 * Waze reports, and what the app builds from them, show only while the server says Waze is
 * on: its GET /api/version answer lists a credit with the id "waze". No server, no answer, an
 * older server with no list, or a list without Waze all count as off.
 */
import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockFetchVersion = jest.fn();
jest.mock("./api", () => ({ fetchVersion: () => mockFetchVersion() }));

import { onlyFromWaze, useWazeOn, visibleIncidents, wazeOnFrom } from "./serverFeatures";
import type { IncidentSource, RoadIncident } from "./types";

const WAZE_CREDIT = {
  id: "waze",
  name: "Waze, through a third-party service",
  use: "Police and hazard reports from drivers. Not affiliated with or endorsed by Waze.",
  url: "https://www.waze.com",
};
const HERE_CREDIT = { id: "here", name: "HERE", use: "Road incidents", url: "https://www.here.com" };
const answer = (credits?: unknown) => ({ serverVersion: "1.0.18", changelog: [], ...(credits === undefined ? {} : { credits }) });

describe("wazeOnFrom: the server's word", () => {
  test("on only when the credits list holds the id waze", () => {
    expect(wazeOnFrom(answer([HERE_CREDIT, WAZE_CREDIT]))).toBe(true);
    expect(wazeOnFrom(answer([HERE_CREDIT]))).toBe(false);
    expect(wazeOnFrom(answer([]))).toBe(false);
  });

  test("no answer, an older server with no list, or a list that is not one: off", () => {
    expect(wazeOnFrom(undefined)).toBe(false);
    expect(wazeOnFrom(null)).toBe(false);
    expect(wazeOnFrom(answer())).toBe(false);
    expect(wazeOnFrom(answer("waze"))).toBe(false);
    expect(wazeOnFrom(answer({ id: "waze" }))).toBe(false);
  });

  test("odd entries are skipped, and only the id counts, not the name", () => {
    expect(wazeOnFrom(answer([null, 7, "waze", { id: 1 }, { name: "Waze" }]))).toBe(false);
    expect(wazeOnFrom(answer([null, { id: "waze" }]))).toBe(true);
  });
});

describe("visibleIncidents: what only Waze reported is hidden while Waze is off", () => {
  const incident = (id: string, sources: IncidentSource[]): RoadIncident => ({
    id,
    kind: "police",
    severity: "minor",
    lat: 40,
    lon: -100,
    description: "",
    sources,
  });
  const list = [incident("w", ["waze"]), incident("tw", ["tomtom", "waze"]), incident("h", ["here"])];

  test("off: Waze-only reports go; one another feed also made stays", () => {
    expect(visibleIncidents(list, false).map((i) => i.id)).toEqual(["tw", "h"]);
  });

  test("on: everything stays", () => {
    expect(visibleIncidents(list, true).map((i) => i.id)).toEqual(["w", "tw", "h"]);
  });

  test("onlyFromWaze reads the sources, and an entry with none is not Waze's", () => {
    expect(onlyFromWaze({ sources: ["waze"] })).toBe(true);
    expect(onlyFromWaze({ sources: ["waze", "waze"] })).toBe(true);
    expect(onlyFromWaze({ sources: ["here", "waze"] })).toBe(false);
    expect(onlyFromWaze({ sources: [] })).toBe(false);
  });
});

describe("useWazeOn: asks the server, and stays off until it says on", () => {
  let client: QueryClient;
  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }

  // gcTime Infinity: no clean-up timer is left running after a test, so Jest can exit.
  const newClient = () => new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });

  beforeEach(() => {
    mockFetchVersion.mockReset();
    client = newClient();
  });
  afterEach(() => {
    client.clear();
  });

  test("the server lists Waze: on, once it has answered", async () => {
    let reply: (v: unknown) => void = () => {};
    mockFetchVersion.mockReturnValue(new Promise((resolve) => (reply = resolve)));
    const { result } = await renderHook(() => useWazeOn(true), { wrapper });
    expect(result.current).toBe(false); // asked, no answer yet
    await act(async () => reply(answer([HERE_CREDIT, WAZE_CREDIT])));
    await waitFor(() => expect(result.current).toBe(true));
    expect(mockFetchVersion).toHaveBeenCalledTimes(1);
  });

  test("the server does not list Waze, or sends no list: off", async () => {
    mockFetchVersion.mockResolvedValue(answer([HERE_CREDIT]));
    const first = await renderHook(() => useWazeOn(true), { wrapper });
    await waitFor(() => expect(mockFetchVersion).toHaveBeenCalled());
    await act(async () => {});
    expect(first.result.current).toBe(false);
    await first.unmount();

    client = newClient();
    mockFetchVersion.mockReset();
    mockFetchVersion.mockResolvedValue(answer());
    const second = await renderHook(() => useWazeOn(true), { wrapper });
    await waitFor(() => expect(mockFetchVersion).toHaveBeenCalled());
    await act(async () => {});
    expect(second.result.current).toBe(false);
  });

  test("the server cannot be asked: off", async () => {
    mockFetchVersion.mockRejectedValue(new Error("Network request failed"));
    const { result } = await renderHook(() => useWazeOn(true), { wrapper });
    // It tries twice (one retry), and stays off throughout.
    await waitFor(() => expect(mockFetchVersion).toHaveBeenCalledTimes(2), { timeout: 3_000 });
    await act(async () => {});
    expect(result.current).toBe(false);
  });

  test("a build with no server asks nobody and stays off", async () => {
    const { result } = await renderHook(() => useWazeOn(false), { wrapper });
    await act(async () => {});
    expect(result.current).toBe(false);
    expect(mockFetchVersion).not.toHaveBeenCalled();
  });

  test("the server switches Waze off: off at the next answer", async () => {
    mockFetchVersion.mockResolvedValue(answer([WAZE_CREDIT]));
    const { result } = await renderHook(() => useWazeOn(true), { wrapper });
    await waitFor(() => expect(result.current).toBe(true));
    mockFetchVersion.mockResolvedValue(answer([]));
    await act(async () => {
      await client.refetchQueries();
    });
    await waitFor(() => expect(result.current).toBe(false));
  });
});
