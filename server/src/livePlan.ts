/**
 * The live tracker's plan: the plan file (server/data/track-plan.json, or a team's own), its
 * checks, and the plan a team's settings make of it (TRACK_DEPART, TRACK_PLAN_HOURS,
 * TRACK_STOPS, TRACK_PLAN_ROUTE, TRACK_PLAN_FILE; planFromEnv).
 *
 * A plan or a setting that cannot be used never takes the server down: loadTrackPlan answers
 * null, planFromEnv every problem it finds, and the tracker then says it is not configured
 * (liveHttp.ts). It never shows another plan instead.
 *
 * Plain Node loads this file as it is (scripts/track-plan.mjs, scripts/lib/server-code.mjs),
 * so it keeps to syntax that Node can strip and imports no other file of the server at run
 * time (`import type` only). Where it needs the route geometry it has small private copies,
 * held equal to liveGeo.ts by livePlanSettings.test.ts.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Reveal } from "./livePublic.js";
import type { PlanPlace, PlanRoute, PlanStop, RouteId, TrackPlan } from "./liveTypes.js";

/** A route id: lower-case letters, digits and dashes, starting with a letter, 1 to 24 characters. */
export const ROUTE_ID = /^[a-z][a-z0-9-]{0,23}$/;
/** Rounding slack, in miles, wherever a mile is compared with the route's length. */
const MILE_SLACK = 0.5;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isText = (v: unknown): v is string => typeof v === "string";
const isPair = (v: unknown): v is [number, number] =>
  Array.isArray(v) && v.length === 2 && isNum(v[0]) && isNum(v[1]);
const isLat = (v: unknown): v is number => isNum(v) && Math.abs(v) <= 90;
const isLon = (v: unknown): v is number => isNum(v) && Math.abs(v) <= 180;

/**
 * Structural checks that the engine relies on. Returns a list of problems (empty = valid).
 * Never throws, whatever it is handed: the file is read from disk and could hold anything.
 * (Whether the numbers are the RIGHT ones — totals that reconcile with the report, stops
 * where the report puts them — is checked by livePlan.test.ts.)
 */
export function validateTrackPlan(p: unknown): string[] {
  if (!isRec(p)) return ["plan is not an object"];
  const errs: string[] = [];
  if (p.v !== 1) errs.push("v must be 1");
  if (!isText(p.rev)) errs.push("rev must be a string");
  if (!isText(p.builtAt)) errs.push("builtAt must be a string");
  if (!isNum(p.depart) || p.depart <= 0) errs.push("depart must be a finite epoch ms");
  if (!isNum(p.totalS) || p.totalS <= 0) errs.push("totalS must be positive");
  for (const k of ["start", "finish"] as const) {
    const pt = p[k];
    if (!isRec(pt) || !isLat(pt.lat) || !isLon(pt.lon)) errs.push(`${k} needs lat/lon`);
    else if (!isText(pt.name)) errs.push(`${k} needs a name`);
    else {
      if (pt.label !== undefined && !(isText(pt.label) && pt.label.length >= 1 && pt.label.length <= 12)) errs.push(`${k}.label must be 1 to 12 characters`);
      if (pt.zone !== undefined && !(isText(pt.zone) && knownZone(pt.zone))) errs.push(`${k}.zone must be a time zone such as America/Chicago`);
    }
  }
  if (!Array.isArray(p.routes) || p.routes.length === 0) {
    errs.push("routes must be a non-empty array");
    return errs;
  }
  const routes: unknown[] = p.routes;
  const ids = routes.map((r) => (isRec(r) ? r.id : undefined));
  if (new Set(ids).size !== ids.length) errs.push("route ids must be unique");
  if (!isText(p.planRoute) || !ids.includes(p.planRoute)) errs.push("planRoute is not among routes");
  else if (ids[0] !== p.planRoute) errs.push("the plan route must be the first route");
  routes.forEach((r, i) => {
    const id = ids[i];
    errs.push(...validateRoute(r).map((e) => `${isText(id) ? id : `route ${i}`}: ${e}`));
  });
  errs.push(...validatePlaces(p.places));
  if (p.source !== undefined) errs.push(...validateSource(p.source));
  return errs;
}

/** A time zone name that this platform's Intl knows. */
function knownZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return name.length > 0;
  } catch {
    return false;
  }
}

function validateRoute(r: unknown): string[] {
  if (!isRec(r)) return ["route is not an object"];
  const errs: string[] = [];
  if (!isText(r.id) || !ROUTE_ID.test(r.id)) errs.push("id must be 1 to 24 lower-case letters, digits or dashes, starting with a letter");
  if (!isText(r.name)) errs.push("name must be a string");
  if (!isText(r.color)) errs.push("color must be a string");
  if (!isNum(r.miles) || r.miles <= 0) return [...errs, "miles must be positive"];
  const miles = r.miles;

  const line: unknown = r.line;
  if (!Array.isArray(line) || line.length < 2) return [...errs, "line needs at least 2 points"];
  const badPoint = line.findIndex((q: unknown) => !isPair(q) || !isLon(q[0]) || !isLat(q[1]));
  if (badPoint >= 0) errs.push(`line point ${badPoint} is not a [lon, lat] pair`);

  const mi: unknown = r.mi;
  if (!Array.isArray(mi) || mi.length !== line.length) return [...errs, "mi must match line length"];
  if (!mi.every(isNum)) return [...errs, "mi must be all numbers"];
  if (Math.abs(mi[0]) > MILE_SLACK) errs.push("first mi must be 0");
  const drop = mi.findIndex((m, i) => i > 0 && m < mi[i - 1]);
  if (drop >= 0) errs.push(`mi decreases at vertex ${drop}`);
  if (Math.abs(mi[mi.length - 1] - miles) > MILE_SLACK) errs.push("last mi must equal miles");

  const moving: unknown = r.moving;
  if (!Array.isArray(moving) || moving.length < 2) return [...errs, "moving needs at least 2 knots"];
  if (!moving.every(isPair)) return [...errs, "moving knots must be [mile, seconds] pairs"];
  if (moving[0][0] !== 0 || moving[0][1] !== 0) errs.push("moving must start at [0, 0]");
  const flat = moving.findIndex((k, i) => i > 0 && !(k[0] > moving[i - 1][0] && k[1] > moving[i - 1][1]));
  if (flat >= 0) errs.push(`moving knots must strictly increase (knot ${flat})`);
  if (Math.abs(moving[moving.length - 1][0] - miles) > MILE_SLACK) errs.push("last moving knot must be at miles");

  errs.push(...validateStops(r.stops, miles));
  if (r.places !== undefined) errs.push(...validatePlaces(r.places));
  if (!isNum(r.totalS) || r.totalS <= 0) errs.push("totalS must be positive");
  return errs;
}

function validateStops(stops: unknown, miles: number): string[] {
  if (!Array.isArray(stops)) return ["stops must be an array"];
  let prevMi = 0;
  for (const [i, s] of stops.entries()) {
    if (!isRec(s) || !isNum(s.mi) || !isNum(s.dwellS) || !isText(s.name) || !isLat(s.lat) || !isLon(s.lon)) {
      return [`stop ${i} needs mi, dwellS, name, lat and lon`];
    }
    if (s.dwellS < 0) return [`stop ${i} has a negative dwell`];
    if (s.mi < prevMi || s.mi > miles + MILE_SLACK) {
      return [`stops must ascend by mile and stay on the route (stop ${i})`];
    }
    prevMi = s.mi;
  }
  return [];
}

function validatePlaces(places: unknown): string[] {
  if (!Array.isArray(places)) return ["places must be an array"];
  let prevMi = -Infinity;
  for (const [i, pl] of places.entries()) {
    if (!isRec(pl) || !isText(pl.name) || !isNum(pl.mi)) return [`place ${i} needs a name and a mile`];
    if (pl.mi < prevMi) return [`places must ascend by mile (place ${i})`];
    prevMi = pl.mi;
  }
  return [];
}

/** Where the lines come from (optional): the page shows its credit with them. */
function validateSource(src: unknown): string[] {
  if (!isRec(src)) return ["source must be an object"];
  return (["geometry", "licence", "attribution"] as const).filter((k) => !isText(src[k])).map((k) => `source.${k} must be a string`);
}

let cached: TrackPlan | null | undefined;

/**
 * Load and validate the committed plan file. Resolved relative to this module so it
 * works regardless of cwd (as classify.ts does). Returns null when missing or invalid.
 */
export function loadTrackPlan(opts: { fresh?: boolean; file?: URL | string } = {}): TrackPlan | null {
  if (cached !== undefined && !opts.fresh && !opts.file) return cached;
  let plan: TrackPlan | null = null;
  try {
    const src = opts.file ?? new URL("../data/track-plan.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(src, "utf8")) as unknown;
    const errs = validateTrackPlan(parsed);
    if (errs.length) {
      console.warn(`[live] track-plan.json is invalid: ${errs.slice(0, 5).join("; ")}`);
    } else {
      plan = parsed as TrackPlan;
    }
  } catch (e: unknown) {
    console.warn(`[live] could not load track-plan.json: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!opts.file) cached = plan;
  return plan;
}

// ───────────────────────────── a team's own run, from settings ─────────────────────────────

/** What settings may change in a plan (retimePlan). */
export interface PlanChanges {
  /** The route the team plans to drive. */
  route?: RouteId;
  /** The planned departure, epoch ms. */
  depart?: number;
  /** The plan time of the plan route in whole seconds: door to door, stops included. */
  totalS?: number;
  /** The plan route's stops; [] for none. The other routes get them at the same share of their length. */
  stops?: { mi: number; dwellS: number }[];
}

export type Retimed = { ok: true; plan: TrackPlan } | { ok: false; problems: string[] };

export type PlanFromEnv =
  | {
      ok: true;
      plan: TrackPlan;
      /** The plan file's own revision: the one the public sees (livePublic.ts). */
      fileRev: string;
      /** The plan that ships, with no departure of the team's own: the page says "Sample plan". */
      sample: boolean;
      from: "shipped" | "file";
      /** The plan settings that are set, in the order of PLAN_SETTINGS. */
      settings: string[];
      /** Remarks that do not stop the tracker. */
      notes: string[];
    }
  | { ok: false; problems: string[] };

/** The plan settings, in the order they are told. */
export const PLAN_SETTINGS = ["TRACK_PLAN_FILE", "TRACK_PLAN_ROUTE", "TRACK_DEPART", "TRACK_PLAN_HOURS", "TRACK_STOPS"] as const;

const S_PER_H = 3600;
const HOUR_MS = 3_600_000;
/** A plan moves every route at this average or faster: anything slower is a slip (3.6 for 36). */
const MIN_MPH = 40;
/** ... and at this or slower. The engine skips a fix that implies more than 150 mph. */
const MAX_MPH = 120;
/** The public page follows a run for 72 hours after the planned departure. */
const MAX_PLAN_S = 60 * S_PER_H;
const MAX_STOPS = 20;
const STOP_MIN_S = 60;
const STOP_MAX_S = 12 * S_PER_H;
/** A stop lies from this mile on, and ends this far short of the finish or more. */
const STOP_FIRST_MI = 1;
const STOP_END_MI = 10;
/** Two stops are this far apart at least, so that no two round to one whole mile. */
const STOP_GAP_MI = 1;
/** The engine ticks a stop off as it ends only when it lasts this long (liveEngine.ts STOP_USE_MIN_MS). */
const STOP_TICKED_S = 240;
/** The public window around the planned departure (liveHttp.ts). */
const WINDOW_BEFORE_MS = 3 * HOUR_MS;
const WINDOW_AFTER_MS = 72 * HOUR_MS;
/** A stop this close to a named place is "near" it. */
const NEAR_MI = 12;

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round5 = (n: number): number => Math.round(n * 1e5) / 1e5;

/** 2,817 */
function grouped(n: number): string {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** "36 h 30 min", "45 min", "36 h". */
function duration(seconds: number): string {
  const m = Math.round(seconds / 60);
  const h = Math.floor(m / 60);
  if (h === 0) return `${m % 60} min`;
  return m % 60 === 0 ? `${h} h` : `${h} h ${m % 60} min`;
}

/** "24:30": hours and minutes, as a plan time is written. */
function hoursAndMinutes(seconds: number): string {
  const m = Math.round(seconds / 60);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
}

/** "78.5 mph", "1,093 mph". */
function mphText(mph: number): string {
  return `${mph < 1000 ? (Math.round(mph * 10) / 10).toFixed(1) : grouped(mph)} mph`;
}

/** "3.6 hours" */
function hoursText(seconds: number): string {
  const h = Math.round((seconds / S_PER_H) * 100) / 100;
  return `${h} ${h === 1 ? "hour" : "hours"}`;
}

/** A value as a message quotes it: never more than a line. */
function quoted(v: string): string {
  return JSON.stringify(v.length > 60 ? `${v.slice(0, 57)}...` : v);
}

/**
 * A setting as written: trimmed, with one pair of matching quotes round the whole value removed
 * (a host's dashboard keeps quotes that a .env file would strip). null when it is not set. Only
 * the named variable is read: a test hands in an environment one of whose variables cannot be.
 */
function setting(env: NodeJS.ProcessEnv, name: string): string | null {
  const raw = env[name];
  if (typeof raw !== "string") return null;
  let v = raw.trim();
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) v = v.slice(1, -1).trim();
  return v === "" ? null : v;
}

// ── the route's own geometry: private copies of liveGeo.ts, which plain Node cannot load ──

/** [lon, lat] at a road mile of a route, interpolated along its segment; held to the ends. As pointAtMile in liveGeo.ts. */
function pointOnLine(route: Pick<PlanRoute, "line" | "mi">, mile: number): [number, number] {
  const { line, mi } = route;
  const n = mi.length;
  if (!(mile > mi[0])) return [line[0][0], line[0][1]];
  if (mile >= mi[n - 1]) return [line[n - 1][0], line[n - 1][1]];
  // Invariant: mi[lo] <= mile < mi[hi].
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

/** Planned moving seconds to reach a road mile, held flat outside the knots. As movingSecondsAt in liveGeo.ts. */
function secondsAtMile(moving: readonly (readonly [number, number])[], mile: number): number {
  const n = moving.length;
  if (n === 0) return 0;
  if (!(mile > moving[0][0])) return moving[0][1];
  if (mile >= moving[n - 1][0]) return moving[n - 1][1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (moving[mid][0] <= mile) lo = mid;
    else hi = mid;
  }
  const f = (mile - moving[lo][0]) / (moving[hi][0] - moving[lo][0]);
  return moving[lo][1] + f * (moving[hi][1] - moving[lo][1]);
}

/** For livePlanSettings.test.ts, which holds them to liveGeo.ts. */
export const geometryForTests = { pointOnLine, secondsAtMile };

// ── a route's numbers ──

const lastKnot = (r: Pick<PlanRoute, "moving">): number => r.moving[r.moving.length - 1][1];
const dwellOf = (stops: readonly { dwellS: number }[]): number => stops.reduce((a, s) => a + s.dwellS, 0);
const movingMph = (r: Pick<PlanRoute, "miles" | "moving">): number => r.miles / (lastKnot(r) / S_PER_H);
/** Within the speeds a plan may move at (a hair of slack, so a time the limits name is taken). */
const fitsSpeed = (r: Pick<PlanRoute, "miles" | "moving">): boolean => movingMph(r) >= MIN_MPH - 1e-6 && movingMph(r) <= MAX_MPH + 1e-6;
const routeName = (id: string): string => `the ${id} route`;

/** A route's named places: its own, else the plan's when it is the file's plan route, else none. */
function placesOf(plan: Pick<TrackPlan, "planRoute" | "places">, route: PlanRoute): PlanPlace[] {
  if (Array.isArray(route.places)) return route.places;
  return route.id === plan.planRoute && Array.isArray(plan.places) ? plan.places : [];
}

/**
 * The name of a stop that settings place: by the nearest named place on its route ("Planned
 * stop near St. Louis", "Planned stop about 35 miles short of Oklahoma City"), else by its mile.
 */
function stopName(places: readonly PlanPlace[], mi: number): string {
  if (places.length === 0) return `Planned stop at mile ${grouped(mi)}`;
  let best = places[0];
  for (const p of places) {
    const d = Math.abs(p.mi - mi);
    const bestD = Math.abs(best.mi - mi);
    // A tie goes to the place ahead.
    if (d < bestD || (d === bestD && p.mi > best.mi)) best = p;
  }
  const town = best.name.split(",")[0].trim();
  const d = Math.abs(best.mi - mi);
  if (d <= NEAR_MI) return `Planned stop near ${town}`;
  return `Planned stop about ${Math.round(d / 5) * 5} miles ${best.mi > mi ? "short of" : "past"} ${town}`;
}

/** The stops as they lie on `route`: at the same share of its length as on the plan route `by`. */
function stopsOn(route: PlanRoute, by: PlanRoute, stops: readonly { mi: number; dwellS: number }[], places: readonly PlanPlace[]): PlanStop[] {
  return stops.map((s) => {
    const mi = route === by ? round2(s.mi) : round2((s.mi / by.miles) * route.miles);
    const [lon, lat] = pointOnLine(route, mi);
    return { mi, dwellS: Math.round(s.dwellS), name: stopName(places, mi), lat: round5(lat), lon: round5(lon) };
  });
}

/** What is wrong with the stops of a plan route. Each text says what would be taken. */
function stopProblems(stops: readonly { mi: number; dwellS: number }[], route: PlanRoute): string[] {
  const out: string[] = [];
  if (stops.length > MAX_STOPS) out.push(`${stops.length} stops are planned, and at most ${MAX_STOPS} can be.`);
  const last = route.miles - STOP_END_MI;
  const between = `A stop lies between mile ${STOP_FIRST_MI} and mile ${grouped(last)}.`;
  stops.forEach((s, i) => {
    const n = i + 1;
    if (s.mi > route.miles) out.push(`stop ${n} is at mile ${s.mi}, but ${routeName(route.id)} is ${grouped(route.miles)} miles long. ${between}`);
    else if (s.mi > last) out.push(`stop ${n} is at mile ${s.mi}, within ${STOP_END_MI} miles of the finish. ${between}`);
    else if (s.mi < STOP_FIRST_MI) out.push(`stop ${n} is at mile ${s.mi}, before mile ${STOP_FIRST_MI}. ${between}`);
    if (i > 0 && s.mi - stops[i - 1].mi < STOP_GAP_MI) {
      out.push(`stop ${n} (mile ${s.mi}) is not at least ${STOP_GAP_MI} mile after stop ${i} (mile ${stops[i - 1].mi}). Write the stops in the order they come, a mile apart or more.`);
    }
    if (!(s.dwellS >= STOP_MIN_S && s.dwellS <= STOP_MAX_S)) {
      out.push(`stop ${n} lasts ${round2(s.dwellS / 60)} minutes. A stop lasts from 1 minute to 12 hours.`);
    }
  });
  return out;
}

/**
 * Stops of a route that is not the plan route, closer than a mile: there they are at the same
 * share of the way as on the plan route, so a shorter route brings them closer together, and two
 * that round to one whole mile would be one stop on the page.
 */
function gapProblems(route: PlanRoute): string[] {
  const out: string[] = [];
  route.stops.forEach((s, i) => {
    if (i === 0) return;
    const prev = route.stops[i - 1];
    if (s.mi - prev.mi < STOP_GAP_MI) {
      out.push(`on ${routeName(route.id)} stop ${i + 1} (mile ${s.mi}) is not at least ${STOP_GAP_MI} mile after stop ${i} (mile ${prev.mi}). Space the stops further apart.`);
    }
  });
  return out;
}

/** What is wrong with the speeds of the routes: each one's moving average is 40 to 120 mph. */
function speedProblems(routes: readonly PlanRoute[]): string[] {
  return routes
    .filter((r) => !fitsSpeed(r))
    .map((r) => `${routeName(r.id)}'s plan moves at ${mphText(movingMph(r))}. A plan moves at ${MIN_MPH} to ${MAX_MPH} mph.`);
}

/**
 * The plan times that fit: every route's moving average 40 to 120 mph, at most 60 hours. Each
 * route's moving time is its own times `k`, the plan route's ends at T less its stops.
 */
function timesThatFit(routes: readonly PlanRoute[], dwellR: number): { from: number; to: number } {
  const movingR = lastKnot(routes[0]);
  const kMin = Math.max(...routes.map((r) => r.miles / ((MAX_MPH / S_PER_H) * lastKnot(r))));
  const kMax = Math.min(...routes.map((r) => r.miles / ((MIN_MPH / S_PER_H) * lastKnot(r))));
  // To the second first: 50 hours must not come out as 49:59.999.
  const from = Math.ceil(Math.round(dwellR + kMin * movingR) / 60) * 60;
  const to = Math.floor(Math.min(MAX_PLAN_S, Math.round(dwellR + kMax * movingR)) / 60) * 60;
  return { from, to };
}

type About = "route" | "stops" | "totalS" | "plan";
interface Problem {
  about: About;
  text: string;
}

/** What the published revision of a plan is worked out from: everything settings can change. */
function revKey(p: TrackPlan, fileRev: string): string {
  return JSON.stringify([
    fileRev,
    p.planRoute,
    p.depart,
    p.totalS,
    p.routes.map((r) => [r.id, r.miles, r.totalS, r.moving, r.stops.map((s) => [s.mi, s.dwellS, s.name, s.lat, s.lon])]),
    p.places.map((pl) => [pl.name, pl.mi]),
  ]);
}

function retime(plan: TrackPlan, changes: PlanChanges): { ok: true; plan: TrackPlan } | { ok: false; problems: Problem[] } {
  // 1. The plan route first, then the others in the file's order.
  const routeId = changes.route ?? plan.planRoute;
  const first = plan.routes.find((r) => r.id === routeId);
  if (!first) {
    return { ok: false, problems: [{ about: "route", text: `${quoted(routeId)} is not a route of the plan. The plan has ${plan.routes.map((r) => r.id).join(", ")}.` }] };
  }
  const nothing = routeId === plan.planRoute && changes.depart === undefined && changes.totalS === undefined && changes.stops === undefined;
  if (nothing) return { ok: true, plan };
  let routes: PlanRoute[] = [first, ...plan.routes.filter((r) => r !== first)];
  const problems: Problem[] = [];

  // 2. The stops: on the plan route at their miles, on the others at the same share of the way.
  if (changes.stops !== undefined) {
    const wanted = changes.stops;
    const found = stopProblems(wanted, first);
    problems.push(...found.map((text) => ({ about: "stops" as const, text })));
    if (found.length === 0) {
      routes = routes.map((r) => ({ ...r, stops: stopsOn(r, first, wanted, placesOf(plan, r)) }));
      // The same stops at the same share of a shorter route lie closer together: checked there too.
      for (const r of routes.slice(1)) problems.push(...gapProblems(r).map((text) => ({ about: "stops" as const, text })));
    }
  }

  // 3. The plan time: every route's moving time by one factor, so the others keep their pace
  //    against the plan route; the plan route's exactly the time less its stops. It needs the
  //    stops' lengths only, so it is checked even when their miles are wrong.
  if (changes.totalS !== undefined) {
    const T = changes.totalS;
    const dwellR = dwellOf(changes.stops ? changes.stops.map((x) => ({ dwellS: Math.round(x.dwellS) })) : routes[0].stops);
    const fit = timesThatFit(routes, dwellR);
    const range = fit.from <= fit.to ? `With these stops a plan time from ${hoursAndMinutes(fit.from)} to ${hoursAndMinutes(fit.to)} fits.` : "No plan time fits these stops.";
    if (T > MAX_PLAN_S) {
      problems.push({ about: "totalS", text: `${hoursText(T)} is more than ${MAX_PLAN_S / S_PER_H}: the public page follows a run for 72 hours after the planned departure. ${range}` });
    } else if (T - dwellR <= 0) {
      problems.push({ about: "totalS", text: `${hoursText(T)} leaves no time to drive: the stops take ${duration(dwellR)}. ${range}` });
    } else {
      const k = (T - dwellR) / lastKnot(routes[0]);
      routes = routes.map((r, i) => {
        const moving: [number, number][] = r.moving.map(([m, sec], j) => [m, j === 0 ? 0 : Math.round(sec * k)]);
        if (i === 0) moving[moving.length - 1][1] = T - dwellR;
        return { ...r, moving };
      });
      const slow = routes.find((r) => !fitsSpeed(r));
      if (slow) {
        const worst = fitsSpeed(routes[0]) ? slow : routes[0];
        problems.push({ about: "totalS", text: `${hoursText(T)} means driving ${routeName(worst.id)} at ${mphText(movingMph(worst))}. ${range}` });
      } else {
        const flat = routes.find((r) => r.moving.some((kn, j) => j > 0 && !(kn[1] > r.moving[j - 1][1])));
        if (flat) problems.push({ about: "totalS", text: `${hoursText(T)} is too short for ${routeName(flat.id)}'s pace to be kept in order. ${range}` });
      }
    }
  }
  if (problems.length > 0) return { ok: false, problems };

  // 4. The totals: a route whose stops or times changed is its moving time and its stops.
  if (changes.stops !== undefined || changes.totalS !== undefined) routes = routes.map((r) => ({ ...r, totalS: lastKnot(r) + dwellOf(r.stops) }));
  const totalS = changes.totalS ?? (first.id !== plan.planRoute || changes.stops !== undefined ? routes[0].totalS : plan.totalS);

  // 5. The rest; the lines and their miles are shared, not copied.
  const out: TrackPlan = {
    ...plan,
    depart: changes.depart ?? plan.depart,
    planRoute: first.id,
    totalS,
    routes,
    places: placesOf(plan, first).map(({ name, mi }) => ({ name, mi })),
  };
  if (revKey(out, plan.rev) === revKey(plan, plan.rev)) return { ok: true, plan };
  out.rev = `${plan.rev}~${createHash("sha256").update(revKey(out, plan.rev)).digest("hex").slice(0, 12)}`;

  // 6. The engine's own checks.
  const errs = validateTrackPlan(out);
  if (errs.length > 0) return { ok: false, problems: [{ about: "plan", text: `These settings make a plan the tracker cannot use: ${errs.slice(0, 3).join("; ")}.` }] };
  return { ok: true, plan: out };
}

/**
 * The plan with another route, departure, plan time or stops. Pure, never throws, and never
 * changes `plan`: a route that changes is copied, the lines are shared. With no change it is
 * `plan` itself. Every problem is returned, each saying what is wrong and what would be taken.
 */
export function retimePlan(plan: TrackPlan, changes: PlanChanges): Retimed {
  try {
    const r = retime(plan, changes);
    return r.ok ? r : { ok: false, problems: r.problems.map((p) => p.text) };
  } catch (e) {
    return { ok: false, problems: [`the plan could not be worked out: ${e instanceof Error ? e.message : String(e)}`] };
  }
}

// ── the settings as written ──

const DEPART_RE = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/;

/** TRACK_DEPART: a clock time and its zone → epoch ms and the offset as written, or a problem. */
function parseDepart(text: string): { t: number; offset: string } | { problem: string } {
  const example = "Write it like 2030-05-01T01:30:00-04:00 (the clock time, then the zone's offset from UTC), or end it with Z for UTC.";
  const m = DEPART_RE.exec(text);
  if (!m) return { problem: `${quoted(text)} is not a time with its zone. ${example}` };
  const [, y, mo, d, h, mi, s, , zone] = m;
  const asUtc = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0)));
  // Feb 30 and 24:00 would roll over to another day instead of failing.
  const written = `${y}-${mo}-${d}T${h}:${mi}:${s ?? "00"}`;
  if (asUtc.toISOString().slice(0, 19) !== written || (zone !== "Z" && (Number(zone.slice(1, 3)) > 14 || Number(zone.slice(4)) > 59))) {
    return { problem: `${quoted(text)} is not a day and time that exists. ${example}` };
  }
  if (Number(y) < 2001 || Number(y) > 2099) return { problem: `${quoted(text)} is not in the years 2001 to 2099. ${example}` };
  const t = Date.parse(text);
  return Number.isFinite(t) ? { t, offset: zone } : { problem: `${quoted(text)} is not a time with its zone. ${example}` };
}

/** TRACK_PLAN_HOURS: 36.5, 36 or 36:30 → whole seconds, or a problem. */
function parseHours(text: string): { s: number } | { problem: string } {
  const hm = /^(\d{1,3}):([0-5]\d)$/.exec(text);
  if (hm) return { s: Number(hm[1]) * S_PER_H + Number(hm[2]) * 60 };
  if (/^\d{1,3}(\.\d+)?$/.test(text)) return { s: Math.round(Number(text) * S_PER_H) };
  return { problem: `${quoted(text)} is not a number of hours. Write it like 36.5, or 36:30 for hours and minutes, door to door with the stops.` };
}

/** TRACK_STOPS: "466:12, 942:12" (mile:minutes) or none → stops, or a problem. */
function parseStops(text: string): { stops: { mi: number; dwellS: number }[] } | { problem: string } {
  if (text.toLowerCase() === "none") return { stops: [] };
  const stops: { mi: number; dwellS: number }[] = [];
  for (const item of text.split(",").map((x) => x.trim())) {
    if (item === "") continue; // a comma too many
    const m = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/.exec(item);
    if (!m) return { problem: `${quoted(item)} is not mile:minutes. Write the stops like 466:12, 942:12 (the mile, then the minutes), or none for no stops.` };
    stops.push({ mi: Number(m[1]), dwellS: Math.round(Number(m[2]) * 60) });
  }
  if (stops.length === 0) return { problem: "names no stop. Write the stops like 466:12, 942:12, or none for no stops." };
  return { stops };
}

/** Why a file could not be read, in a few words. */
function readError(e: unknown): string {
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  if (code === "ENOENT") return "no such file";
  if (code === "EACCES" || code === "EPERM") return "no permission to read it";
  if (code === "EISDIR") return "it is a folder";
  return e instanceof Error ? e.message : String(e);
}

/**
 * A plan file, or why it cannot be used. Says nothing in the log: the caller does. `after` ends a
 * problem's text.
 */
function readPlanFile(path: string, after = "The tracker does not fall back to the plan that ships with it."): { plan: TrackPlan } | { problem: string } {
  const noFallback = after;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return { problem: `cannot read ${path} (${readError(e)}). ${noFallback}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { problem: `${path} is not JSON (${e instanceof Error ? e.message : String(e)}). ${noFallback}` };
  }
  const errs = validateTrackPlan(parsed);
  if (errs.length > 0) return { problem: `${path} is not a plan the tracker can use: ${errs.slice(0, 3).join("; ")}. ${noFallback}` };
  return { plan: parsed as TrackPlan };
}

let shipped: { plan: TrackPlan } | { problem: string } | undefined;

/** The plan that ships (server/data/track-plan.json), read once, or why it cannot be used. Says nothing in the log. */
function shippedPlan(): { plan: TrackPlan } | { problem: string } {
  shipped ??= readPlanFile(fileURLToPath(new URL("../data/track-plan.json", import.meta.url)), "Restore the file that ships, or set TRACK_PLAN_FILE.");
  return shipped;
}

/** The zones the run is told in: the plan's own for the start and the finish, else New York and Los Angeles. */
const START_ZONE = "America/New_York";
const FINISH_ZONE = "America/Los_Angeles";
const zonesOf = (plan: TrackPlan): { start: string; finish: string } => ({ start: plan.start.zone ?? START_ZONE, finish: plan.finish.zone ?? FINISH_ZONE });
/** "New York" for the plan that ships, else the start's name up to its first comma. */
const startPlace = (plan: TrackPlan): string => (plan.start.zone === undefined || plan.start.zone === START_ZONE ? "New York" : plan.start.name.split(",")[0].trim());

/** "-04:00": a zone's offset from UTC at an instant, by the platform's time zones. */
function zoneOffset(t: number, zone: string): string {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }).formatToParts(t).find((p) => p.type === "timeZoneName")?.value ?? "";
  return /^GMT[+-]\d\d:\d\d$/.test(name) ? name.slice(3) : "";
}

/** "Sat, May 1, 2027, 1:30 AM EDT": a moment in one of the two zones the run is told in. */
function clockText(t: number, zone: string, o: { year?: boolean; date?: boolean } = {}): string {
  const date: Intl.DateTimeFormatOptions = o.date === false ? { weekday: "short" } : { weekday: "short", month: "short", day: "numeric" };
  const text = new Date(t).toLocaleString("en-US", {
    timeZone: zone,
    ...date,
    ...(o.year ? { year: "numeric" } : {}),
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  // Some versions of Node put a narrow space before AM / PM. A weekday alone is not followed by a comma.
  const plain = text.replace(/\s/g, " ");
  return o.date === false ? plain.replace(/^(\w+),/, "$1") : plain;
}

/**
 * The plan a deployment runs, from its settings (TRACK_PLAN_FILE, TRACK_PLAN_ROUTE,
 * TRACK_DEPART, TRACK_PLAN_HOURS, TRACK_STOPS), or every problem with them, each led by the
 * setting's name. Never throws. A file of the team's own is resolved against the server folder
 * (`serverDir`), so the server and the dry run (scripts/track-plan.mjs) read the same one.
 */
export function planFromEnv(env: NodeJS.ProcessEnv, opts: { serverDir?: string; now?: number } = {}): PlanFromEnv {
  try {
    return fromEnv(env, opts);
  } catch (e) {
    return { ok: false, problems: [`the plan could not be worked out: ${e instanceof Error ? e.message : String(e)}`] };
  }
}

function fromEnv(env: NodeJS.ProcessEnv, opts: { serverDir?: string; now?: number }): PlanFromEnv {
  const now = opts.now ?? Date.now();
  const read = Object.fromEntries(PLAN_SETTINGS.map((name) => [name, setting(env, name)])) as Record<(typeof PLAN_SETTINGS)[number], string | null>;
  const settings = PLAN_SETTINGS.filter((name) => read[name] !== null);
  const problems: string[] = [];

  // The plan to start from: the team's own file, or the one that ships.
  let base: TrackPlan | null;
  let from: "shipped" | "file" = "shipped";
  if (read.TRACK_PLAN_FILE !== null) {
    from = "file";
    const dir = opts.serverDir ?? fileURLToPath(new URL("..", import.meta.url));
    const path = isAbsolute(read.TRACK_PLAN_FILE) ? read.TRACK_PLAN_FILE : resolve(dir, read.TRACK_PLAN_FILE);
    const got = readPlanFile(path);
    base = "plan" in got ? got.plan : null;
    if ("problem" in got) problems.push(`TRACK_PLAN_FILE: ${got.problem}`);
  } else {
    const got = shippedPlan();
    base = "plan" in got ? got.plan : null;
    if ("problem" in got) problems.push(`the plan that ships with the tracker: ${got.problem}`);
  }

  const changes: PlanChanges = {};
  if (read.TRACK_PLAN_ROUTE !== null) {
    const id = read.TRACK_PLAN_ROUTE.toLowerCase();
    if (base && !base.routes.some((r) => r.id === id)) {
      problems.push(`TRACK_PLAN_ROUTE: ${quoted(read.TRACK_PLAN_ROUTE)} is not a route of the plan. The plan has ${base.routes.map((r) => r.id).join(", ")}.`);
    } else changes.route = id as RouteId;
  }
  let offset: string | null = null;
  if (read.TRACK_DEPART !== null) {
    const got = parseDepart(read.TRACK_DEPART);
    if ("problem" in got) problems.push(`TRACK_DEPART: ${got.problem}`);
    else {
      changes.depart = got.t;
      offset = got.offset;
    }
  }
  if (read.TRACK_PLAN_HOURS !== null) {
    const got = parseHours(read.TRACK_PLAN_HOURS);
    if ("problem" in got) problems.push(`TRACK_PLAN_HOURS: ${got.problem}`);
    else changes.totalS = got.s;
  }
  if (read.TRACK_STOPS !== null) {
    const got = parseStops(read.TRACK_STOPS);
    if ("problem" in got) problems.push(`TRACK_STOPS: ${got.problem}`);
    else changes.stops = got.stops;
  }
  if (base === null) return { ok: false, problems };

  // What did parse is tried as well, so that every problem is told at once.
  const result = retime(base, changes);
  const settingOf: Record<About, string> = { route: "TRACK_PLAN_ROUTE: ", stops: "TRACK_STOPS: ", totalS: "TRACK_PLAN_HOURS: ", plan: "" };
  if (!result.ok) problems.push(...result.problems.map((p) => `${settingOf[p.about]}${p.text}`));

  // The limits hold for whatever the plan is, a team's own file with nothing changed included,
  // and are checked whatever else failed, so that everything is told at once. Where the plan
  // could not be made, the file's own plan (on the route asked for) is held to them in what no
  // setting changes: the settings that do were checked as the plan was made.
  const checked = result.ok ? result.plan : onRoute(base, changes.route);
  const changed = { stops: changes.stops !== undefined, speed: changes.totalS !== undefined, time: changes.totalS !== undefined || changes.stops !== undefined };
  const limits = limitProblems(checked, read, result.ok ? {} : changed);
  problems.push(...limits);
  if (problems.length > 0 || !result.ok) return { ok: false, problems };
  const plan = result.plan;
  const planRoute = plan.routes[0];

  const notes: string[] = [];
  if (changes.depart !== undefined) {
    const zone = zonesOf(plan).start;
    const at = clockText(plan.depart, zone, { year: true });
    if (now - plan.depart > WINDOW_AFTER_MS) notes.push(`The departure, ${at}, was more than 72 hours ago: the public page shows no new run.`);
    if (plan.depart - now > 365 * 24 * HOUR_MS) notes.push(`The departure, ${at}, is more than a year away: check the year.`);
    const ny = zoneOffset(plan.depart, zone);
    if (offset !== null && offset !== "Z" && ny !== "" && offset !== ny) {
      notes.push(`You wrote ${offset}; ${startPlace(plan)} is on ${ny} that day, so the departure is ${clockText(plan.depart, zone, { date: false }).replace(/^\w+ /, "")} there.`);
    }
  }
  planRoute.stops.forEach((s, i) => {
    if (s.dwellS < STOP_TICKED_S) {
      notes.push(`Stop ${i + 1} lasts under 4 minutes: too short for the tracker to tick off as it happens; its time stays in the estimate for 120 miles.`);
    }
  });

  return { ok: true, plan, fileRev: base.rev, sample: from === "shipped" && read.TRACK_DEPART === null, from, settings, notes };
}

/** The plan with another route first, as a plan route; the plan itself for its own or an unknown one. */
function onRoute(plan: TrackPlan, route: RouteId | undefined): TrackPlan {
  const first = route === undefined ? undefined : plan.routes.find((r) => r.id === route);
  if (!first || first.id === plan.planRoute) return plan;
  return { ...plan, planRoute: first.id, totalS: first.totalS, routes: [first, ...plan.routes.filter((r) => r !== first)] };
}

/**
 * The limits of 1.6 on a plan, each problem led by the setting that gives it. `skip`: what is
 * not to be judged on this plan because a setting changes it (the stops, the speeds, the plan
 * time), when the plan with the change could not be made.
 */
function limitProblems(plan: TrackPlan, read: Record<(typeof PLAN_SETTINGS)[number], string | null>, skip: { stops?: boolean; speed?: boolean; time?: boolean }): string[] {
  const source = read.TRACK_PLAN_FILE !== null ? "TRACK_PLAN_FILE" : read.TRACK_PLAN_ROUTE !== null ? "TRACK_PLAN_ROUTE" : "the plan";
  const whose = (name: "TRACK_STOPS" | "TRACK_PLAN_HOURS"): string => (read[name] !== null ? name : source);
  const planRoute = plan.routes[0];
  const out: string[] = [];
  if (!skip.stops) {
    out.push(...stopProblems(planRoute.stops, planRoute).map((t) => `${whose("TRACK_STOPS")}: the plan route's ${t}`));
    for (const r of plan.routes.slice(1)) out.push(...gapProblems(r).map((t) => `${whose("TRACK_STOPS")}: ${t}`));
  }
  if (!skip.speed) out.push(...speedProblems(plan.routes).map((t) => `${whose("TRACK_PLAN_HOURS")}: ${t}`));
  if (!skip.time) {
    if (plan.totalS > MAX_PLAN_S) {
      // With no plan time of the team's own, stops of the team's own that take a drive that fits
      // over 60 hours are what makes it too long.
      const why = `the public page follows a run for 72 hours after the planned departure`;
      const moving = plan.totalS - dwellOf(planRoute.stops);
      if (read.TRACK_PLAN_HOURS === null && read.TRACK_STOPS !== null && moving <= MAX_PLAN_S) {
        out.push(`TRACK_STOPS: the stops take ${duration(dwellOf(planRoute.stops))}, which makes the plan time ${hoursText(plan.totalS)}, more than ${MAX_PLAN_S / S_PER_H}: ${why}. Shorten the stops.`);
      } else out.push(`${whose("TRACK_PLAN_HOURS")}: the plan time is ${hoursText(plan.totalS)}, more than ${MAX_PLAN_S / S_PER_H}: ${why}.`);
    }
  }
  return out;
}

// ── the plan in words ──

/**
 * The plan in words, a line each: the route, the departure, the plan time, every stop with its
 * time, the finish, the other routes, the public window, what the page shows (with `reveal`),
 * the settings in force and the notes. For the dry run (scripts/track-plan.mjs), the start-up
 * log and the operator. Clocks by the platform's time zones, so EDT and EST fall on the right days.
 */
export function describePlan(p: Extract<PlanFromEnv, { ok: true }>, reveal?: Reveal): string[] {
  const { plan } = p;
  const r = plan.routes[0];
  const zones = zonesOf(plan);
  const et = (t: number, o?: { year?: boolean; date?: boolean }): string => clockText(t, zones.start, o);
  const pt = (t: number, o?: { date?: boolean }): string => clockText(t, zones.finish, o);
  const lines: string[] = [];
  lines.push(`Plan       ${r.name} route, ${grouped(r.miles)} miles   (rev ${plan.rev})`);
  if (p.sample) lines.push(`SAMPLE PLAN  no departure is set (TRACK_DEPART). The page says "Sample plan" and shows no run.`);
  lines.push(`Departure  ${p.sample ? "(the sample's) " : ""}${et(plan.depart, { year: true })}   (${pt(plan.depart)})`);
  const dwell = dwellOf(r.stops);
  const driving = lastKnot(r);
  const stopsText = r.stops.length === 0 ? "no stops" : `${duration(dwell)} of stops`;
  lines.push(`Plan time  ${duration(plan.totalS)} door to door: ${duration(driving)} driving at ${(Math.round(movingMph(r) * 10) / 10).toFixed(1)} mph, ${stopsText}`);
  if (r.stops.length === 0) lines.push("Stops      none");
  const width = Math.max(0, ...r.stops.map((s) => s.name.length));
  let before = 0;
  r.stops.forEach((s, i) => {
    const at = plan.depart + (secondsAtMile(r.moving, s.mi) + before) * 1000;
    before += s.dwellS;
    const row = `${String(i + 1).padStart(2)}  mile ${grouped(s.mi).padStart(5)}  ${duration(s.dwellS).padStart(6)}  ${s.name.padEnd(width)}   ${et(at, { date: false })}`;
    lines.push(`${i === 0 ? "Stops     " : "          "}${row}`);
  });
  const finish = plan.depart + plan.totalS * 1000;
  lines.push(`Finish     ${et(finish, { year: true })}   (${pt(finish, { date: false }).replace(/^\w+ /, "")})`);
  const count = (n: number): string => (n === 0 ? "no stops" : n === 1 ? "1 stop" : `${n} stops`);
  const others = plan.routes.slice(1).map((o) => `${o.name} ${grouped(o.miles)} miles, ${duration(o.totalS)}, ${count(o.stops.length)}`);
  if (others.length > 0) lines.push(`Other routes  ${others.join("; ")}`);
  lines.push(`The page follows a run from ${et(plan.depart - WINDOW_BEFORE_MS, { year: false })} to ${et(plan.depart + WINDOW_AFTER_MS)}`);
  if (reveal) {
    const departure = p.sample ? "no (never for the sample plan)" : reveal.departure ? "yes" : "no";
    const when = { "after-start": "once a run has started", always: "always", never: "never" }[reveal.stops];
    const how = reveal.stops === "never" ? "" : reveal.stopDetail === "name" ? ", by name and whole mile" : ", with their place and length";
    lines.push(`The page shows  planned departure: ${departure}.  Stops: ${when}${how}.  Current speed: ${reveal.speed ? "yes" : "no"}.`);
  }
  lines.push(`Settings in force  ${p.settings.length > 0 ? p.settings.join(", ") : "none: the plan that ships with the tracker, as it ships"}`);
  for (const note of p.notes) lines.push(`Note  ${note}`);
  return lines;
}
