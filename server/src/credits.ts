/**
 * Who the data comes from: the providers this server is set up to use, for the app's "Data
 * sources and licences" screen (GET /api/version carries the list). Which providers are in use
 * depends on the server's own settings, so only the server can say. No counts and no keys: a
 * name, what the app uses it for, and where to read more.
 */
export interface Credit {
  id: string;
  name: string;
  /** What the app uses it for. */
  use: string;
  /** Always https://, the only kind of link the app opens. */
  url: string;
}

/** Which providers are configured, as index.ts works it out from the settings. */
export interface CreditFlags {
  adsbx: boolean;
  aeroapi: boolean;
  appleMaps: boolean;
  tomtom: boolean;
  here: boolean;
  waze: boolean;
  weather: boolean;
  googleRoutes: boolean;
}

/** Every credit there can be, in the order the app shows them, each under the flag that turns it on. */
const CREDITS: readonly (readonly [keyof CreditFlags, Credit])[] = [
  ["adsbx", { id: "adsbx", name: "ADS-B Exchange", use: "Live aircraft positions", url: "https://www.adsbexchange.com" }],
  ["aeroapi", { id: "aeroapi", name: "FlightAware AeroAPI", use: "Flight routes and airlines", url: "https://www.flightaware.com" }],
  ["appleMaps", { id: "applemaps", name: "Apple Maps", use: "Place search and driving directions", url: "https://www.apple.com/maps/" }],
  ["tomtom", { id: "tomtom", name: "TomTom", use: "Road incidents, traffic speeds and fuel stations", url: "https://www.tomtom.com" }],
  ["here", { id: "here", name: "HERE", use: "Road incidents", url: "https://www.here.com" }],
  // The reports come through a third-party service, not from Waze itself, so the credit says
  // that and does not read as Waze's own, or as an endorsement. It says nothing about anyone's
  // licence: the project cannot know that.
  [
    "waze",
    {
      id: "waze",
      name: "Waze, through a third-party service",
      use: "Police and hazard reports from drivers. Not affiliated with or endorsed by Waze.",
      url: "https://www.waze.com",
    },
  ],
  ["weather", { id: "weather", name: "Visual Crossing", use: "Weather history and forecast", url: "https://www.visualcrossing.com" }],
  ["googleRoutes", { id: "google", name: "Google Maps Platform", use: "Usual traffic for a planned departure", url: "https://mapsplatform.google.com" }],
];

/** The providers this server is set up to use, in this order. No counts, no keys. */
export function creditsFor(on: CreditFlags): Credit[] {
  return CREDITS.filter(([flag]) => on[flag] === true).map(([, credit]) => ({ ...credit }));
}
