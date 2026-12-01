import { test } from "node:test";
import assert from "node:assert/strict";
import { localAt, sunAt, sunRiseSet, zoneAbbrAt, zoneAt } from "./liveLocal.js";
import { loadTrackPlan } from "./livePlan.js";

const MIN = 60_000;
/** Thu 26 Nov 2026 12:00 Eastern (standard time everywhere in the US). */
const RUN_NOON = Date.UTC(2026, 10, 26, 17, 0, 0);

test("zoneAbbrAt: towns on and near the three routes", () => {
  const cases: [string, number, number, string][] = [
    ["New York", 40.71, -74.0, "ET"],
    ["Columbus OH", 39.96, -83.0, "ET"],
    ["Indianapolis", 39.77, -86.16, "ET"],
    ["Terre Haute IN", 39.47, -87.41, "ET"],
    ["Effingham IL", 39.12, -88.54, "CT"],
    ["St. Louis", 38.63, -90.2, "CT"],
    ["Oklahoma City", 35.47, -97.52, "CT"],
    ["Amarillo TX", 35.19, -101.83, "CT"],
    ["Tucumcari NM", 35.17, -103.72, "MT"],
    ["Albuquerque", 35.08, -106.65, "MT"],
    ["Flagstaff", 35.2, -111.65, "MT"],
    ["Kingman AZ", 35.19, -114.05, "MT"],
    ["Needles CA", 34.848, -114.614, "PT"],
    ["Barstow CA", 34.9, -117.02, "PT"],
    ["Redondo Beach", 33.85, -118.39, "PT"],
    // Northern route (I-80 / I-76 / I-70 / I-15)
    ["South Bend IN", 41.68, -86.25, "ET"],
    ["Gary IN", 41.59, -87.35, "CT"],
    ["Chicago", 41.88, -87.63, "CT"],
    ["North Platte NE", 41.12, -100.77, "CT"],
    ["Ogallala NE", 41.13, -101.72, "MT"],
    ["Denver", 39.74, -104.99, "MT"],
    ["St. George UT", 37.1, -113.58, "MT"],
    ["Mesquite NV", 36.8, -114.07, "PT"],
    ["Las Vegas", 36.17, -115.14, "PT"],
    // Southern route (I-81 / I-40)
    ["Roanoke VA", 37.27, -79.94, "ET"],
    ["Knoxville", 35.96, -83.92, "ET"],
    ["Crossville TN", 35.95, -85.03, "CT"],
    ["Nashville", 36.16, -86.78, "CT"],
    ["Memphis", 35.15, -90.05, "CT"],
    ["Little Rock", 34.75, -92.29, "CT"],
    ["Dallas", 32.78, -96.8, "CT"],
    ["Pecos TX", 31.42, -103.49, "CT"],
    ["Van Horn TX", 31.04, -104.83, "CT"],
    ["Sierra Blanca TX", 31.17, -105.36, "MT"],
    ["El Paso", 31.76, -106.49, "MT"],
    ["Las Cruces NM", 32.32, -106.76, "MT"],
    ["Hobbs NM", 32.7, -103.14, "MT"],
    ["Phoenix", 33.45, -112.07, "MT"],
    ["Quartzsite AZ", 33.66, -114.23, "MT"],
    ["Blythe CA", 33.61, -114.6, "PT"],
  ];
  for (const [name, lat, lon, want] of cases) assert.equal(zoneAbbrAt(lat, lon), want, name);
});

test("zoneAt: standard time during the run, daylight time in summer, Arizona never shifts", () => {
  assert.deepEqual(zoneAt(40.71, -74.0, RUN_NOON), { offsetMin: -300, abbr: "ET" });
  assert.deepEqual(zoneAt(38.63, -90.2, RUN_NOON), { offsetMin: -360, abbr: "CT" });
  assert.deepEqual(zoneAt(35.08, -106.65, RUN_NOON), { offsetMin: -420, abbr: "MT" });
  assert.deepEqual(zoneAt(33.85, -118.39, RUN_NOON), { offsetMin: -480, abbr: "PT" });
  const july = Date.UTC(2026, 6, 1, 18, 0, 0);
  assert.deepEqual(zoneAt(40.71, -74.0, july), { offsetMin: -240, abbr: "ET" });
  assert.deepEqual(zoneAt(33.85, -118.39, july), { offsetMin: -420, abbr: "PT" });
  assert.deepEqual(zoneAt(35.2, -111.65, july), { offsetMin: -420, abbr: "MT" }, "Flagstaff stays on MST");
  assert.deepEqual(zoneAt(35.08, -106.65, july), { offsetMin: -360, abbr: "MT" }, "Albuquerque shifts");
});

test("zoneAt: the 2026 daylight-time switchovers happen at 2 AM local", () => {
  // Sunday 8 March 2026, 02:00 EST = 07:00 UTC.
  const spring = Date.UTC(2026, 2, 8, 7, 0, 0);
  assert.equal(zoneAt(40.71, -74.0, spring - MIN).offsetMin, -300);
  assert.equal(zoneAt(40.71, -74.0, spring).offsetMin, -240);
  // Sunday 1 November 2026, 02:00 EDT = 06:00 UTC.
  const autumn = Date.UTC(2026, 10, 1, 6, 0, 0);
  assert.equal(zoneAt(40.71, -74.0, autumn - MIN).offsetMin, -240);
  assert.equal(zoneAt(40.71, -74.0, autumn).offsetMin, -300);
  // Pacific switches three hours later in UTC terms.
  assert.equal(zoneAt(33.85, -118.39, autumn + 2 * 60 * MIN).offsetMin, -420);
  assert.equal(zoneAt(33.85, -118.39, autumn + 3 * 60 * MIN).offsetMin, -480);
});

test("the rule agrees with the platform's zones on the 15th of every month of 2027", () => {
  const offsetIn = (zone: string, t: number): number => {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
      .formatToParts(t)
      .find((p) => p.type === "timeZoneName")?.value;
    const m = /^GMT([+-])(\d\d):(\d\d)$/.exec(name ?? "");
    assert.ok(m, `${zone}: ${name}`);
    return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
  };
  const places: [string, number, number][] = [
    ["America/New_York", 40.71, -74.0],
    ["America/Chicago", 41.88, -87.63],
    ["America/Denver", 39.74, -104.99],
    ["America/Phoenix", 33.45, -112.07],
    ["America/Los_Angeles", 34.05, -118.24],
  ];
  for (let month = 0; month < 12; month++) {
    const noon = Date.UTC(2027, month, 15, 17, 0, 0);
    for (const [zone, lat, lon] of places) {
      assert.equal(zoneAt(lat, lon, noon).offsetMin, offsetIn(zone, noon), `${zone} on ${new Date(noon).toISOString().slice(0, 10)}`);
    }
  }
});

test("every route in the plan crosses the zones in order, with exactly three changes", () => {
  const plan = loadTrackPlan({ fresh: true });
  assert.ok(plan, "track-plan.json loads");
  const order = ["ET", "CT", "MT", "PT"];
  for (const route of plan.routes) {
    const seen: string[] = [];
    const changesAt: string[] = [];
    route.line.forEach(([lon, lat], i) => {
      const z = zoneAbbrAt(lat, lon);
      if (seen[seen.length - 1] !== z) {
        seen.push(z);
        changesAt.push(`${z}@${Math.round(route.mi[i])}`);
      }
    });
    assert.deepEqual(seen, order, `${route.id}: ${changesAt.join(" ")}`);
  }
});

test("sunRiseSet: New York and Los Angeles on the run's dates, within a few minutes", () => {
  // New York, Thu 26 Nov 2026: sunrise about 6:56 AM EST, sunset about 4:31 PM EST.
  const ny = sunRiseSet(40.71, -74.0, RUN_NOON);
  assert.ok(ny);
  assert.ok(Math.abs(ny.rise - Date.UTC(2026, 10, 26, 11, 56)) <= 5 * MIN, new Date(ny.rise).toISOString());
  assert.ok(Math.abs(ny.set - Date.UTC(2026, 10, 26, 21, 31)) <= 5 * MIN, new Date(ny.set).toISOString());
  // Los Angeles, Fri 27 Nov 2026: sunrise about 6:38 AM PST, sunset about 4:44 PM PST.
  const la = sunRiseSet(34.05, -118.24, Date.UTC(2026, 10, 27, 20, 0, 0));
  assert.ok(la);
  assert.ok(Math.abs(la.rise - Date.UTC(2026, 10, 27, 14, 38)) <= 5 * MIN, new Date(la.rise).toISOString());
  assert.ok(Math.abs(la.set - Date.UTC(2026, 10, 28, 0, 44)) <= 5 * MIN, new Date(la.set).toISOString());
});

test("sunAt: daylight flag and the next sunrise or sunset, around the clock", () => {
  const ny = sunRiseSet(40.71, -74.0, RUN_NOON);
  assert.ok(ny);
  const noon = sunAt(40.71, -74.0, RUN_NOON);
  assert.equal(noon.daylight, true);
  assert.equal(noon.nextSun, ny.set);
  // 1:30 AM Eastern, as the car leaves: dark, and the next event is that morning's sunrise.
  const depart = sunAt(40.71, -74.0, Date.UTC(2026, 10, 26, 6, 30, 0));
  assert.equal(depart.daylight, false);
  assert.equal(depart.nextSun, ny.rise);
  // 9 PM Eastern: dark, next event is tomorrow's sunrise (about a minute later than today's).
  const evening = sunAt(40.71, -74.0, Date.UTC(2026, 10, 27, 2, 0, 0));
  assert.equal(evening.daylight, false);
  assert.ok(evening.nextSun !== null && evening.nextSun > ny.set);
  assert.ok(Math.abs(evening.nextSun - (ny.rise + 24 * 60 * MIN)) <= 3 * MIN);
  // Exactly at sunset the sun counts as down; a minute before, up.
  assert.equal(sunAt(40.71, -74.0, ny.set).daylight, false);
  assert.equal(sunAt(40.71, -74.0, ny.set - MIN).daylight, true);
  // The flag flips exactly once across each event, minute by minute over 48 hours.
  let flips = 0;
  let prev = sunAt(35.2, -111.65, RUN_NOON).daylight;
  for (let m = 1; m <= 48 * 60; m++) {
    const d = sunAt(35.2, -111.65, RUN_NOON + m * MIN);
    if (d.daylight !== prev) flips++;
    assert.ok(d.nextSun !== null && d.nextSun > RUN_NOON + m * MIN);
    prev = d.daylight;
  }
  assert.equal(flips, 4);
});

test("localAt: one object for the feed, null for a bad position", () => {
  const l = localAt(39.96, -83.0, Date.UTC(2026, 10, 26, 14, 42, 0)); // 9:42 AM in Columbus
  assert.ok(l);
  assert.equal(l.abbr, "ET");
  assert.equal(l.offsetMin, -300);
  assert.equal(l.daylight, true);
  assert.ok(l.nextSun !== null);
  const sunsetLocalHour = new Date(l.nextSun + l.offsetMin * MIN).getUTCHours();
  assert.equal(sunsetLocalHour, 17, "sunset in Columbus is a little after 5 PM");
  assert.equal(localAt(Number.NaN, -83, RUN_NOON), null);
  assert.equal(localAt(91, -83, RUN_NOON), null);
  assert.equal(localAt(40, -200, RUN_NOON), null);
  assert.equal(localAt(40, -83, Number.POSITIVE_INFINITY), null);
});
