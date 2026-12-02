#!/usr/bin/env node
/**
 * Make the tracker's plan for your own drive: your start, your finish and your routes.
 *
 *   node server/scripts/team-route.mjs [--file <route file>] [--out <plan file>]
 *                                      [--cache <dir>] [--router <base url>] [--dry-run]
 *
 * WHAT IT DOES
 *   The tracker ships with a plan from New York to Los Angeles. A team that starts or finishes
 *   somewhere else writes its own drive in a short file, server/data/team-route.json (copy
 *   server/data/team-route.example.json; docs/your-route.md says how, in plain words):
 *   the start, the finish, and one or more routes, each a list of towns to pass through.
 *   This script turns that file into a plan file, server/data/team-plan.json, that the
 *   tracker reads when the setting TRACK_PLAN_FILE=data/team-plan.json is set.
 *
 *   1. It moves each point to the nearest road, with the router's nearest service, and says
 *      how far it moved it. A point far from any road is refused: the numbers are likely wrong.
 *   2. It draws each route along the roads, from the start through the towns to the finish,
 *      with the same code, the same router and the same checks as route-geometry.mjs.
 *   3. It measures each route's miles on the road it drew, and names the towns along it, so
 *      that the page can say "40 mi past Columbus" and a stop can be "near Tulsa".
 *   4. It writes the plan file, after the server's own validator has passed it.
 *
 * TIMES
 *   The file holds no times. The departure, the plan time and the stops are the tracker's
 *   usual settings: TRACK_DEPART, TRACK_PLAN_HOURS and TRACK_STOPS (docs/settings.md). Until
 *   TRACK_PLAN_HOURS is set, every route is planned at the moving pace of the plan that ships
 *   (its plan route's miles over its moving time).
 *
 * WHERE THE ROADS COME FROM
 *   From OpenStreetMap (© OpenStreetMap contributors, Open Database License 1.0), through a
 *   public OSRM server, as route-geometry.mjs explains in its header. Never from a commercial
 *   directions service (CONTRIBUTING.md, rule 4). The script is a polite client: one request
 *   at a time, more than a second apart, and every answer kept in the cache folder
 *   (server/.route-cache by default, which git ignores), so a second run asks for nothing new.
 *   It sends the router the coordinates of your points and nothing else.
 *
 * Exit status: 0 = the plan file is written (or would be, with --dry-run), 1 = a problem,
 * which is said in words, 2 = a wrong command.
 *
 * Plain Node, no packages, at the version server/package.json names: the validator is the
 * server's own code (src/livePlan.ts), loaded as it is.
 */
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_ROUTER, SOURCE, Stop, TEAM_RULES, askRouter, build, checkPlan, milesBetween, pointAtMile, round2, round5, serialise, validatorProblems } from "./route-geometry.mjs";

const SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_FILE = resolve(SERVER_DIR, "data/team-route.json");
const EXAMPLE_FILE = resolve(SERVER_DIR, "data/team-route.example.json");
const DEFAULT_OUT = resolve(SERVER_DIR, "data/team-plan.json");
const DEFAULT_CACHE = resolve(SERVER_DIR, ".route-cache");
const SHIPPED_PLAN = resolve(SERVER_DIR, "data/track-plan.json");

/** The start and the finish must lie this near a road, in metres; a town this near. */
const END_MAX_M = 300;
const TOWN_MAX_M = 2000;
/** A point moved further than this to reach a road is reported, in metres. */
const END_NOTE_M = 40;
/** A route shorter than this is refused: no car run is that short, and the plan's checks need some road. */
const MIN_MILES = 20;
/** The most routes a plan may have, and the most towns on one route. */
const MAX_ROUTES = 6;
const MAX_TOWNS = 40;
/** As ROUTE_ID in src/livePlan.ts. */
const ROUTE_ID = /^[a-z][a-z0-9-]{0,23}$/;
/** The longest short name for an end of the route bar ("NYC", "LA"). */
const MAX_LABEL = 12;
/** Line colours for the routes, in order: the plan that ships uses the first three. */
const COLORS = ["#4a87de", "#33a06a", "#cf6f28", "#a565d0", "#d0b84a", "#4ab8c9"];
/** US zones by their everyday names, for a team that does not know the zone's full name. */
const ZONE_NAMES = {
  eastern: "America/New_York",
  central: "America/Chicago",
  mountain: "America/Denver",
  arizona: "America/Phoenix",
  pacific: "America/Los_Angeles",
  alaska: "America/Anchorage",
  hawaii: "Pacific/Honolulu",
};
/** A departure for the file only: TRACK_DEPART replaces it, and without it the page shows a sample plan. */
const PLACEHOLDER_DEPART = Date.parse("2030-05-01T05:30:00Z");

const USAGE = `Make the tracker's plan for your own drive (docs/your-route.md)

  node server/scripts/team-route.mjs [--file <route file>] [--out <plan file>]
                                     [--cache <dir>] [--router <url>] [--dry-run]

  --file <file>   your route file (default server/data/team-route.json;
                  copy server/data/team-route.example.json to start one)
  --out <file>    the plan file to write (default server/data/team-plan.json)
  --cache <dir>   where the router's answers are kept (default server/.route-cache)
  --router <url>  the OSRM server (default ${DEFAULT_ROUTER})
  --dry-run       check and report, write nothing

Then set TRACK_PLAN_FILE=data/team-plan.json on your server.`;

class Usage extends Error {}
/** A problem with the team's file, said in words. */
const problem = (text) => {
  throw new Stop(text);
};
const isRec = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isText = (v) => typeof v === "string" && v.trim().length > 0;
const shown = (file) => relative(process.cwd(), file) || file;
const grouped = (n) => Math.round(n).toLocaleString("en-US");

function parseArgs(argv) {
  const o = { router: DEFAULT_ROUTER, file: DEFAULT_FILE, out: DEFAULT_OUT, cache: DEFAULT_CACHE, dryRun: false, help: false };
  let i = -1;
  while (++i < argv.length) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Usage(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--file") o.file = resolve(value());
    else if (a === "--out") o.out = resolve(value());
    else if (a === "--cache") o.cache = resolve(value());
    else if (a === "--router") o.router = value().replace(/\/+$/, "");
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Usage(`unknown option ${a} (--help lists them)`);
  }
  if (!/^https?:\/\/[^\s?#]+$/.test(o.router)) throw new Usage(`--router ${o.router} is not a server address`);
  return o;
}

// ───────────────────────────── the route file ─────────────────────────────

/** Where in the text a JSON error is, as a line number, for a person who edits the file by hand. */
function jsonProblem(text, e) {
  const at = /position (\d+)/.exec(e.message);
  if (!at) return e.message;
  const line = text.slice(0, Number(at[1])).split("\n").length;
  return `${e.message.replace(/ in JSON at position \d+.*$/, "")} near line ${line}. A missing or extra comma, or a missing quote mark, is the usual cause`;
}

function readRouteFile(file) {
  if (!existsSync(file)) {
    const hint = file === DEFAULT_FILE ? ` Copy ${shown(EXAMPLE_FILE)} to ${shown(DEFAULT_FILE)} and change it (docs/your-route.md says how).` : "";
    problem(`there is no route file at ${shown(file)}.${hint}`);
  }
  const text = readFileSync(file, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    problem(`${shown(file)} is not written right: ${jsonProblem(text, e)}`);
  }
  return parsed;
}

/**
 * "40.74412, -73.98021" (as Google Maps, Apple Maps or OpenStreetMap copy a place's
 * position), or { "lat": ..., "lon": ... }. Latitude first.
 */
function parseAt(at, what) {
  let lat;
  let lon;
  if (isRec(at) && isNum(at.lat) && isNum(at.lon)) [lat, lon] = [at.lat, at.lon];
  else if (typeof at === "string") {
    const m = /^\s*\(?\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*\)?\s*$/.exec(at);
    if (!m) problem(`${what}: "at" must be the two numbers of a position, latitude first, such as "40.74412, -73.98021". It is "${at}"`);
    [lat, lon] = [Number(m[1]), Number(m[2])];
  } else problem(`${what} needs "at": its position, latitude first, such as "40.74412, -73.98021"`);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) problem(`${what}: ${lat}, ${lon} is not a position. The latitude comes first and lies between -90 and 90`);
  return { lat, lon };
}

function parseZone(zone, what) {
  if (zone === undefined) return undefined;
  if (!isText(zone)) problem(`${what}: "zone" must be a time zone, such as "Eastern" or "America/New_York"`);
  const name = ZONE_NAMES[zone.trim().toLowerCase()] ?? zone.trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
  } catch {
    problem(`${what}: "${zone}" is not a time zone. Write Eastern, Central, Mountain, Arizona, Pacific, Alaska or Hawaii, or a full name such as "Europe/London"`);
  }
  return name;
}

function parseEnd(p, what) {
  if (!isRec(p)) problem(`the route file needs "${what}": its name and position`);
  if (!isText(p.name)) problem(`${what} needs a "name", such as "The garage, New York"`);
  const end = { name: p.name.trim(), ...parseAt(p.at, `${what} "${p.name}"`) };
  if (p.label !== undefined) {
    if (!isText(p.label) || p.label.trim().length > MAX_LABEL) problem(`${what}: "label" is the short name at that end of the page's route bar, ${MAX_LABEL} letters at most, such as "NYC"`);
    end.label = p.label.trim();
  }
  const zone = parseZone(p.zone, what);
  if (zone) end.zone = zone;
  return end;
}

/** A route's id from its name: "I-80 North" -> "i-80-north". */
function idOf(name) {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/^(?=[0-9])/, "r-")
    .slice(0, 24)
    .replace(/-+$/, "");
}

function parseRoutes(list) {
  if (!Array.isArray(list) || list.length === 0) problem('the route file needs "routes": a list with one route or more. The first is the one you plan to drive');
  if (list.length > MAX_ROUTES) problem(`the route file has ${list.length} routes; ${MAX_ROUTES} at most`);
  const ids = new Set();
  return list.map((r, n) => {
    const what = `route ${n + 1}`;
    if (!isRec(r) || !isText(r.name)) problem(`${what} needs a "name", such as "Central"`);
    const id = isText(r.id) ? r.id.trim() : idOf(r.name);
    if (!ROUTE_ID.test(id)) problem(`${what} "${r.name}": its short name "${id}" must be lower-case letters, digits and dashes, starting with a letter. Give the route an "id" such as "central"`);
    if (ids.has(id)) problem(`two routes have the short name "${id}". Give them names that differ, or an "id" each`);
    ids.add(id);
    const through = r.through ?? [];
    if (!Array.isArray(through)) problem(`${what} "${r.name}": "through" must be a list of places`);
    if (through.length > MAX_TOWNS) problem(`${what} "${r.name}" passes ${through.length} places; ${MAX_TOWNS} at most`);
    const names = new Set();
    const points = through.map((t, k) => {
      const where = `${what} "${r.name}", place ${k + 1}`;
      if (!isRec(t) || !isText(t.name)) problem(`${where} needs a "name", such as "Columbus, OH"`);
      if (names.has(t.name.trim())) problem(`${what} "${r.name}" passes "${t.name}" twice. Give the second one another name`);
      names.add(t.name.trim());
      // "road": true holds the line to a road there, and names no town.
      return { name: t.name.trim(), ...parseAt(t.at, `${where} "${t.name}"`), shape: t.road === true };
    });
    return { id, name: r.name.trim(), through: points };
  });
}

// ───────────────────────────── to the road ─────────────────────────────

/** The point moved to the nearest road the router knows, and how far it moved, in metres. */
async function toRoad(p, opts, maxM) {
  const url = `${opts.router}/nearest/v1/driving/${Number(p.lon.toFixed(6))},${Number(p.lat.toFixed(6))}?number=1`;
  const body = await askRouter(opts.router, opts.cache, url, `the road nearest to "${p.name}"`);
  const w = body.waypoints?.[0];
  if (!Array.isArray(w?.location) || !isNum(w.location[0]) || !isNum(w.location[1]) || !isNum(w.distance)) {
    problem(`the router's answer for the road nearest to "${p.name}" has no position`);
  }
  if (w.distance > maxM) {
    problem(
      `"${p.name}" (${p.lat}, ${p.lon}) is ${grouped(w.distance)} m from the nearest road; ${grouped(maxM)} m at most. ` +
        `Check its numbers: the latitude comes first, and a minus sign matters (west of Greenwich and south of the equator are negative).`
    );
  }
  return { ...p, lat: w.location[1], lon: w.location[0], movedM: w.distance, road: isText(w.name) ? w.name : null };
}

// ───────────────────────────── the plan ─────────────────────────────

/** Seconds per mile while moving on the plan that ships: its plan route's miles over its moving time. */
function shippedPace() {
  try {
    const plan = JSON.parse(readFileSync(SHIPPED_PLAN, "utf8"));
    const r = plan.routes.find((x) => x.id === plan.planRoute) ?? plan.routes[0];
    const [mi, s] = r.moving[r.moving.length - 1];
    if (isNum(mi) && isNum(s) && mi > 0 && s > 0) return s / mi;
  } catch {
    // Falls through.
  }
  return problem(`cannot read the moving pace of the plan that ships (${shown(SHIPPED_PLAN)})`);
}

/** The road mile of each town on a drawn line: the nearest point of the line after the town before. */
function townMiles(line, mi, towns) {
  const out = [];
  let from = 0;
  for (const t of towns) {
    let best = { i: -1, d: Infinity };
    for (let i = from; i < line.length; i++) {
      const d = milesBetween(t.lon, t.lat, line[i][0], line[i][1]);
      if (d < best.d) best = { i, d };
    }
    if (best.i < 0) continue;
    from = best.i;
    out.push({ name: t.name, mi: mi[best.i] });
  }
  return out;
}

function makePlan(team, way, built, opts, stamp) {
  const pace = shippedPace();
  const end = (p) => {
    const out = { name: p.name, lat: round5(p.lat), lon: round5(p.lon) };
    // The route bar's short name: the team's own, else the name up to its first comma.
    const own = p.name.split(",")[0].trim();
    out.label = p.label ?? (own.length > MAX_LABEL ? own.slice(0, MAX_LABEL) : own);
    if (p.zone) out.zone = p.zone;
    return out;
  };
  const routes = team.routes.map((t, n) => {
    const w = way.routes.find((x) => x.id === t.id);
    const { line, mi } = built.get(t.id);
    const movingS = Math.round(w.miles * pace);
    const towns = townMiles(line, mi, t.through.filter((p) => !p.shape)).filter((p) => p.mi > 0 && p.mi < w.miles);
    const places = [{ name: team.start.name, mi: 0 }, ...towns, { name: team.finish.name, mi: w.miles }];
    return { id: t.id, name: t.name, color: COLORS[n % COLORS.length], miles: w.miles, totalS: movingS, moving: [[0, 0], [w.miles, movingS]], stops: [], places, line, mi };
  });
  const first = routes[0];
  return {
    v: 1,
    rev: stamp,
    builtAt: stamp,
    source: { ...SOURCE, router: opts.router, generated: stamp },
    depart: PLACEHOLDER_DEPART,
    planRoute: first.id,
    totalS: first.totalS,
    start: end(team.start),
    finish: end(team.finish),
    places: first.places,
    routes,
  };
}

// ───────────────────────────── the run ─────────────────────────────

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  const raw = readRouteFile(opts.file);
  if (!isRec(raw)) problem(`${shown(opts.file)} must hold one object: { "start": ..., "finish": ..., "routes": [...] }`);
  const team = { start: parseEnd(raw.start, "start"), finish: parseEnd(raw.finish, "finish"), routes: parseRoutes(raw.routes) };
  if (milesBetween(team.start.lon, team.start.lat, team.finish.lon, team.finish.lat) < 1) problem("the start and the finish are less than a mile apart");

  console.log(`Moving each point to the nearest road (${opts.router}):`);
  const start = await toRoad({ ...team.start }, opts, END_MAX_M);
  const finish = await toRoad({ ...team.finish }, opts, END_MAX_M);
  for (const [what, p] of [
    ["start", start],
    ["finish", finish],
  ]) {
    const note = p.movedM > END_NOTE_M ? `  Check it on a map: is that the right road?` : "";
    console.log(`  ${what.padEnd(6)} ${p.name}: ${grouped(p.movedM)} m to ${p.road ?? "a road"}.${note}`);
  }
  // One at a time: the router is asked politely.
  for (const r of team.routes) {
    const onRoad = [];
    for (const t of r.through) onRoad.push(await toRoad(t, opts, t.shape ? END_MAX_M : TOWN_MAX_M));
    r.through = onRoad;
  }

  // The shape route-geometry.mjs draws from: start, the places, finish. Miles come from the road.
  const way = {
    start: { name: start.name, lat: start.lat, lon: start.lon },
    finish: { name: finish.name, lat: finish.lat, lon: finish.lon },
    routes: team.routes.map((r) => {
      const points = [
        { name: start.name, lat: start.lat, lon: start.lon, mi: 0, door: true },
        ...r.through.map((t) => ({ name: t.name, lat: t.lat, lon: t.lon, shape: t.shape })),
        { name: finish.name, lat: finish.lat, lon: finish.lon, mi: 0, door: true },
      ];
      return { id: r.id, miles: 0, points, detailUntil: 0, detailFrom: points.length - 1 };
    }),
  };
  console.log(`\nDrawing ${team.routes.length === 1 ? "the route" : `${team.routes.length} routes`} along the roads:`);
  const built = await build(way, { ...opts, quiet: true, milesFromRoad: true }, null);
  for (const r of way.routes) {
    if (r.miles < MIN_MILES) problem(`the route "${r.id}" is ${r.miles} miles long; ${MIN_MILES} at least`);
  }

  const stamp = new Date().toISOString();
  const plan = makePlan({ ...team, start: { ...team.start, ...start }, finish: { ...team.finish, ...finish } }, way, built, opts, stamp);
  // The road-holding points are checked on the line like the towns; only their miles are not pinned.
  const { bad } = checkPlan(plan, way, null, TEAM_RULES);
  const fromValidator = await validatorProblems(plan);
  if (fromValidator === null) problem("this Node cannot run the server's validator (src/livePlan.ts). Use the Node version that server/package.json names");
  bad.push(...fromValidator);
  if (bad.length) {
    console.log(`\nThe plan did NOT pass its checks, so nothing was written. ${bad.length} problem${bad.length === 1 ? "" : "s"}:`);
    for (const b of bad.slice(0, 20)) console.log(`  - ${b}`);
    return 1;
  }

  const hours = (s) => `${Math.floor(s / 3600)}:${String(Math.round((s % 3600) / 60)).padStart(2, "0")}`;
  for (const r of plan.routes) {
    const towns = r.places.slice(1, -1);
    console.log(`  ${r.name} (${r.id}): ${grouped(r.miles)} miles, ${r.line.length} points${towns.length ? `, through ${towns.map((t) => `${t.name.split(",")[0]} (mile ${grouped(t.mi)})`).join(", ")}` : ""}`);
  }
  console.log(`\nUntil you set TRACK_PLAN_HOURS, each route is planned at the pace of the plan that ships: ${hours(plan.routes[0].totalS)} of driving for ${plan.routes[0].name}, no stops.`);

  const out = serialise(plan);
  if (opts.dryRun) {
    console.log(`\n--dry-run: ${shown(opts.out)} not written (${Math.round(out.length / 1024)} KB).`);
    return 0;
  }
  writeFileSync(`${opts.out}.tmp`, out);
  renameSync(`${opts.out}.tmp`, opts.out);
  const setting = relative(SERVER_DIR, opts.out).startsWith("..") ? opts.out : relative(SERVER_DIR, opts.out);
  console.log(`\nWritten: ${shown(opts.out)} (${Math.round(out.length / 1024)} KB).`);
  console.log("Next:");
  console.log(`  1. Try it:  node server/scripts/track-plan.mjs TRACK_PLAN_FILE=${setting}`);
  console.log(`  2. Commit the file, and set TRACK_PLAN_FILE=${setting} on your server (docs/your-route.md).`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    if (e instanceof Usage) {
      console.error(`team-route: ${e.message}\n\n${USAGE}`);
      process.exitCode = 2;
    } else if (e instanceof Stop) {
      console.error(`\nteam-route: ${e.message}`);
      process.exitCode = 1;
    } else throw e;
  }
);
