/**
 * Live tracker: what the public may see, in one place. The bodies of plan.json and the outgoing
 * feed.json are made here, for the server (liveHttp.ts), the page dev server and preflight
 * (scripts/), so that the three cannot drift apart.
 *
 * Every published value is copied field by field: a field that the plan file or the engine gains
 * is not published until it is added here and listed in PUBLIC_FIELDS, which says what each field
 * reveals and what withholds it. livePublic.test.ts holds the copy and the list together.
 *
 * Plain Node loads this file as it is (scripts/lib/server-code.mjs), so it keeps to syntax that
 * Node can strip, and imports no other file of the server at run time (`import type` only).
 */
import { createHash } from "node:crypto";
import type { Feed, PlanPlace, PlanStop, RouteId, TrackPlan } from "./liveTypes.js";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

// ───────────────────────────── the settings ─────────────────────────────

/** What the public page reveals (TRACK_SHOW_DEPARTURE, TRACK_SHOW_STOPS, TRACK_STOP_DETAIL, TRACK_SHOW_SPEED). */
export interface Reveal {
  /** The planned departure, with a countdown, before the run starts. */
  departure: boolean;
  /** The planned stops: once a run is on the public page, always, or never. */
  stops: "after-start" | "always" | "never";
  /** A stop's name and whole mile only, or also its exact place and how long it lasts. */
  stopDetail: "name" | "exact";
  /**
   * Whether the car's current speed is shown where the operator has not chosen. Each driver's
   * results after the finish (time at the wheel, average speed, rank of top speed) do not follow
   * it: they tell nothing of where the car is.
   */
  speed: boolean;
}

/**
 * What the page showed before these settings existed: everything. A tracker that sets all four
 * to these values shows that page still.
 */
export const REVEAL_ALL: Readonly<Reveal> = { departure: true, stops: "always", stopDetail: "exact", speed: true };

/**
 * What a tracker that sets none of the four shows: nothing that tells when the car leaves or
 * where it will stop before the run is on the page. No planned departure (so no "overdue"
 * either), the stops by name and whole mile once the run has started, no current speed. A team
 * that wants more says so in its settings.
 */
export const REVEAL_DEFAULTS: Readonly<Reveal> = { departure: false, stops: "after-start", stopDetail: "name", speed: false };

const STOP_CHOICES = ["after-start", "always", "never"] as const;
const DETAIL_CHOICES = ["name", "exact"] as const;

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

/** A value as a message quotes it: never more than a line. */
function quoted(v: string): string {
  return JSON.stringify(v.length > 60 ? `${v.slice(0, 57)}...` : v);
}

/** The four settings, or every problem with them. Any case is taken; anything else is a problem. */
export function revealFromEnv(env: NodeJS.ProcessEnv): { ok: true; reveal: Reveal } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const choice = <T extends string>(name: string, choices: readonly T[], fallback: T): T => {
    const v = setting(env, name);
    if (v === null) return fallback;
    const found = choices.find((c) => c === v.toLowerCase());
    if (found !== undefined) return found;
    problems.push(`${name}: ${quoted(v)} is not one of ${choices.join(", ")}.`);
    return fallback;
  };
  const yes = (name: string, fallback: boolean): boolean => choice(name, ["true", "false"], fallback ? "true" : "false") === "true";
  const reveal: Reveal = {
    departure: yes("TRACK_SHOW_DEPARTURE", REVEAL_DEFAULTS.departure),
    stops: choice("TRACK_SHOW_STOPS", STOP_CHOICES, REVEAL_DEFAULTS.stops),
    stopDetail: choice("TRACK_STOP_DETAIL", DETAIL_CHOICES, REVEAL_DEFAULTS.stopDetail),
    speed: yes("TRACK_SHOW_SPEED", REVEAL_DEFAULTS.speed),
  };
  return problems.length > 0 ? { ok: false, problems } : { ok: true, reveal };
}

// ───────────────────────────── plan.json ─────────────────────────────

/**
 * The four bodies of plan.json. "hidden": switched off or paused, nothing of the road. "quiet":
 * no run on the public page. "open": a run is on the page. "full": a preview link, which sees
 * everything.
 */
export type PlanView = "hidden" | "quiet" | "open" | "full";
export const PLAN_VIEWS: readonly PlanView[] = ["hidden", "quiet", "open", "full"];

/** A planned stop as published: by name and whole mile, or also exactly (place and length). */
export interface PublicStop {
  mi: number;
  name: string;
  dwellS?: number;
  lat?: number;
  lon?: number;
}

export interface PublicRoute {
  id: RouteId;
  name: string;
  color: string;
  miles: number;
  line: [number, number][];
  stops: PublicStop[];
}

/** The credit the lines' licence asks for: the page shows it with them. */
export interface PublicSource {
  attribution: string;
  licence: string;
  licenceUrl?: string;
}

/** GET /track/plan.json. A hidden body carries no coordinate and no place name at all. */
export interface PublicPlan {
  v: 1;
  /** The plan file's revision, never the revision of what the settings made of it. */
  rev: string;
  /** No departure has been set: the plan that ships, as it ships. */
  sample: boolean;
  depart: number | null;
  totalS: number;
  planRoute: RouteId;
  hidden: boolean;
  start: TrackPlan["start"] | null;
  finish: TrackPlan["finish"] | null;
  routes: PublicRoute[];
  /** Named places along the plan route for the page's route bar: a name and a road mile each. */
  places: PlanPlace[];
  /** Only with lines. */
  source?: PublicSource;
  /** The last key: the first 16 hex digits of SHA-256 over the body without it. */
  tag: string;
}

/** What the published plan says of itself, beside the plan. */
export interface PlanMeta {
  /** The plan file's own revision. */
  fileRev: string;
  sample: boolean;
}

/** How a view of plan.json shows the planned stops. */
function stopsShown(view: PlanView, reveal: Reveal): "none" | "name" | "exact" {
  if (view === "full") return "exact";
  if (view === "hidden" || reveal.stops === "never") return "none";
  if (view === "quiet" && reveal.stops !== "always") return "none";
  return reveal.stopDetail;
}

function publicStops(stops: readonly PlanStop[], shown: "none" | "name" | "exact"): PublicStop[] {
  if (shown === "none") return [];
  if (shown === "name") return stops.map((s) => ({ mi: Math.round(s.mi), name: s.name }));
  return stops.map((s) => ({ mi: s.mi, dwellS: s.dwellS, name: s.name, lat: s.lat, lon: s.lon }));
}

/** One view of plan.json, without its tag. Every value is copied field by field. */
export function publicPlan(plan: TrackPlan, view: PlanView, reveal: Reveal, meta: PlanMeta): Omit<PublicPlan, "tag"> {
  const depart = view === "full" || (reveal.departure && !meta.sample) ? plan.depart : null;
  const base = { v: 1 as const, rev: meta.fileRev, sample: meta.sample, depart, totalS: plan.totalS, planRoute: plan.planRoute };
  if (view === "hidden") return { ...base, hidden: true, start: null, finish: null, routes: [], places: [] };
  const end = (p: unknown): TrackPlan["start"] | null => {
    if (!isRec(p)) return null;
    const out: TrackPlan["start"] = { name: p.name as string, lat: p.lat as number, lon: p.lon as number };
    // A team's own plan may name the end's short label and time zone (scripts/team-route.mjs).
    if (typeof p.label === "string") out.label = p.label;
    if (typeof p.zone === "string") out.zone = p.zone;
    return out;
  };
  const shown = stopsShown(view, reveal);
  const out: Omit<PublicPlan, "tag"> = {
    ...base,
    hidden: false,
    start: end(plan.start),
    finish: end(plan.finish),
    routes: plan.routes.map((r) => ({ id: r.id, name: r.name, color: r.color, miles: r.miles, line: r.line, stops: publicStops(r.stops, shown) })),
    // A name and a mile each. (A plan handed in without the list, or with a broken entry, must
    // not stop the tracker from starting: the loader's checks are for the plan file.)
    places: (Array.isArray(plan.places) ? plan.places : [])
      .filter((p) => isRec(p) && typeof p.name === "string" && Number.isFinite(p.mi))
      .map(({ name, mi }) => ({ name, mi })),
  };
  // The credit for the lines: the router and the build time stay in the file.
  if (plan.source) {
    const { attribution, licence, licenceUrl } = plan.source;
    out.source = { attribution, licence, licenceUrl };
  }
  return out;
}

function tagOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * The text of every view of plan.json and its tag, made once at start. Where the stops are
 * shown "always" or "never", "quiet" and "open" are the same text.
 */
export function planBodies(plan: TrackPlan, reveal: Reveal, meta: PlanMeta): Record<PlanView, { text: string; tag: string }> {
  const out = {} as Record<PlanView, { text: string; tag: string }>;
  for (const view of PLAN_VIEWS) {
    const body = publicPlan(plan, view, reveal, meta);
    const tag = tagOf(JSON.stringify(body));
    out[view] = { text: JSON.stringify({ ...body, tag }), tag };
  }
  return out;
}

// ───────────────────────────── feed.json ─────────────────────────────

type Copy = (v: unknown) => unknown;

/** A plain value as it is; anything else (an object where a value belongs) as null. */
const value: Copy = (v) => (v === null || typeof v === "number" || typeof v === "string" || typeof v === "boolean" ? v : null);

/** The listed fields of an object, in the order listed; null for anything that is not an object. */
const fields =
  (keys: readonly string[]): Copy =>
  (v) => {
    if (!isRec(v)) return v === undefined ? undefined : null;
    const out: Rec = {};
    for (const k of keys) if (k in v) out[k] = v[k];
    return out;
  };

/** Each element of a list by `each`. */
const listOf =
  (each: Copy): Copy =>
  (v) =>
    Array.isArray(v) ? v.map(each) : v === undefined ? undefined : null;

/** A point of the path: [lon, lat, inferred] and nothing more. */
const point: Copy = (v) => (Array.isArray(v) ? v.slice(0, 3).map(value) : null);

/** Every field the feed may carry, and how it is copied. A key that is not here is not published. */
const FEED_COPY: Record<string, Copy> = {
  v: value,
  page: value,
  now: value,
  asOf: value,
  pollSec: value,
  state: value,
  plan: fields(["depart", "totalS", "route", "rev"]),
  start: value,
  finish: value,
  pos: fields(["lat", "lon", "hdg", "t"]),
  heard: value,
  route: (v) => {
    const r = fields(["id", "totalMi", "offRoute", "dim"])(v);
    if (isRec(r) && "dim" in r) r.dim = listOf(value)(r.dim);
    return r;
  },
  mi: fields(["done", "left"]),
  speed: fields(["avg", "now", "plan", "show"]),
  time: fields(["elapsedS", "toGoS", "elapsedPct", "toGoPct", "eta", "aheadS", "mode"]),
  driver: fields(["name", "since"]),
  next: fields(["name", "mi", "inMi"]),
  stopsDone: value,
  near: value,
  path: (v) => {
    const p = fields(["epoch", "n", "tail"])(v);
    if (isRec(p) && "tail" in p) p.tail = listOf(point)(p.tail);
    return p;
  },
  note: value,
  legs: listOf(fields(["name", "fromMi", "toMi", "since"])),
  local: fields(["offsetMin", "abbr", "daylight", "nextSun"]),
  stateSince: value,
  result: (v) => (isRec(v) ? { drivers: listOf(fields(["name", "movingS", "avgMph", "topRank"]))(v.drivers) ?? [] } : v === undefined ? undefined : null),
};

/**
 * The feed as it goes out, made from named fields only, in the order the engine wrote them.
 * `view.preview`: a preview link, which sees past the settings (not past the speed switch).
 * `meta.tag`: the tag of the plan.json body that the same request is given, so that an open
 * page knows when to fetch the plan again.
 */
export function publicFeed(feed: Feed, view: { preview: boolean }, reveal: Reveal, meta: PlanMeta & { tag: string }): Feed {
  const out: Rec = {};
  for (const key of Object.keys(feed)) {
    if (!Object.hasOwn(FEED_COPY, key)) continue;
    const copied = FEED_COPY[key]((feed as unknown as Rec)[key]);
    if (copied !== undefined) out[key] = copied;
  }
  const f = out as unknown as Feed;
  f.plan = { ...(isRec(f.plan) ? f.plan : {}), rev: meta.fileRev, tag: meta.tag } as Feed["plan"];
  if (!view.preview) {
    // A departure that is not shown is not given away by the state the moment it passes.
    if (!(reveal.departure && !meta.sample)) {
      f.plan.depart = null;
      if (f.state === "overdue") f.state = "pre";
    }
    if (reveal.stops === "never") {
      f.next = null;
      delete f.stopsDone;
    } else if (reveal.stopDetail === "name" && isRec(f.next)) {
      const n = f.next;
      f.next = { name: n.name, mi: Math.round(n.mi), inMi: Math.round(n.inMi) };
    }
  }
  // The engine leaves the current speed out while it is switched off; this holds whatever
  // engine is behind.
  if (isRec(f.speed) && f.speed.show !== true) f.speed.now = null;
  return f;
}

// ───────────────────────────── the page id ─────────────────────────────

/**
 * A fingerprint of the page's own files: the name and content of every file directly in its
 * folder, in name order (vendor/ is versioned by file name, and dot files are never served). The
 * feed carries it, and an open page reloads itself when a deploy changes it. The plan is not in
 * it: an open page learns of a new plan from the feed's plan.tag, without a reload.
 */
export function pageIdOf(files: readonly { name: string; bytes: Uint8Array }[]): string {
  const hash = createHash("sha256");
  const top = files.filter((f) => !f.name.includes("/") && !f.name.startsWith(".")).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const f of top) hash.update(f.name).update(f.bytes);
  return hash.digest("hex").slice(0, 12);
}

// ───────────────────────────── everything that is published ─────────────────────────────

/** One published field: what it tells a viewer, and what keeps it from one. */
export interface PublicField {
  /**
   * Where it is: feed.*, plan.*, path.*, health.* (the answers of /track/health), or error.*
   * (the body of any other answer that is not a 200). [] stands for each element of a list.
   */
  path: string;
  reveals: string;
  /** What withholds it, in words; "-" for nothing. "run": only while a run is on the public page. */
  withheldBy: string;
  /**
   * For livePublic.test.ts: settings under which a viewer without a preview link never gets it
   * (`beforeRun`: not before a run is on the page), while a preview link does.
   */
  hiddenUnder?: { reveal: Partial<Reveal>; beforeRun?: boolean };
}

/** Everything the tracker publishes. livePublic.test.ts fails on a published field that is not here. */
export const PUBLIC_FIELDS: readonly PublicField[] = [
  // feed.json
  { path: "feed.v", reveals: "the format of the feed", withheldBy: "-" },
  { path: "feed.pollSec", reveals: "how often the page asks again", withheldBy: "-" },
  { path: "feed.page", reveals: "that the page's files changed (a deploy)", withheldBy: "-" },
  { path: "feed.now", reveals: "the server's clock", withheldBy: "-" },
  { path: "feed.asOf", reveals: "that the page runs late, and by how much", withheldBy: "the operator (delayS); absent when off or paused" },
  {
    path: "feed.state",
    reveals: 'whether a run is on, moving, stopped, silent, hidden or over; "overdue": the planned departure has passed',
    withheldBy: '"overdue" goes out as "pre" while the departure is not shown (TRACK_SHOW_DEPARTURE=false, or a sample plan)',
  },
  {
    path: "feed.plan.depart",
    reveals: "when the team plans to leave",
    withheldBy: "TRACK_SHOW_DEPARTURE=false; a sample plan",
    hiddenUnder: { reveal: { departure: false } },
  },
  { path: "feed.plan.totalS", reveals: "the planned time, and with the miles the planned average speed", withheldBy: "-" },
  { path: "feed.plan.route", reveals: "the route planned", withheldBy: "-" },
  { path: "feed.plan.rev", reveals: "which plan file", withheldBy: "- (never the revision of what the settings made of it)" },
  { path: "feed.plan.tag", reveals: "that the published plan changed (stops appeared, a hide)", withheldBy: "-" },
  { path: "feed.start", reveals: "when the run began", withheldBy: "run" },
  { path: "feed.finish", reveals: "when the run ended", withheldBy: "run" },
  ...["lat", "lon", "hdg", "t"].map((k) => ({
    path: `feed.pos.${k}`,
    reveals: "where the car is, and when it was there",
    withheldBy: "run; a hide; Share live off; the operator's delay",
  })),
  { path: "feed.heard", reveals: "when a phone last reported", withheldBy: "run" },
  ...["id", "totalMi", "offRoute", "dim[]"].map((k) => ({ path: `feed.route.${k}`, reveals: "the road being driven", withheldBy: "run" })),
  ...["done", "left"].map((k) => ({ path: `feed.mi.${k}`, reveals: "miles driven and to go", withheldBy: "run" })),
  { path: "feed.speed.avg", reveals: "the average speed since the start (it also follows from the miles and the time)", withheldBy: "run" },
  { path: "feed.speed.now", reveals: "the current speed", withheldBy: "the operator's speed switch (its starting value: TRACK_SHOW_SPEED)" },
  { path: "feed.speed.plan", reveals: "the plan's average speed", withheldBy: "-" },
  { path: "feed.speed.show", reveals: "whether the current speed is shown", withheldBy: "-" },
  ...["elapsedS", "toGoS", "elapsedPct", "toGoPct", "eta", "aheadS", "mode"].map((k) => ({
    path: `feed.time.${k}`,
    reveals: "time gone, the projected finish, ahead of or behind plan",
    withheldBy: "run",
  })),
  ...["name", "since"].map((k) => ({ path: `feed.driver.${k}`, reveals: "who drives (a first name), since when", withheldBy: "run; the operator's driver" })),
  ...["name", "mi", "inMi"].map((k) => ({
    path: `feed.next.${k}`,
    reveals: "the next planned stop",
    withheldBy: "run; TRACK_SHOW_STOPS=never; whole miles with TRACK_STOP_DETAIL=name",
    hiddenUnder: { reveal: { stops: "never" as const } },
  })),
  {
    path: "feed.stopsDone",
    reveals: "how many planned stops are behind",
    withheldBy: "TRACK_SHOW_STOPS=never",
    hiddenUnder: { reveal: { stops: "never" } },
  },
  { path: "feed.near", reveals: 'a town near the car ("83 mi past Columbus, OH")', withheldBy: "run" },
  ...["epoch", "n", "tail[][]"].map((k) => ({ path: `feed.path.${k}`, reveals: "the last 30 points driven", withheldBy: "run; a hide" })),
  { path: "feed.note", reveals: "the operator's banner", withheldBy: "the operator" },
  ...["name", "fromMi", "toMi", "since"].map((k) => ({ path: `feed.legs[].${k}`, reveals: "who drove which stretch, from when", withheldBy: "run" })),
  ...["offsetMin", "abbr", "daylight", "nextSun"].map((k) => ({ path: `feed.local.${k}`, reveals: "the time zone and daylight at the car", withheldBy: "with the position" })),
  { path: "feed.stateSince", reveals: "since when the car is stopped or silent", withheldBy: "run" },
  ...["name", "movingS", "avgMph", "topRank"].map((k) => ({
    path: `feed.result.drivers[].${k}`,
    reveals: "after the finish: each driver's time at the wheel, average speed with the stops left out, rank of top speed (never the speed)",
    withheldBy: "after the finish only",
  })),

  // plan.json
  ...["v", "rev", "tag", "hidden", "sample"].map((k) => ({ path: `plan.${k}`, reveals: "the format, the plan file, the published body, a hide, a sample plan", withheldBy: "-" })),
  {
    path: "plan.depart",
    reveals: "the planned departure",
    withheldBy: "TRACK_SHOW_DEPARTURE=false; a sample plan",
    hiddenUnder: { reveal: { departure: false } },
  },
  ...["totalS", "planRoute"].map((k) => ({ path: `plan.${k}`, reveals: "the planned time and the route planned", withheldBy: "-" })),
  ...["start", "finish"].flatMap((end) =>
    ["name", "lat", "lon"].map((k) => ({ path: `plan.${end}.${k}`, reveals: "the two ends of the drive, at all times", withheldBy: "a hide; switched off" }))
  ),
  ...["start", "finish"].flatMap((end) =>
    ["label", "zone"].map((k) => ({ path: `plan.${end}.${k}`, reveals: "a team's own plan: the short name and the time zone of each end (nothing more than the ends themselves)", withheldBy: "a hide; switched off; absent from the plan that ships" }))
  ),
  ...["id", "name", "color", "miles", "line[][]"].map((k) => ({ path: `plan.routes[].${k}`, reveals: "the routes' lines", withheldBy: "a hide; switched off" })),
  ...["mi", "name"].map((k) => ({
    path: `plan.routes[].stops[].${k}`,
    reveals: "each planned stop: its name and mile",
    withheldBy: "TRACK_SHOW_STOPS (after-start: until a run is on the page; never); whole miles with TRACK_STOP_DETAIL=name",
    hiddenUnder: { reveal: { stops: "after-start" as const }, beforeRun: true },
  })),
  ...["dwellS", "lat", "lon"].map((k) => ({
    path: `plan.routes[].stops[].${k}`,
    reveals: "how long each stop lasts, and its exact place",
    withheldBy: "TRACK_STOP_DETAIL=name; and as the stops are",
    hiddenUnder: { reveal: { stopDetail: "name" as const } },
  })),
  ...["name", "mi"].map((k) => ({ path: `plan.places[].${k}`, reveals: "towns along the plan route", withheldBy: "a hide; switched off" })),
  ...["attribution", "licence", "licenceUrl"].map((k) => ({
    path: `plan.source.${k}`,
    reveals: "whose data the lines are drawn from, under which licence (the credit it asks for)",
    withheldBy: "with the lines only",
  })),

  // path.json
  ...["epoch", "from", "pts[][]"].map((k) => ({ path: `path.${k}`, reveals: "the whole path driven", withheldBy: "run; a hide; the operator's delay" })),

  // /track/health
  { path: "health.ok", reveals: "whether the tracker is well", withheldBy: "-" },
  { path: "health.enabled", reveals: "that the operator switched the tracker off", withheldBy: "-" },
  { path: "health.problems[]", reveals: 'what is wrong: "store", "engine", "silent" (a run on the page not heard for five minutes), "plan"', withheldBy: "-" },

  // any other answer that is not a 200
  { path: "error.ok", reveals: "that the request failed", withheldBy: "-" },
  { path: "error.error", reveals: "why, in a few words", withheldBy: "-" },
];
