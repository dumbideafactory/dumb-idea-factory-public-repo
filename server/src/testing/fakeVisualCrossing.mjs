/**
 * Test-only preload (`node --import <this file>`): replaces global fetch inside a SPAWNED
 * test server with a fake Visual Crossing, so the HTTP integration tests can drive the
 * live-forecast path end to end with zero outbound calls. A request to any other host is
 * refused, which keeps the suite's "nothing leaves the machine" property honest.
 *
 * It answers the Timeline endpoint the way the real one does for the two requests the
 * server makes: one row per requested day; a forecast request (the one that asks for the
 * `source` element) is billed as a single record, a history request as one per day.
 * Never loaded by the production server.
 */
const DAY_MS = 86_400_000;

globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  if (url.hostname !== "weather.visualcrossing.com")
    throw new Error(`test server: unexpected outbound request to ${url.hostname}`);
  const [where, start, end] = url.pathname.split("/timeline/")[1].split("/");
  const tzoffset = Math.round(Number(where.split(",")[1]) / 15); // hours from UTC, as the API reports
  const forecast = (url.searchParams.get("elements") ?? "").includes("source");
  const days = [];
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += DAY_MS)
    days.push({
      datetime: new Date(t).toISOString().slice(0, 10),
      tempmin: 6,
      precip: 0,
      snow: 0,
      windspeed: 12,
      visibility: 16,
      ...(forecast ? { source: "fcst" } : {}),
    });
  await new Promise((resolve) => setTimeout(resolve, 2)); // a little latency, like an upstream
  return new Response(JSON.stringify({ queryCost: forecast ? 1 : days.length, tzoffset, days }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};
