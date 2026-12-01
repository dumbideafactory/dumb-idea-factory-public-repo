/**
 * Where the app's data comes from, whatever server it talks to, and under which licence.
 * These lines are part of the app, so the "Data sources and licences" screen shows them
 * with no connection. The server adds its own list: the providers it is set up to use
 * (GET /api/version, "credits").
 */

/** One credit. A link, when there is one, opens in the browser. */
export interface FixedCredit {
  text: string;
  url: string | null;
}

export const FIXED_CREDITS: FixedCredit[] = [
  {
    text: "Aircraft categories (military, police, government): plane-alert-db, by the sdr-enthusiasts community. Open Database License (ODbL) 1.0.",
    url: "https://github.com/sdr-enthusiasts/plane-alert-db",
  },
  {
    text: "The public live map and the route lines: map data © OpenStreetMap contributors, Open Database License (ODbL).",
    url: "https://www.openstreetmap.org/copyright",
  },
  {
    text: "Aircraft photos: Planespotters.net. Each photo belongs to the photographer named under it.",
    url: "https://www.planespotters.net",
  },
  {
    text: "The map in this app is drawn by Apple Maps on iPhone and Google Maps on Android. They show their own credits on the map.",
    url: null,
  },
];

/** The licence of the app's own code. It must say what the project's licence file says. */
export const APP_LICENCE = "MIT";
