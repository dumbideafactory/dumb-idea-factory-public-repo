/**
 * Where the app's server is (config.ts) and what a build without one does (api.ts):
 * it makes no request at all, and never falls back to a guessed address.
 */
import { resolveServer } from "./config";

describe("resolveServer", () => {
  it("uses the setting, without a trailing slash", () => {
    expect(resolveServer(" https://server.example.org/ ", "192.168.1.5:8081")).toEqual({
      baseUrl: "https://server.example.org",
      source: "setting",
    });
  });
  it("falls back to the computer that serves the app while developing", () => {
    expect(resolveServer(undefined, "192.168.1.5:8081")).toEqual({
      baseUrl: "http://192.168.1.5:8787",
      source: "dev-computer",
    });
    expect(resolveServer("", "192.168.1.5:8081").source).toBe("dev-computer");
  });
  it("is nowhere, and never localhost, in a build made without the setting", () => {
    expect(resolveServer(undefined, undefined)).toEqual({ baseUrl: "", source: "none" });
    expect(resolveServer("   ", null)).toEqual({ baseUrl: "", source: "none" });
  });
});

describe("a build with no server", () => {
  const realFetch = global.fetch;
  const fetchMock = jest.fn();
  beforeEach(() => {
    // config.ts reads the setting once, when it loads: load it afresh for each case.
    jest.resetModules();
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    delete process.env.EXPO_PUBLIC_API_BASE_URL;
  });
  afterAll(() => {
    global.fetch = realFetch;
    delete process.env.EXPO_PUBLIC_API_BASE_URL;
  });

  it("says so and asks nobody", async () => {
    const config = require("./config") as typeof import("./config");
    const api = require("./api") as typeof import("./api");
    expect(config.SERVER_CONFIGURED).toBe(false);
    expect(config.API_BASE_URL).toBe("");
    // One request through each of the three helpers.
    await expect(api.fetchAircraft({ lat: 40, lon: -74 }, 25)).rejects.toThrow(config.NO_SERVER_MESSAGE);
    await expect(api.fetchRouteConditions([{ lat: 1, lon: 1 }])).rejects.toThrow(config.NO_SERVER_MESSAGE);
    await expect(api.deleteRoute("central")).rejects.toThrow(config.NO_SERVER_MESSAGE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers an upload like a lost connection, so the phone keeps its fixes", async () => {
    const api = require("./api") as typeof import("./api");
    await expect(api.postTrackBatch({ v: 1 })).resolves.toEqual({ status: 0, json: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks the server the build was given", async () => {
    process.env.EXPO_PUBLIC_API_BASE_URL = "https://server.example.org/";
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ aircraft: [] }) });
    const config = require("./config") as typeof import("./config");
    const api = require("./api") as typeof import("./api");
    expect(config.SERVER_SOURCE).toBe("setting");
    await api.fetchAircraft({ lat: 40, lon: -74 }, 25);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/^https:\/\/server\.example\.org\/api\/aircraft\?/);
  });
});
