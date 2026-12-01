#!/usr/bin/env node
/**
 * Dev server for the live tracker page (server/public/track). No dependencies, no build.
 *
 *   npm run demo:page (in server/), which is
 *   node server/scripts/track-page-dev.mjs [--port 8899] [--scenario live]
 *            [--host 127.0.0.1] [--speedup 120] [--cors] [--plan fixture|FILE]
 *
 * --help says what it shows. scripts/page-check.mjs loads every state it serves in a browser.
 *
 * --host 0.0.0.0 lets a phone on the same network open the page. --cors adds
 * Access-Control-Allow-Origin: * to the three JSON answers (also /dev/cors?on=1|0).
 *
 * What it serves
 *   /track/...          the static files in server/public/track with the PRODUCTION
 *                       Content-Security-Policy (index.html is the page, as in production;
 *                       a page.html beside it, a draft, is served in its place)
 *   /...                the same files at the root, the second URL shape (track host)
 *   feed.json, path.json, plan.json   answered from scripts/track-fixtures/
 *   /api/track/admin    a small in-memory mock for admin.html (admin key: "dev")
 *   /embed              a host page that frames the tracker (?w=980&h=700, ?sandbox=...)
 *   /dev                an index of links
 *
 * Scenarios: pre, overdue, live, stopped, lost, paused, finished, off (the eight states),
 * four (four drivers, seven stretches, no stop left), nospeed (current speed switched off),
 * old (a feed from before legs / local / stopsDone / stateSince existed), night (dark at the car),
 * behind (1 h 5 min behind plan), nomove (lost, but the phones still report),
 * deadzone (lost, a silence that has just begun) and drive.
 * Pick one with --scenario, or per page with ?scenario=NAME. The page does not forward
 * that parameter to its data requests, so the server reads it from the Referer.
 *
 * Fixture feeds carry absolute times around a nominal "now" in the real run's time frame.
 * The page takes its clock from feed.now, never from the viewer, so nothing is shifted:
 * the server only advances "now" (and the fields listed in _dev.follow) by the real time
 * since the page was loaded. pos and the path are recomputed from the plan line at
 * _dev.atMi so they sit on whichever plan is in use. Every "_dev" key is stripped.
 *
 * plan.json comes from server/data/track-plan.json when that file exists, otherwise from the
 * synthetic track-fixtures/plan.json. --plan fixture forces the synthetic one; --plan FILE uses
 * another plan file. It is made by the server's own code (src/livePublic.ts, loaded by plain
 * Node from 22.18 on), so it is the very body the server sends: places, the credit for the
 * lines, the tag, and sample: true while the plan that ships is in use and TRACK_DEPART is not
 * set in this environment. Switched off or hidden it has no routes, no pins, no places and no
 * credit. The feeds are shaped by the same code, so a sample plan looks as it does on a new
 * server: "Sample plan", no departure, and "overdue" sent as "pre". Only whether TRACK_DEPART is
 * set is read, not its value. Set it to anything, with TRACK_SHOW_DEPARTURE=true, to see the
 * countdown: the fixtures keep the departure they were made with. What the page shows of the
 * plan follows TRACK_SHOW_DEPARTURE, TRACK_SHOW_STOPS and TRACK_STOP_DETAIL in this environment,
 * as on the server, and the admin mock's speed switch starts from TRACK_SHOW_SPEED: current
 * speed is hidden unless it is true.
 *
 * "drive" advances a fake car along the plan route in accelerated time (default 120x,
 * ?speedup=600 for a 3.5 minute run, ?startMi=900 to start part-way, ?restart=1 to start
 * again). It stops at each planned stop, where the wheel changes hands (three names take
 * turns), loses signal once (dashed path), runs 3% faster than plan and finishes at the
 * hotel.
 *
 * Page-URL knobs for any scenario: ?note=TEXT (banner), ?show=0 (hide current speed),
 * ?poll=5 (feed.pollSec), ?stress=1 (the longest text in every field, five drivers),
 * ?nowOffset=MS (start a fixture that much later than its nominal "now"), ?route=ID (the
 * car is on that route instead of the plan route), ?offroute=1 (feed.route.offRoute),
 * ?ahead=SECONDS (feed.time.aheadS: 0 for "On plan", negative for behind), ?old=1 (drop
 * legs, local, stopsDone, stateSince and asOf, as a server from before they existed would),
 * ?delay=SECONDS (a publication delay: feed.asOf is now less it, and heard, pos.t and
 * stateSince move back by it; the page's "updated" and "stopped" figures must not change).
 * Every feed but a paused or off one carries asOf, as the engine's does.
 * /embed frames the page: ?w=320&h=auto keeps the frame exactly as tall as its content.
 * The narrow page has no fixed height (it grows with the text), so /dev also links its
 * tallest states, for sizing a frame that cannot follow it, and a three-line banner in the
 * 980 x 700 frame.
 * Global switches:
 * /dev/fail?feed=1|0 (feed.json answers 503), /dev/bump-page (new feed.page id, so open
 * pages reload themselves), /dev/reset (undo everything the admin mock changed).
 * What the admin mock changes (driver, banner, hide, start ...) shows up in every scenario's
 * feed, so admin.html and the page can be tried side by side.
 */
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serverModule } from './lib/server-code.mjs';

// The server's own code, which plain Node loads (lib/server-code.mjs): the clock at the car, and
// what the public sees: the bodies of plan.json and the shape of the feed.
const { localAt } = await serverModule('liveLocal.ts');
const pub = await serverModule('livePublic.ts');

// What the page shows of the plan, from this environment as the server reads it, so that the
// page can be tried under each setting (TRACK_SHOW_DEPARTURE, TRACK_SHOW_STOPS, ...).
const revealed = pub.revealFromEnv(process.env);
if (!revealed.ok) {
  for (const problem of revealed.problems) console.error(`[dev] ${problem}`);
  process.exit(1);
}
const REVEAL = revealed.reveal;
/** The feed states with a run on the page (RUN_STATES in liveHttp.ts). */
const RUN_STATES = new Set(['live', 'stopped', 'lost', 'finished']);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(HERE, '../public/track');
const FIX_DIR = path.join(HERE, 'track-fixtures');
const DEFAULT_PLAN = path.resolve(HERE, '../data/track-plan.json');

/** The header the production server sends for /track (keep in sync with liveHttp.ts). */
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob: https://tiles.openfreemap.org; " +
  "connect-src 'self' https://tiles.openfreemap.org; worker-src 'self' blob:; " +
  "child-src blob:; object-src 'none'";

const STATES = ['pre', 'overdue', 'live', 'stopped', 'lost', 'paused', 'finished', 'off'];
const SCENARIOS = [...STATES, 'four', 'nospeed', 'old', 'night', 'behind', 'nomove', 'deadzone', 'drive'];
const ADMIN_KEY = 'dev';
const TAIL = 30; // as PATH_TAIL in liveEngine.ts

// ----------------------------- arguments -----------------------------

function parseArgs(argv) {
  const out = { port: 8899, scenario: 'live', host: '127.0.0.1', speedup: 120, cors: false, plan: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--port') out.port = Number(next());
    else if (a === '--scenario') out.scenario = String(next());
    else if (a === '--host') out.host = String(next());
    else if (a === '--speedup') out.speedup = Number(next());
    else if (a === '--cors') out.cors = true;
    else if (a === '--plan') out.plan = String(next());
    else if (a === '--help' || a === '-h') out.help = true;
    else {
      console.error(`Unknown argument: ${a}`);
      out.wrong = true;
    }
  }
  return out;
}

/** What --help says: what the page shows here, where, and the options. */
const USAGE = `Every state of the tracker's public page, with no server: the page and the operator page
from server/public/track, their data answered from fixtures (scripts/track-fixtures/).

  npm run demo:page [-- options]          (in server/)
  node server/scripts/track-page-dev.mjs [options]

Then open http://127.0.0.1:8899/dev: a link to each state, framed and not, and to the rest.

The states (pick one with --scenario, or per page with /track/?scenario=NAME)
  pre        before the departure
  overdue    past the departure, and no run yet
  live       the car on the road
  stopped    the car at rest
  lost       nothing heard from the car for a while
  paused     hidden by the team
  finished   at the hotel, with each driver's results
  off        the tracker switched off
  four       four drivers and seven stretches at the wheel
  nospeed    the current speed switched off
  old        a feed from an older server
  night      dark where the car is
  behind     1 h 5 min behind plan
  nomove     lost, though the phones still report
  deadzone   lost, the silence just begun
  drive      a car that drives the route, many times faster than real time

Also
  /track/admin.html   the operator page, on a mock (admin key: ${ADMIN_KEY}). What it changes shows in
                      every state's feed.
  /embed              the page framed by a host page (?w=980&h=700, ?w=320&h=auto).
  /dev/fail?feed=1    feed.json answers 503 (feed=0 to stop). /dev/reset undoes the mock's changes.
Page-URL knobs, the drive's options and the rest: the top of server/scripts/track-page-dev.mjs.

What the page shows of the plan follows TRACK_SHOW_DEPARTURE, TRACK_SHOW_STOPS, TRACK_STOP_DETAIL
and TRACK_SHOW_SPEED in this shell, as on the server. Without TRACK_DEPART it is the sample plan.

Options
  --port <n>            the port (default 8899; 0 takes any free one)
  --scenario <name>     what /track/ shows without ?scenario= (default live)
  --host <address>      where it listens (default 127.0.0.1; 0.0.0.0 lets a phone on the same network in)
  --speedup <n>         how many times faster than real time the drive goes (default 120)
  --cors                Access-Control-Allow-Origin: * on the JSON answers (also /dev/cors?on=1)
  --plan fixture|FILE   the synthetic plan, or another plan file (default server/data/track-plan.json)`;

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}
if (args.wrong || !Number.isFinite(args.port) || !SCENARIOS.includes(args.scenario)) {
  if (!SCENARIOS.includes(args.scenario)) console.error(`Unknown scenario: ${args.scenario} (there are ${SCENARIOS.join(', ')})`);
  console.error('Try --help.');
  process.exit(1);
}

// ----------------------------- geometry -----------------------------

const EARTH_MI = 3958.7613;
const rad = (d) => (d * Math.PI) / 180;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r5 = (n) => Math.round(n * 1e5) / 1e5;
const r1 = (n) => Math.round(n * 10) / 10;

/** Great-circle miles between two [lon, lat] points. */
function havMi(a, b) {
  const dLat = rad(b[1] - a[1]);
  const dLon = rad(b[0] - a[0]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_MI * Math.asin(Math.min(1, Math.sqrt(s)));
}

function bearing(a, b) {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x =
    Math.cos(rad(a[1])) * Math.sin(rad(b[1])) -
    Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Cumulative road miles per vertex, scaled so the last vertex equals `miles`. */
function cumMiles(line, miles) {
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + havMi(line[i - 1], line[i]));
  const k = miles > 0 && cum[cum.length - 1] > 0 ? miles / cum[cum.length - 1] : 1;
  return cum.map((c) => c * k);
}

/** Point and heading at road mile m of a route. */
function pointAt(route, m) {
  const mi = route.mi;
  const line = route.line;
  m = clamp(m, 0, mi[mi.length - 1]);
  let lo = 1;
  let hi = mi.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (mi[mid] < m) lo = mid + 1;
    else hi = mid;
  }
  const span = mi[lo] - mi[lo - 1];
  const f = span > 0 ? (m - mi[lo - 1]) / span : 0;
  const a = line[lo - 1];
  const b = line[lo];
  return { lon: a[0] + f * (b[0] - a[0]), lat: a[1] + f * (b[1] - a[1]), hdg: bearing(a, b) };
}

/** Rough miles from a point to a polyline (planar, good enough for "is this route far away"). */
function milesToLine(p, line) {
  const kx = 69.17 * Math.cos(rad(p[1]));
  const ky = 69.05;
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    const ax = (line[i - 1][0] - p[0]) * kx;
    const ay = (line[i - 1][1] - p[1]) * ky;
    const bx = (line[i][0] - p[0]) * kx;
    const by = (line[i][1] - p[1]) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? clamp(-(ax * dx + ay * dy) / len2, 0, 1) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best) best = d;
  }
  return best;
}

/** Piecewise-linear y at x over knots [[x, y], ...] (x ascending). */
function interp(knots, x) {
  if (x <= knots[0][0]) return knots[0][1];
  for (let i = 1; i < knots.length; i++) {
    if (x <= knots[i][0]) {
      const [x0, y0] = knots[i - 1];
      const [x1, y1] = knots[i];
      return y0 + ((x - x0) / (x1 - x0 || 1)) * (y1 - y0);
    }
  }
  return knots[knots.length - 1][1];
}

/** Inverse of interp: x at y. */
function interpInv(knots, y) {
  if (y <= knots[0][1]) return knots[0][0];
  for (let i = 1; i < knots.length; i++) {
    if (y <= knots[i][1]) {
      const [x0, y0] = knots[i - 1];
      const [x1, y1] = knots[i];
      return x0 + ((y - y0) / (y1 - y0 || 1)) * (x1 - x0);
    }
  }
  return knots[knots.length - 1][0];
}

// ----------------------------- plan -----------------------------

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function usablePlan(p) {
  return (
    p &&
    typeof p === 'object' &&
    Number.isFinite(p.depart) &&
    Array.isArray(p.routes) &&
    p.routes.length > 0 &&
    p.routes.every((r) => r && Array.isArray(r.line) && r.line.length >= 2 && r.miles > 0)
  );
}

let planCache = null;

/** The real plan file to look for: --plan FILE, else server/data/track-plan.json; null = synthetic only. */
const REAL_PLAN = args.plan === 'fixture' ? null : args.plan ? path.resolve(args.plan) : DEFAULT_PLAN;

/** The plan in use, with per-vertex miles. Re-read when the plan file appears or changes. */
function loadPlan() {
  let key = 'fixture';
  if (REAL_PLAN) {
    try {
      const st = statSync(REAL_PLAN);
      key = `real:${st.mtimeMs}:${st.size}`;
    } catch {
      /* no real plan yet */
    }
  }
  if (planCache && planCache.key === key) return planCache.plan;

  let raw = null;
  let source = 'synthetic fixture (scripts/track-fixtures/plan.json)';
  // The plan that ships is in use (not --plan, and not the synthetic fallback).
  let shipped = false;
  if (key !== 'fixture') {
    const shown = path.relative(path.resolve(HERE, '../..'), REAL_PLAN);
    try {
      const parsed = readJson(REAL_PLAN);
      if (usablePlan(parsed)) {
        raw = parsed;
        source = shown;
        shipped = REAL_PLAN === DEFAULT_PLAN;
      } else {
        console.warn(`[dev] ${shown} is not usable; using the synthetic fixture`);
      }
    } catch (e) {
      console.warn(`[dev] could not read ${shown} (${e.message}); using the synthetic fixture`);
    }
  }
  if (!raw) raw = readJson(path.join(FIX_DIR, 'plan.json'));

  const routes = raw.routes.map((r) => ({
    id: r.id,
    name: r.name,
    color: r.color,
    miles: r.miles,
    line: r.line,
    mi: Array.isArray(r.mi) && r.mi.length === r.line.length ? r.mi : cumMiles(r.line, r.miles),
    stops: Array.isArray(r.stops) ? r.stops : [],
    moving: Array.isArray(r.moving) && r.moving.length >= 2 ? r.moving : null,
    places: Array.isArray(r.places) ? r.places : [],
    totalS: r.totalS,
  }));
  const planRouteId = routes.some((r) => r.id === raw.planRoute) ? raw.planRoute : routes[0].id;
  const planRoute = routes.find((r) => r.id === planRouteId);
  const plan = {
    source,
    rev: String(raw.rev ?? 'dev'),
    depart: raw.depart,
    totalS: raw.totalS > 0 ? raw.totalS : planRoute.totalS || Math.round((planRoute.miles / 79.18) * 3600),
    start: raw.start ?? null,
    finish: raw.finish ?? null,
    planRouteId,
    planRoute,
    routes,
    places: Array.isArray(raw.places) && raw.places.length ? raw.places : planRoute.places,
    // Where the lines come from (the plan file's "source" block), for the credit on the page.
    credit: raw.source && typeof raw.source === 'object' ? raw.source : null,
    // The sample plan, as the server decides it (src/livePlan.ts): the plan that ships, with no
    // departure of the team's own set (TRACK_DEPART in this environment).
    sample: shipped && !String(process.env.TRACK_DEPART ?? '').trim(),
  };
  planCache = { key, plan };
  console.log(`[dev] plan: ${source} (rev ${plan.rev}, ${routes.map((r) => `${r.id} ${Math.round(r.miles)} mi`).join(', ')})`);
  return plan;
}

/** The plan in use as the server holds a plan (TrackPlan), for the shared module. */
function asTrackPlan(plan) {
  return {
    v: 1,
    rev: plan.rev,
    builtAt: '',
    depart: plan.depart,
    planRoute: plan.planRouteId,
    totalS: plan.totalS,
    start: plan.start,
    finish: plan.finish,
    routes: plan.routes,
    places: plan.places,
    ...(plan.credit ? { source: plan.credit } : {}),
  };
}

let bodiesCache = null;

/**
 * Every body of plan.json for the plan in use, made by the server's own code (src/livePublic.ts):
 * the same text the server sends, places, credit, tag and the sample mark included.
 */
function planBodiesOf(plan) {
  if (bodiesCache && bodiesCache.plan === plan) return bodiesCache.bodies;
  const bodies = pub.planBodies(asTrackPlan(plan), REVEAL, { fileRev: plan.rev, sample: plan.sample });
  bodiesCache = { plan, bodies };
  return bodies;
}

/** The same wording as the engine: "near X", "N mi to Y" (close ahead) or "N mi past X". */
function nearText(plan, mile) {
  const places = plan.places;
  if (!places.length) return null;
  let behind = -1;
  let nearest = 0;
  for (let i = 0; i < places.length; i++) {
    if (places[i].mi <= mile) behind = i;
    if (Math.abs(places[i].mi - mile) < Math.abs(places[nearest].mi - mile)) nearest = i;
  }
  if (Math.abs(places[nearest].mi - mile) <= 3) return `near ${places[nearest].name}`;
  const ahead = behind + 1 < places.length ? places[behind + 1] : null;
  if (ahead && (behind < 0 || ahead.mi - mile <= 15)) return `${Math.round(ahead.mi - mile)} mi to ${ahead.name}`;
  return `${Math.round(mile - places[behind].mi)} mi past ${places[behind].name}`;
}

// ----------------------------- runtime switches -----------------------------

const started = Date.now();
let pageId = `dev-${started.toString(36)}`;
let failFeed = false;
// Off by default, as in production today. A frame that is sandboxed without
// allow-same-origin can only read the JSON when this header is sent (/dev/cors?on=1).
let corsOn = args.cors;

/** In-memory admin state (the mock for /api/track/admin). /dev/reset puts it back. */
const ADMIN_DEFAULTS = {
  enabled: true,
  hidden: false,
  start: null,
  finish: null,
  driver: null,
  // As on the server, the operator's speed switch starts from TRACK_SHOW_SPEED.
  showSpeed: REVEAL.speed,
  delayS: 0,
  etaMode: 'paced',
  note: null,
  previewEpoch: 1,
  approved: null, // filled from the fixture on first use: Map(id -> { approved, primary })
};
const admin = { ...ADMIN_DEFAULTS };

/** Per-scenario dev clocks: reset whenever that scenario's page is loaded. */
const clocks = new Map();
function clockFor(key) {
  let c = clocks.get(key);
  if (!c) {
    c = { t0: Date.now() };
    clocks.set(key, c);
  }
  return c;
}

// ----------------------------- static scenarios -----------------------------

const pathCache = new Map();

function staticPath(route, name, atMi, inferred) {
  const key = `${name}|${planCache.key}|${route.id}|${atMi}|${JSON.stringify(inferred)}`;
  let pts = pathCache.get(key);
  if (pts) return pts;
  const end = Math.min(atMi, route.miles);
  const isInferred = (m) => inferred.some(([a, b]) => m > a && m < b);
  pts = [];
  for (let m = 0; m < end; m += 0.5) {
    const p = pointAt(route, m);
    pts.push([r5(p.lon), r5(p.lat), isInferred(m) ? 1 : 0]);
  }
  const last = pointAt(route, end);
  pts.push([r5(last.lon), r5(last.lat), 0]);
  pathCache.set(key, pts);
  return pts;
}

function setDeep(obj, dotted, value) {
  const keys = dotted.split('.');
  let o = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!o || typeof o !== 'object') return;
    o = o[keys[i]];
  }
  if (o && typeof o === 'object') o[keys[keys.length - 1]] = value;
}

/** Feed plus full path for a fixture scenario. */
function staticScenario(name, params) {
  const plan = loadPlan();
  // Both are the lost fixture. nomove: a phone was heard a moment ago (NO MOVEMENT).
  // deadzone: nothing since the last position and the message that brought it (NO SIGNAL,
  // although heard less than 120 s ago when the page opens).
  const fx = readJson(path.join(FIX_DIR, `feed-${name === 'nomove' || name === 'deadzone' ? 'lost' : name}.json`));
  const dev = fx._dev || {};
  if (name === 'nomove') dev.follow = { ...dev.follow, heard: -12000 };
  if (name === 'deadzone') {
    fx.pos.t = fx.stateSince = fx.now - 95000;
    fx.heard = fx.pos.t + 8000;
  }
  delete fx._dev;

  const now = fx.now + (Number(params.get('nowOffset')) || 0) + (Date.now() - clockFor(name).t0);
  fx.now = now;
  for (const [k, off] of Object.entries(dev.follow || {})) setDeep(fx, k, now + off);
  fx.plan = { ...fx.plan, route: plan.planRouteId, rev: plan.rev };

  // ?route=ID puts the car on another route. The engine then reports that route's miles
  // and drops what belongs to the plan route: the next planned stop and the place name.
  const route = plan.routes.find((r) => r.id === params.get('route')) || plan.planRoute;
  if (route !== plan.planRoute && fx.route) {
    fx.route = {
      ...fx.route,
      id: route.id,
      totalMi: Math.round(route.miles),
      dim: plan.routes.filter((r) => r.id !== route.id).map((r) => r.id),
    };
    if (fx.mi) fx.mi = { done: fx.mi.done, left: Math.max(0, Math.round(route.miles - fx.mi.done)) };
    fx.next = null;
    fx.near = null;
  }
  if (params.get('offroute') === '1' && fx.route) fx.route = { ...fx.route, offRoute: true };

  let pts = [];
  if (typeof dev.atMi === 'number' && fx.pos) {
    const p = pointAt(route, Math.min(dev.atMi, route.miles));
    if (fx.state === 'finished' && plan.finish) {
      fx.pos = { ...fx.pos, lat: plan.finish.lat, lon: plan.finish.lon };
    } else {
      fx.pos = { ...fx.pos, lat: r5(p.lat), lon: r5(p.lon), hdg: fx.pos.hdg === null ? null : Math.round(p.hdg) };
    }
    pts = staticPath(route, name, dev.atMi, dev.inferredMi || []);
  }
  fx.path = { epoch: fx.path ? fx.path.epoch : 1, n: pts.length, tail: pts.slice(-TAIL) };

  if (fx.time && fx.start != null && fx.state !== 'finished') {
    const elapsed = Math.max(0, (now - fx.start) / 1000);
    const toGo = Math.max(0, (fx.time.eta - now) / 1000);
    const pct = clamp(Math.round((100 * elapsed) / (elapsed + toGo || 1)), 1, 99);
    fx.time = { ...fx.time, elapsedS: Math.round(elapsed), toGoS: Math.round(toGo), elapsedPct: pct, toGoPct: 100 - pct };
  }
  return { feed: fx, pts };
}

// ----------------------------- drive scenario -----------------------------

/** The wheel changes hands at every planned stop; these three take turns. */
const DRIVERS = ['Scott', 'Joe', 'Alex'];
/** How far into a stop the next driver takes over, and when the stop counts as used. */
const HANDOVER_S = 120;
const STOP_USED_S = 240;
let driveModel = null;

/**
 * feed.local for the fake car, by the server's own rule (src/liveLocal.ts): the zone where the
 * car is, daylight time on the dates it is in force, and the next sunset or sunrise.
 */
function devLocal(lon, lat, now) {
  return localAt(lat, lon, now);
}

/** Precompute the whole fake run for the plan in use. */
function buildDrive(plan) {
  if (driveModel && driveModel.key === planCache.key) return driveModel;
  const route = plan.planRoute;
  const stops = route.stops
    .filter((s) => s.mi > 0 && s.mi < route.miles)
    .slice()
    .sort((a, b) => a.mi - b.mi);
  const dwellTotal = stops.reduce((s, x) => s + x.dwellS, 0);
  const knots = route.moving || [
    [0, 0],
    [route.miles, Math.max(3600, plan.totalS - dwellTotal)],
  ];
  const PACE = 0.97; // the fake car runs 3% faster than plan
  const planMovT = (m) => interp(knots, m);
  const movT = (m) => planMovT(m) * PACE;
  const mileAtMov = (t) => interpInv(knots, t / PACE);

  let acc = 0;
  const sched = stops.map((s) => {
    const arr = movT(s.mi) + acc;
    acc += s.dwellS;
    return { ...s, arr, dep: arr + s.dwellS };
  });
  const endT = movT(route.miles) + acc;

  // One dead zone: no fixes while the car is between these miles.
  const dz0 = route.miles * 0.3;
  const dz1 = dz0 + 55;
  const timeAtMile = (m) => movT(m) + sched.reduce((s, x) => s + (x.mi < m ? x.dwellS : 0), 0);
  const dzT0 = timeAtMile(dz0);

  function at(t) {
    if (t <= 0) return { mile: 0, stop: null, stopsDone: 0 };
    if (t >= endT) return { mile: route.miles, stop: null, stopsDone: sched.length };
    let dwellDone = 0;
    let k = 0;
    for (const s of sched) {
      if (t >= s.dep) {
        dwellDone += s.dwellS;
        k++;
        continue;
      }
      if (t >= s.arr) return { mile: s.mi, stop: s, stoppedFor: t - s.arr, stopsDone: k };
      break;
    }
    return { mile: Math.min(route.miles, mileAtMov(t - dwellDone)), stop: null, stopsDone: k };
  }

  // Display points: one per 20 s of driving, none while stopped or in the dead zone; the
  // dead zone is filled with the route's own shape (inferred = 1) once the car reappears.
  const pts = [];
  let inDz = false;
  for (let t = 0; t < endT; t += 20) {
    const a = at(t);
    if (a.stop) continue;
    if (a.mile > dz0 && a.mile < dz1) {
      inDz = true;
      continue;
    }
    if (inDz) {
      for (let m = dz0 + 2; m < dz1; m += 2) {
        const q = pointAt(route, m);
        pts.push({ t, w: [r5(q.lon), r5(q.lat), 1] });
      }
      inDz = false;
    }
    const p = pointAt(route, a.mile);
    pts.push({ t, w: [r5(p.lon), r5(p.lat), 0] });
  }
  const fin = plan.finish ? [plan.finish.lon, plan.finish.lat] : route.line[route.line.length - 1];
  pts.push({ t: endT, w: [r5(fin[0]), r5(fin[1]), 0] });

  function countAt(t) {
    let lo = 0;
    let hi = pts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].t <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  driveModel = { key: planCache.key, route, sched, endT, dz0, dz1, dzT0, at, pts, countAt, planMovT, timeAtMile };
  return driveModel;
}

const driveSessions = new Map();

function driveSession(plan, params) {
  const model = buildDrive(plan);
  const speedup = clamp(Number(params.get('speedup')) || args.speedup || 120, 1, 5000);
  const startMi = params.has('startMi') ? clamp(Number(params.get('startMi')) || 0, 0, model.route.miles) : null;
  const key = `${speedup}|${startMi}|${model.key}`;
  let s = driveSessions.get(key);
  if (!s) {
    s = { key, t0: Date.now(), speedup, simStart: startMi === null ? -600 : model.timeAtMile(startMi) };
    driveSessions.set(key, s);
  }
  return s;
}

function driveScenario(params) {
  const plan = loadPlan();
  const m = buildDrive(plan);
  const sess = driveSession(plan, params);
  const t = sess.simStart + ((Date.now() - sess.t0) / 1000) * sess.speedup; // seconds since departure
  const depart = plan.depart;
  const now = Math.round(depart + t * 1000);
  const route = m.route;

  const feed = {
    v: 1,
    page: pageId,
    now,
    pollSec: 5,
    state: 'pre',
    plan: { depart, totalS: plan.totalS, route: route.id, rev: plan.rev },
    start: null,
    finish: null,
    pos: null,
    heard: null,
    route: null,
    mi: null,
    speed: { avg: null, now: null, plan: Math.round((route.miles / plan.totalS) * 3600), show: true },
    time: null,
    driver: { name: DRIVERS[0], since: depart - 900000 },
    next: null,
    near: null,
    stopsDone: 0,
    path: { epoch: 1, n: 0, tail: [] },
    note: null,
  };
  if (t < 0) return { feed, pts: [] };

  const finished = t >= m.endT;
  const a = m.at(t);
  let state = 'live';
  let mile = a.mile;
  let refT = t; // the ETA's reference time
  let posT = now - 2000;
  let heard = now - 3000;
  const cruise = () => {
    const d = (m.at(t + 5).mile - m.at(t - 5).mile) / 10;
    return Math.max(0, Math.round(d * 3600 + 2 * Math.sin(t / 97)));
  };
  let speedNow = cruise();
  if (finished) {
    state = 'finished';
    speedNow = 0;
  } else if (a.stop) {
    state = 'stopped';
    speedNow = 0;
    posT = Math.round(depart + a.stop.arr * 1000);
    heard = now - 5000;
  } else if (a.mile > m.dz0 && a.mile < m.dz1) {
    // Silent stretch: the last fix was at dz0.
    mile = m.dz0;
    refT = m.dzT0;
    posT = heard = Math.round(depart + m.dzT0 * 1000);
    if (t - m.dzT0 > 90) {
      state = 'lost';
      speedNow = null;
    }
  }

  const nShown = finished ? m.pts.length : m.countAt(t);
  const pts = m.pts.slice(0, nShown).map((p) => p.w);
  const here = pointAt(route, mile);

  // Projected finish in "plan" mode: planned moving time for the miles left plus the
  // planned stops not yet used, minus credit for a stop in progress.
  let remain = m.planMovT(route.miles) - m.planMovT(mile);
  for (const s of m.sched) {
    if (s.mi > mile + 1e-6) remain += s.dwellS;
    else if (a.stop === s) remain += Math.max(0, s.dwellS - a.stoppedFor);
  }
  let eta = depart + (refT + remain) * 1000;
  eta = remain > 3 * 3600 ? Math.round(eta / 300000) * 300000 : Math.round(eta / 60000) * 60000;
  const finishMs = Math.round(depart + m.endT * 1000);
  if (finished) eta = finishMs;

  const elapsed = finished ? m.endT : t;
  const toGo = finished ? 0 : Math.max(0, (eta - now) / 1000);
  const pct = finished ? 100 : clamp(Math.round((100 * elapsed) / (elapsed + toGo || 1)), 1, 99);
  const heardH = Math.max(1 / 3600, ((finished ? finishMs : heard) - depart) / 3600000);
  // The next driver takes over a couple of minutes into each stop.
  const driverIdx = a.stopsDone + (a.stop && a.stoppedFor >= HANDOVER_S ? 1 : 0);
  const nextStop = m.sched.find((s) => s.mi > mile + 1e-6) || null;
  const car = [here.lon, here.lat];

  // Who drove which stretch, oldest first; the last one ends at the car.
  const legs = [];
  for (let i = 0; i <= driverIdx; i++) {
    const from = i === 0 ? 0 : m.sched[i - 1].mi;
    const to = i < driverIdx ? m.sched[i].mi : Math.max(from, mile);
    legs.push({
      name: DRIVERS[i % DRIVERS.length],
      fromMi: r1(from),
      toMi: r1(to),
      since: i === 0 ? depart : Math.round(depart + (m.sched[i - 1].arr + HANDOVER_S) * 1000),
    });
  }

  feed.state = state;
  feed.start = depart;
  feed.finish = finished ? finishMs : null;
  feed.pos = finished
    ? { lat: pts[pts.length - 1][1], lon: pts[pts.length - 1][0], hdg: null, t: finishMs }
    : { lat: r5(here.lat), lon: r5(here.lon), hdg: Math.round(here.hdg), t: posT };
  feed.heard = finished ? finishMs : heard;
  feed.route = {
    id: route.id,
    totalMi: Math.round(route.miles),
    offRoute: false,
    dim: plan.routes.filter((r) => r.id !== route.id && milesToLine(car, r.line) > 13.8).map((r) => r.id),
  };
  feed.mi = { done: Math.round(mile), left: Math.round(route.miles - mile) };
  feed.speed.avg = Math.round((mile / heardH) * 10) / 10;
  feed.speed.now = speedNow;
  feed.time = {
    elapsedS: Math.round(elapsed),
    toGoS: Math.round(toGo),
    elapsedPct: pct,
    toGoPct: 100 - pct,
    eta,
    aheadS: Math.round((depart + plan.totalS * 1000 - eta) / 1000),
    mode: 'plan',
  };
  feed.driver = { name: legs[legs.length - 1].name, since: legs[legs.length - 1].since };
  feed.legs = legs;
  // When the car came to rest, or was last heard; absent in every other state.
  if (state === 'stopped') feed.stateSince = posT;
  else if (state === 'lost') feed.stateSince = heard;
  feed.stopsDone = a.stopsDone + (a.stop && a.stoppedFor >= STOP_USED_S ? 1 : 0);
  feed.local = devLocal(feed.pos.lon, feed.pos.lat, now);
  feed.next = nextStop ? { name: nextStop.name, mi: nextStop.mi, inMi: Math.round(nextStop.mi - mile) } : null;
  feed.near = nearText(plan, mile);
  feed.path = { epoch: 1, n: pts.length, tail: pts.slice(-TAIL) };
  return { feed, pts };
}

// ----------------------------- scenario plumbing -----------------------------

/** Scenario name and page-URL knobs for a request (own query first, then the Referer's). */
function scenarioOf(req, url) {
  let params = url.searchParams;
  let name = params.get('scenario');
  if (!name && req.headers.referer) {
    try {
      const ref = new URL(req.headers.referer);
      params = ref.searchParams;
      name = params.get('scenario');
    } catch {
      /* ignore a malformed Referer */
    }
  }
  if (!SCENARIOS.includes(name)) name = args.scenario;
  return { name, params };
}

function buildScenario(name, params) {
  const { feed, pts } = name === 'drive' ? driveScenario(params) : staticScenario(name, params);
  feed.page = pageId;

  // Page-URL knobs.
  if (params.has('note')) feed.note = params.get('note') || null;
  if (params.get('show') === '0') feed.speed = { ...feed.speed, now: null, show: false };
  if (params.has('poll')) feed.pollSec = Number(params.get('poll')) || feed.pollSec;
  if (params.has('ahead') && feed.time) feed.time = { ...feed.time, aheadS: Number(params.get('ahead')) || 0 };
  // As the engine (EngineFeed in liveEngine.ts): the moment the feed is as of. That is now,
  // or with ?delay=SECONDS (else the admin mock's delayS) now less a publication delay, and
  // then every moment of the drive the page counts a duration from (heard, pos.t,
  // stateSince) is moved back by the delay too, so a page that counts from asOf shows the
  // same "updated" and "stopped" figures as without the delay, and one that counts from its
  // own clock shows them long by the delay.
  const delayMs = clamp(Number(params.get('delay')) || admin.delayS || 0, 0, 21600) * 1000;
  feed.asOf = feed.now - delayMs;
  if (delayMs) {
    if (typeof feed.heard === 'number') feed.heard -= delayMs;
    if (feed.pos && typeof feed.pos.t === 'number') feed.pos = { ...feed.pos, t: feed.pos.t - delayMs };
    if (typeof feed.stateSince === 'number') feed.stateSince -= delayMs;
  }
  if (params.get('old') === '1') {
    // As an older server would answer: none of the fields added for the route bar and the status copy.
    for (const k of ['legs', 'local', 'stopsDone', 'stateSince', 'asOf']) delete feed[k];
  }
  if (params.get('stress') === '1') {
    // The longest text every field can carry, to check that nothing clips or scrolls (the
    // banner too, unless ?note= gives one).
    if (!params.has('note')) feed.note = 'Fuel stop is running long while a tyre is checked. Back on the road shortly. Thank you for following along, more from the next stop!!';
    if (feed.driver) feed.driver = { ...feed.driver, name: 'Maximilianovichs' };
    if (feed.near !== null) feed.near = '123 mi past Truth or Consequences, NM';
    if (feed.next) feed.next = { ...feed.next, name: 'Driver change + fuel about 15 miles short of Clines Corners', inMi: 1234 };
    if (feed.time) feed.time = { ...feed.time, aheadS: -3919 - 3600 * 9 };
    if (feed.mi) {
      const total = feed.route ? feed.route.totalMi : feed.mi.done + feed.mi.left;
      feed.mi = { done: total - 1, left: 1 };
      // Five drivers (one more than there are driver colours) and the longest name allowed.
      const cuts = [0, 472, 957, 1441, 1927, 2412, total - 1];
      const names = ['Scott', 'Joe', 'Alex', 'Sam', 'Maximilianovichs', 'Scott'];
      feed.legs = names.map((who, i) => ({
        name: who,
        fromMi: cuts[i],
        toMi: cuts[i + 1],
        since: feed.start + Math.round((cuts[i] / total) * feed.plan.totalS) * 1000,
      }));
      feed.stopsDone = 5;
    }
  }

  // The admin mock's overrides, so admin.html and the page can be tried together.
  if (admin.note !== null && !params.has('note')) feed.note = admin.note;
  if (!admin.showSpeed) feed.speed = { ...feed.speed, now: null, show: false };
  if (admin.driver && feed.driver) feed.driver = { ...feed.driver, name: admin.driver };
  if (feed.time) feed.time.mode = admin.etaMode;
  if (admin.start !== null && feed.start !== null) feed.start = admin.start;
  if (admin.finish !== null && feed.start !== null && feed.state !== 'finished') {
    feed.state = 'finished';
    feed.finish = admin.finish;
    if (feed.time) feed.time = { ...feed.time, toGoS: 0, elapsedPct: 100, toGoPct: 0, eta: admin.finish };
  }
  let hidden = false;
  if (!admin.enabled || admin.hidden) {
    // Switched off or hidden, the server answers with a blank feed (blankFeed in
    // liveEngineStub.ts): nothing positional, no times, no driver.
    hidden = true;
    Object.assign(feed, {
      state: admin.enabled ? 'paused' : 'off',
      start: null,
      finish: null,
      pos: null,
      heard: null,
      route: null,
      mi: null,
      speed: { avg: null, now: null, plan: feed.speed.plan, show: feed.speed.show },
      time: null,
      driver: null,
      next: null,
      near: null,
      path: { epoch: (feed.path.epoch || 1) + 1000, n: 0, tail: [] },
    });
    delete feed.legs;
    delete feed.local;
    delete feed.stopsDone;
    delete feed.stateSince;
  }
  // A blank feed has no view behind it, so no moment it is as of (as the engine's).
  if (feed.state === 'paused' || feed.state === 'off') delete feed.asOf;
  hidden = hidden || feed.state === 'paused' || feed.state === 'off';
  // As the server sends it (src/livePublic.ts): named fields only, shaped by the settings, with
  // the tag of the plan.json body this page is given. A sample plan is shaped as the server
  // shapes it, so the page never shows a countdown beside "Sample plan": no departure, and
  // "overdue" goes out as "pre". Otherwise the fixtures keep the departure they were made with.
  const view = hidden ? 'hidden' : RUN_STATES.has(feed.state) ? 'open' : 'quiet';
  const plan = loadPlan();
  const tag = planBodiesOf(plan)[view].tag;
  const out = pub.publicFeed(feed, { preview: false }, REVEAL, { fileRev: plan.rev, sample: plan.sample, tag });
  return { feed: out, pts: hidden ? [] : pts, hidden, view };
}

// ----------------------------- admin mock -----------------------------

function adminStatus() {
  const fx = readJson(path.join(FIX_DIR, 'admin-status.json'));
  delete fx._dev;
  const shift = Date.now() - fx.now;
  const mv = (v) => (typeof v === 'number' ? v + shift : v);
  if (!admin.approved) {
    admin.approved = new Map(fx.devices.map((d) => [d.id, { approved: d.approved, primary: d.primary }]));
  }
  fx.now = mv(fx.now);
  fx.liveFrom = mv(fx.liveFrom);
  fx.liveUntil = mv(fx.liveUntil);
  fx.start = admin.start !== null ? admin.start : mv(fx.start);
  fx.finish = admin.finish;
  fx.enabled = admin.enabled;
  fx.hidden = admin.hidden;
  fx.devices = fx.devices.map((d) => {
    const a = admin.approved.get(d.id) || { approved: false, primary: false };
    return {
      ...d,
      approved: a.approved,
      primary: a.primary,
      firstSeen: mv(d.firstSeen),
      lastSeen: mv(d.lastSeen),
      lastFixT: mv(d.lastFixT),
      run: d.run ? { ...d.run, id: mv(d.run.id) } : null,
      st: d.st ? { ...d.st, lastFixT: mv(d.st.lastFixT) } : undefined,
    };
  });
  fx.store.lastAppend = mv(fx.store.lastAppend);
  fx.previewEpoch = admin.previewEpoch;
  const plan = loadPlan();
  fx.plan = { rev: plan.rev, depart: plan.depart, route: plan.planRouteId, totalS: plan.totalS };
  fx.overrides = {
    hidden: admin.hidden,
    liveFrom: null,
    liveUntil: null,
    start: admin.start,
    finish: admin.finish,
    driver: admin.driver,
    showSpeed: admin.showSpeed,
    delayS: admin.delayS,
    etaMode: admin.etaMode,
    note: admin.note,
  };
  return fx;
}

/** The mock answers in the same shapes as liveHttp.ts, so admin.html is exercised for real. */
function adminAction(body) {
  const fail = (error, code = 400) => ({ code, body: { ok: false, error } });
  const ok = (extra) => ({ code: 200, body: { ok: true, saved: true, ...extra } });
  if (!body || typeof body !== 'object' || typeof body.action !== 'string') return fail('unknown action');
  const status = adminStatus(); // also makes sure the device table exists
  const dev = (id) => (typeof id === 'string' ? admin.approved.get(id) : undefined);

  switch (body.action) {
    case 'status':
      return { code: 200, body: status };
    case 'approve':
    case 'unapprove':
    case 'primary': {
      if (typeof body.id !== 'string' || body.id.length < 16) return fail('id must be a full device id');
      const d = dev(body.id);
      if (!d) return fail('unknown device', 404);
      if (body.action === 'approve') d.approved = true;
      if (body.action === 'unapprove') {
        d.approved = false;
        d.primary = false;
      }
      if (body.action === 'primary') {
        if (!d.approved) return fail('device is not approved', 409);
        for (const x of admin.approved.values()) x.primary = false;
        d.primary = true;
      }
      return ok({ device: adminStatus().devices.find((x) => x.id === body.id) ?? null });
    }
    case 'hide':
    case 'show':
      admin.hidden = body.action === 'hide';
      return ok({ hidden: admin.hidden });
    case 'disable':
    case 'enable':
      admin.enabled = body.action === 'enable';
      return ok({ enabled: admin.enabled });
    case 'previewToken': {
      const hours = body.hours === undefined || body.hours === null ? 12 : body.hours;
      if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0 || hours > 72) {
        return fail('hours must be more than 0 and at most 72');
      }
      const expires = Math.round(Date.now() + hours * 3600000);
      return { code: 200, body: { ok: true, token: `${expires}.${admin.previewEpoch}.${'d'.repeat(64)}`, expires } };
    }
    case 'rotatePreview':
      admin.previewEpoch++;
      return ok({ epoch: admin.previewEpoch });
    case 'set': {
      const time = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 1e12 && v < 4.1e12;
      let changed = 0;
      for (const [key, v] of Object.entries(body)) {
        switch (key) {
          case 'action':
            continue;
          case 'start':
          case 'finish':
            if (v !== null && !time(v)) return fail(`${key} must be an epoch time in ms, or null`);
            admin[key] = v;
            break;
          case 'unfinish':
            if (v !== true) return fail('unfinish must be true');
            admin.finish = null;
            break;
          case 'driver': {
            if (v !== null && typeof v !== 'string') return fail('driver must be text, or null');
            const word = v === null ? '' : (v.trim().split(/\s+/)[0] || '').slice(0, 16);
            admin.driver = word === '' ? null : /^\p{L}+$/u.test(word) ? word : 'Driver';
            break;
          }
          case 'showSpeed':
            if (typeof v !== 'boolean') return fail('showSpeed must be true or false');
            admin.showSpeed = v;
            break;
          case 'delayS':
            if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 21600) return fail('delayS must be between 0 and 21600');
            admin.delayS = Math.round(v);
            break;
          case 'etaMode':
            if (v !== 'plan' && v !== 'paced') return fail('etaMode must be "plan" or "paced"');
            admin.etaMode = v;
            break;
          case 'note': {
            if (v !== null && typeof v !== 'string') return fail('note must be text, or null');
            // control and format characters (bidi marks among them) never reach the page
            const text = v === null ? '' : v.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 140);
            admin.note = text || null;
            break;
          }
          default:
            return fail(`unknown setting: ${key.replace(/[^\w.-]/g, '').slice(0, 32)}`);
        }
        changed++;
      }
      if (!changed) return fail('nothing to set');
      return ok({ overrides: adminStatus().overrides, cfg: status.cfg });
    }
    default:
      return fail('unknown action');
  }
}

function readBody(req, limit = 128 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ----------------------------- http -----------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function trackHeaders(extra) {
  return {
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...extra,
  };
}

function send(res, code, headers, body) {
  res.writeHead(code, headers);
  res.end(body);
}

function sendJson(res, code, obj, extra) {
  sendJsonText(res, code, JSON.stringify(obj), extra);
}

function sendJsonText(res, code, text, extra) {
  const cors = corsOn ? { 'Access-Control-Allow-Origin': '*' } : {};
  send(res, code, trackHeaders({ 'Content-Type': MIME['.json'], ...cors, ...extra }), text);
}

async function fileIfExists(file) {
  try {
    const st = await stat(file);
    return st.isFile() ? file : null;
  } catch {
    return null;
  }
}

async function sendPage(res, file) {
  send(res, 200, trackHeaders({ 'Content-Type': MIME['.html'] }), await readFile(file));
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function devIndex() {
  const row = (label, href) => `<li><a href="${esc(href)}">${esc(label)}</a></li>`;
  const plan = loadPlan();
  // The planned stop before the one with the longest name: held there (drive at 1x) the page
  // is at its tallest for an ordinary state, the long name being the next stop's second line.
  const stops = plan.planRoute.stops.filter((s) => s.mi > 0 && s.mi < plan.planRoute.miles).sort((a, b) => a.mi - b.mi);
  let before = 0;
  for (let i = 1; i < stops.length - 1; i++) {
    if (String(stops[i + 1].name).length > String(stops[before + 1].name).length) before = i;
  }
  const held = stops.length > 1 ? `scenario=drive&speedup=1&startMi=${stops[before].mi}&restart=1` : 'scenario=stopped';
  const longNote = 'Fuel stop is running long while a tyre is checked. Back on the road shortly. Thank you for following along, more from the next stop!!';
  const testNote = 'Test in progress. This is not the real run.'; // the banner the server shows during a test drive
  const items = [];
  for (const s of SCENARIOS) {
    items.push(
      `<li><b>${s}</b>: <a href="/track/?scenario=${s}">/track/</a> &middot; <a href="/?scenario=${s}">/ (track host shape)</a> &middot; ` +
        `<a href="/embed?scenario=${s}">framed 980&times;700</a> &middot; <a href="/embed?scenario=${s}&amp;w=320&amp;h=auto">framed 320 wide, as tall as its content</a></li>`,
    );
  }
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tracker page dev</title>
<body style="font: 15px/1.5 -apple-system, 'Helvetica Neue', Arial, sans-serif; margin: 24px; max-width: 760px">
<h1 style="font-size: 20px">Tracker page dev server</h1>
<p>Plan in use: ${esc(plan.source)} (rev ${esc(plan.rev)}). Default scenario: <b>${esc(args.scenario)}</b>.</p>
<ul>${items.join('\n')}</ul>
<ul>
${row('drive at 600x', '/track/?scenario=drive&speedup=600&restart=1')}
${row('drive from mile 900', '/track/?scenario=drive&startMi=900&restart=1')}
${row('live with a banner and current speed hidden', '/track/?scenario=live&show=0&note=Fuel%20stop%20running%20long.%20Back%20on%20the%20road%20shortly.')}
${row('live with the longest text in every field and five drivers', '/track/?scenario=live&stress=1')}
${row('held at a planned stop, the longest stop name next: the tallest ordinary page, framed 320 wide', `/embed?${held}&w=320&h=auto`)}
${row('the tallest page of all: stopped, the longest text in every field, framed 320 wide (20 px more while feed.json fails)', '/embed?scenario=stopped&stress=1&w=320&h=auto')}
${row('a three-line banner in the 980 x 700 frame (the next stop drops its place, so the dial keeps some size)', `/embed?${held}&note=${encodeURIComponent(longNote)}`)}
${row('the tallest ordinary page in a host page\'s 320 x 1,160 phone frame, with the test-drive banner', `/embed?${held}&w=320&h=1160&note=${encodeURIComponent(testNote)}`)}
${row('the test-drive banner in the 980 x 700 frame', `/embed?${held}&note=${encodeURIComponent(testNote)}`)}
${row('stopped, published ten minutes late (?delay=600): the same "stopped" and "updated" figures as without', '/track/?scenario=stopped&delay=600')}
${row('live on another route (the route bar rescales, no stops or place names)', '/track/?scenario=live&route=northern')}
${row('live, off every route', '/track/?scenario=live&offroute=1')}
${row('operator page (admin key: dev)', '/track/admin.html')}
${row('feed.json fails (503): on', '/dev/fail?feed=1')}
${row('feed.json fails: off', '/dev/fail?feed=0')}
${row('new feed.page id (open pages reload themselves)', '/dev/bump-page')}
${row('framed, sandboxed without allow-same-origin (needs the CORS header below)', '/embed?scenario=live&sandbox=allow-scripts%20allow-popups')}
${row('CORS header on the JSON: on', '/dev/cors?on=1')}
${row('CORS header on the JSON: off (production sends it: turn it on to match)', '/dev/cors?on=0')}
${row('reset the admin mock and the dev switches', '/dev/reset')}
</ul>
</body>`;
}

function embedPage(url) {
  const w = clamp(Number(url.searchParams.get('w')) || 980, 200, 2400);
  // h=auto: the frame is kept exactly as tall as the page inside it (the narrow embed).
  const auto = url.searchParams.get('h') === 'auto';
  const h = auto ? 600 : clamp(Number(url.searchParams.get('h')) || 700, 200, 2400);
  const sandbox = url.searchParams.get('sandbox');
  const inner = new URLSearchParams(url.searchParams);
  for (const k of ['w', 'h', 'sandbox', 'shape']) inner.delete(k);
  const base = url.searchParams.get('shape') === 'root' ? '/' : '/track/';
  const qs = inner.toString();
  const src = base + (qs ? `?${qs}` : '');
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Embed test ${w}&times;${h}</title>
<body style="margin: 0; background: #f3efe6; color: #333; font: 14px/1.4 -apple-system, 'Helvetica Neue', Arial, sans-serif">
<iframe id="frame" src="${esc(src)}" width="${w}" height="${h}" title="Live trip tracker"${sandbox !== null ? ` sandbox="${esc(sandbox)}"` : ''} style="display: block; border: 0; width: ${w}px; height: ${h}px"></iframe>
<p style="margin: 12px">Host page below the frame (${w} &times; <span id="frame-h">${h}</span>). It must still scroll when the pointer is over the map.</p>
<div style="height: 1400px"></div>
${
  auto
    ? `<script>
  // Dev harness only (this page is not the tracker and carries no CSP): follow the height of
  // the page inside the frame, the way a host page that sizes the embed to its content would.
  (function () {
    var frame = document.getElementById('frame');
    var shown = document.getElementById('frame-h');
    function fit() {
      try {
        var body = frame.contentDocument && frame.contentDocument.body;
        if (!body) return;
        // In the one-column layout the body is as tall as its content, whatever the frame's height.
        var want = Math.ceil(body.getBoundingClientRect().height);
        if (want > 100 && Math.abs(want - frame.clientHeight) >= 1) {
          frame.style.height = want + 'px';
          frame.setAttribute('height', want);
          shown.textContent = want;
        }
      } catch (e) { /* a sandboxed frame cannot be measured from here */ }
    }
    setInterval(fit, 250);
    frame.addEventListener('load', fit);
  })();
</script>`
    : ''
}
</body>`;
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://dev.local');
  let p = decodeURIComponent(url.pathname);

  // -- admin mock --
  if (p === '/api/track/admin') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    if (req.headers['x-track-admin'] !== ADMIN_KEY) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (e) {
      return sendJson(res, e.status === 413 ? 413 : 400, { ok: false, error: e.status === 413 ? 'body too large' : 'invalid JSON' });
    }
    const out = adminAction(body);
    return sendJson(res, out.code, out.body);
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, 405, { 'Content-Type': MIME['.txt'] }, 'method not allowed');
  }

  // -- dev helpers --
  if (p === '/dev' || p === '/dev/') return send(res, 200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' }, devIndex());
  if (p === '/embed') return send(res, 200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' }, embedPage(url));
  if (p === '/dev/fail') {
    failFeed = url.searchParams.get('feed') === '1';
    return send(res, 200, { 'Content-Type': MIME['.txt'] }, `feed.json failing: ${failFeed}\n`);
  }
  if (p === '/dev/cors') {
    corsOn = url.searchParams.get('on') === '1';
    return send(res, 200, { 'Content-Type': MIME['.txt'] }, `Access-Control-Allow-Origin on the JSON: ${corsOn}\n`);
  }
  if (p === '/dev/reset') {
    Object.assign(admin, ADMIN_DEFAULTS);
    failFeed = false;
    corsOn = args.cors;
    clocks.clear();
    driveSessions.clear();
    return send(res, 200, { 'Content-Type': MIME['.txt'] }, 'admin mock, clocks and switches reset\n');
  }
  if (p === '/dev/bump-page') {
    pageId = `dev-${Date.now().toString(36)}`;
    return send(res, 200, { 'Content-Type': MIME['.txt'] }, `feed.page is now ${pageId}\n`);
  }

  // -- the two URL shapes: /track/... and /... --
  if (p === '/track') return send(res, 301, { Location: `/track/${url.search}` }, '');
  if (p.startsWith('/track/')) p = p.slice('/track'.length);

  if (p === '/' || p === '/index.html' || p === '/page.html') {
    const file = (await fileIfExists(path.join(PUBLIC_DIR, 'page.html'))) || (await fileIfExists(path.join(PUBLIC_DIR, 'index.html')));
    if (!file) return send(res, 404, { 'Content-Type': MIME['.txt'] }, 'page.html / index.html not found in server/public/track');
    const { name, params } = scenarioOf(req, url);
    if (name === 'drive') {
      if (params.has('restart')) driveSessions.clear();
    } else {
      clocks.delete(name); // every page load starts the fixture at its nominal "now"
    }
    return sendPage(res, file);
  }

  if (p === '/feed.json' || p === '/path.json' || p === '/plan.json') {
    const { name, params } = scenarioOf(req, url);
    if (p === '/feed.json' && failFeed) return sendJson(res, 503, { ok: false, error: 'dev: feed failing' });
    const scn = buildScenario(name, params);
    if (p === '/feed.json') return sendJson(res, 200, scn.feed);
    if (p === '/plan.json') return sendJsonText(res, 200, planBodiesOf(loadPlan())[scn.view].text);
    const from = clamp(Math.floor(Number(url.searchParams.get('from')) || 0), 0, scn.pts.length);
    return sendJson(res, 200, { epoch: scn.feed.path.epoch, from, pts: scn.pts.slice(from) });
  }

  // -- static files --
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    return send(res, 403, { 'Content-Type': MIME['.txt'] }, 'forbidden');
  }
  const found = await fileIfExists(file);
  if (!found) return send(res, 404, trackHeaders({ 'Content-Type': MIME['.txt'] }), 'not found');
  const type = MIME[path.extname(found).toLowerCase()] || 'application/octet-stream';
  return send(res, 200, trackHeaders({ 'Content-Type': type }), req.method === 'HEAD' ? '' : await readFile(found));
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('[dev] error', req.method, req.url, err);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': MIME['.txt'] });
    res.end('dev server error');
  });
});

server.on('error', (err) => {
  console.error(`[dev] ${err.code === 'EADDRINUSE' ? `port ${args.port} is in use` : err.message}`);
  process.exit(1);
});

server.listen(args.port, args.host, () => {
  const shown = args.host === '0.0.0.0' || args.host === '::' ? 'localhost' : args.host;
  // The port it really has: --port 0 takes any free one (the tests do).
  const port = server.address().port;
  loadPlan();
  console.log(`[dev] tracker page: http://${shown}:${port}/track/   (default scenario: ${args.scenario})`);
  console.log(`[dev] links:        http://${shown}:${port}/dev`);
  console.log(`[dev] operator:     http://${shown}:${port}/track/admin.html   (admin key: ${ADMIN_KEY})`);
});
