/**
 * The credits GET /api/version carries for the app's "Data sources and licences" screen.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { creditsFor, type CreditFlags } from "./credits.js";

const OFF: CreditFlags = {
  adsbx: false,
  aeroapi: false,
  appleMaps: false,
  tomtom: false,
  here: false,
  waze: false,
  weather: false,
  googleRoutes: false,
};
/** The id each flag turns on, in the order the credits come. */
const IDS: [keyof CreditFlags, string][] = [
  ["adsbx", "adsbx"],
  ["aeroapi", "aeroapi"],
  ["appleMaps", "applemaps"],
  ["tomtom", "tomtom"],
  ["here", "here"],
  ["waze", "waze"],
  ["weather", "weather"],
  ["googleRoutes", "google"],
];

test("no provider configured: no credits", () => {
  assert.deepEqual(creditsFor(OFF), []);
});

test("each provider alone gives its own credit and no other", () => {
  for (const [flag, id] of IDS) {
    const credits = creditsFor({ ...OFF, [flag]: true });
    assert.deepEqual(credits.map((c) => c.id), [id], flag);
  }
});

test("all of them: eight, in order, each a name, a use and an https:// link, and nothing else", () => {
  const all = Object.fromEntries(IDS.map(([flag]) => [flag, true])) as unknown as CreditFlags;
  const credits = creditsFor(all);
  assert.deepEqual(credits.map((c) => c.id), IDS.map(([, id]) => id));
  for (const c of credits) {
    assert.deepEqual(Object.keys(c).sort(), ["id", "name", "url", "use"], c.id);
    for (const value of Object.values(c)) assert.ok(typeof value === "string" && value !== "", c.id);
    assert.match(c.url, /^https:\/\//, c.id);
  }
  assert.deepEqual(credits[0], { id: "adsbx", name: "ADS-B Exchange", use: "Live aircraft positions", url: "https://www.adsbexchange.com" });
});

test("the Waze credit names the service in between and says Waze has not endorsed the app", () => {
  const [waze] = creditsFor({ ...OFF, waze: true });
  assert.deepEqual(waze, {
    id: "waze",
    name: "Waze, through a third-party service",
    use: "Police and hazard reports from drivers. Not affiliated with or endorsed by Waze.",
    url: "https://www.waze.com",
  });
});

test("a credit handed out cannot change the next answer", () => {
  const first = creditsFor({ ...OFF, here: true });
  first[0].name = "changed";
  assert.equal(creditsFor({ ...OFF, here: true })[0].name, "HERE");
});
