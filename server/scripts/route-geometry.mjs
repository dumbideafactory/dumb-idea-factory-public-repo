#!/usr/bin/env node
/**
 * Draw the route lines of a plan file from OpenStreetMap data.
 *
 *   node server/scripts/route-geometry.mjs [--plan <plan file>]... [--waypoints <file>]
 *                                          [--cache <dir>] [--router <base url>]
 *                                          [--write] [--check] [--not-from <old plan file>]...
 *
 * WHAT IT DOES
 *   A plan file (server/data/track-plan.json; its format is TrackPlan in src/liveTypes.ts)
 *   holds a line for each route: points as [lon, lat], and the road mile of every point.
 *   This script draws those lines again. It reads the via points of each route from
 *   server/data/route-waypoints.json and asks an OSRM routing server for the road from each
 *   via to the next. It joins the answers into one line per route with the road distance to
 *   every point, lays the plan's miles along that distance, and thins the line.
 *   In a plan file it replaces the lines, their miles, each stop's position and the two end
 *   points, and it adds a "source" block that names the data and its licence. The plan's
 *   times, miles, stops, places and names are not touched: the script checks that before it
 *   writes anything.
 *
 * WHY
 *   The lines are published, so they must come from data that may be published. These come
 *   from OpenStreetMap (© OpenStreetMap contributors, Open Database License 1.0). Never draw
 *   them with a commercial directions service (Apple, Google, Mapbox, HERE, TomTom, Esri and
 *   the like): their terms do not allow the result to be republished. Wherever the lines are
 *   shown or shipped, credit "© OpenStreetMap contributors".
 *
 * A POLITE CLIENT
 *   The public OSRM servers are run for everyone and ask for light use. So:
 *   - one request at a time, and more than a second between two requests;
 *   - a User-Agent that says what this is;
 *   - each distinct leg is asked for once, however many routes share it;
 *   - with --cache <dir> every answer is kept on disk, so a second run asks for nothing and
 *     draws the same lines. Without it the answers last for one run only;
 *   - after three answers of 429 or 5xx in a row the script stops. Do not start it again at
 *     once.
 *   The default server is https://router.project-osrm.org. A second door to the same service
 *   is https://routing.openstreetmap.de/routed-car (--router). Use one server for a whole
 *   build: the map data changes, and legs fetched on different days may not meet. Behind an
 *   HTTPS proxy, run Node 22.21 or later with NODE_USE_ENV_PROXY=1.
 *
 * MILES
 *   Miles are kept, not measured anew. A via with "mi" in the waypoints file is a pin: its
 *   place on the road keeps exactly that mile. The start is mile 0 and the finish is the
 *   route's "miles". Between two pins the router's road distance is scaled evenly, so a stop,
 *   a place or a pace knot that the plan stores by mile stays on the same piece of road.
 *   Two pins whose miles are more than 3% from the road between them are refused.
 *
 * THINNING
 *   The router gives far more points than a plan file needs. Each distinct leg is thinned
 *   once, and a leg two routes share is the same points in both. The plan-file test
 *   (src/livePlan.test.ts) holds every segment that is kept to its road miles: within 4% (and
 *   0.011 mile) of its straight length. So a straight piece may stand for a stretch of road
 *   only while the two are that close. The same test wants the whole line 1% to 4% shorter
 *   than its miles, as a line of straight pieces that cut the bends is.
 *   - Near both ends ("detail" in the waypoints file) the streets are kept: a point is dropped
 *     only when the stored line passes within a quarter of a metre of it.
 *   - In between, each straight piece reaches as far along the road as it can, up to 5 miles,
 *     while it keeps within 3.75% of its road miles (4% less what rounding the miles can use)
 *     and within 0.3 mile of the road. That is a point every few miles on a straight road and
 *     one every few hundred yards on a winding one, and it is what makes the line short enough.
 *   - In between, loops and spurs are left out: they are not drawn and not counted in the
 *     miles. The engine reads a car's mile from the nearest part of the line, so a line that
 *     runs back over itself gives a car near it the wrong mile. A loop is road that comes back
 *     within 60 m of where it was 400 m of road or more before, as a cloverleaf ramp does: the
 *     line goes straight across. A spur is the road to a city centre and back the same way:
 *     the line turns where the two meet, and the city's pin stands there. A spur is left as it
 *     is where its leg is shared with a route that goes on another way.
 *
 * WHAT IS WRITTEN (--write)
 *   Nothing is written unless every check passes. A plan file whose lines would not change is
 *   left alone, so a second run changes nothing. A file that does change gets a new "rev" and
 *   "builtAt" (the time of the run). Without --write the script only reports.
 *
 * CHECKING A FILE (--check)
 *   Reads the plan files as they are and fetches nothing. It checks the structure the server's
 *   validator wants, the totals, every pin at its mile, the spacing rules of the test, that
 *   shared legs are the same points, every stop and the "source" block, and it reports the
 *   points and spacing of every line.
 *
 * LINES THAT MAY NOT BE PUBLISHED (--not-from)
 *   Two maps of one street corner can fall on the same five decimals by chance. With
 *   --not-from <old plan file> no such pair is kept: where a router point would equal a point
 *   of the old file, the point a few metres before it on the router's own line is taken
 *   instead. A router point whose fifth decimal is 0 is written with four, so the old points
 *   rounded and cut to four decimals are barred too. --check fails if the plan file shares a
 *   coordinate pair with an old file in any of these forms, and reports how far each new line
 *   runs from the old one. The old file is only compared with: nothing is ever copied from it.
 *
 * REDRAWING A VARIANT
 *   A variant keeps the plan's miles. Each route's "miles" in the waypoints file must be the
 *   plan file's, and the road between two pins, start and finish included, must be within 3%
 *   of their miles (see MILES). A route of another length needs a new plan file (its miles,
 *   stops, places and times), and this script does not make one.
 *   1. Edit server/data/route-waypoints.json. A city is a via at its centre. To hold the line
 *      to one road where the router would choose another, add a via with "shape": true. Put
 *      it on plain road, on the carriageway that runs your way, and not inside a junction:
 *      a via on the wrong side makes the router turn round and come back. Ask the router's
 *      own nearest service for the point (/nearest/v1/driving/{lon},{lat}?bearings=...) and
 *      check the road name it answers with. The start and finish are also written in
 *      server/scripts/lib/track-rules.mjs (the preflight says NO-GO when a line ends more
 *      than 0.3 mi from them), server/src/livePlan.test.ts and app/src/config.ts (the app's
 *      finish). If you move either, change it there too.
 *   2. Give "mi" to the vias whose plan mile you know, and leave it out elsewhere.
 *   3. Run the script with --cache <dir> and without --write, and read the report. Then run
 *      it with --write and the same --cache, so that no leg is fetched again. Then --check,
 *      then "npm test" in server/.
 *
 * Plain Node, no dependencies.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PLAN = resolve(SERVER_DIR, "data/track-plan.json");
const DEFAULT_WAYPOINTS = resolve(SERVER_DIR, "data/route-waypoints.json");
const DEFAULT_ROUTER = "https://router.project-osrm.org";

// ───────────────────────────── the polite client ─────────────────────────────

const USER_AGENT = "route-geometry script, open-source trip tracker, one-off run";
/** A little over a second, from the end of one answer to the start of the next request. */
const REQUEST_GAP_MS = 1100;
const REQUEST_TIMEOUT_MS = 180_000;
/** This many answers of 429 or 5xx in a row and the run stops. */
const FAILS_BEFORE_STOP = 3;
/** Wait this long, times the failures so far, before asking a busy server again. */
const BACKOFF_MS = 15_000;

// ───────────────────────────── numbers the lines are held to ─────────────────────────────

const M_PER_MI = 1609.344;
/** The sphere of the server's own haversineNm (src/cache.ts): a length here is the length its tests work out. */
const EARTH_MI = (3440.065 * 1852) / M_PER_MI;
const DEG = Math.PI / 180;

/** What src/livePlan.test.ts asks of every line. --check applies exactly these. */
const TEST = { segRel: 0.04, segAbs: 0.011, maxGapMi: 9, ratioMin: 1.01, ratioMax: 1.04 };

/**
 * Detail legs: a point is dropped while the stored line passes this near it, in metres.
 * Five decimals of a degree are about a metre, so rounding alone moves a point by up to half
 * a metre: a point a quarter of a metre off the line adds nothing that the file can show.
 */
const DETAIL_KEEP_M = 0.25;
/** Detail legs: no segment longer than this, so a long straight still has points on it. */
const DETAIL_MAX_GAP_MI = 1;
/**
 * A segment's road miles and its straight length may differ by this share of the straight
 * length, plus BAND_SLACK_MI. The test allows 4% plus 0.011 mile; rounding the miles of the
 * two ends to two places can use 0.01 of that. The fixed part matters on segments a few
 * yards long, where rounding a coordinate to five decimals moves the straight length most.
 */
const BAND = 0.0375;
const BAND_SLACK_MI = 0.0005;
/** Thinned legs: the longest segment. The test allows under 9. */
const THIN_MAX_GAP_MI = 5;
/** Thinned legs: the stored line stays this near every road point it stands for, in miles. */
const THIN_MAX_OFF_MI = 0.3;
/** Pins are refused when the miles between them are this far from the road distance. */
const PIN_BAND = 0.03;

/**
 * Loops in thinned legs: road that comes back within LOOP_NEAR_M of a point it passed
 * LOOP_MIN_ROAD_M or more of road before. The engine tests nudge a car up to 40 m off the
 * line and want its mile within a quarter mile (402 m), so two parts of a line 80 m apart
 * must not be more than that much road apart. A loop is looked for over LOOP_MAX_ROAD_M.
 */
const LOOP_NEAR_M = 60;
const LOOP_MIN_ROAD_M = 400;
const LOOP_MAX_ROAD_M = 3000;
/** Spurs at a city via: the way out runs within SPUR_NEAR_M of the way in, for SPUR_MIN_M at least. */
const SPUR_NEAR_M = 40;
const SPUR_MIN_M = 30;
const SPUR_STEP_M = 5;

/** A via that only holds a road must lie on it; a city centre may be this far from a road. In metres. */
const SHAPE_SNAP_MAX_M = 5;
const CITY_SNAP_MAX_M = 200;
/** --check: a city's pin stands within this of the city's point (a spur may be left out). In metres. */
const CITY_PASS_MAX_M = 1000;
/** --not-from: how far back along the router's line to look for another point, in metres. */
const STEP_BACK_M = [2, 4, 6, 8];

const SOURCE = {
  geometry: "OpenStreetMap contributors",
  licence: "ODbL-1.0",
  licenceUrl: "https://opendatacommons.org/licenses/odbl/1-0/",
  attribution: "© OpenStreetMap contributors",
};

// ───────────────────────────── small helpers ─────────────────────────────

class Stop extends Error {}
const fail = (text) => {
  throw new Stop(text);
};
const round5 = (x) => Math.round(x * 1e5) / 1e5;
const round2 = (x) => Math.round(x * 100) / 100;
const last = (xs) => xs[xs.length - 1];
const fmt = (x, places = 2) => (Number.isFinite(x) ? x.toFixed(places) : String(x));
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isText = (v) => typeof v === "string" && v.length > 0;
const isRec = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const pairKey = (lon, lat) => `${lon},${lat}`;
const shown = (file) => relative(process.cwd(), file) || file;

/** Great-circle miles between two points, as the server measures them. */
function milesBetween(lonA, latA, lonB, latB) {
  const dLat = (latB - latA) * DEG;
  const dLon = (lonB - lonA) * DEG;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(latA * DEG) * Math.cos(latB * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_MI * Math.asin(Math.min(1, Math.sqrt(h)));
}
const metresBetween = (lonA, latA, lonB, latB) => milesBetween(lonA, latA, lonB, latB) * M_PER_MI;

/**
 * Miles from point P to the straight piece A-B. Flat-earth arithmetic round P, which is exact
 * enough for pieces of a few miles and far cheaper than a great-circle formula.
 */
function milesOff(lonP, latP, lonA, latA, lonB, latB) {
  const kx = Math.cos(latP * DEG) * EARTH_MI * DEG;
  const ky = EARTH_MI * DEG;
  const ax = (lonA - lonP) * kx;
  const ay = (latA - latP) * ky;
  const dx = (lonB - lonA) * kx;
  const dy = (latB - latA) * ky;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

const readJson = (file, what) => {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    fail(`cannot read ${what} ${shown(file)}: ${e.code ?? e.message}`);
  }
  try {
    return { text, json: JSON.parse(text) };
  } catch (e) {
    return fail(`${what} ${shown(file)} is not JSON: ${e.message}`);
  }
};

// ───────────────────────────── options ─────────────────────────────

const HELP = `Draw the route lines of a plan file from OpenStreetMap data.

  node server/scripts/route-geometry.mjs [--plan <plan file>]... [--waypoints <file>]
                                         [--cache <dir>] [--router <base url>]
                                         [--write] [--check] [--not-from <old plan file>]...

  --plan <file>       a plan file to redraw; may be given more than once
                      (default server/data/track-plan.json)
  --waypoints <file>  the via points (default server/data/route-waypoints.json)
  --cache <dir>       keep router answers here, so that a second run asks for nothing
                      (default: none; answers last for one run)
  --router <url>      the OSRM server (default ${DEFAULT_ROUTER})
  --write             write the plan files; without it the script only reports
  --check             check the plan files as they are and fetch nothing; with --write,
                      after writing
  --not-from <file>   a plan file whose coordinates must not appear in the new one; may be
                      given more than once. --check also reports how far the lines moved

Without --write and --check: build the lines, report, write nothing.
The header of this script says why and how.`;

function parseArgs(argv) {
  const o = { plans: [], notFrom: [], waypoints: DEFAULT_WAYPOINTS, cache: null, router: DEFAULT_ROUTER, write: false, check: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) fail(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--plan") o.plans.push(resolve(value()));
    else if (a === "--waypoints") o.waypoints = resolve(value());
    else if (a === "--cache") o.cache = resolve(value());
    else if (a === "--router") o.router = value().replace(/\/+$/, "");
    else if (a === "--not-from") o.notFrom.push(resolve(value()));
    else if (a === "--write") o.write = true;
    else if (a === "--check") o.check = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else fail(`unknown option ${a} (--help lists them)`);
  }
  if (o.plans.length === 0) o.plans.push(DEFAULT_PLAN);
  if (!/^https?:\/\/[^\s?#]+$/.test(o.router)) fail(`--router ${o.router} is not a server address`);
  for (const p of o.plans) if (o.notFrom.includes(p)) fail(`${shown(p)} is given as --plan and as --not-from`);
  return o;
}

// ───────────────────────────── the waypoints file ─────────────────────────────

/**
 * Read and check the via points. Returns { start, finish, routes: [{ id, miles, points,
 * detailUntil, detailFrom }] }, where points is start, the vias, finish, and the two detail
 * numbers are indexes into points (legs before the first and from the second keep the streets).
 */
function readWaypoints(file) {
  const { json: w } = readJson(file, "the waypoints file");
  const where = shown(file);
  const point = (p, what) => {
    if (!isRec(p) || !isText(p.name)) fail(`${where}: ${what} needs a name`);
    if (!isNum(p.lat) || Math.abs(p.lat) > 90 || !isNum(p.lon) || Math.abs(p.lon) > 180) fail(`${where}: ${what} "${p.name}" needs lat and lon`);
    return p;
  };
  if (!isRec(w)) fail(`${where} is not an object`);
  const start = point(w.start, "start");
  const finish = point(w.finish, "finish");
  if (!Array.isArray(w.routes) || w.routes.length === 0) fail(`${where}: routes must be a list`);
  const routes = w.routes.map((r, n) => {
    if (!isRec(r) || !isText(r.id)) fail(`${where}: route ${n} needs an id`);
    if (!isNum(r.miles) || r.miles <= 0) fail(`${where}: ${r.id} needs miles`);
    if (!Array.isArray(r.vias)) fail(`${where}: ${r.id} needs a list of vias`);
    const vias = r.vias.map((v, k) => point(v, `${r.id} via ${k}`));
    const names = vias.map((v) => v.name);
    if (new Set(names).size !== names.length) fail(`${where}: ${r.id} has two vias of one name`);
    let before = 0;
    for (const v of vias) {
      if (v.mi === undefined) continue;
      // A pin is written to the plan file as it is, so it has the precision of the file.
      if (!isNum(v.mi) || round2(v.mi) !== v.mi) fail(`${where}: ${r.id} "${v.name}": mi must be a number with two decimals at most`);
      if (v.mi <= before || v.mi >= r.miles) fail(`${where}: ${r.id} "${v.name}": mile ${v.mi} is out of order`);
      before = v.mi;
    }
    const points = [{ ...start, mi: 0, door: true }, ...vias, { ...finish, mi: r.miles, door: true }];
    // With no "detail" the whole route is thinned.
    let detailUntil = 0;
    let detailFrom = points.length - 1;
    if (r.detail !== undefined) {
      const at = (name, what) => {
        const i = names.indexOf(name);
        if (i < 0) fail(`${where}: ${r.id} detail.${what} "${name}" is not one of its vias`);
        return i + 1;
      };
      if (!isRec(r.detail)) fail(`${where}: ${r.id} detail must be an object`);
      if (r.detail.untilVia !== undefined) detailUntil = at(r.detail.untilVia, "untilVia");
      if (r.detail.fromVia !== undefined) detailFrom = at(r.detail.fromVia, "fromVia");
      if (detailUntil > detailFrom) fail(`${where}: ${r.id} detail.untilVia comes after detail.fromVia`);
    }
    return { id: r.id, miles: r.miles, points, detailUntil, detailFrom };
  });
  if (new Set(routes.map((r) => r.id)).size !== routes.length) fail(`${where}: two routes of one id`);
  return { start, finish, routes };
}

// ───────────────────────────── legs ─────────────────────────────

/** Six decimals, 0.1 m: the precision the router answers with. Written so that a request is found again in the cache. */
const coord = (p) => `${Number(p.lon.toFixed(6))},${Number(p.lat.toFixed(6))}`;
const legKey = (a, b) => `${coord(a)};${coord(b)}`;
const legUrl = (router, key) => `${router}/route/v1/driving/${key}?overview=full&geometries=geojson&annotations=distance&steps=false`;
const cacheFile = (dir, url) => resolve(dir, `${createHash("sha1").update(url).digest("hex").slice(0, 20)}.json`);

/**
 * The distinct legs of all routes, in the order they are first needed. A leg is the road
 * from one point to the next; two routes that pass the same two points in a row share it.
 * Each route gets its legs in driving order, and each leg the list of its users.
 */
function planLegs(way) {
  const byKey = new Map();
  for (const r of way.routes) {
    r.legs = [];
    for (let i = 0; i + 1 < r.points.length; i++) {
      const a = r.points[i];
      const b = r.points[i + 1];
      const key = legKey(a, b);
      let leg = byKey.get(key);
      if (!leg) {
        leg = { key, from: a, to: b, detail: false, users: [], uses: [], trimStart: 0, trimEnd: 0 };
        byKey.set(key, leg);
      }
      // A shared leg is thinned once. If one route wants its streets, every route gets them.
      leg.detail ||= i < r.detailUntil || i >= r.detailFrom;
      leg.users.push({ route: r, k: i });
      r.legs.push(leg);
    }
  }
  return [...byKey.values()];
}

/** Answers of this run; with --cache, also every answer of earlier runs. */
const answers = new Map();

/** One answer from memory or the cache, or null. Only a good answer is ever stored. */
function fromCache(dir, url) {
  if (answers.has(url)) return answers.get(url);
  if (!dir) return null;
  const file = cacheFile(dir, url);
  if (!existsSync(file)) return null;
  try {
    const hit = JSON.parse(readFileSync(file, "utf8"));
    return hit.url === url && hit.status === 200 && hit.body?.code === "Ok" ? hit.body : null;
  } catch {
    return null;
  }
}

/** The client's state for one run: when the last answer came, and failures in a row. */
const client = { lastEndAt: 0, failsRunning: 0, asked: 0 };

/**
 * Ask the router for one leg. One request at a time: the caller awaits each before the next.
 * A busy server (429, 5xx) is asked again after a wait, three times at most. Anything else
 * that is not a route stops the run: asking again would not change it.
 */
async function fetchLeg(router, cacheDir, leg) {
  return askRouter(router, cacheDir, legUrl(router, leg.key), `${leg.from.name} -> ${leg.to.name}`);
}

/**
 * One request to the router, politely (see the header): one at a time, a pause between two,
 * a wait and a second try when it is busy. The answer is kept in memory, and with a cache
 * folder on disk. `what` names the request in messages. Also used by scripts/team-route.mjs
 * for the router's nearest service.
 */
async function askRouter(router, cacheDir, url, what) {
  const kept = fromCache(cacheDir, url);
  if (kept) return kept;
  for (;;) {
    // A router on this computer is no one else's: it is asked without the pause.
    const gap = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(router) ? 0 : REQUEST_GAP_MS;
    const wait = client.lastEndAt + gap - Date.now();
    if (wait > 0) await sleep(wait);
    let status = 0;
    let text = "";
    let note = "";
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = res.status;
      text = await res.text();
    } catch (e) {
      note = e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(e);
    }
    client.lastEndAt = Date.now();
    client.asked++;
    if (status === 429 || status >= 500) {
      client.failsRunning++;
      if (client.failsRunning >= FAILS_BEFORE_STOP) {
        fail(`the router answered ${status} to ${what}: ${FAILS_BEFORE_STOP} answers of 429 or 5xx in a row. Stopped. Wait before another run; what was fetched is in the cache`);
      }
      console.error(`  the router answered ${status} to ${what}; waiting ${(BACKOFF_MS * client.failsRunning) / 1000} s`);
      await sleep(BACKOFF_MS * client.failsRunning);
      continue;
    }
    if (status === 0) fail(`no answer from ${router} for ${what} (${note}). Behind a proxy, Node 22.21 or later follows HTTPS_PROXY when NODE_USE_ENV_PROXY=1 is set`);
    client.failsRunning = 0;
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      fail(`the router answered ${status} to ${what} with something that is not JSON: ${text.slice(0, 120)}`);
    }
    if (status !== 200 || body.code !== "Ok") fail(`the router found no road for ${what}: ${status} ${body.code ?? ""} ${body.message ?? ""}`);
    answers.set(url, body);
    if (cacheDir) {
      mkdirSync(cacheDir, { recursive: true });
      const file = cacheFile(cacheDir, url);
      // Written beside and renamed, so a run that is stopped never leaves half an answer.
      writeFileSync(`${file}.tmp`, JSON.stringify({ url, fetchedAt: new Date().toISOString(), status, body }));
      renameSync(`${file}.tmp`, file);
    }
    return body;
  }
}

/**
 * Turn a router answer into the leg's points: lon, lat and metres of road from the leg's
 * start, one of each per point. Also how far each end was moved to reach a road.
 */
function readLeg(leg, body) {
  const what = `${leg.from.name} -> ${leg.to.name}`;
  const route = body.routes?.[0];
  const coords = route?.geometry?.coordinates;
  const steps = route?.legs?.[0]?.annotation?.distance;
  if (!Array.isArray(coords) || coords.length < 2 || !Array.isArray(steps) || steps.length !== coords.length - 1) {
    fail(`the router's answer for ${what} has no line with a distance for every piece`);
  }
  const n = coords.length;
  leg.lon = new Float64Array(n);
  leg.lat = new Float64Array(n);
  leg.m = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    leg.lon[i] = coords[i][0];
    leg.lat[i] = coords[i][1];
    if (i > 0) leg.m[i] = leg.m[i - 1] + steps[i - 1];
  }
  leg.routerMi = leg.m[n - 1] / M_PER_MI;
  leg.snapM = (body.waypoints ?? []).map((p) => p.distance);
  for (const [end, p] of [
    [0, leg.from],
    [1, leg.to],
  ]) {
    const max = p.shape || p.door ? SHAPE_SNAP_MAX_M : CITY_SNAP_MAX_M;
    if (!(leg.snapM[end] <= max)) fail(`"${p.name}" is ${fmt(leg.snapM[end], 0)} m from the nearest road (leg ${what}); at most ${max} m is expected`);
  }
}

/** Fetch what is missing, one leg after another, and read every leg. */
async function loadLegs(legs, opts) {
  const need = legs.filter((leg) => !fromCache(opts.cache, legUrl(opts.router, leg.key)));
  if (need.length && !opts.quiet) {
    console.log(`asking ${opts.router} for ${need.length} of ${legs.length} legs, one at a time${opts.cache ? ` (the rest are in ${shown(opts.cache)})` : ""}`);
    if (!opts.cache) console.log("  no --cache: the answers are not kept. Give --cache <dir> so that a second run asks for nothing");
  }
  for (const leg of legs) {
    const url = legUrl(opts.router, leg.key);
    readLeg(leg, fromCache(opts.cache, url) ?? (await fetchLeg(opts.router, opts.cache, leg)));
  }
  return { asked: client.asked, cached: legs.length - need.length };
}

/** The point of a leg's road at `metres` from its start, and the index of the router point before it. */
function roadPointAt(leg, metres) {
  const n = leg.m.length;
  if (metres <= 0) return { lon: leg.lon[0], lat: leg.lat[0], i: 0 };
  if (metres >= leg.m[n - 1]) return { lon: leg.lon[n - 1], lat: leg.lat[n - 1], i: n - 1 };
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (leg.m[mid] <= metres) lo = mid;
    else hi = mid;
  }
  const t = (metres - leg.m[lo]) / (leg.m[hi] - leg.m[lo]);
  return { lon: leg.lon[lo] + t * (leg.lon[hi] - leg.lon[lo]), lat: leg.lat[lo] + t * (leg.lat[hi] - leg.lat[lo]), i: lo };
}

// ───────────────────────────── spurs and loops ─────────────────────────────

/** Metres of road over which the way out of a via runs back along the way in (0: it does not). */
function retraced(into, outOf) {
  const inM = into.m[into.m.length - 1];
  const outM = outOf.m[outOf.m.length - 1];
  // Never more than most of either leg: the rest must still reach the next via.
  const most = 0.45 * Math.min(inM, outM);
  let length = 0;
  for (let s = SPUR_STEP_M; s <= most; s += SPUR_STEP_M) {
    const p = roadPointAt(into, inM - s);
    const q = roadPointAt(outOf, s);
    if (metresBetween(p.lon, p.lat, q.lon, q.lat) > SPUR_NEAR_M) break;
    length = s;
  }
  return length;
}

/**
 * Find the spurs: city vias that the router reaches by a road and leaves by the same road.
 * The leg in is cut where the two part, and so is the leg out. A leg is cut only when every
 * route that uses it makes the same cut, so that a shared leg stays the same points.
 */
function findSpurs(way) {
  const notes = [];
  for (const r of way.routes) {
    r.cutAt = new Array(r.points.length).fill(0);
    for (let k = 1; k + 1 < r.points.length; k++) {
      const via = r.points[k];
      if (via.shape) continue;
      const [into, outOf] = [r.legs[k - 1], r.legs[k]];
      const length = retraced(into, outOf);
      if (length < SPUR_MIN_M) continue;
      const alike = into.users.every((u) => u.route.legs[u.k + 1] === outOf) && outOf.users.every((u) => u.route.legs[u.k - 1] === into);
      if (!alike) {
        notes.push(`  ${r.id}: the road to "${via.name}" and back the same way, ${fmt(length, 0)} m, is kept: the leg is shared with a route that goes on another way`);
        continue;
      }
      into.trimEnd = length;
      outOf.trimStart = length;
      r.cutAt[k] = length;
    }
  }
  return notes;
}

/**
 * The points of a leg that may be kept, with their metres of road: the router's points
 * rounded to the file's five decimals, without a point equal to the one before (it would make
 * a segment of no length). A leg cut at a spur begins or ends where the cut is. Metres count
 * from the leg's first point. Each candidate keeps the index of the router point it stands for.
 *
 * `barred` is the set of coordinate pairs that must not appear (--not-from). A router point
 * that falls on one is replaced by the point a few metres before it on the router's own line.
 */
function candidates(leg, barred, moved) {
  const n = leg.lon.length;
  const total = leg.m[n - 1];
  const first = leg.trimStart;
  const end = total - leg.trimEnd;
  const c = { lon: [], lat: [], m: [], src: [] };
  const push = (lon, lat, m, i, isLast) => {
    const k = c.lon.length - 1;
    if (k >= 0 && c.lon[k] === lon && c.lat[k] === lat) {
      // The leg's last point stands for the pair, so that the leg ends where its road ends.
      if (isLast) [c.m[k], c.src[k]] = [m, i];
      return;
    }
    c.lon.push(lon);
    c.lat.push(lat);
    c.m.push(m);
    c.src.push(i);
  };
  // A cut point is a point of the router's line between two of its points.
  const cutPoint = (metres, step) => {
    for (let k = 0; k < 20; k++) {
      const p = roadPointAt(leg, metres + k * step);
      const [lon, lat] = [round5(p.lon), round5(p.lat)];
      if (!barred?.has(pairKey(lon, lat))) return { lon, lat, m: metres + k * step, i: p.i };
    }
    return fail(`the cut near "${leg.to.name}" falls on coordinate pairs of a --not-from file`);
  };
  // Both cut points first: the router's points between them are the rest of the leg.
  const head = first > 0 ? cutPoint(first, 1) : null;
  const tail = leg.trimEnd > 0 ? cutPoint(end, -1) : null;
  if (head) push(head.lon, head.lat, head.m, head.i, false);
  for (let i = 0; i < n; i++) {
    if ((head && leg.m[i] <= head.m) || (tail && leg.m[i] >= tail.m)) continue;
    let lon = round5(leg.lon[i]);
    let lat = round5(leg.lat[i]);
    let m = leg.m[i];
    if (barred?.has(pairKey(lon, lat))) {
      const isEnd = (i === 0 && first === 0) || (i === n - 1 && leg.trimEnd === 0);
      if (isEnd) fail(`"${i === 0 ? leg.from.name : leg.to.name}" falls on a coordinate pair of a --not-from file. Move it a few metres along its road`);
      const piece = leg.m[i] - leg.m[i - 1];
      let found = false;
      for (const back of STEP_BACK_M) {
        if (back >= piece) break;
        const t = 1 - back / piece;
        const lon2 = round5(leg.lon[i - 1] + t * (leg.lon[i] - leg.lon[i - 1]));
        const lat2 = round5(leg.lat[i - 1] + t * (leg.lat[i] - leg.lat[i - 1]));
        if (barred.has(pairKey(lon2, lat2))) continue;
        [lon, lat, m, found] = [lon2, lat2, leg.m[i] - back, true];
        break;
      }
      // No room before it: the point is left out, and its neighbours draw the road.
      if (!found) {
        moved.dropped++;
        continue;
      }
      moved.stepped++;
    }
    push(lon, lat, m, i, i === n - 1);
  }
  if (tail) push(tail.lon, tail.lat, tail.m, tail.i + 1, true);
  const base = c.m[0];
  for (let k = 0; k < c.m.length; k++) c.m[k] -= base;
  return leg.detail ? c : withoutLoops(leg, c);
}

/**
 * Leave the loops out of a thinned leg's candidates: where the road comes back within
 * LOOP_NEAR_M of a candidate after LOOP_MIN_ROAD_M of road or more, the line goes straight
 * from that candidate to the furthest one that does, and only the straight piece counts.
 */
function withoutLoops(leg, c) {
  const n = c.lon.length;
  const out = { lon: [c.lon[0]], lat: [c.lat[0]], m: [0], src: [c.src[0]] };
  const near = LOOP_NEAR_M / 111_000;
  leg.loops = [];
  let i = 0;
  while (i < n - 1) {
    let next = i + 1;
    for (let j = i + 2; j < n && c.m[j] - c.m[i] <= LOOP_MAX_ROAD_M; j++) {
      if (c.m[j] - c.m[i] < LOOP_MIN_ROAD_M || Math.abs(c.lat[j] - c.lat[i]) > near) continue;
      if (metresBetween(c.lon[i], c.lat[i], c.lon[j], c.lat[j]) <= LOOP_NEAR_M) next = j;
    }
    const along = next === i + 1 ? c.m[next] - c.m[i] : metresBetween(c.lon[i], c.lat[i], c.lon[next], c.lat[next]);
    if (next > i + 1) leg.loops.push({ atM: c.m[i], roadM: c.m[next] - c.m[i] });
    out.lon.push(c.lon[next]);
    out.lat.push(c.lat[next]);
    out.m.push(last(out.m) + along);
    out.src.push(c.src[next]);
    i = next;
  }
  return out;
}

// ───────────────────────────── miles ─────────────────────────────

/**
 * Lay the plan's miles along each route. A cut spur leaves two points where the via was: the
 * end of the leg in and the start of the leg out, joined by a short straight piece that is
 * counted as road. The pin stands on the first of the two. Every leg of a route gets
 * { baseMi, perMi }: the mile at its first point, and plan miles per metre-mile of road on the
 * stretch between the two pins it lies in. Returns the stretches for the report.
 */
function layMiles(route) {
  // Metres of the straight piece across a cut, at the start of each leg.
  route.joinM = route.legs.map((leg, k) => {
    if (k === 0) return 0;
    const before = route.legs[k - 1].cand;
    const n = before.lon.length - 1;
    return metresBetween(before.lon[n], before.lat[n], leg.cand.lon[0], leg.cand.lat[0]);
  });
  const stretches = [];
  let from = 0;
  route.use = [];
  for (let i = 1; i < route.points.length; i++) {
    if (route.points[i].mi === undefined) continue;
    const a = route.points[from];
    const b = route.points[i];
    let roadM = 0;
    for (let k = from; k < i; k++) roadM += route.joinM[k] + last(route.legs[k].cand.m);
    const roadMi = roadM / M_PER_MI;
    const perMi = (b.mi - a.mi) / roadMi;
    if (Math.abs(perMi - 1) > PIN_BAND) {
      fail(
        `${route.id}: "${a.name}" (mile ${a.mi}) to "${b.name}" (mile ${b.mi}) is ${fmt(b.mi - a.mi)} plan miles for ${fmt(roadMi)} miles of road. ` +
          `That is ${fmt(Math.abs(perMi - 1) * 100, 1)}% apart; no line can hold more than ${PIN_BAND * 100}%. Take the "mi" off one of them`
      );
    }
    let done = 0;
    for (let k = from; k < i; k++) {
      done += route.joinM[k];
      const u = { baseMi: a.mi + (perMi * done) / M_PER_MI, perMi };
      route.use.push(u);
      route.legs[k].uses.push({ route, ...u });
      done += last(route.legs[k].cand.m);
    }
    stretches.push({ from: a.name, to: b.name, planMi: b.mi - a.mi, roadMi, perMi });
    from = i;
  }
  return stretches;
}

/**
 * A route's miles from its road as drawn (loops and spurs left out): whole miles, at least 1.
 * Only for a plan made from scratch, before layMiles; the finish is pinned at that mile.
 */
function setMilesFromRoad(route) {
  let roadM = 0;
  route.legs.forEach((leg, k) => {
    if (k > 0) {
      const before = route.legs[k - 1].cand;
      const n = before.lon.length - 1;
      roadM += metresBetween(before.lon[n], before.lat[n], leg.cand.lon[0], leg.cand.lat[0]);
    }
    roadM += last(leg.cand.m);
  });
  route.miles = Math.max(1, Math.round(roadM / M_PER_MI));
  last(route.points).mi = route.miles;
}

// ───────────────────────────── thinning ─────────────────────────────

/**
 * Thin one leg: choose which candidates are kept. The first and the last always are.
 *
 * Every straight piece that is kept holds the band for every route that uses the leg: that
 * route's plan miles over the piece (metres of road times its perMi) within BAND of the
 * piece's straight length, give or take BAND_SLACK_MI.
 *  - Detail leg: from each kept point the next is the furthest one, DETAIL_MAX_GAP_MI away at
 *    most, whose piece holds the band and passes within DETAIL_KEEP_M of every router point
 *    it stands for. So only points that add nothing are dropped.
 *  - Thinned leg: the next is the furthest one, THIN_MAX_GAP_MI away at most, whose piece
 *    holds the band and stays within THIN_MAX_OFF_MI of the road.
 */
function thinLeg(leg) {
  const c = leg.cand;
  const n = c.lon.length;
  const perMis = leg.uses.map((u) => u.perMi);
  const perMiMin = Math.min(...perMis);
  const maxGap = leg.detail ? DETAIL_MAX_GAP_MI : THIN_MAX_GAP_MI;
  const maxOff = leg.detail ? DETAIL_KEEP_M / M_PER_MI : THIN_MAX_OFF_MI;
  const straightOf = (a, b) => milesBetween(c.lon[a], c.lat[a], c.lon[b], c.lat[b]);
  const inBand = (a, b) => {
    const roadMi = (c.m[b] - c.m[a]) / M_PER_MI;
    const straight = straightOf(a, b);
    return perMis.every((perMi) => Math.abs(perMi * roadMi - straight) <= BAND * straight + BAND_SLACK_MI);
  };
  const nearRoad = (a, b) => {
    for (let i = c.src[a] + 1; i < c.src[b]; i++) {
      if (milesOff(leg.lon[i], leg.lat[i], c.lon[a], c.lat[a], c.lon[b], c.lat[b]) > maxOff) return false;
    }
    return true;
  };
  const keep = [0];
  let offBand = 0;
  let a = 0;
  while (a < n - 1) {
    let best = a + 1;
    for (let b = a + 2; b < n; b++) {
      // Past this much road no piece of the allowed length can hold the band.
      if (((c.m[b] - c.m[a]) / M_PER_MI) * perMiMin > (1 + BAND) * maxGap + BAND_SLACK_MI) break;
      if (straightOf(a, b) > maxGap) continue;
      if (inBand(a, b) && nearRoad(a, b)) best = b;
    }
    // Two neighbours are always kept. If even they are outside the band, the pins are at odds
    // with the road here; --check on the finished line says whether that matters.
    if (best === a + 1 && !inBand(a, best)) offBand++;
    keep.push(best);
    a = best;
  }
  leg.kept = { lon: keep.map((k) => c.lon[k]), lat: keep.map((k) => c.lat[k]), m: keep.map((k) => c.m[k]) };
  leg.offBand = offBand;
}

/**
 * A shaping via on the wrong carriageway shows as a leg that passes its own end long before
 * it reaches it (or its start long after it left): the router has to turn round. Returns the
 * metres of road between the two passes, 0 when there is one pass only. A city centre is not
 * looked at: there the line goes in and comes out again, often by the same street.
 */
function passesEndTwice(leg) {
  const n = leg.lon.length;
  const total = leg.m[n - 1];
  let worst = 0;
  for (const [via, vLon, vLat, alongOf] of [
    [leg.to, leg.lon[n - 1], leg.lat[n - 1], (m) => total - m],
    [leg.from, leg.lon[0], leg.lat[0], (m) => m],
  ]) {
    if (!via.shape) continue;
    for (let i = 0; i < n; i++) {
      const along = alongOf(leg.m[i]);
      if (along < 150 || along > 30_000) continue;
      if (metresBetween(leg.lon[i], leg.lat[i], vLon, vLat) < 60) worst = Math.max(worst, along);
    }
  }
  return worst;
}

// ───────────────────────────── routes ─────────────────────────────

/** Join the thinned legs of a route and give every point its mile, rounded as the file stores it. */
function assemble(route) {
  const line = [];
  const mi = [];
  route.legs.forEach((leg, k) => {
    const { baseMi, perMi } = route.use[k];
    let from = 0;
    if (k > 0) {
      // A leg begins on the last point of the leg before it, unless a spur was cut between them.
      const same = last(line)[0] === leg.kept.lon[0] && last(line)[1] === leg.kept.lat[0];
      if (same) from = 1;
      else if (!route.cutAt[k]) fail(`${route.id}: the leg to "${leg.to.name}" does not begin where the leg before it ends`);
    }
    for (let i = from; i < leg.kept.lon.length; i++) {
      line.push([leg.kept.lon[i], leg.kept.lat[i]]);
      mi.push(round2(baseMi + (perMi * leg.kept.m[i]) / M_PER_MI));
    }
  });
  mi[0] = 0;
  mi[mi.length - 1] = route.miles;
  return { line, mi };
}

/** The point of a line at a road mile, found as the server finds it (src/liveGeo.ts locate()). */
function pointAtMile(line, mi, mile) {
  const n = mi.length;
  if (!(mile > mi[0])) return line[0];
  if (mile >= mi[n - 1]) return line[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (mi[mid] <= mile) lo = mid;
    else hi = mid;
  }
  const t = (mile - mi[lo]) / (mi[hi] - mi[lo]);
  return [line[lo][0] + t * (line[hi][0] - line[lo][0]), line[lo][1] + t * (line[hi][1] - line[lo][1])];
}

// ───────────────────────────── a plan file ─────────────────────────────

/** The plan file's own layout: one field a line, so a change to one line of a route is one line of a diff. */
function serialise(plan) {
  const field = (pad, k, v) => `${pad}${JSON.stringify(k)}: ${JSON.stringify(v)}`;
  const route = (r) =>
    `  {\n${Object.entries(r)
      .map(([k, v]) => field("   ", k, v))
      .join(",\n")}\n  }`;
  const top = Object.entries(plan).map(([k, v]) => (k === "routes" ? ` "routes": [\n${v.map(route).join(",\n")}\n ]` : field(" ", k, v)));
  return `{\n${top.join(",\n")}\n}\n`;
}

/** A plan with everything this script may change taken out. Two plans that agree here differ in the lines only. */
function untouched(plan) {
  const { rev: _rev, builtAt: _builtAt, source: _source, ...rest } = plan;
  return JSON.stringify({
    ...rest,
    start: { name: plan.start?.name },
    finish: { name: plan.finish?.name },
    routes: plan.routes.map(({ line: _line, mi: _mi, ...r }) => ({ ...r, stops: r.stops.map(({ lat: _lat, lon: _lon, ...s }) => s) })),
  });
}

/** What of the lines a plan holds: compared before and after, to leave an unchanged file alone. */
const drawn = (plan) => JSON.stringify([plan.start, plan.finish, plan.routes.map((r) => [r.line, r.mi, r.stops.map((s) => [s.lat, s.lon])])]);

/**
 * The plan with the new lines in it. Only coordinates and the miles of the line's points
 * change; `stamp` is the time for rev, builtAt and source.generated when anything did.
 */
function redraw(old, way, built, opts, barred, stamp) {
  const plan = structuredClone(old);
  const ids = plan.routes.map((r) => r.id);
  for (const r of way.routes) if (!ids.includes(r.id)) fail(`the plan has no route "${r.id}"`);
  for (const r of plan.routes) {
    const w = way.routes.find((x) => x.id === r.id);
    if (!w) fail(`the waypoints file has no route "${r.id}"`);
    if (w.miles !== r.miles) fail(`${r.id}: the plan says ${r.miles} miles, the waypoints file ${w.miles}`);
    const { line, mi } = built.get(r.id);
    r.line = line;
    r.mi = mi;
    for (const s of r.stops) {
      let [lon, lat] = pointAtMile(line, mi, s.mi).map(round5);
      // A stop on a barred pair moves a few yards along the line, far inside what the test allows.
      for (let k = 1; barred?.has(pairKey(lon, lat)) && k <= 5; k++) [lon, lat] = pointAtMile(line, mi, s.mi + k * 0.002).map(round5);
      s.lat = lat;
      s.lon = lon;
    }
  }
  plan.start = { ...plan.start, lat: round5(way.start.lat), lon: round5(way.start.lon) };
  plan.finish = { ...plan.finish, lat: round5(way.finish.lat), lon: round5(way.finish.lon) };
  if (untouched(plan) !== untouched(old)) fail("something besides the lines would change. Nothing written");
  const source = { ...SOURCE, router: opts.router, generated: stamp };
  const sameLines = drawn(plan) === drawn(old);
  const sameSource = isRec(old.source) && Object.entries(source).every(([k, v]) => k === "generated" || old.source[k] === v);
  if (sameLines && sameSource) return { plan: old, changed: false };
  plan.rev = stamp;
  plan.builtAt = stamp;
  // The source block goes after builtAt when it is new, and stays where it is when it is not.
  const out = {};
  for (const [k, v] of Object.entries(plan)) {
    if (k === "source") out.source = source;
    else out[k] = v;
    if (k === "builtAt" && !("source" in plan)) out.source = source;
  }
  return { plan: out, changed: true };
}

// ───────────────────────────── checks ─────────────────────────────

/** The nearest point of a line to a place, from index `from` on: its index and the miles between. */
function nearestPoint(line, lon, lat, only = () => true, from = 0) {
  let best = { i: -1, mi: Infinity };
  for (let i = from; i < line.length; i++) {
    if (!only(i)) continue;
    const d = milesBetween(lon, lat, line[i][0], line[i][1]);
    if (d < best.mi) best = { i, mi: d };
  }
  return best;
}

/** Spacing of a line, as the plan-file test measures it. */
function measure(r, rules = TEST) {
  let own = 0;
  let longest = 0;
  let worst = -Infinity;
  let worstAt = 0;
  const gaps = [];
  const problems = [];
  for (let i = 1; i < r.line.length; i++) {
    const step = r.mi[i] - r.mi[i - 1];
    const straight = milesBetween(r.line[i - 1][0], r.line[i - 1][1], r.line[i][0], r.line[i][1]);
    own += straight;
    gaps.push(straight);
    longest = Math.max(longest, straight);
    const over = Math.abs(step - straight) - (rules.segRel * straight + rules.segAbs);
    if (over > worst) [worst, worstAt] = [over, i];
    if (step < 0 && problems.length < 5) problems.push(`miles go back at point ${i}`);
    if (straight === 0 && problems.length < 5) problems.push(`point ${i} is the point before it again`);
  }
  return { own, longest, worst, worstAt, gaps, problems, ratio: r.miles / own };
}

/**
 * Where each of a route's points (start, vias, finish) is on a line: the index of the line's
 * point that stands for it. A pinned via is found by its mile; any other by the nearest point
 * after the one before it.
 */
function locateVias(r, w) {
  const at = [0];
  for (const v of w.points.slice(1, -1)) {
    const after = last(at);
    const near = v.mi === undefined ? nearestPoint(r.line, v.lon, v.lat, () => true, after) : nearestPoint(r.line, v.lon, v.lat, (i) => r.mi[i] === v.mi, after);
    at.push(near.i < 0 ? after : near.i);
  }
  at.push(r.line.length - 1);
  return at;
}

/**
 * Check one plan file against the waypoints and the rules of the tests. Returns the problems
 * found (none = good) and a few numbers for the report. Reads nothing but its arguments.
 */
function checkPlan(plan, way, barred, rules = TEST) {
  const bad = [];
  const info = [];
  if (!isRec(plan) || !Array.isArray(plan.routes)) return { bad: ["not a plan: no routes"], info };
  for (const k of ["rev", "builtAt"]) if (!isText(plan[k]) || !Number.isFinite(Date.parse(plan[k]))) bad.push(`${k} is not a time`);
  const src = plan.source;
  if (!isRec(src)) bad.push('no "source" block');
  else for (const k of ["geometry", "licence", "attribution"]) if (!isText(src[k])) bad.push(`source.${k} must be a string`);

  for (const [door, at] of [
    ["start", way.start],
    ["finish", way.finish],
  ]) {
    const p = plan[door];
    if (!isRec(p) || p.lat !== round5(at.lat) || p.lon !== round5(at.lon)) bad.push(`${door} is not the waypoints file's ${door} point`);
  }

  const lines = new Map();
  for (const w of way.routes) {
    const r = plan.routes.find((x) => x.id === w.id);
    if (!r) {
      bad.push(`no route "${w.id}"`);
      continue;
    }
    const tag = `${r.id}:`;
    if (!Array.isArray(r.line) || !Array.isArray(r.mi) || r.line.length < 2 || r.mi.length !== r.line.length) {
      bad.push(`${tag} line and mi must be lists of one length`);
      continue;
    }
    const n = r.line.length;
    const badPoint = r.line.findIndex((p) => !Array.isArray(p) || p.length !== 2 || !isNum(p[0]) || !isNum(p[1]) || round5(p[0]) !== p[0] || round5(p[1]) !== p[1]);
    if (badPoint >= 0) bad.push(`${tag} point ${badPoint} is not a [lon, lat] pair of five decimals`);
    const badMile = r.mi.findIndex((m) => !isNum(m) || round2(m) !== m);
    if (badMile >= 0) bad.push(`${tag} mile ${badMile} is not a number of two decimals`);
    if (badPoint >= 0 || badMile >= 0) continue;
    lines.set(r.id, r);

    // Totals: exact, not "within half a mile".
    if (r.miles !== w.miles) bad.push(`${tag} ${r.miles} miles, the waypoints file says ${w.miles}`);
    if (r.mi[0] !== 0) bad.push(`${tag} the first point is at mile ${r.mi[0]}, not 0`);
    if (r.mi[n - 1] !== r.miles) bad.push(`${tag} the last point is at mile ${r.mi[n - 1]}, not ${r.miles}`);
    for (const [door, p] of [
      ["start", r.line[0]],
      ["finish", r.line[n - 1]],
    ]) {
      if (p[0] !== plan[door]?.lon || p[1] !== plan[door]?.lat) bad.push(`${tag} the line does not ${door === "start" ? "begin at the start" : "end at the finish"}`);
    }

    // The spacing rules of src/livePlan.test.ts.
    const s = measure(r, rules);
    bad.push(...s.problems.map((p) => `${tag} ${p}`));
    if (s.worst > 0) bad.push(`${tag} at point ${s.worstAt} (mile ${r.mi[s.worstAt]}) road miles and straight length differ by ${fmt(s.worst, 4)} mile more than 4% + 0.011`);
    if (s.longest >= rules.maxGapMi) bad.push(`${tag} a segment of ${fmt(s.longest)} miles; under ${rules.maxGapMi} is wanted`);
    if (!(s.ratio > rules.ratioMin && s.ratio < rules.ratioMax)) bad.push(`${tag} miles over the line's own length is ${fmt(s.ratio, 4)}; ${rules.ratioMin} to ${rules.ratioMax} is wanted`);

    // Every via is on the line, and a pinned one is at its mile.
    let pins = 0;
    for (const v of w.points.slice(1, -1)) {
      const maxM = v.shape ? SHAPE_SNAP_MAX_M : CITY_PASS_MAX_M;
      if (v.mi === undefined) {
        const near = nearestPoint(r.line, v.lon, v.lat);
        if (near.mi * M_PER_MI > maxM) bad.push(`${tag} "${v.name}" is ${fmt(near.mi * M_PER_MI, 0)} m from the nearest point of the line`);
        continue;
      }
      pins++;
      const near = nearestPoint(r.line, v.lon, v.lat, (i) => r.mi[i] === v.mi);
      if (near.i < 0) bad.push(`${tag} no point at mile ${v.mi}, the pin "${v.name}"`);
      else if (near.mi * M_PER_MI > maxM) bad.push(`${tag} the point at mile ${v.mi} is ${fmt(near.mi * M_PER_MI, 0)} m from its pin "${v.name}"`);
    }

    // Stops sit on the line at their mile (the test allows 0.02 mile).
    for (const stop of r.stops ?? []) {
      const [lon, lat] = pointAtMile(r.line, r.mi, stop.mi);
      if (!isNum(stop.lat) || !isNum(stop.lon) || milesBetween(lon, lat, stop.lon, stop.lat) > 0.012) bad.push(`${tag} the stop at mile ${stop.mi} is not at that mile of the line`);
      else if (round5(stop.lat) !== stop.lat || round5(stop.lon) !== stop.lon) bad.push(`${tag} the stop at mile ${stop.mi} has more than five decimals`);
    }
    info.push(`${r.id}: ${n} points, ${pins} pins at their miles; miles / own length ${fmt(s.ratio, 4)} (1.01 to 1.04); largest gap ${fmt(s.longest)} mi (under 9); nearest to the segment bound by ${fmt(-s.worst, 4)} mi`);
    info.push(...spacingRows(r, w, s.gaps));
  }

  // A leg two routes share must be the same points in both.
  let shared = 0;
  const vias = new Map(way.routes.filter((w) => lines.has(w.id)).map((w) => [w.id, locateVias(lines.get(w.id), w)]));
  for (let a = 0; a < way.routes.length; a++) {
    for (let b = a + 1; b < way.routes.length; b++) {
      const [wa, wb] = [way.routes[a], way.routes[b]];
      if (!vias.has(wa.id) || !vias.has(wb.id)) continue;
      for (let i = 0; i + 1 < wa.points.length; i++) {
        const j = wb.points.findIndex((p, k) => k + 1 < wb.points.length && legKey(p, wb.points[k + 1]) === legKey(wa.points[i], wa.points[i + 1]));
        if (j < 0) continue;
        shared++;
        const piece = (w, k) => JSON.stringify(lines.get(w.id).line.slice(vias.get(w.id)[k], vias.get(w.id)[k + 1] + 1));
        if (piece(wa, i) !== piece(wb, j)) bad.push(`${wa.id} and ${wb.id} share the leg "${wa.points[i].name}" -> "${wa.points[i + 1].name}" but not its points`);
      }
    }
  }
  info.push(`${shared} shared legs compared, point for point`);

  if (barred) {
    const hits = [];
    const look = (lon, lat, what) => {
      if (barred.has(pairKey(lon, lat))) hits.push(what);
    };
    look(plan.start?.lon, plan.start?.lat, "start");
    look(plan.finish?.lon, plan.finish?.lat, "finish");
    let pairs = 2;
    for (const r of plan.routes) {
      r.line?.forEach((p, i) => look(p[0], p[1], `${r.id} point ${i}`));
      r.stops?.forEach((s) => look(s.lon, s.lat, `${r.id} stop at mile ${s.mi}`));
      pairs += (r.line?.length ?? 0) + (r.stops?.length ?? 0);
    }
    if (hits.length) bad.push(`${hits.length} coordinate pairs are also in a --not-from file: ${hits.slice(0, 6).join(", ")}${hits.length > 6 ? " ..." : ""}`);
    else info.push(`none of the ${pairs} coordinate pairs (lines, stops, start, finish) is in a --not-from file`);
  }
  return { bad, info };
}

/**
 * The server's own validator, when this Node can load TypeScript (22.18 and later do).
 * Returns its problems, or null when it could not be run; the server tests run it too.
 */
async function validatorProblems(plan) {
  try {
    const mod = await import(pathToFileURL(resolve(SERVER_DIR, "src/livePlan.ts")).href);
    return mod.validateTrackPlan(plan).map((e) => `validateTrackPlan: ${e}`);
  } catch {
    return null;
  }
}

/**
 * Every coordinate pair of the --not-from files (their lines, stops and end points), in each
 * form a point of the new file could take: five decimals, and four, each number rounded or
 * cut. A router point whose fifth decimal is 0 is written with four, so it can equal an old
 * point shortened to four.
 */
function barredPairs(files) {
  if (files.length === 0) return null;
  const set = new Set();
  const round4 = (x) => Math.round(x * 1e4) / 1e4;
  // Cut as written, not by arithmetic: 0.0003 * 1e4 is a hair under 3.
  const cut4 = (x) => Number(String(x).replace(/(\.\d{4})\d+$/, "$1"));
  const bar = (lon, lat) => {
    set.add(pairKey(round5(lon), round5(lat)));
    for (const f of [round4, cut4]) for (const g of [round4, cut4]) set.add(pairKey(f(lon), g(lat)));
  };
  for (const file of files) {
    const { json: p } = readJson(file, "the --not-from file");
    for (const k of ["start", "finish"]) if (isRec(p[k])) bar(p[k].lon, p[k].lat);
    for (const r of p.routes ?? []) {
      for (const q of r.line ?? []) bar(q[0], q[1]);
      for (const s of r.stops ?? []) bar(s.lon, s.lat);
    }
  }
  return set;
}

// ───────────────────────────── the report ─────────────────────────────

const pct = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];

/** Spacing of a line in its three parts: the streets kept at the start, the thinned middle, the streets kept at the end. */
function spacingRows(r, w, gaps) {
  const at = locateVias(r, w);
  const [i0, i1] = [at[w.detailUntil], at[w.detailFrom]];
  const rows = [];
  for (const [name, from, to] of [
    ["streets kept, start", 1, i0],
    ["thinned", i0 + 1, i1],
    ["streets kept, end", i1 + 1, r.line.length - 1],
    ["whole line", 1, r.line.length - 1],
  ]) {
    const g = gaps.slice(from - 1, to).sort((a, b) => a - b);
    if (g.length === 0) continue;
    rows.push(
      `    ${name.padEnd(20)} ${String(g.length).padStart(5)} segments to mile ${fmt(r.mi[to]).padStart(7)}; straight miles: p10 ${fmt(pct(g, 0.1), 3)}  p50 ${fmt(pct(g, 0.5), 3)}  p90 ${fmt(pct(g, 0.9), 3)}  p99 ${fmt(pct(g, 0.99), 3)}  max ${fmt(last(g), 3)}`
    );
  }
  return rows;
}

/**
 * How far a new line runs from the line of an old plan file, for a sanity report: the
 * largest distance from a point of the new line (sampled every quarter mile at least) to the
 * old line, and the mile where that is. The old file is measured against, nothing more.
 */
function farthestFromOld(line, mi, old) {
  let worst = { mi: 0, at: 0 };
  // Boxes over runs of old points, so that most of the old line is skipped for each sample.
  const RUN = 32;
  const boxes = [];
  for (let i = 0; i + 1 < old.length; i += RUN) {
    const end = Math.min(old.length - 1, i + RUN);
    let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity];
    for (let k = i; k <= end; k++) {
      x0 = Math.min(x0, old[k][0]);
      x1 = Math.max(x1, old[k][0]);
      y0 = Math.min(y0, old[k][1]);
      y1 = Math.max(y1, old[k][1]);
    }
    boxes.push({ i, end, x0, x1, y0, y1 });
  }
  const offOld = (lon, lat) => {
    let best = Infinity;
    const kx = Math.cos(lat * DEG) * EARTH_MI * DEG;
    const ky = EARTH_MI * DEG;
    for (const b of boxes) {
      const dx = Math.max(b.x0 - lon, 0, lon - b.x1) * kx;
      const dy = Math.max(b.y0 - lat, 0, lat - b.y1) * ky;
      if (Math.hypot(dx, dy) >= best) continue;
      for (let k = b.i; k < b.end; k++) best = Math.min(best, milesOff(lon, lat, old[k][0], old[k][1], old[k + 1][0], old[k + 1][1]));
    }
    return best;
  };
  for (let i = 1; i < line.length; i++) {
    const straight = milesBetween(line[i - 1][0], line[i - 1][1], line[i][0], line[i][1]);
    const pieces = Math.max(1, Math.ceil(straight / 0.25));
    for (let k = i === 1 ? 0 : 1; k <= pieces; k++) {
      const t = k / pieces;
      const off = offOld(line[i - 1][0] + t * (line[i][0] - line[i - 1][0]), line[i - 1][1] + t * (line[i][1] - line[i - 1][1]));
      if (off > worst.mi) worst = { mi: off, at: mi[i - 1] + t * (mi[i] - mi[i - 1]) };
    }
  }
  return worst;
}

/** The distance from each route of a plan to the same route of each --not-from file. */
function againstOld(routes, files) {
  const rows = [];
  for (const file of files) {
    const { json: old } = readJson(file, "the --not-from file");
    for (const r of routes) {
      const o = old.routes?.find((x) => x.id === r.id);
      if (!o?.line) continue;
      const far = farthestFromOld(r.line, r.mi, o.line);
      rows.push(`  ${r.id}: at most ${fmt(far.mi * M_PER_MI, 0)} m (${fmt(far.mi)} mi) from the line of ${shown(file)}, at mile ${fmt(far.at, 1)}`);
    }
  }
  return rows;
}

// ───────────────────────────── main ─────────────────────────────

/** Fetch, cut, lay the miles, thin and join: the line and miles of every route. Prints the report as it goes. */
async function build(way, opts, barred) {
  const say = opts.quiet ? () => {} : (...a) => say(...a);
  const legs = planLegs(way);
  const fetched = await loadLegs(legs, opts);
  say(`legs: ${way.routes.reduce((s, r) => s + r.legs.length, 0)} in ${way.routes.length} routes, ${legs.length} distinct; ${fetched.cached} already here, ${fetched.asked} requests sent`);
  for (const leg of legs) {
    const back = passesEndTwice(leg);
    if (back > 0) say(`  look at "${leg.from.name}" -> "${leg.to.name}": the line passes one of its ends twice, ${fmt(back, 0)} m of road apart. A via may be on the wrong carriageway`);
  }
  const notes = findSpurs(way);
  const moved = { stepped: 0, dropped: 0 };
  for (const leg of legs) leg.cand = candidates(leg, barred, moved);
  // A team's own plan (scripts/team-route.mjs) has no miles yet: each route gets the miles of
  // the road as drawn, so that the line holds its miles exactly.
  if (opts.milesFromRoad) for (const r of way.routes) setMilesFromRoad(r);
  const stretches = new Map(way.routes.map((r) => [r.id, layMiles(r)]));
  for (const leg of legs) thinLeg(leg);
  const built = new Map(way.routes.map((r) => [r.id, assemble(r)]));

  say("\nleft out (not drawn, not counted in the miles):");
  for (const r of way.routes) {
    const spurs = r.points.map((p, k) => (r.cutAt[k] ? `${p.name.split(",")[0]} ${fmt(r.cutAt[k], 0)} m` : null)).filter(Boolean);
    say(`  ${r.id}: spurs at ${spurs.length ? spurs.join(", ") : "none"}`);
  }
  for (const n of notes) say(n);
  for (const leg of legs) {
    for (const l of leg.loops ?? []) say(`  a loop of ${fmt(l.roadM, 0)} m of road on "${leg.from.name}" -> "${leg.to.name}", ${fmt(l.atM / M_PER_MI)} mi along it`);
  }

  say("\nthe lines as built:");
  for (const r of way.routes) {
    const b = built.get(r.id);
    const s = measure({ ...b, miles: r.miles });
    say(`  ${r.id}: ${b.line.length} points, ${r.miles} miles, own length ${fmt(s.own, 1)} (miles / own length ${fmt(s.ratio, 4)}), largest gap ${fmt(s.longest)} mi, nearest to the segment bound by ${fmt(-s.worst, 4)} mi`);
    for (const row of spacingRows({ ...b, miles: r.miles }, r, s.gaps)) say(row);
    const routerMi = r.legs.reduce((sum, leg) => sum + leg.routerMi, 0);
    say(`    the router: ${fmt(routerMi)} miles of road. Pins (plan miles over road miles drawn):`);
    for (const st of stretches.get(r.id)) {
      say(`      ${fmt(st.planMi).padStart(8)} over ${fmt(st.roadMi).padStart(8)} (x${fmt(st.perMi, 4)})  ${st.from} -> ${st.to}`);
    }
  }
  const offBand = legs.filter((leg) => leg.offBand > 0);
  for (const leg of offBand) say(`  "${leg.from.name}" -> "${leg.to.name}": ${leg.offBand} pieces of road are more than ${fmt(BAND * 100, 2)}% off their miles even with every point kept`);
  if (barred) say(`  --not-from: ${moved.stepped} router points fell on a pair of an old file and were taken a few metres earlier; ${moved.dropped} were left out`);
  return built;
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  const way = readWaypoints(opts.waypoints);
  const barred = barredPairs(opts.notFrom);
  let failed = false;

  const building = opts.write || !opts.check;
  if (building) {
    const built = await build(way, opts, barred);
    // One time for each file, a millisecond apart: two plan files never share a rev.
    let stampMs = Date.now();
    console.log("");
    for (const file of opts.plans) {
      const { text, json: old } = readJson(file, "the plan file");
      if (serialise(old) !== text) fail(`${shown(file)} is not laid out as this script writes it (one field a line). Nothing written`);
      const { plan, changed } = redraw(old, way, built, opts, barred, new Date(stampMs++).toISOString());
      if (!changed) {
        console.log(`${shown(file)}: the lines are as built already. Left alone`);
        continue;
      }
      const { bad } = checkPlan(plan, way, barred);
      bad.push(...((await validatorProblems(plan)) ?? []));
      if (bad.length) {
        failed = true;
        console.log(`${shown(file)}: NOT written, ${bad.length} problems:`);
        for (const b of bad.slice(0, 20)) console.log(`  - ${b}`);
        continue;
      }
      const out = serialise(plan);
      if (opts.write) {
        writeFileSync(`${file}.tmp`, out);
        renameSync(`${file}.tmp`, file);
        console.log(`${shown(file)}: written, ${fmt(out.length / 1024, 0)} KB, rev ${plan.rev}`);
      } else {
        console.log(`${shown(file)}: would change (${fmt(out.length / 1024, 0)} KB). Run with --write to write it`);
      }
    }
  }

  if (opts.check) {
    console.log(building ? "\nchecking what is on disk:" : "checking what is on disk:");
    for (const file of opts.plans) {
      const { json: plan } = readJson(file, "the plan file");
      const { bad, info } = checkPlan(plan, way, barred);
      const fromValidator = await validatorProblems(plan);
      bad.push(...(fromValidator ?? []));
      info.push(fromValidator ? "validateTrackPlan (src/livePlan.ts): run" : "validateTrackPlan: not run (this Node cannot load src/livePlan.ts); the server tests run it");
      console.log(`${shown(file)}: ${bad.length ? `${bad.length} PROBLEMS` : "ok"}`);
      for (const b of bad.slice(0, 40)) console.log(`  - ${b}`);
      for (const i of info) console.log(`  ${i}`);
      if (opts.notFrom.length && Array.isArray(plan.routes)) for (const row of againstOld(plan.routes, opts.notFrom)) console.log(row);
      if (bad.length) failed = true;
    }
  }
  return failed ? 1 : 0;
}

// ───────────────────────────── for scripts/team-route.mjs ─────────────────────────────

/**
 * The parts scripts/team-route.mjs uses to draw a team's own plan: the same client, the same
 * cache, the same thinning and the same checks. TEAM_RULES are the segment rules of TEST
 * without the band of the whole line's length, which only the plan that ships is held to.
 */
export const TEAM_RULES = { ...TEST, ratioMin: 0, ratioMax: Infinity };
export { DEFAULT_ROUTER, SOURCE, Stop, askRouter, build, checkPlan, cacheFile, milesBetween, pointAtMile, round2, round5, serialise, validatorProblems };

const runDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (runDirectly) main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    if (!(e instanceof Stop)) throw e;
    console.error(`route-geometry: ${e.message}`);
    process.exitCode = 1;
  }
);
