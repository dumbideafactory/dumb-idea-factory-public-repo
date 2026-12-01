/**
 * Live tracker — the numbers engine.
 *
 * Turns the stored GPS fixes plus the plan file (liveTypes.ts: TrackPlan) into everything
 * the public page shows: where the car is, how far it has come, when it will finish, how
 * that compares with the plan, and the path it has driven. liveHttp.ts talks to it through
 * the LiveEngine interface only.
 *
 * Pure and deterministic. No clock, no timers, no I/O, no randomness: every time comes from
 * the `now` arguments and from the data (performance.now() only measures how long a fold
 * took, for diag()). No interface method ever throws.
 *
 * How it is put together
 *
 *   Device   what one phone has sent: its fixes sorted by time, its trip events, who it
 *            said was driving and since when, when it was last heard, its latest health
 *            and run.
 *
 *   View     one reading of that data "as of" a moment. There are up to four: the PUBLIC
 *            view (every gate applies; as of now - delayS); with a delay set, its undelayed
 *            twin (the same gates as of now, which pubState and diag read); the PREVIEW
 *            view for rehearsals (no window, no garage rules, not hidden; as of now); and
 *            the preview that follows the newest fix (asOfLatest). A view is a fold: it
 *            sweeps time forward and consumes fixes and events in time order, so its
 *            state depends only on the data up to that moment and on the moment itself.
 *            Rules that fire because time passed with nothing arriving (a Start press
 *            nobody placed for three minutes, a car that stayed put by the hotel for five)
 *            are applied at the exact moment they fall due, between the items either side,
 *            never "whenever someone asked". That is what makes a refold give the same
 *            answer as in-order arrival.
 *
 *   Run      what a view knows about the drive once it has a start: route progress, the
 *            still/moving bookkeeping, planned stops used, pace bins, the path, the finish.
 *
 * Late data. A fix or event older than something a view has already acted on marks that
 * view dirty; the next request refolds it from scratch, at most once per REFOLD_MIN_MS of
 * `now` (in between, the previous fold is shown at the current time). A fix that changes
 * nothing — the spare phone's fix while the primary was reporting — does not dirty a view.
 *
 * Where a rule is read more widely than its one-line form (each is marked where it lives):
 *   - Standing still is judged over a cluster of fixes that stay within STILL_RADIUS_M of
 *     one place, not only over two consecutive fixes, so GPS jitter while parked (a fix
 *     every minute, a few metres apart) is still one stop. Two consecutive fixes two
 *     minutes apart and under 150 m apart are always a stationary interval, as written.
 *   - Only a USABLE (not coarse) fix of a more trusted phone holds a spare phone's fix
 *     back; and a coarse fix counts as outside a zone only when it is outside by more
 *     than its own accuracy, and as inside the garage zone only when it is inside by more
 *     than that.
 *   - Before the start has latched, a Stop or Reset on the deciding phone ends the
 *     provisional start, and a Start press begins a new run (zone memory is per run).
 *   - A Start press made with the car last seen in the garage begins the run at once (a
 *     parked phone may send no fix for minutes). The first fix within START_PLACE_MS of it
 *     still places it, and takes the run back if it shows the car had left unseen; when it
 *     was another phone that last saw the car there, the pressing phone's own first fix
 *     outside the zone takes it back however late it comes. A run begun at the garage with
 *     no usable fix of its own is shown at the garage, live and then stopped, never lost.
 *   - The fallback start is an estimate, not latched at once: a press on the way TO the
 *     garage looks the same as a late one. The deciding phone's next press replaces or
 *     ends it until the car is past the fallback's reach.
 *   - A start also latches on a fix from the phone standing in for the deciding one, if
 *     the car can have got there (a second phone left somewhere else settles nothing).
 *   - A switch of route needs the active one SWITCH_OFF_MI away, not OFF_ROUTE_MI: on the
 *     through road round a city a car is miles from its own route's line and on another's.
 *     And "off route" is said only after OFF_FLAG_HOLD_MS further than OFF_FLAG_MI from the
 *     route being driven with no other route fitting: a through interstate can be 7 miles
 *     from the saved line and on no other route's.
 *   - The published finish is a whole number of minutes before or after the plan's own
 *     finish (start + plan.totalS), the raw estimate's lead on it to the nearest minute; in
 *     plan mode that is ahead/behind to the minute, so the page's three numbers agree.
 *   - A stop the phone slept through (the last fix at rest, the next miles on, the gap far
 *     longer than the plan's moving time for those miles) is a stop all the same. Not a gap
 *     after a fix that was merely slow: a crawl that lost its fixes is still the crawl.
 *   - A Start press that no fix could place (none in the START_PLACE_MS either side of it)
 *     is placed after all, as an estimate, by the first fix after it if that is in the
 *     garage zone and no more than START_INFER_MS after the press (a press older than that,
 *     a test press left running, is let go as before); and while the deciding phone has no
 *     GPS at all, a fix in the garage zone from the phone standing in for it places that
 *     phone's press as its own would, until the deciding phone's own first usable fix finds
 *     it outside the zone before the stand-in has seen the car leave (a coarse one there
 *     settles nothing): then the two were not together, and the press is the fallback's to
 *     grant, as with no stand-in. A run begun at the garage whose first usable fix finds the
 *     car still parked there has been standing since its start.
 *   - A start set by hand opens the public run only inside the public window.
 *   - The phone's panel (pubState) and the operator (diag) read the public run as of now,
 *     every gate applied but the publication delay; the page and its path keep the delay.
 *   - On the public feed, "last heard" is said only while there is a run to show, and no
 *     later than the finish or the window's end; nor is a driver tapped after either shown.
 *   - Miles done grow no faster than a car can drive, and every automatic finish rule
 *     (the Stop press and "been by the hotel and left" included) waits for FINISH_FRACTION
 *     of them: otherwise any phone near the hotel is "all the miles" and finishes the run.
 *   - A run first seen further along than any drive from the garage since its start can
 *     be (a late press, a late admin start) averages its speed from there.
 *   - The pace factor moves toward its formula value by at most PACE_K_STEP per bin.
 *   - A delayed public feed reports "last heard" as of the delayed moment too; the
 *     asOfLatest preview runs wholly on the data's own clock (feed.now = the newest fix).
 *   - diag() reports the real start and finish even while the page is hidden, and beside
 *     them the run as a preview shows it (diag().run), which is what a rehearsal outside
 *     the public window is judged by.
 *   - Who is driving is not "what the newest message said". Each phone's driver changes
 *     are kept with their own times, and a view reads them as of its own moment (the
 *     finish, once the run has finished): a delayed feed names the new driver only when its
 *     map has reached the change, and a name tapped after the finish changes nothing. The
 *     word is the PRIMARY phone's as soon as it has named anyone during the run; until
 *     then, that of the phone supplying the position. A name a phone last sent before the
 *     run began (one left on it by a rehearsal) is not this run's, on either phone; the leg
 *     the Start press opened is, from the start, once any message since names it (with no
 *     signal at the press, that message goes out minutes later).
 *     Feed.legs and Feed.driver are one reading of that timeline (driverLegs), so the
 *     route bar and the name beside it always agree.
 */
import { DEFAULT_POLL_S, blankFeed, planSpeedMph, planSummary } from "./liveEngineStub.js";
import { buildRouteIndex, haversineMiles, movingSecondsAt, project, sliceByMiles, type RouteIndex } from "./liveGeo.js";
import { localAt } from "./liveLocal.js";
import { driverResult } from "./liveResult.js";
import type {
  Feed,
  FeedLeg,
  FeedResult,
  FeedState,
  IngestEvent,
  LiveEngine,
  LiveOverrides,
  PathChunk,
  PhoneHealth,
  PlanRoute,
  PlanStop,
  PubState,
  RouteId,
  StoredBatch,
  TrackPlan,
  WirePoint,
} from "./liveTypes.js";

// ───────────────────────────── tunable numbers ─────────────────────────────

// Which fixes are used
/** A fix with worse accuracy than this is "coarse": garage and hotel zone tests only. */
const COARSE_ACC_M = 100;
/** Another phone's fix is used only when a higher-priority phone has no usable fix this long before it. */
const PRIMARY_HOLD_MS = 45_000;
/** A fix implying more than this from the last accepted fix ... */
const MAX_PLAUSIBLE_MPH = 150;
/** ... over more than this distance is skipped. (Miles done are held to the same pace.) */
const PLAUSIBLE_FREE_MI = 0.5;
/** After this many consecutive skipped fixes that agree with each other, the latest is accepted. */
const PLAUSIBLE_CONFIRM = 3;

// Public window (around the planned departure)
const WINDOW_BEFORE_MS = 3 * 3600_000;
const WINDOW_AFTER_MS = 72 * 3600_000;

// Start
/** Radius of the garage zone around plan.start. */
const GARAGE_ZONE_KM = 1.5;
/**
 * A Start press is placed by the first fix within this long after it (else by the last fix
 * before it; when that one was in the garage zone the run begins at the press without waiting).
 */
const START_PLACE_MS = 180_000;
/**
 * A press that no fix could place either side of it (Gate.wanting) is placed after all by
 * the first fix after it in the garage zone only when that fix comes within this long of
 * it: a phone with no GPS indoors pressed minutes before the car pulls out. A press older
 * than that says nothing of where it was made (a test press left running), and the start
 * falls to the moment the car was seen in the zone, as for a press made before it got there.
 */
const START_INFER_MS = 600_000;
/** Fallback start: the run's first accepted fix must be this close to a plan route ... */
const FALLBACK_OFF_MI = 2;
/** ... and within this many road miles of the garage along it. Further on, that start latches. */
const FALLBACK_ROAD_MI = 30;

// Finish
/** A fix this close to plan.finish finishes the run. */
const FINISH_NEAR_KM = 0.2;
/** No automatic finish rule applies before this share of the active route's miles is done. */
const FINISH_FRACTION = 0.95;
/** A Stop press finishes the run while the last fix is this close to plan.finish. */
const FINISH_STOP_KM = 3;
/** Radius of the hotel zone around plan.finish. */
const FINISH_ZONE_KM = 1.5;
/** Stationary this long inside the hotel zone finishes the run. */
const FINISH_STILL_MS = 300_000;
/** Having been inside the hotel zone, a fix further away than this finishes the run (at closest approach). */
const FINISH_LEFT_KM = 5;

// Route choice
/**
 * Beyond this many miles from the route being driven the car is "off" it for counting
 * miles (another route only counts miles while the car is this close to it) and for
 * looking at a switch of route. Not for the "off route" flag: see OFF_FLAG_MI.
 */
const OFF_ROUTE_MI = 3;
/**
 * The page says "off route" only when the car has been further than this from the route
 * being driven, with no other route fitting, for OFF_FLAG_HOLD_MS without a break. The
 * plan's lines run through city centres and the road a car drives may go round them: a
 * through interstate can leave the saved line by miles: by 4.8 on Central in the sample
 * plan, and by more on a bypass that no plan line follows. So at OFF_ROUTE_MI the page
 * would say "off route" for minutes at a time to a car driving the plan.
 */
const OFF_FLAG_MI = 8;
/** ... continuously this long. The flag goes as soon as the car is back inside OFF_FLAG_MI. */
const OFF_FLAG_HOLD_MS = 120_000;
/** Another route "fits" within this many miles. */
const ON_ROUTE_MI = 2;
/**
 * A switch to another route is considered only once the active route is this far off.
 * More than OFF_ROUTE_MI on purpose. The plan's lines run through city centres, so a car
 * driving the plan on the through road is miles from its own route's line and exactly on
 * another's: in the sample plan one such road is 4.8 miles from Central's line and is
 * Southern's line for 14 miles. Taken for a Southern run, that car reads nearly three hours
 * behind plan, on a route 213 miles longer. livePlan.test.ts holds the widest such stretch
 * of the plan file to 6 miles; where the routes really part they pass this within a few miles.
 */
const SWITCH_OFF_MI = 6;
/** Active that far off and another fitting, continuously for this long, switches route. */
const SWITCH_HOLD_MS = 60_000;
/** A route the car is further than this from (the app's 12 nm corridor) ... */
const DIM_OFF_MI = 13.8;
/** ... for this long is dimmed, */
const DIM_AFTER_MS = 600_000;
/** and restored once the car has been within this many miles of it ... */
const UNDIM_ON_MI = 3;
/** ... for this long. */
const UNDIM_AFTER_MS = 300_000;
/** Beyond this the previous projection is no hint at all (liveGeo searches the whole route anyway). */
const HINT_TRUST_MI = 5;

// Stopped, lost, speed
/** Fixes that stay within this distance of the first of them are one "still cluster". */
const STILL_RADIUS_M = 150;
/** A still cluster lasting this long is a stationary interval (not moving time). */
const STILL_MIN_MS = 120_000;
/**
 * A slow fix followed, this long later, by a fix close to it shows where the car is
 * standing (GPS jitter while parked): the cluster is measured from there from then on.
 */
const STILL_REANCHOR_GAP_MS = 20_000;
/** Slower than this (8 mph) the last fix counts as slow. */
const SLOW_MPS = 3.6;
/**
 * Slower than this (about 2 mph) the last fix shows the car at rest, not merely slow: only
 * then may a gap in usable fixes after it hide a stop the phone slept through (runFix). A
 * crawl that loses its fixes (a tunnel, an urban canyon) is slow, not at rest, and the gap
 * is driving: taken for a stop, it used up a planned stop early.
 */
const REST_MPS = 1;
/** Slow last fix and this long in one place: "stopped". */
const STOPPED_AFTER_MS = 120_000;
/** Last fix at speed and nothing newer for this long: "lost". */
const LOST_AFTER_MS = 90_000;
/** Current speed = median over the accepted fixes this long before the newest one. */
const SPEED_WINDOW_MS = 20_000;
/**
 * A top speed for the drivers' ranking after the finish (Feed.result) is a speed held for a
 * minute: the median of the phone's own speeds over TOP_WINDOW_MS, taken where they cover at
 * least TOP_SPAN_MIN_MS of it in TOP_MIN_READINGS or more, none TOP_GAP_MAX_MS apart. A
 * median over a minute is not moved by one wild reading.
 */
const TOP_WINDOW_MS = 60_000;
const TOP_SPAN_MIN_MS = 55_000;
const TOP_MIN_READINGS = 8;
const TOP_GAP_MAX_MS = 15_000;
/** Average speed is shown once this much time ... */
const AVG_MIN_MS = 300_000;
/** ... and this many miles have passed. */
const AVG_MIN_MI = 2;
/**
 * A run first seen further along than this pace from its start allows (and more than
 * AVG_MIN_MI along) did not leave the garage at that start: a late Start press, an admin
 * start later than the departure. Its average counts from where it was first seen. No
 * drive from the garage averages this (the plan: 79 mph; its first hour: 69).
 */
const AVG_FROM_START_MAX_MPH = 100;

// The plan clock
/** A completed stationary interval this long uses up a planned stop. */
const STOP_USE_MIN_MS = 240_000;
/** A real stop matches a planned stop within this many road miles; a planned stop passed by this much is dropped. */
const STOP_MATCH_MI = 120;
/** Pace bins: this many road miles each ... */
const BIN_MI = 10;
/** ... starting at this mile of the active route. */
const BIN_FIRST_MI = 20;
/** Each bin's ratio (actual moving time / planned moving time) is clamped to this range. */
const BIN_RATIO_MIN = 0.88;
const BIN_RATIO_MAX = 1.15;
/** The pace factor stays 1 until this many bins are complete, */
const BINS_MIN = 8;
/** and is then weighted n / (n + this). */
const BIN_SHRINK = 60;
/**
 * The pace factor moves toward that value by at most this much per completed bin, so the
 * moment the eighth bin lands cannot move the published finish by more than a few minutes.
 */
const PACE_K_STEP = 0.002;
/** The published finish is a whole number of these before or after the plan's own finish. */
const ETA_STEP_MS = 60_000;

// Path travelled
/** One display point per this much time. */
const PATH_STEP_MS = 20_000;
/** Two display points further apart than this in time ... */
const PATH_GAP_MS = 120_000;
/** ... and in distance are joined by an inferred stretch: */
const PATH_GAP_MI = 1;
/** the route's own shape when both ends are this close to the active route, else a straight jump. */
const PATH_FILL_OFF_MI = 2;
/** Points of path carried in the feed itself. */
const PATH_TAIL = 30;
/** Most points one path() call returns. */
const PATH_CHUNK_MAX = 5000;

// Labels
/** "near X" within this many miles of a named place; */
const NEAR_MI = 3;
/** "N mi to Y" when the next place is this close. */
const NEAR_AHEAD_MI = 15;

// Who drove which stretch
/** Feed.legs never has more entries than this; beyond it the oldest stretches become one. */
const LEGS_MAX = 24;
/**
 * A stretch shorter than this that is not the last one was not a stint at the wheel (a
 * mis-tap, corrected a moment later): it goes to the driver after it.
 */
const LEG_MIN_MI = 0.5;
/** The same in tenths of a mile, which is what stretches are measured in (as published). */
const LEG_MIN_TENTHS = Math.round(LEG_MIN_MI * 10);
/** The name of a stretch whose driver no phone has named. */
const UNKNOWN_DRIVER = "Driver";

// Housekeeping
/** A dirty view is refolded at most this often (in `now` time). */
const REFOLD_MIN_MS = 5000;
/** After an internal error a view is retried at most this often. */
const ERROR_RETRY_MS = 5000;

/** The numbers above, for diagnostics and tests. */
export const ENGINE_TUNING = {
  COARSE_ACC_M,
  PRIMARY_HOLD_MS,
  MAX_PLAUSIBLE_MPH,
  PLAUSIBLE_FREE_MI,
  PLAUSIBLE_CONFIRM,
  WINDOW_BEFORE_MS,
  WINDOW_AFTER_MS,
  GARAGE_ZONE_KM,
  START_PLACE_MS,
  START_INFER_MS,
  FALLBACK_OFF_MI,
  FALLBACK_ROAD_MI,
  FINISH_NEAR_KM,
  FINISH_FRACTION,
  FINISH_STOP_KM,
  FINISH_ZONE_KM,
  FINISH_STILL_MS,
  FINISH_LEFT_KM,
  OFF_ROUTE_MI,
  OFF_FLAG_MI,
  OFF_FLAG_HOLD_MS,
  ON_ROUTE_MI,
  SWITCH_OFF_MI,
  SWITCH_HOLD_MS,
  DIM_OFF_MI,
  DIM_AFTER_MS,
  UNDIM_ON_MI,
  UNDIM_AFTER_MS,
  STILL_RADIUS_M,
  STILL_MIN_MS,
  STILL_REANCHOR_GAP_MS,
  SLOW_MPS,
  REST_MPS,
  STOPPED_AFTER_MS,
  LOST_AFTER_MS,
  SPEED_WINDOW_MS,
  AVG_MIN_MS,
  AVG_MIN_MI,
  AVG_FROM_START_MAX_MPH,
  STOP_USE_MIN_MS,
  STOP_MATCH_MI,
  BIN_MI,
  BIN_FIRST_MI,
  BIN_RATIO_MIN,
  BIN_RATIO_MAX,
  BINS_MIN,
  BIN_SHRINK,
  PACE_K_STEP,
  ETA_STEP_MS,
  PATH_STEP_MS,
  PATH_GAP_MS,
  PATH_GAP_MI,
  PATH_FILL_OFF_MI,
  PATH_TAIL,
  PATH_CHUNK_MAX,
  NEAR_MI,
  NEAR_AHEAD_MI,
  LEGS_MAX,
  LEG_MIN_MI,
  REFOLD_MIN_MS,
} as const;

// ───────────────────────────── public types ─────────────────────────────

/**
 * How a start was decided. On the public view: "provisional" while the car is still in the
 * garage zone, "latched" once it has left, "estimated" for the dead-GPS / late-press
 * fallback, "admin" when the operator set it. A preview has none of those rules: its run
 * is "latched" when it began at a Start press on record and "estimated" when it began at
 * its first fix for want of one (see LiveEngineDiag.run).
 */
export type StartKind = "provisional" | "latched" | "estimated" | "admin";

/** diag(): the LiveEngine contract plus what an operator wants beside it. */
export interface LiveEngineDiag {
  /**
   * Start of the public run (provisional or latched), epoch ms. This and the fields below
   * that describe the public run are as of the moment diag() is asked (or last told the
   * time), with every public gate applied but the publication delay: the operator and the
   * phone's panel see a start as soon as there is one, while the page shows it once its
   * delayed map gets there.
   */
  start: number | null;
  /** Finish of the public run, epoch ms. */
  finish: number | null;
  /** ms taken by the last full fold of a public view. */
  foldMs: number | null;
  /** Seconds since the car was last heard while the public run is live, stopped or lost. */
  liveSilentS: number | null;
  /**
   * How the public start was decided: "estimated" is the dead-GPS / late-press fallback, or
   * a Start press that no fix could place until the car's first fix showed it in the garage.
   */
  startKind: StartKind | null;
  startEstimated: boolean;
  /** What finished the public run: near | stop | still | left | admin. */
  finishBy: string | null;
  /**
   * Full folds of a public view since the engine was created: the page's, and with a
   * publication delay also the undelayed one the fields above are read from.
   */
  folds: number;
  /** The last internal error (the method that hit it returned its safe fallback), or null. */
  error: string | null;
  /** How many internal errors there have been (tells a new one from an old one). */
  errors: number;
  /**
   * The drive as a PREVIEW shows it: no public window, no garage rules, not hidden, not
   * delayed. Every field above describes the public view, which has no run at all outside
   * the public window, so a rehearsal is judged by this one. null when the data holds no
   * run. Its startKind is "latched" for a run begun at a Start press that is on record and
   * "estimated" for one with no press on record, which begins at its first fix. Absent when
   * diag() was asked with { run: false } (the health check), which keeps the preview view
   * out of it altogether.
   */
  run?: { start: number; finish: number | null; startKind: StartKind | null } | null;
}

/**
 * The feed as this engine builds it: Feed (liveTypes.ts) plus the moment its contents are
 * "as of", epoch ms. On the public feed that is now - delay; on a preview it is `now` (for
 * the preview that follows the newest fix, that fix, which is its `now` too).
 *
 * `now` stays the real clock (the page's clocks tick from it; time.elapsedS and toGoS are
 * on it). Every moment of the drive in the feed (start, finish, pos.t, heard, stateSince,
 * driver.since, each leg's since) is at or before asOf. So a page that counts how long
 * something has lasted up to the moment its map shows ("stopped N min" from stateSince,
 * "updated N ago" from heard, or from stateSince while lost) must count up to
 *     shown = asOf + (pageNow - now)
 * where pageNow is its own reading of the server clock (ticking from `now`), and not up to
 * pageNow itself, which is long by the whole delay, now - asOf: on a map running ten
 * minutes behind, a car first shown stopped (it has stood two minutes) would read "stopped
 * 12 min". Absent asOf (see below, and any feed from before this field), shown = pageNow.
 *
 * Absent on a feed with no view behind it (off, paused, an internal error): nothing in such
 * a feed is a moment of the drive.
 */
export interface EngineFeed extends Feed {
  asOf?: number;
}

/**
 * The engine: LiveEngine, with a richer feed (EngineFeed) and a richer diag(). `diag(now)`
 * also moves the public run on to `now` first, which a caller with nobody polling the feed
 * (the health check) needs for liveSilentS to keep counting. Its `run` is read off the
 * preview view, which it brings up to the last time the engine was told (so `diag(now)`:
 * to `now`). `diag(now, { run: false })` leaves `run` out and does not touch the preview
 * view at all: what the health check should ask, as it reads no `run` and a first preview
 * fold of a 36-hour log costs as much as the public one.
 */
export type NumbersEngine = Omit<LiveEngine, "diag" | "feed"> & {
  feed(now: number, opts: { preview: boolean; asOfLatest?: boolean }): EngineFeed;
  diag(now?: number, opts?: { run?: boolean }): LiveEngineDiag;
};

// ───────────────────────────── small helpers ─────────────────────────────

const M_PER_MI = 1609.344;
const KM_PER_MI = 1.609344;
const MPS_TO_MPH = 3600 / M_PER_MI;
const HOUR_MS = 3600_000;

type EngineConfig = Parameters<LiveEngine["onConfig"]>[0];
/**
 * "public" is the page's view (as of now - delayS); "live" the same gates as of now, for
 * pubState and diag while a publication delay is set (without one, "public" is that view);
 * "preview" and "latest" the rehearsal previews.
 */
type ViewKind = "public" | "live" | "preview" | "latest";
type EtaMode = LiveOverrides["etaMode"];
type PathPoint = [lon: number, lat: number, inferred: 0 | 1];

const VIEW_KINDS: readonly ViewKind[] = ["public", "live", "preview", "latest"];

/** First index whose value is greater than x (the array ascends). */
function upperBound(a: readonly number[], x: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (a[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index whose value is at least x (the array ascends). */
function lowerBound(a: readonly number[], x: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (a[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/** Five decimals of a degree: about a metre, and what the plan's own lines carry. */
function round5(v: number): number {
  return Math.round(v * 1e5) / 1e5;
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 200);
}

/** Mean of the middle half of the values (the lowest and highest quarter are left out). */
function interquartileMean(values: readonly number[]): number {
  const n = values.length;
  if (n === 0) return 1;
  const sorted = values.slice().sort((a, b) => a - b);
  const lo = n / 4;
  const hi = (3 * n) / 4;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    // How much of the slot [i, i + 1] lies inside the middle half.
    const w = Math.min(i + 1, hi) - Math.max(i, lo);
    if (w > 0) sum += w * sorted[i];
  }
  return sum / (hi - lo);
}

/**
 * The finish as published: k whole minutes before the plan's own finish (`planFinish`, the
 * start plus plan.totalS: the page's "plan" time), k being the raw estimate's lead on it
 * to the nearest minute. The lead is taken in whole seconds first, as aheadS is, and a half
 * minute goes away from zero, as the page's "N min ahead" / "N min behind" goes; so in plan
 * mode, where the raw estimate is exactly the one aheadS is worked from, k is what the page
 * says the car is ahead by (Math.round(aheadS / 60), but for an exact half minute behind).
 *
 * Counted from the plan's finish and not rounded on the clock: the page rounds both times
 * to the clock minute, and moving a time by whole minutes moves its rounding by exactly as
 * much, so the two times it shows are always exactly k minutes apart and tell the same
 * story as ahead/behind. No step coarser than a minute, and nothing sticky: the same raw
 * estimate always publishes the same finish, whenever and however often it is asked for.
 */
function publishEta(planFinish: number, raw: number): number {
  const leadS = Math.round((planFinish - raw) / 1000);
  const k = leadS < 0 ? -Math.round(-leadS / 60) : Math.round(leadS / 60);
  return planFinish - k * ETA_STEP_MS;
}

// ───────────────────────────── what one phone has sent ─────────────────────────────

/** A trip event the fold cares about. `rank` orders items that share a timestamp. */
interface TripEvent {
  t: number;
  type: "reset" | "start" | "stop";
  /** reset 0, start 1, (a fix is 2), stop 3: a press at a fix's own instant comes before it, a Stop after. */
  rank: 0 | 1 | 3;
}

const EVENT_RANK = { reset: 0, start: 1, stop: 3 } as const;
const FIX_RANK = 2;

/**
 * One entry of a phone's driver timeline: `name` took the wheel at `t` (-Infinity: no time
 * was given). `said` is when the phone said so: the send time of every message whose own
 * driver (who the phone held as it sent it) was this one, with this time; ascending, each
 * once. A "driver" event alone adds none (Engine.onBatch).
 */
interface DriverChange {
  t: number;
  name: string;
  said: number[];
}

class Device {
  /** Fixes, ascending by time, one per timestamp. NaN stands for "null" in spd/acc/hdg. */
  readonly t: number[] = [];
  readonly lat: number[] = [];
  readonly lon: number[] = [];
  readonly spd: number[] = [];
  readonly acc: number[] = [];
  readonly hdg: number[] = [];
  /** start / stop / reset, ascending by (time, rank). */
  readonly ev: TripEvent[] = [];
  /**
   * Who this phone said was driving, and since when: every (time, name) it has reported,
   * ascending by time (then name), each once. Both things a phone sends feed it: the
   * "driver" events, and the driver every message carries with the time their leg began.
   * It is a set, so it holds the same whatever order the messages were handed over in.
   */
  readonly drv: DriverChange[] = [];
  /** Server receive time of every message, ascending. */
  readonly rx: number[] = [];
  health: PhoneHealth | null = null;
  healthRx = -Infinity;
  run: { id: number; active: boolean } | null = null;
  runRx = -Infinity;

  constructor(readonly id: string) {}

  /** Insert one fix in time order. Returns its index, or -1 when unusable or already held. */
  addFix(p: WirePoint): number {
    if (!Array.isArray(p)) return -1;
    const t = p[0];
    const lat = p[1];
    const lon = p[2];
    if (!Number.isFinite(t) || !Number.isFinite(lat) || !Number.isFinite(lon)) return -1;
    // Anything that is not a sensible number is "the phone did not say".
    const spd = typeof p[3] === "number" && Number.isFinite(p[3]) && p[3] >= 0 ? p[3] : NaN;
    const acc = typeof p[4] === "number" && Number.isFinite(p[4]) && p[4] >= 0 ? p[4] : NaN;
    const hdg = typeof p[5] === "number" && Number.isFinite(p[5]) ? p[5] : NaN;
    const n = this.t.length;
    if (n === 0 || t > this.t[n - 1]) {
      this.t.push(t);
      this.lat.push(lat);
      this.lon.push(lon);
      this.spd.push(spd);
      this.acc.push(acc);
      this.hdg.push(hdg);
      return n;
    }
    const i = lowerBound(this.t, t);
    if (this.t[i] === t) return -1;
    this.t.splice(i, 0, t);
    this.lat.splice(i, 0, lat);
    this.lon.splice(i, 0, lon);
    this.spd.splice(i, 0, spd);
    this.acc.splice(i, 0, acc);
    this.hdg.splice(i, 0, hdg);
    return i;
  }

  /** Insert one trip event in order. Returns it, or null when not one the fold uses or already held. */
  addEvent(e: IngestEvent): TripEvent | null {
    if (!e || !Number.isFinite(e.t)) return null;
    if (e.type !== "start" && e.type !== "stop" && e.type !== "reset") return null;
    const rank = EVENT_RANK[e.type];
    let i = this.ev.length;
    while (i > 0 && (this.ev[i - 1].t > e.t || (this.ev[i - 1].t === e.t && this.ev[i - 1].rank > rank))) i--;
    if (i > 0 && this.ev[i - 1].t === e.t && this.ev[i - 1].rank === rank) return null;
    const ev: TripEvent = { t: e.t, type: e.type, rank };
    this.ev.splice(i, 0, ev);
    return ev;
  }

  /**
   * Note that this phone named a driver, at the wheel since `since`, as the driver it held
   * in a message it sent at `saidAt` (null: a "driver" event, the record of a change, or a
   * message with no usable time). A name with no usable time is taken as "from the outset".
   * Names arrive sanitised (liveSanitize.ts); one that is empty all the same is the
   * unknown driver.
   */
  addDriver(since: unknown, rawName: unknown, saidAt: number | null): void {
    if (typeof rawName !== "string") return;
    const name = rawName === "" ? UNKNOWN_DRIVER : rawName;
    const t = typeof since === "number" && Number.isFinite(since) ? since : -Infinity;
    const a = this.drv;
    // Nearly always the newest entry over again, or one newer than them all.
    let i = a.length;
    while (i > 0 && (a[i - 1].t > t || (a[i - 1].t === t && a[i - 1].name > name))) i--;
    if (i === 0 || a[i - 1].t !== t || a[i - 1].name !== name) a.splice(i++, 0, { t, name, said: [] });
    if (saidAt === null) return;
    const said = a[i - 1].said;
    const n = said.length;
    if (n === 0 || saidAt > said[n - 1]) {
      said.push(saidAt);
    } else {
      const j = lowerBound(said, saidAt);
      if (said[j] !== saidAt) said.splice(j, 0, saidAt);
    }
  }

  /** Index in `drv` of the latest driver change at or before `at`; -1 when this phone had named nobody by then. */
  driverAt(at: number): number {
    const a = this.drv;
    let lo = 0;
    let hi = a.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (a[mid].t <= at) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  /**
   * What this phone has to say, as of `at`, about who drove a run that began at `start`;
   * null when that is nothing.
   *
   * A change after the start was made during the run. One made at or before it says who
   * was at the wheel when the run began, but only if the phone went on saying so once the
   * run had begun: every message names the current driver, so the one a run starts with is
   * named again in the message that brings its Start press. A name the phone last sent
   * before the run (left over from a rehearsal days earlier, say) is no part of it, until a
   * message sent during the run, by the view's moment, names it. The leg the Start press
   * opened is the run's own and needs only to be named in some message sent since the start.
   */
  driversOf(start: number, at: number): DriverSource | null {
    const a = this.drv;
    const last = this.driverAt(at);
    const next = this.driverAt(start) + 1;
    let first = next - 1;
    while (first >= 0) {
      const said = a[first].said;
      const i = lowerBound(said, start);
      // Said again since the start, by the view's moment. Or the leg the Start press itself
      // opened (dated no earlier than START_PLACE_MS before the start), which any message
      // sent since the start that names it vouches for from the start: with no signal in the
      // garage the press and that message go out minutes later, and a delayed page would
      // otherwise read "Driver" until its map reached the moment they were sent.
      if (i < said.length && (said[i] <= at || a[first].t >= start - START_PLACE_MS)) break;
      first--;
    }
    return first >= 0 || next <= last ? { changes: a, first, next, last } : null;
  }

  heard(rx: number): void {
    const n = this.rx.length;
    if (n === 0 || rx >= this.rx[n - 1]) this.rx.push(rx);
    else this.rx.splice(upperBound(this.rx, rx), 0, rx);
  }

  /** The last time this phone was heard at or before `at`, or null. */
  heardBy(at: number): number | null {
    const n = this.rx.length;
    if (n === 0) return null;
    if (this.rx[n - 1] <= at) return this.rx[n - 1];
    const i = upperBound(this.rx, at);
    return i > 0 ? this.rx[i - 1] : null;
  }
}

// ───────────────────────────── the plan, indexed ─────────────────────────────

interface RouteMeta {
  id: RouteId;
  route: PlanRoute;
  ix: RouteIndex;
  miles: number;
  /** Planned moving seconds for the whole route (no stop time). */
  movingS: number;
  stops: PlanStop[];
  /** Sum of the planned stops' dwell, ms. */
  dwellMs: number;
}

// ───────────────────────────── a run ─────────────────────────────

type FinishBy = "near" | "stop" | "still" | "left" | "admin";

/** Everything a view knows about the drive once it has a start. */
class Run {
  fin: number | null = null;
  finBy: FinishBy | null = null;

  // The last accepted fix
  hasFix = false;
  lt = 0;
  llat = 0;
  llon = 0;
  /** Its speed in m/s: the phone's, or derived from the fix before when the phone had none. */
  lv = 0;
  lhdg = NaN;
  ldev = "";

  // Route progress, per route (same order as the plan's routes)
  active: number;
  readonly seg: number[];
  readonly off: number[];
  readonly mile: number[];
  /** Furthest road mile reached, */
  readonly far: number[];
  /** and when it last grew (-Infinity until the run's first fix, unless it began at the garage). */
  readonly farT: number[];
  readonly switchSince: (number | null)[];
  /** The route being driven is kept to the end (see chooseRoute). */
  settled = false;
  readonly farSince: (number | null)[];
  readonly nearSince: (number | null)[];
  readonly dim: boolean[];
  /** Miles done on the active route. */
  M = 0;
  /**
   * Miles done over time: the fix at which they changed, and what they changed to, in
   * time order. Kept so that a driver change can be placed on the road whenever it turns
   * out to have happened (milesAt, for Feed.legs).
   */
  readonly hT: number[] = [];
  readonly hM: number[] = [];
  /** Feed.route.offRoute: off the route being driven, as OFF_FLAG_MI and OFF_FLAG_HOLD_MS say. */
  offRoute = false;
  /** The first fix of the unbroken run of fixes, up to the last one, that were that far off; or null. */
  offSince: number | null = null;
  /**
   * When the run was first seen and where that fix fell on each route — kept for a run not
   * known to have begun at the garage. First seen further along than a drive from the
   * garage since the start can be, it began on the road (a late Start press, an admin
   * start later than the departure), and its average speed counts from there (averageMph).
   */
  firstSeen: { t: number; mile: number[] } | null = null;

  // The still cluster: the fixes since `aT` have all stayed within STILL_RADIUS_M of one
  // place — where the cluster began (a0), or where the car was then seen to be standing (a).
  aT = 0;
  aLat = 0;
  aLon = 0;
  a0Lat = 0;
  a0Lon = 0;
  /** First fix of the cluster that automatic finish detection may look at, or null. */
  stillSince: number | null = null;
  /** Moving time up to the start of the current cluster, ms. */
  movMs = 0;

  // Pace bins
  binM = 0;
  binMov = 0;
  /** The bin boundary last crossed (the bin now being driven starts there), or -1. */
  binStartMile = -1;
  binStartMov = 0;
  ratios: number[] = [];
  /** The pace factor in use. */
  k = 1;

  // Planned stops of the active route
  used: boolean[];
  usedCount = 0;
  unusedDwellMs: number;

  // Accepted fixes within SPEED_WINDOW_MS of the newest
  readonly wT: number[] = [];
  readonly wV: number[] = [];

  // For Feed.result after the finish (liveResult): the stationary intervals left out of
  // movMs, as runFix decides them, and the speeds held for a minute (TOP_WINDOW_MS) with the
  // times of the fixes that ended them. qT/qV: the phone's own speeds of the last minute.
  readonly stopT0: number[] = [];
  readonly stopT1: number[] = [];
  readonly qT: number[] = [];
  readonly qV: number[] = [];
  readonly topT: number[] = [];
  readonly topV: number[] = [];
  /** Feed.result as last worked out, and the legs it was worked out for (see Engine.resultOf). */
  result: { key: string; value: FeedResult | null } | null = null;

  // Finish detection
  /** Distance of the last fix of any kind to plan.finish, km, and its time. */
  lastFinKm = Infinity;
  lastFinT: number | null = null;
  /** Distance of the last accepted fix to plan.finish, km. */
  lastAccFinKm = Infinity;
  nearSeen = false;
  minKm = Infinity;
  minT = 0;

  // Path travelled (display points)
  readonly pX: number[] = [];
  readonly pY: number[] = [];
  readonly pF: (0 | 1)[] = [];
  readonly pT: number[] = [];
  /** The last display point made from a real fix: its time, place and where it fell on each route. */
  dT = -Infinity;
  dLat = 0;
  dLon = 0;
  readonly dOff: number[];
  readonly dMile: number[];

  constructor(
    readonly start: number,
    private readonly meta: readonly RouteMeta[],
    planIdx: number,
    /**
     * The start was placed in the garage zone by the public garage rules, so the car is
     * known to have been at the garage then. (An admin start, a fallback start and a
     * preview's run say nothing about where the car was.)
     */
    readonly garage = false
  ) {
    const n = meta.length;
    this.active = planIdx;
    this.seg = new Array<number>(n).fill(-1);
    this.off = new Array<number>(n).fill(Infinity);
    this.mile = new Array<number>(n).fill(0);
    this.far = new Array<number>(n).fill(0);
    // From the garage, progress is held to what a car can drive from the very start; any
    // other run takes its first fix as it comes.
    this.farT = new Array<number>(n).fill(garage ? start : -Infinity);
    this.switchSince = new Array<number | null>(n).fill(null);
    this.farSince = new Array<number | null>(n).fill(null);
    this.nearSince = new Array<number | null>(n).fill(null);
    this.dim = new Array<boolean>(n).fill(false);
    this.dOff = new Array<number>(n).fill(Infinity);
    this.dMile = new Array<number>(n).fill(0);
    this.used = meta[planIdx].stops.map(() => false);
    this.unusedDwellMs = meta[planIdx].dwellMs;
  }

  get route(): RouteMeta {
    return this.meta[this.active];
  }

  /** The nearest unused planned stop within STOP_MATCH_MI of a road mile, or -1. */
  stopNear(mile: number): number {
    const stops = this.route.stops;
    let best = -1;
    let bestGap = Infinity;
    for (let i = 0; i < stops.length; i++) {
      if (this.used[i]) continue;
      const gap = Math.abs(stops[i].mi - mile);
      if (gap <= STOP_MATCH_MI && gap < bestGap) {
        best = i;
        bestGap = gap;
      }
    }
    return best;
  }

  private useStop(i: number): void {
    if (i < 0 || this.used[i]) return;
    this.used[i] = true;
    this.usedCount++;
    this.unusedDwellMs -= this.route.stops[i].dwellS * 1000;
  }

  /** A real stop happened at this mile: it uses up the nearest unused planned stop, if one is near. */
  useStopNear(mile: number): void {
    this.useStop(this.stopNear(mile));
  }

  /** A planned stop passed by STOP_MATCH_MI without a stop is not going to happen. */
  dropPassedStops(): void {
    const stops = this.route.stops;
    for (let i = 0; i < stops.length; i++) {
      if (!this.used[i] && this.M >= stops[i].mi + STOP_MATCH_MI) this.useStop(i);
    }
  }

  /** Start driving another route: its own miles, stops and pace. */
  switchTo(r: number): void {
    this.active = r;
    this.M = this.far[r];
    this.used = this.meta[r].stops.map(() => false);
    this.usedCount = 0;
    this.unusedDwellMs = this.meta[r].dwellMs;
    this.dropPassedStops();
    this.ratios = [];
    this.k = 1;
    this.binStartMile = -1;
    this.binM = this.M;
    this.binMov = this.movMs;
    this.switchSince.fill(null);
    this.farSince.fill(null);
    this.nearSince.fill(null);
    this.dim[r] = false;
  }

  /**
   * Progress moved from binM to M while the moving clock went from binMov to movMs: stamp
   * every 10-mile boundary crossed on the way (linearly between the two), close the bins
   * that completes, and let the pace factor follow.
   */
  advanceBins(): void {
    const m0 = this.binM;
    const m1 = this.M;
    if (!(m1 > m0)) return;
    const c0 = this.binMov;
    const c1 = this.movMs;
    const route = this.route.route;
    let j = m0 < BIN_FIRST_MI ? 0 : Math.floor((m0 - BIN_FIRST_MI) / BIN_MI) + 1;
    for (let b = BIN_FIRST_MI + j * BIN_MI; b <= m1; j++, b = BIN_FIRST_MI + j * BIN_MI) {
      const c = c0 + ((b - m0) / (m1 - m0)) * (c1 - c0);
      if (this.binStartMile === b - BIN_MI) {
        const planS = movingSecondsAt(route, b) - movingSecondsAt(route, b - BIN_MI);
        if (planS > 0) {
          this.ratios.push(clamp((c - this.binStartMov) / 1000 / planS, BIN_RATIO_MIN, BIN_RATIO_MAX));
          const n = this.ratios.length;
          const target = n < BINS_MIN ? 1 : 1 + ((interquartileMean(this.ratios) - 1) * n) / (n + BIN_SHRINK);
          this.k += clamp(target - this.k, -PACE_K_STEP, PACE_K_STEP);
        }
      }
      this.binStartMile = b;
      this.binStartMov = c;
    }
    this.binM = m1;
    this.binMov = c1;
  }

  pushPoint(lon: number, lat: number, inferred: 0 | 1, t: number): void {
    this.pX.push(round5(lon));
    this.pY.push(round5(lat));
    this.pF.push(inferred);
    this.pT.push(t);
  }

  /** The miles done have just been settled for the fix at `t`: remember them if they changed. */
  noteMiles(t: number): void {
    const n = this.hM.length;
    if (this.M === (n > 0 ? this.hM[n - 1] : 0)) return;
    this.hT.push(t);
    this.hM.push(this.M);
  }

  /** Miles done as of the newest accepted fix at or before `t` (0 before the first that counted any). */
  milesAt(t: number): number {
    const i = upperBound(this.hT, t);
    return i > 0 ? this.hM[i - 1] : 0;
  }
}

/** What the plan clock says at one moment. */
interface Estimate {
  state: "live" | "stopped" | "lost";
  /** Reference time: now while stopped, else the last accepted fix. */
  ref: number;
  /** Projected finish at plan pace, and in the selected mode. */
  plan: number;
  sel: number;
}

// ───────────────────────────── a view ─────────────────────────────

/** What a view is folded with; a change of any of it means a different fold. */
interface FoldParams {
  key: string;
  /** Devices whose fixes may be used, most trusted first (the primary leads). */
  cands: string[];
  liveFrom: number;
  liveUntil: number;
  ovStart: number | null;
  ovFinish: number | null;
  /** Automatic finish detection ignores fixes at or before this. */
  nafb: number;
  mode: EtaMode;
}

/** The public start decision (the garage rules). Idle once latched, and unused by previews. */
interface Gate {
  latched: boolean;
  /** The provisional (or latched) start. */
  prov: number | null;
  /** That start is the fallback's estimate (a press on the road), not one made in the garage zone. */
  estimated: boolean;
  /**
   * The run was begun at once on a press made with the car last seen in the garage, and no
   * fix has placed that press yet (the first one within START_PLACE_MS still has the say).
   */
  unplaced: boolean;
  /** Start presses not placed on the map yet. */
  pending: number[];
  /** The last fix the gate could place: when, whether it was in the garage zone, and whose (candidate index). */
  lastFixT: number | null;
  lastInside: boolean;
  lastFixK: number;
  /** This run: when it reached the zone, and its latest Start press placed there. */
  visitT: number | null;
  pressT: number | null;
  zoneSeen: boolean;
  /** This run's Start press, and whether its first accepted fix is still to come. */
  runEv: number | null;
  runFirstPending: boolean;
  /**
   * This run's Start press, let go at START_PLACE_MS for want of any fix to place it (none
   * in the START_PLACE_MS after it, none in the START_PLACE_MS before it): a dead GPS in an
   * indoor garage. The next gate fix settles it: in the garage zone within START_INFER_MS of
   * the press it places the press after all (`inferred`); later, or anywhere else, it lets it
   * go for good.
   */
  wanting: number | null;
  /** The provisional or latched start is such a press: an estimate, flagged as one to the operator. */
  inferred: boolean;
  /**
   * The start stands on another phone's word, and the deciding phone has had no gate fix of
   * its own since: a fix of the phone standing in for it placed the press in the garage zone
   * (standsIn), or the run was begun at the press because that other phone was the last to
   * see the car in the garage (gateEvent). A second phone in the zone need not be in the car
   * (someone has it at the garage while the deciding phone is pressed for a test elsewhere),
   * so the deciding phone's own first gate fix settles it (ownFixAfterStandIn): any in the
   * zone, but outside it only a usable one.
   */
  standIn: boolean;
}

interface Host {
  readonly plan: TrackPlan;
  readonly routes: readonly RouteMeta[];
  readonly planIdx: number;
  readonly devs: Map<string, Device>;
  nextEpoch(): number;
}

class View {
  /** How far time has been swept. */
  asOf = -Infinity;
  /** Time of the newest item this view has acted on. */
  frontierT = -Infinity;
  /** Latest moment at which a rule fired because time passed with nothing arriving. */
  latchT = -Infinity;
  /** The public run has finished: nothing more is consumed. */
  done = false;
  /** True during a fold from scratch (path epochs are settled afterwards). */
  building = false;
  epoch = 0;
  run: Run | null = null;
  startKind: StartKind | null = null;

  /** Per candidate: time of its last fix consumed, and (time, rank) of its last event consumed. */
  private readonly curT: number[];
  private readonly curEvT: number[];
  private readonly curEvRank: number[];

  // Plausibility: the last accepted fix, and the skipped fixes since that agree with each other
  private hasAcc = false;
  private accT = 0;
  private accLat = 0;
  private accLon = 0;
  private chain: { t: number; lat: number; lon: number }[] = [];

  private readonly gate: Gate = {
    latched: false,
    prov: null,
    estimated: false,
    unplaced: false,
    pending: [],
    lastFixT: null,
    lastInside: false,
    lastFixK: -1,
    visitT: null,
    pressT: null,
    zoneSeen: false,
    runEv: null,
    runFirstPending: false,
    wanting: null,
    inferred: false,
    standIn: false,
  };
  /** Preview: the run was wiped on the phone, so the next fix begins a new one. */
  private pendingNewRun = false;

  constructor(
    private readonly host: Host,
    readonly kind: ViewKind,
    readonly p: FoldParams
  ) {
    const n = p.cands.length;
    this.curT = new Array<number>(n).fill(-Infinity);
    this.curEvT = new Array<number>(n).fill(-Infinity);
    this.curEvRank = new Array<number>(n).fill(-1);
  }

  /** Every public gate applies (the page's view, and its undelayed twin). */
  private get isPublic(): boolean {
    return this.kind === "public" || this.kind === "live";
  }

  private devices(): (Device | null)[] {
    return this.p.cands.map((id) => this.host.devs.get(id) ?? null);
  }

  // ── late data ──

  /**
   * A fix was just stored for one of this view's devices. Returns true when the view has
   * already acted on something newer, so only a refold can take the fix into account.
   */
  noteFix(d: Device, i: number): boolean {
    const k = this.p.cands.indexOf(d.id);
    if (k < 0) return false;
    const t = d.t[i];
    if (t < this.p.liveFrom || t > this.p.liveUntil) return false;
    if (t > this.frontierT && t > this.latchT) {
      // Still ahead of everything acted on. Make sure the cursor has not run past it (it
      // may have, over fixes of this phone that were ignored while a better one reported).
      if (t <= this.curT[k]) this.curT[k] = i > 0 ? d.t[i - 1] : -Infinity;
      return false;
    }
    // Older than something acted on: history changes, unless this is a spare phone's fix
    // from a moment when a more trusted phone was reporting. Such a fix is ignored itself,
    // and the only other thing it could do is hold back a still less trusted phone's fix
    // that was used.
    if (k === 0) return true;
    const devs = this.devices();
    if (!this.suppressed(devs, k, t)) return true;
    if (d.acc[i] > COARSE_ACC_M) return false; // a coarse fix holds nobody back
    const until = Math.min(t + PRIMARY_HOLD_MS, this.frontierT);
    for (let j = k + 1; j < devs.length; j++) {
      const lower = devs[j];
      if (!lower) continue;
      for (let g = lowerBound(lower.t, t); g < lower.t.length && lower.t[g] <= until; g++) {
        if (!this.suppressed(devs, j, lower.t[g], k, t)) return true;
      }
    }
    return false;
  }

  /** As noteFix, for a trip event. */
  noteEvent(d: Device, e: TripEvent): boolean {
    if (this.p.cands.indexOf(d.id) < 0) return false;
    if (e.t < this.p.liveFrom || e.t > this.p.liveUntil) return false;
    return !(e.t > this.frontierT && e.t > this.latchT);
  }

  // ── the fold ──

  /**
   * Sweep time forward to `asOf`, consuming every fix and event up to it in time order. At
   * the moment already reached it still takes in what has arrived since (data newer than
   * anything acted on, but not newer than that moment: an upload handled in the same
   * millisecond as the last request), so a view is always a function of the data up to
   * its moment, however the calls fall.
   */
  advance(asOf: number): void {
    if (asOf < this.asOf) return;
    if (this.done) {
      this.asOf = asOf;
      return;
    }
    const devs = this.devices();
    const K = devs.length;
    const { liveFrom, liveUntil } = this.p;
    const limit = Math.min(asOf, liveUntil);
    const fi = new Array<number>(K).fill(0);
    const ei = new Array<number>(K).fill(0);
    for (let k = 0; k < K; k++) {
      const d = devs[k];
      if (!d) continue;
      fi[k] = this.curT[k] < liveFrom ? lowerBound(d.t, liveFrom) : upperBound(d.t, this.curT[k]);
      let j = 0;
      while (
        j < d.ev.length &&
        (d.ev[j].t < liveFrom ||
          d.ev[j].t < this.curEvT[k] ||
          (d.ev[j].t === this.curEvT[k] && d.ev[j].rank <= this.curEvRank[k]))
      ) {
        j++;
      }
      ei[k] = j;
    }
    for (;;) {
      let bt = Infinity;
      let br = 9;
      let bk = -1;
      for (let k = 0; k < K; k++) {
        const d = devs[k];
        if (!d) continue;
        const j = ei[k];
        if (j < d.ev.length) {
          const e = d.ev[j];
          if (e.t <= limit && (e.t < bt || (e.t === bt && e.rank < br))) {
            bt = e.t;
            br = e.rank;
            bk = k;
          }
        }
        const i = fi[k];
        if (i < d.t.length) {
          const t = d.t[i];
          if (t <= limit && (t < bt || (t === bt && FIX_RANK < br))) {
            bt = t;
            br = FIX_RANK;
            bk = k;
          }
        }
      }
      if (bk < 0) break;
      this.sweepTo(bt);
      if (this.done) break;
      const d = devs[bk] as Device;
      if (br === FIX_RANK) {
        const i = fi[bk]++;
        this.curT[bk] = bt;
        this.onFix(devs, bk, d, i);
      } else {
        const e = d.ev[ei[bk]++];
        this.curEvT[bk] = e.t;
        this.curEvRank[bk] = e.rank;
        this.onEvent(devs, bk, e);
      }
      if (this.done) break;
    }
    if (!this.done) this.sweepTo(asOf);
    this.asOf = asOf;
  }

  /**
   * Apply, in order, every rule that falls due at or before `tau` purely because time
   * passed: an unplaced Start press timing out, an admin-set start or finish being
   * reached (a start, once the public window is open as well), and five minutes standing
   * still by the hotel.
   */
  private sweepTo(tau: number): void {
    for (;;) {
      let due = Infinity;
      let which = 0;
      const g = this.gate;
      if (this.isPublic) {
        if (this.p.ovStart !== null) {
          // A start set by hand begins the public run at that start, but not before the
          // public window opens (nor after it has closed): nothing is public outside it, and
          // a "start now" during a rehearsal days before the run must not put the page live.
          const opens = Math.max(this.p.ovStart, this.p.liveFrom);
          if (!this.run && opens <= this.p.liveUntil && opens < due) {
            due = opens;
            which = 2;
          }
        } else if (!g.latched && g.pending.length > 0 && g.pending[0] + START_PLACE_MS < due) {
          due = g.pending[0] + START_PLACE_MS;
          which = 1;
        }
      }
      const run = this.run;
      if (run && run.fin === null) {
        const ov = this.finishOverride(run);
        if (ov !== null) {
          if (Math.max(run.start, ov) < due) {
            due = Math.max(run.start, ov);
            which = 4;
          }
        } else if (
          run.hasFix &&
          run.stillSince !== null &&
          run.lv < SLOW_MPS &&
          run.lastAccFinKm <= FINISH_ZONE_KM &&
          this.nearlyThere(run) &&
          run.stillSince + FINISH_STILL_MS < due
        ) {
          due = run.stillSince + FINISH_STILL_MS;
          which = 3;
        }
      }
      if (which === 0 || due > tau) return;
      if (due > this.latchT) this.latchT = due;
      if (which === 1) this.pressTimedOut();
      else if (which === 2) this.startRun(this.p.ovStart as number, "admin");
      else if (which === 3 && run) this.finish(run, run.stillSince as number, "still");
      else if (which === 4 && run) this.finish(run, due, "admin");
      if (this.done) return;
    }
  }

  /**
   * True when a more trusted phone has a usable fix in the PRIMARY_HOLD_MS before `t`.
   * (`skipDev`, `skipT`) names one fix to leave out, to ask what was true before it arrived.
   */
  private suppressed(devs: (Device | null)[], k: number, t: number, skipDev = -1, skipT = 0): boolean {
    const from = Math.max(t - PRIMARY_HOLD_MS, this.p.liveFrom);
    for (let h = 0; h < k; h++) {
      const d = devs[h];
      if (!d) continue;
      for (let j = upperBound(d.t, t) - 1; j >= 0 && d.t[j] >= from; j--) {
        if (d.acc[j] > COARSE_ACC_M || (h === skipDev && d.t[j] === skipT)) continue;
        return true;
      }
    }
    return false;
  }

  /** When the primary first sent anything this view can see (Infinity: it never has). */
  private primaryFirstT(devs: (Device | null)[]): number {
    const d = devs[0];
    if (!d) return Infinity;
    const { liveFrom, liveUntil } = this.p;
    let first = Infinity;
    const i = lowerBound(d.t, liveFrom);
    if (i < d.t.length && d.t[i] <= liveUntil) first = d.t[i];
    for (const e of d.ev) {
      if (e.t < liveFrom) continue;
      if (e.t <= liveUntil && e.t < first) first = e.t;
      break;
    }
    return first;
  }

  /**
   * Whose presses and garage fixes decide the start: the primary's — or, until the primary
   * has sent anything at all, those of whichever phone is filling in.
   */
  private startRelevant(devs: (Device | null)[], k: number, t: number): boolean {
    return k === 0 || t < this.primaryFirstT(devs);
  }

  /**
   * A fix of phone k (> 0, already found to be standing in: no more trusted phone has a
   * usable fix in the PRIMARY_HOLD_MS before it) may place the deciding phone's Start press
   * when that phone has no GPS at all: its press is waiting to be placed (or was let go for
   * want of a fix, Gate.wanting, no more than START_INFER_MS before `t`) and it has not one
   * fix of its own in this view by `t`.
   * Only a fix in the garage zone does anything (onFix), and only that: a press made on
   * this phone still decides nothing, and leaving the zone is for settleStart to judge. The
   * deciding phone's own first fix, when it comes, has the last word (Gate.standIn).
   */
  private standsIn(devs: (Device | null)[], k: number, t: number): boolean {
    const g = this.gate;
    if (k === 0 || (g.pending.length === 0 && (g.wanting === null || t - g.wanting > START_INFER_MS))) return false;
    const d = devs[0];
    if (!d) return false;
    const i = lowerBound(d.t, this.p.liveFrom);
    return !(i < d.t.length && d.t[i] <= t);
  }

  private gateOpen(): boolean {
    return this.isPublic && this.p.ovStart === null && !this.gate.latched;
  }

  /** The admin-set finish that applies to this run, or null (a preview ignores one older than its run). */
  private finishOverride(run: Run): number | null {
    const ov = this.p.ovFinish;
    if (ov === null) return null;
    return this.isPublic || ov >= run.start ? ov : null;
  }

  private onEvent(devs: (Device | null)[], k: number, e: TripEvent): void {
    if (e.t > this.frontierT) this.frontierT = e.t;
    const run = this.run;
    // Finish rule 2: a Stop press (on any phone in the car) while the last fix is by the hotel.
    if (
      e.type === "stop" &&
      run &&
      run.fin === null &&
      this.finishOverride(run) === null &&
      e.t >= run.start &&
      e.t > this.p.nafb &&
      run.lastFinT !== null &&
      run.lastFinT > this.p.nafb &&
      run.lastFinKm <= FINISH_STOP_KM &&
      this.nearlyThere(run)
    ) {
      this.finish(run, e.t, "stop");
      return;
    }
    if (!this.startRelevant(devs, k, e.t)) return;
    if (this.isPublic) {
      if (this.gateOpen()) this.gateEvent(e, k);
    } else if (e.type === "start") {
      this.startRun(e.t, "latched");
      this.pendingNewRun = false;
    } else if (e.type === "reset") {
      this.pendingNewRun = true;
    }
  }

  private onFix(devs: (Device | null)[], k: number, d: Device, i: number): void {
    const t = d.t[i];
    // The second phone fills gaps; two phones in one car never interleave.
    if (k > 0 && this.suppressed(devs, k, t)) return;
    if (t > this.frontierT) this.frontierT = t;
    const lat = d.lat[i];
    const lon = d.lon[i];
    const acc = d.acc[i];
    const coarse = acc > COARSE_ACC_M;
    const open = this.gateOpen();
    const gated = open && this.startRelevant(devs, k, t);
    // Or the phone standing in for a deciding phone that has no GPS at all: its fixes in the
    // garage zone place that phone's Start press (and only those: see standsIn), until the
    // deciding phone's own first fix says otherwise (Gate.standIn).
    const standIn = open && !gated && this.standsIn(devs, k, t);

    if (coarse) {
      // Zone tests only, and cautiously: a coarse fix is "outside" a zone only when it is
      // outside by more than its own uncertainty, and in the garage zone only when it is
      // inside by more than it. (Say a phone indoors 2 km from the garage reports cell fixes
      // 400 to 1500 m wide whose centres fall either side of the zone's edge: one centred
      // inside would place a test press there, and the next one clearly outside latch it.)
      if (gated || standIn) {
        const km = this.garageKm(lat, lon);
        if (km + acc / 1000 <= GARAGE_ZONE_KM) {
          if (gated) this.ownFixAfterStandIn(true);
          this.gateFix(t, true, false, lat, lon, k);
          if (standIn) this.standInPlaced();
        } else if (gated && !this.gate.standIn && km - acc / 1000 > GARAGE_ZONE_KM) {
          // (While the start stands on another phone's word, only a usable fix of this
          // phone's own outside the zone takes it back: see ownFixAfterStandIn.)
          this.gateFix(t, false, false, lat, lon, k);
        }
      }
      const run = this.run;
      if (run && run.fin === null && t >= run.start) this.finishZone(run, t, this.finishKm(lat, lon), acc / 1000);
      return;
    }

    if (!this.plausible(t, lat, lon)) return;

    if (gated) {
      const inside = this.garageKm(lat, lon) <= GARAGE_ZONE_KM;
      this.ownFixAfterStandIn(inside);
      this.gateFix(t, inside, true, lat, lon, k);
    } else if (standIn) {
      if (this.garageKm(lat, lon) <= GARAGE_ZONE_KM) {
        this.gateFix(t, true, true, lat, lon, k);
        this.standInPlaced();
      }
    } else if (!this.isPublic && (!this.run || this.pendingNewRun)) {
      // Preview: a run with no Start press on record begins at its first fix. That is an
      // estimate of when it started, and diag().run says so.
      this.startRun(t, "estimated");
      this.pendingNewRun = false;
    }
    const run = this.run;
    if (run && run.fin === null && t >= run.start) {
      this.runFix(run, d, i);
      if (this.gateOpen() && this.gate.prov !== null) this.settleStart(run, t, lat, lon);
    }
  }

  /** The plausibility rule. True when the fix is accepted. */
  private plausible(t: number, lat: number, lon: number): boolean {
    const ok = (at: number, aLat: number, aLon: number): boolean => {
      const mi = haversineMiles(aLat, aLon, lat, lon);
      if (mi <= PLAUSIBLE_FREE_MI) return true;
      const hours = (t - at) / HOUR_MS;
      return hours > 0 && mi / hours <= MAX_PLAUSIBLE_MPH;
    };
    let accept = !this.hasAcc || ok(this.accT, this.accLat, this.accLon);
    if (!accept) {
      const last = this.chain[this.chain.length - 1];
      if (last && !ok(last.t, last.lat, last.lon)) this.chain = [];
      this.chain.push({ t, lat, lon });
      // Three in a row that agree with each other: the car really is there.
      accept = this.chain.length >= PLAUSIBLE_CONFIRM;
    }
    if (!accept) return false;
    this.chain = [];
    this.hasAcc = true;
    this.accT = t;
    this.accLat = lat;
    this.accLon = lon;
    return true;
  }

  // ── the start (public) ──

  /**
   * Begin a run at `start`. `garage`: the garage rules placed it in the garage zone, so the
   * car is known to have been there then ("provisional" is how they begin a run; a press
   * they place by inference is "estimated" and a garage run all the same).
   */
  private startRun(start: number, kind: StartKind, garage = kind === "provisional"): void {
    const had = this.run !== null && this.run.pX.length > 0;
    this.run = new Run(start, this.host.routes, this.host.planIdx, garage);
    this.startKind = kind;
    if (had) this.bumpEpoch();
  }

  private dropRun(): void {
    const had = this.run !== null && this.run.pX.length > 0;
    this.run = null;
    this.startKind = null;
    if (had) this.bumpEpoch();
  }

  /**
   * A path that was already served has lost points: the page must fetch it again from 0.
   * (The undelayed twin's path is never served, and takes no epoch from the sequence the
   * served views share.)
   */
  private bumpEpoch(): void {
    if (!this.building && this.kind !== "live") this.epoch = this.host.nextEpoch();
  }

  /**
   * A Start, Stop or Reset press on the phone that decides the start, before the start has
   * latched. Any of them ends the run in progress (a Start press also begins the next one),
   * and with it the provisional or estimated start. `k`: the pressing phone's candidate index.
   */
  private gateEvent(e: TripEvent, k: number): void {
    const g = this.gate;
    if (g.prov !== null) {
      g.prov = null;
      this.dropRun();
    }
    g.estimated = false;
    g.unplaced = false;
    g.visitT = null;
    g.pressT = null;
    g.zoneSeen = false;
    g.pending.length = 0;
    g.runEv = null;
    g.runFirstPending = false;
    g.wanting = null;
    g.inferred = false;
    g.standIn = false;
    if (e.type === "start") {
      g.runEv = e.t;
      g.runFirstPending = true;
      g.pending.push(e.t);
      if (g.lastFixT !== null && g.lastInside) {
        // The car was last seen in the garage, so the run is public from the press at
        // once: a parked phone may not produce the fix that places it for minutes. The
        // press stays pending all the same, and the first fix within START_PLACE_MS of
        // it still has the say (gateFix). Seen there by another phone (the one that decided
        // before this one spoke, or one standing in for it), it is that phone's word, and
        // this phone's own first fix settles it, however late (Gate.standIn).
        g.unplaced = true;
        g.prov = e.t;
        this.startRun(e.t, "provisional");
        g.standIn = g.lastFixK !== k;
      }
    }
  }

  /**
   * No fix came within START_PLACE_MS of a Start press: it is placed by the last fix
   * before it. In the garage zone that confirms the run already begun on it (gateEvent);
   * anywhere else the press is let go. With no fix to go by at all, before it or after it,
   * it is let go only until the next gate fix (Gate.wanting): a phone with no GPS in an
   * indoor garage, whose first fix minutes later finds the car still in the zone, was
   * pressed there, and the start is the press, not that first fix.
   */
  private pressTimedOut(): void {
    const g = this.gate;
    const te = g.pending.shift();
    if (te === undefined) return;
    if (g.lastFixT === null || !g.lastInside) {
      if (te === g.runEv && (g.lastFixT === null || te - g.lastFixT > START_PLACE_MS)) g.wanting = te;
      return;
    }
    g.pressT = te;
    g.zoneSeen = true;
    g.unplaced = false;
    if (g.visitT === null) g.visitT = te;
    if (g.prov !== te) {
      g.prov = te;
      this.startRun(te, "provisional");
    }
  }

  /**
   * A fix the start decision may use (the deciding phone's, or a stand-in's; coarse fixes
   * included). `inside` = within the garage zone. `accepted` = usable for position. `k` =
   * whose fix it is (candidate index).
   */
  private gateFix(t: number, inside: boolean, accepted: boolean, lat: number, lon: number, k: number): void {
    const g = this.gate;
    // An estimated start answers only to the phone's own presses (gateEvent) until the
    // car is past the fallback's reach (settleStart): no fix moves it.
    if (!g.estimated) {
      // Place the presses made just before this fix.
      for (const te of g.pending) {
        if (t - te <= START_PLACE_MS ? inside : g.lastFixT !== null && g.lastInside) g.pressT = te;
      }
      g.pending.length = 0;
      if (g.wanting !== null) {
        // The first fix since this run's press was let go for want of one. In the garage
        // zone it places that press after all: the car was there, its phone had no GPS.
        // When it was pressed is known, where only by inference, so the start is flagged as
        // an estimate for the operator to check. Not a press long before that fix (a test
        // press left running): that one is let go, as it is anywhere else (START_INFER_MS).
        if (inside && t - g.wanting <= START_INFER_MS) {
          g.pressT = g.wanting;
          g.inferred = true;
        }
        g.wanting = null;
      }
      if (g.unplaced) {
        g.unplaced = false;
        if (g.pressT === null) {
          // The run was begun on a press that its first fix now places outside the
          // garage zone: the car had left unseen. Take the run back; the fallback below
          // may still grant that press.
          g.prov = null;
          this.dropRun();
        }
      }

      if (inside) {
        g.zoneSeen = true;
        if (g.visitT === null) g.visitT = t;
        // Provisional: the latest Start press made here, or else the moment the car got here.
        const prov = g.pressT ?? g.visitT;
        if (prov !== g.prov) {
          g.prov = prov;
          this.startRun(prov, g.inferred ? "estimated" : "provisional", true);
        }
      } else {
        if (g.prov !== null) {
          // The car has left the garage zone: the start latches for good (still flagged
          // when it was a press placed by inference).
          g.latched = true;
          this.startKind = g.inferred ? "estimated" : "latched";
        } else if (accepted && g.runFirstPending && !g.zoneSeen && g.runEv !== null && this.nearRouteStart(lat, lon)) {
          // Fallback (dead GPS in the garage, or a late press): the run's first usable fix
          // is already on a route, close to the garage. Start at the press. It is an
          // estimate: a press made on the way TO the garage looks the same, so it does
          // not latch until the car is past the fallback's reach (settleStart), and the
          // phone's next Start, Stop or Reset replaces or ends it until then.
          g.estimated = true;
          g.prov = g.runEv;
          this.startRun(g.runEv, "estimated");
        }
        g.visitT = null;
      }
      if (accepted) g.runFirstPending = false;
    }
    g.lastFixT = t;
    g.lastInside = inside;
    g.lastFixK = k;
  }

  /** Distance to plan.start (the garage) in km. */
  private garageKm(lat: number, lon: number): number {
    return haversineMiles(lat, lon, this.host.plan.start.lat, this.host.plan.start.lon) * KM_PER_MI;
  }

  /** A stand-in's fix in the garage zone has just been through gateFix: the start now stands on its word. */
  private standInPlaced(): void {
    const g = this.gate;
    if (g.prov !== null && !g.estimated) g.standIn = true;
  }

  /**
   * The deciding phone's own gate fix, `inside` the garage zone (a coarse one too) or a
   * usable one outside it, while its start stands on another phone's word (Gate.standIn).
   * Inside, it bears that phone out. Outside, it says this phone was not where that one saw
   * the car: had the two been in one car, the other's fixes would as a rule have seen it
   * leave the zone and latched the start first (settleStart). However long after the press
   * it comes and however near (a reach test cannot tell a test site two miles away from the
   * car's first two miles), the run is taken back, and the fallback (gateFix, next) may grant
   * the press as an estimate, as it would have with no other phone. (Were the two together
   * after all, that is the same start, flagged as an estimate.) A coarse fix outside the zone
   * is not asked: through an urban canyon both phones' first street fixes can be coarse, the
   * other's cannot latch the start (settleStart takes usable fixes only), and the page would
   * go dark mid-drive, "Armed" on both panels, until this phone's first usable fix granted
   * the same press back. That fix alone takes the run back, and the fallback grants the press
   * again in the same step.
   */
  private ownFixAfterStandIn(inside: boolean): void {
    const g = this.gate;
    if (!g.standIn) return;
    g.standIn = false;
    if (inside || g.prov === null) return;
    g.prov = null;
    this.dropRun();
    g.zoneSeen = false;
    g.visitT = null;
    g.pressT = null;
    g.inferred = false;
    g.runFirstPending = true;
  }

  /** Within FALLBACK_OFF_MI of any plan route, and within FALLBACK_ROAD_MI of the garage along it. */
  private nearRouteStart(lat: number, lon: number): boolean {
    const pr = this.host.routes.map((r) => project(r.ix, lat, lon, null));
    const s = this.host.plan.start;
    const range = this.fallbackRange(
      pr.map((x) => x.offMi),
      pr.map((x) => x.mile),
      haversineMiles(lat, lon, s.lat, s.lon)
    );
    return range === "in";
  }

  /**
   * Where a fix lies in relation to the fallback start, from how far off each route it is
   * (`off`), the road mile it falls at on each (`mile`) and its distance from the garage:
   *   "in"    within FALLBACK_OFF_MI of a plan route and no more than FALLBACK_ROAD_MI
   *           road miles from the garage along it: a press here may start the run;
   *   "past"  on a plan route further along than that, or too far from the garage for
   *           any such point: the car is on its way;
   *   "off"   neither: still near the garage, on no plan route.
   */
  private fallbackRange(off: readonly number[], mile: readonly number[], garageMi: number): "in" | "past" | "off" {
    let onRoute = false;
    for (let r = 0; r < off.length; r++) {
      if (off[r] > FALLBACK_OFF_MI) continue;
      if (mile[r] <= FALLBACK_ROAD_MI) return "in";
      onRoute = true;
    }
    // A point "in" is within FALLBACK_OFF_MI of a place no more than FALLBACK_ROAD_MI by
    // road, so no further than their sum from the garage in a straight line.
    return onRoute || garageMi > FALLBACK_ROAD_MI + FALLBACK_OFF_MI ? "past" : "off";
  }

  /**
   * A fix the run has just used, from whichever phone is supplying the position, while the
   * start is still open. It can settle the start, never move it:
   *   - a start made in the garage zone latches once the car is outside the zone. The
   *     deciding phone's own fixes do that in gateFix; this is for the phone standing in
   *     for it, so that a primary whose GPS has died cannot leave the start open (and
   *     its next press free to wipe the run) for the rest of the drive;
   *   - an estimated start latches once the car is past the fallback's reach.
   * A run begun on a press no fix has placed yet is left to the deciding phone. And the
   * fix has to be somewhere the car can have driven to since the start: a second phone
   * that is not in the car (one waiting at the hotel, say) settles nothing.
   */
  private settleStart(run: Run, t: number, lat: number, lon: number): void {
    const g = this.gate;
    if (g.unplaced) return;
    const s = this.host.plan.start;
    const mi = haversineMiles(lat, lon, s.lat, s.lon);
    // At the start the car was in the garage zone, or (an estimate) within the fallback's reach.
    const origin = g.estimated ? FALLBACK_ROAD_MI + FALLBACK_OFF_MI : GARAGE_ZONE_KM / KM_PER_MI;
    if (mi > origin + ((t - run.start) / HOUR_MS) * MAX_PLAUSIBLE_MPH + PLAUSIBLE_FREE_MI) return;
    if (g.estimated) {
      // (The run has just projected this fix onto every route.)
      if (this.fallbackRange(run.off, run.mile, mi) === "past") g.latched = true;
    } else if (mi * KM_PER_MI > GARAGE_ZONE_KM) {
      g.latched = true;
      this.startKind = g.inferred ? "estimated" : "latched";
    }
  }

  // ── the finish ──

  /** Distance to plan.finish in km; anything clearly far away is just "far". */
  private finishKm(lat: number, lon: number): number {
    const fin = this.host.plan.finish;
    if (Math.abs(lat - fin.lat) > 0.5 || Math.abs(lon - fin.lon) > 0.5) return Infinity;
    return haversineMiles(lat, lon, fin.lat, fin.lon) * KM_PER_MI;
  }

  /**
   * Finish rules 1 and 4 for one fix (coarse fixes included). `accKm` is the fix's own
   * uncertainty: it must be outside the 5 km circle by more than that to count as gone.
   */
  private finishZone(run: Run, t: number, km: number, accKm: number): void {
    run.lastFinKm = km;
    run.lastFinT = t;
    if (t <= this.p.nafb || this.finishOverride(run) !== null) return;
    // No automatic rule looks at the hotel until the car has driven the route: before
    // that a fix near the hotel is some other phone, not the car arriving.
    if (!this.nearlyThere(run)) return;
    if (km <= FINISH_ZONE_KM) run.nearSeen = true;
    if (km < run.minKm) {
      run.minKm = km;
      run.minT = t;
    }
    if (km <= FINISH_NEAR_KM) this.finish(run, t, "near");
    else if (run.nearSeen && km - accKm > FINISH_LEFT_KM) this.finish(run, run.minT, "left");
  }

  /** FINISH_FRACTION of the active route's miles are done: the automatic finish rules may apply. */
  private nearlyThere(run: Run): boolean {
    return run.M >= FINISH_FRACTION * run.route.miles;
  }

  private finish(run: Run, at: number, by: FinishBy): void {
    const tf = Math.max(at, run.start);
    run.fin = tf;
    run.finBy = by;
    // Nothing after the finish stays on the path.
    let n = run.pT.length;
    while (n > 0 && run.pT[n - 1] > tf) n--;
    if (n < run.pT.length) {
      run.pX.length = n;
      run.pY.length = n;
      run.pF.length = n;
      run.pT.length = n;
      this.bumpEpoch();
    }
    // The path ends at the hotel.
    const fin = this.host.plan.finish;
    let inferred: 0 | 1 = 0;
    if (n > 0 && haversineMiles(run.pY[n - 1], run.pX[n - 1], fin.lat, fin.lon) > PATH_GAP_MI) {
      const r = run.route;
      const pr = project(r.ix, run.pY[n - 1], run.pX[n - 1], null);
      if (pr.offMi <= PATH_FILL_OFF_MI) {
        for (const [x, y] of sliceByMiles(r.ix, pr.mile, r.miles)) run.pushPoint(x, y, 1, tf);
      } else {
        inferred = 1;
      }
    }
    run.pushPoint(fin.lon, fin.lat, inferred, tf);
    if (this.isPublic) this.done = true;
  }

  // ── one accepted fix, after the start ──

  private runFix(run: Run, d: Device, i: number): void {
    const routes = this.host.routes;
    const t = d.t[i];
    const lat = d.lat[i];
    const lon = d.lon[i];
    let v = d.spd[i];
    if (!(v >= 0)) {
      // The phone had no speed for this fix: take it from the fix before.
      v = run.hasFix && t > run.lt ? (haversineMiles(run.llat, run.llon, lat, lon) * M_PER_MI * 1000) / (t - run.lt) : 0;
    }

    // 1. Where the fix falls on each route.
    for (let r = 0; r < routes.length; r++) {
      const hint = run.seg[r] >= 0 && run.off[r] <= HINT_TRUST_MI ? run.seg[r] : null;
      const pr = project(routes[r].ix, lat, lon, hint);
      run.seg[r] = pr.seg;
      run.off[r] = pr.offMi;
      run.mile[r] = pr.mile;
      // The route being driven keeps its progress even when the car is off it; another
      // route only counts miles the car was actually on.
      if ((r === run.active || pr.offMi <= OFF_ROUTE_MI) && pr.mile > run.far[r]) {
        // And progress grows no faster than a car can drive: by what the plausibility
        // rule would allow a fix since it last grew. A fix that lands near the hotel (a
        // phone waiting there, taken for the car while the car's own is quiet) projects
        // onto the last mile of every route; uncapped, that one fix would be "all the
        // miles done" and the finish rules' 95% would mean nothing.
        const reach = ((t - run.farT[r]) / HOUR_MS) * MAX_PLAUSIBLE_MPH + PLAUSIBLE_FREE_MI;
        run.far[r] = Math.min(pr.mile, run.far[r] + reach);
        run.farT[r] = t;
      } else if (run.farT[r] === -Infinity) {
        run.farT[r] = t;
      }
    }

    // 2. Still or moving (decided before progress moves on, so a stop is placed where it happened).
    let moved = false;
    const nafb = this.p.nafb;
    if (!run.hasFix) {
      // A run begun at the garage whose first usable fix finds the car still parked there
      // (slow, in the garage zone) has been standing since its start, as the page has said
      // while it had no fix of its own: the standing carries on from the start, so the
      // "stopped" clock does not start over when the parked phone finally gets a fix.
      const s = this.host.plan.start;
      const parked = run.garage && v < SLOW_MPS && haversineMiles(lat, lon, s.lat, s.lon) * KM_PER_MI <= GARAGE_ZONE_KM;
      run.aT = parked ? run.start : t;
      run.aLat = run.a0Lat = lat;
      run.aLon = run.a0Lon = lon;
      run.stillSince = t > nafb ? t : null;
    } else if (this.stillStanding(run, t, lat, lon)) {
      if (run.stillSince === null && t > nafb) run.stillSince = t;
    } else {
      const held = run.lt - run.aT;
      const gap = t - run.lt;
      // A stop the phone slept through. The last fix showed the car at rest (REST_MPS) and
      // the next is clear of the place: whatever of the gap the plan's moving time for the
      // miles covered does not account for, the car stood. Four minutes or more of it is a
      // stop as real as one the phone watched: it uses up the nearest unused planned stop
      // within reach, and none of it (nor the standing before it) is moving time. A gap that
      // began at speed is a dead zone, and one that began in a crawl (merely slow) is the
      // crawl going on: all of it is driving, as before.
      let slept = 0;
      if (run.lv < REST_MPS) {
        const rt = run.route.route;
        const reached = Math.max(run.M, run.far[run.active]);
        slept = gap - (movingSecondsAt(rt, reached) - movingSecondsAt(rt, run.M)) * 1000;
      }
      if (slept >= STOP_USE_MIN_MS) {
        run.useStopNear(run.M);
        run.movMs += gap - slept;
        // (The standing, then the part of the gap the car stood: right after the last fix.)
        run.stopT0.push(run.aT);
        run.stopT1.push(run.lt + slept);
      } else {
        if (held >= STILL_MIN_MS) {
          // A stationary interval has ended. Long enough, it uses up a planned stop.
          if (held >= STOP_USE_MIN_MS) run.useStopNear(run.M);
          run.stopT0.push(run.aT);
          run.stopT1.push(run.lt);
        } else {
          run.movMs += held;
        }
        run.movMs += gap;
      }
      run.aT = t;
      run.aLat = run.a0Lat = lat;
      run.aLon = run.a0Lon = lon;
      run.stillSince = t > nafb ? t : null;
      moved = true;
    }

    // 3. Which route is being driven.
    this.chooseRoute(run, t);

    // 4. Miles done.
    if (run.far[run.active] > run.M) run.M = run.far[run.active];
    run.noteMiles(t);
    run.dropPassedStops();
    if (!run.hasFix && !run.garage) run.firstSeen = { t, mile: run.mile.slice() };

    // 5. Pace.
    if (!run.hasFix) {
      run.binM = run.M;
      run.binMov = 0;
    } else if (moved) {
      run.advanceBins();
    }

    // 6. This is now the last fix.
    run.hasFix = true;
    run.lt = t;
    run.llat = lat;
    run.llon = lon;
    run.lv = v;
    run.lhdg = d.hdg[i];
    run.ldev = d.id;
    run.wT.push(t);
    run.wV.push(v);
    while (run.wT[0] < t - SPEED_WINDOW_MS) {
      run.wT.shift();
      run.wV.shift();
    }
    this.noteHeldSpeed(run, t, d.spd[i]);

    // 7. Path travelled.
    if (t - run.dT >= PATH_STEP_MS) this.addDisplayPoint(run, t, lat, lon);

    // 8. Finish rules 1 and 4.
    const km = this.finishKm(lat, lon);
    run.lastAccFinKm = km;
    this.finishZone(run, t, km, 0);
  }

  /**
   * A speed held for a minute, for the drivers' top-speed ranking (Feed.result): the median of
   * the phone's own speeds (never one worked out from positions) over TOP_WINDOW_MS, where
   * they cover it.
   */
  private noteHeldSpeed(run: Run, t: number, phoneMps: number): void {
    if (!(phoneMps >= 0)) return;
    run.qT.push(t);
    run.qV.push(phoneMps);
    while (run.qT[0] < t - TOP_WINDOW_MS) {
      run.qT.shift();
      run.qV.shift();
    }
    const n = run.qT.length;
    if (n < TOP_MIN_READINGS || t - run.qT[0] < TOP_SPAN_MIN_MS) return;
    for (let k = 1; k < n; k++) if (run.qT[k] - run.qT[k - 1] > TOP_GAP_MAX_MS) return;
    run.topT.push(t);
    run.topV.push(median(run.qV) * MPS_TO_MPH);
  }

  /**
   * Does this fix belong to the still cluster the last fix was in? Yes when it is within
   * STILL_RADIUS_M of the place the cluster is measured from.
   *
   * That place starts as the cluster's first fix, which can be most of the radius short
   * of where the car finally stands (it rolled in). So when the previous fix turns out to
   * be where the car stood, the cluster is measured from there instead:
   *   - the rule as written: two consecutive fixes STILL_MIN_MS or more apart and less
   *     than STILL_RADIUS_M apart (no fixes at all during the stop); or
   *   - GPS jitter while parked: the previous fix was slow, and this one comes at least
   *     STILL_REANCHOR_GAP_MS later (a moving car reports every few seconds) from close
   *     by. Only while the previous fix is still within the radius of where the cluster
   *     began, so a queue inching forward cannot carry the place along for ever.
   */
  private stillStanding(run: Run, t: number, lat: number, lon: number): boolean {
    const gap = t - run.lt;
    if (gap >= STILL_REANCHOR_GAP_MS && haversineMiles(run.llat, run.llon, lat, lon) * M_PER_MI < STILL_RADIUS_M) {
      const stood =
        gap >= STILL_MIN_MS ||
        (run.lv < SLOW_MPS && haversineMiles(run.a0Lat, run.a0Lon, run.llat, run.llon) * M_PER_MI < STILL_RADIUS_M);
      if (stood) {
        run.aLat = run.llat;
        run.aLon = run.llon;
        return true;
      }
    }
    return haversineMiles(run.aLat, run.aLon, lat, lon) * M_PER_MI < STILL_RADIUS_M;
  }

  private chooseRoute(run: Run, t: number): void {
    const n = this.host.routes.length;
    const a = run.active;
    let anyFits = false;
    // Once seen on its route past FINISH_FRACTION of the miles, the run keeps it to the end.
    // Wherever a car can truly change routes lies before that. After it comes the run-in to LA,
    // where the lines draw together again with Southern's miles 170 to 220 ahead of the others',
    // and ordinary roads lead from one to another: I-15 or SR-57 to SR-91 is up to 18 miles
    // off Central's line and exactly on Southern's. Taken for a Southern run there, a car 2,755
    // miles into Central read 2,978, and its finish 3,030 miles, for good. (Refusing only a big
    // jump in the miles would not do: a true change mid-country, where the lines are hundreds
    // of miles apart, moves them by as much.) Seen ON it: a car that truly changed routes and is
    // first heard from again near Los Angeles has those miles only by projection, and may switch.
    if (run.off[a] <= OFF_ROUTE_MI) run.settled = this.nearlyThere(run);
    const settled = run.settled;
    if (run.off[a] > OFF_ROUTE_MI) {
      // Off its own line and on another's is not yet "driving the other route": the clock
      // towards a switch runs only while the active route is SWITCH_OFF_MI away.
      const leaving = run.off[a] > SWITCH_OFF_MI && !settled;
      let pick = -1;
      for (let r = 0; r < n; r++) {
        if (r === a) continue;
        if (run.off[r] <= ON_ROUTE_MI) {
          // (A route it can no longer switch to does not keep a car from being "off route".)
          if (!settled) anyFits = true;
          if (!leaving) {
            run.switchSince[r] = null;
            continue;
          }
          const since = run.switchSince[r] ?? (run.switchSince[r] = t);
          if (t - since >= SWITCH_HOLD_MS && (pick < 0 || run.off[r] < run.off[pick])) pick = r;
        } else {
          run.switchSince[r] = null;
        }
      }
      if (pick >= 0) run.switchTo(pick);
    } else {
      run.switchSince.fill(null);
    }

    // "Off route": further than OFF_FLAG_MI from the route now being driven (after a switch,
    // the new one, which fits), with no other route fitting, at every fix for
    // OFF_FLAG_HOLD_MS. (OFF_FLAG_MI is beyond OFF_ROUTE_MI, so whether another route fits
    // has been worked out above whenever it matters.)
    if (run.off[run.active] > OFF_FLAG_MI && !anyFits) {
      if (run.offSince === null) run.offSince = t;
      run.offRoute = t - run.offSince >= OFF_FLAG_HOLD_MS;
    } else {
      run.offSince = null;
      run.offRoute = false;
    }

    // Routes not being driven fade once the car is clearly not on them.
    for (let r = 0; r < n; r++) {
      if (r === run.active) continue;
      const off = run.off[r];
      if (!run.dim[r]) {
        if (off > DIM_OFF_MI) {
          const since = run.farSince[r] ?? (run.farSince[r] = t);
          if (t - since >= DIM_AFTER_MS) {
            run.dim[r] = true;
            run.nearSince[r] = null;
          }
        } else {
          run.farSince[r] = null;
        }
      } else if (off <= UNDIM_ON_MI) {
        const since = run.nearSince[r] ?? (run.nearSince[r] = t);
        if (t - since >= UNDIM_AFTER_MS) {
          run.dim[r] = false;
          run.farSince[r] = null;
        }
      } else {
        run.nearSince[r] = null;
      }
    }
  }

  private addDisplayPoint(run: Run, t: number, lat: number, lon: number): void {
    const a = run.active;
    let inferred: 0 | 1 = 0;
    if (run.pX.length > 0 && t - run.dT > PATH_GAP_MS && haversineMiles(run.dLat, run.dLon, lat, lon) > PATH_GAP_MI) {
      if (run.dOff[a] <= PATH_FILL_OFF_MI && run.off[a] <= PATH_FILL_OFF_MI) {
        // Nothing was heard for a while and both ends are on the route: draw the road
        // the car must have taken, marked as inferred.
        for (const [x, y] of sliceByMiles(this.host.routes[a].ix, run.dMile[a], run.mile[a])) run.pushPoint(x, y, 1, t);
      } else {
        inferred = 1;
      }
    }
    run.pushPoint(lon, lat, inferred, t);
    run.dT = t;
    run.dLat = lat;
    run.dLon = lon;
    for (let r = 0; r < run.off.length; r++) {
      run.dOff[r] = run.off[r];
      run.dMile[r] = run.mile[r];
    }
  }

  // ── the plan clock ──

  /** State and projected finish of an unfinished run as of a moment. Changes nothing. */
  estimate(run: Run, asOf: number): Estimate {
    const r = run.route;
    let state: Estimate["state"];
    let ref: number;
    let creditMs = 0;
    if (!run.hasFix && run.garage) {
      // Started in the garage and no usable fix yet (a parked phone sends none; indoors
      // they are coarse): the car is standing where it started, not lost.
      state = asOf - run.start >= STOPPED_AFTER_MS ? "stopped" : "live";
      ref = state === "stopped" ? asOf : run.start;
    } else if (!run.hasFix) {
      // A start but no usable fix since: treat the car as on its way since the start.
      state = asOf - run.start >= LOST_AFTER_MS ? "lost" : "live";
      ref = run.start;
    } else {
      const slow = run.lv < SLOW_MPS;
      if (slow && asOf - run.aT >= STOPPED_AFTER_MS) state = "stopped";
      else if (!slow && asOf - run.lt >= LOST_AFTER_MS) state = "lost";
      else state = "live";
      ref = state === "stopped" ? asOf : run.lt;
      // A stop in progress borrows from the nearest unused planned stop, up to its dwell.
      const heldMs = ref - run.aT;
      if (heldMs >= STILL_MIN_MS) {
        const s = run.stopNear(run.M);
        if (s >= 0) creditMs = Math.min(r.stops[s].dwellS * 1000, heldMs);
      }
    }
    const moveMs = (r.movingS - movingSecondsAt(r.route, run.M)) * 1000;
    const rest = run.unusedDwellMs - creditMs;
    const plan = ref + moveMs + rest;
    const sel = this.p.mode === "paced" ? ref + moveMs * run.k + rest : plan;
    return { state, ref, plan, sel };
  }
}

// ───────────────────────────── the engine ─────────────────────────────

interface Slot {
  view: View | null;
  /** Late data arrived: the view must be refolded. */
  dirty: boolean;
  /** `now` of the last fold from scratch. */
  foldedAt: number;
  /** After an internal error: do not retry before this `now`. */
  brokenUntil: number;
  /** The path of the view that was replaced, until its successor has been compared with it. */
  old: View | null;
  /** The epoch last shown for this slot (used while there is no view). */
  epoch: number;
}

interface Config {
  approved: string[];
  primary: string | null;
  sharingOff: Set<string>;
  overrides: LiveOverrides;
  /** Devices whose fixes may be used, the primary first. */
  cands: string[];
  /** The primary's Share switch is off (the in-car hide switch). */
  primaryOff: boolean;
  /** The public feed is switched off: hidden by the admin, or the primary's Share switch is off. */
  paused: boolean;
}

function normaliseConfig(raw: EngineConfig): Config {
  const approved = Array.isArray(raw?.approved) ? raw.approved.filter((s): s is string => typeof s === "string") : [];
  const primary =
    typeof raw?.primary === "string" && approved.includes(raw.primary) ? raw.primary : (approved[0] ?? null);
  const sharingOff = new Set(Array.isArray(raw?.sharingOff) ? raw.sharingOff : []);
  const o = (raw?.overrides ?? {}) as Partial<LiveOverrides>;
  const overrides: LiveOverrides = {
    hidden: o.hidden === true,
    liveFrom: finiteOrNull(o.liveFrom),
    liveUntil: finiteOrNull(o.liveUntil),
    start: finiteOrNull(o.start),
    finish: finiteOrNull(o.finish),
    noAutoFinishBefore: finiteOrNull(o.noAutoFinishBefore),
    driver: typeof o.driver === "string" && o.driver !== "" ? o.driver : null,
    // In doubt, not shown: only a switch that is plainly on shows the current speed.
    showSpeed: o.showSpeed === true,
    delayS: typeof o.delayS === "number" && Number.isFinite(o.delayS) && o.delayS > 0 ? o.delayS : 0,
    etaMode: o.etaMode === "paced" ? "paced" : "plan",
    note: typeof o.note === "string" && o.note !== "" ? o.note : null,
  };
  const cands: string[] = [];
  if (primary !== null && !sharingOff.has(primary)) cands.push(primary);
  for (const id of approved) if (id !== primary && !sharingOff.has(id) && !cands.includes(id)) cands.push(id);
  const primaryOff = primary !== null && sharingOff.has(primary);
  return { approved, primary, sharingOff, overrides, cands, primaryOff, paused: overrides.hidden || primaryOff };
}

class Engine implements Host {
  readonly routes: RouteMeta[];
  readonly planIdx: number;
  readonly devs = new Map<string, Device>();
  private cfg: Config | null = null;
  private readonly slots: Record<ViewKind, Slot>;
  private epochSeq = 1;
  private lastNow: number | null = null;
  private foldMs: number | null = null;
  private folds = 0;
  /** The last internal error and how many there have been (see diag()). */
  error: string | null = null;
  errors = 0;

  /** Record an internal error. The caller answers with its safe fallback. */
  fail(text: string): void {
    this.error = text;
    this.errors++;
  }

  constructor(readonly plan: TrackPlan) {
    this.routes = plan.routes.map((route) => ({
      id: route.id,
      route,
      ix: buildRouteIndex(route),
      miles: route.miles,
      movingS: movingSecondsAt(route, route.miles),
      stops: route.stops,
      dwellMs: route.stops.reduce((sum, s) => sum + s.dwellS * 1000, 0),
    }));
    this.planIdx = Math.max(
      0,
      this.routes.findIndex((r) => r.id === plan.planRoute)
    );
    const slot = (): Slot => ({ view: null, dirty: false, foldedAt: -Infinity, brokenUntil: -Infinity, old: null, epoch: 1 });
    this.slots = { public: slot(), live: slot(), preview: slot(), latest: slot() };
  }

  nextEpoch(): number {
    return ++this.epochSeq;
  }

  // ── data in ──

  onBatch(b: StoredBatch): void {
    if (!b || typeof b.dev !== "string") return;
    let d = this.devs.get(b.dev);
    if (!d) {
      d = new Device(b.dev);
      this.devs.set(b.dev, d);
    }
    const rx = Number.isFinite(b.rx) ? b.rx : null;
    if (rx !== null) {
      d.heard(rx);
      // "Latest" means the message the server received last, in whatever order they are handed over.
      if (b.st && rx >= d.healthRx) {
        d.health = b.st;
        d.healthRx = rx;
      }
      if (rx >= d.runRx) {
        d.run = b.run ? { id: b.run.id, active: b.run.active } : null;
        d.runRx = rx;
      }
    }
    // Who is driving: every message names the driver and when their leg began. Kept by
    // that time, not by when the message came (a message with no driver changes nothing),
    // together with when the phone said it: the message's own send time, on the phone's
    // clock like the presses and fixes a run's start is taken from.
    const saidAt = Number.isFinite(b.sentAt) ? b.sentAt : rx;
    if (b.driver) d.addDriver(b.driver.since, b.driver.name, saidAt);
    // A batch with no points is a heartbeat: it was heard, and that is all.
    if (Array.isArray(b.ev)) {
      for (const raw of b.ev) {
        if (raw && raw.type === "driver") {
          // The same change as the phone reported it when it happened. An event is a record
          // of then, resent until acknowledged (a phone that was not approved yet sends its
          // whole queue the first time it is), so it says nothing about who the phone holds
          // now: it gives the entry no "said" time. Only a message's own driver does.
          if (Number.isFinite(raw.t)) d.addDriver(raw.t, raw.name, null);
          continue;
        }
        const e = d.addEvent(raw);
        if (!e) continue;
        for (const kind of VIEW_KINDS) {
          const s = this.slots[kind];
          if (s.view && !s.dirty && s.view.noteEvent(d, e)) s.dirty = true;
        }
      }
    }
    if (Array.isArray(b.pts)) {
      for (const p of b.pts) {
        const i = d.addFix(p);
        if (i < 0) continue;
        for (const kind of VIEW_KINDS) {
          const s = this.slots[kind];
          if (s.view && !s.dirty && s.view.noteFix(d, i)) s.dirty = true;
        }
      }
    }
  }

  onConfig(raw: EngineConfig): void {
    // Views carry the settings they were folded with (FoldParams.key); one whose settings
    // no longer match is rebuilt the next time it is needed.
    this.cfg = normaliseConfig(raw);
  }

  reset(): void {
    this.devs.clear();
    for (const kind of VIEW_KINDS) {
      const s = this.slots[kind];
      s.view = null;
      s.old = null;
      s.dirty = false;
      s.foldedAt = -Infinity;
      s.brokenUntil = -Infinity;
      // (The undelayed twin's path is never served: no epoch.)
      if (kind !== "live") s.epoch = this.nextEpoch();
    }
    this.foldMs = null;
  }

  // ── views ──

  private params(cfg: Config, kind: ViewKind): FoldParams {
    const o = cfg.overrides;
    const isPublic = kind === "public" || kind === "live";
    const liveFrom = isPublic ? (o.liveFrom ?? this.plan.depart - WINDOW_BEFORE_MS) : -Infinity;
    const liveUntil = isPublic ? (o.liveUntil ?? this.plan.depart + WINDOW_AFTER_MS) : Infinity;
    const ovStart = isPublic ? o.start : null;
    const nafb = o.noAutoFinishBefore ?? -Infinity;
    const key = [cfg.cands.join(","), liveFrom, liveUntil, ovStart, o.finish, nafb, o.etaMode].join("|");
    return { key, cands: cfg.cands, liveFrom, liveUntil, ovStart, ovFinish: o.finish, nafb, mode: o.etaMode };
  }

  /** The newest fix any usable device holds, or null. */
  private newestFixT(cfg: Config): number | null {
    let newest: number | null = null;
    for (const id of cfg.cands) {
      const d = this.devs.get(id);
      if (d && d.t.length > 0 && (newest === null || d.t[d.t.length - 1] > newest)) newest = d.t[d.t.length - 1];
    }
    return newest;
  }

  /**
   * The view of one kind, brought up to `asOf`: advanced when nothing stands in the way,
   * refolded from scratch when its settings changed, time ran backwards, or late data
   * arrived (that last one at most once per REFOLD_MIN_MS; in between the previous fold
   * is returned as it stands).
   */
  private viewFor(cfg: Config, kind: ViewKind, now: number, asOf: number): View | null {
    const slot = this.slots[kind];
    if (now < slot.brokenUntil) return null;
    const p = this.params(cfg, kind);
    const v = slot.view;
    const stale = !v || v.p.key !== p.key || asOf < v.asOf;
    if (!stale && slot.dirty && Math.abs(now - slot.foldedAt) < REFOLD_MIN_MS) return v;
    try {
      if (v && !stale && !slot.dirty) {
        v.advance(asOf);
        slot.epoch = v.epoch;
        return v;
      }
      const t0 = performance.now();
      const fresh = new View(this, kind, p);
      fresh.building = true;
      fresh.advance(asOf);
      fresh.building = false;
      const ms = performance.now() - t0;
      // The page keeps its copy of the path when the old one is a prefix of the new one;
      // otherwise the epoch changes and it fetches the path again from 0. (Not for the
      // undelayed twin, whose path nobody fetches.)
      const before = v ?? slot.old;
      fresh.epoch = kind === "live" ? 0 : before ? (pathIsPrefix(before, fresh) ? before.epoch : this.nextEpoch()) : slot.epoch;
      slot.view = fresh;
      slot.old = null;
      slot.dirty = false;
      slot.foldedAt = now;
      slot.epoch = fresh.epoch;
      if (kind === "public" || kind === "live") {
        this.folds++;
        this.foldMs = Math.round(ms * 10) / 10;
      }
      return fresh;
    } catch (e) {
      // A half-advanced view cannot be trusted: drop it and try again from scratch later.
      this.fail(`${kind} view: ${errorText(e)}`);
      slot.old = slot.old ?? v;
      slot.view = null;
      slot.dirty = false;
      slot.brokenUntil = now + ERROR_RETRY_MS;
      return null;
    }
  }

  /**
   * The public fold, kept current even while the admin has the page hidden (the operator's
   * status still wants the real start and finish). With the primary's Share switch off
   * there is no public fold to speak of: the primary's fixes are not usable at all.
   */
  private publicFold(cfg: Config, now: number): View | null {
    if (cfg.primaryOff) return null;
    return this.viewFor(cfg, "public", now, now - cfg.overrides.delayS * 1000);
  }

  /**
   * The public run as of `now` itself: every public gate, but not the publication delay.
   * pubState (the phone's panel) and diag (the operator) read this one, so that neither
   * waits out the delay to see a Start press: a team may press Start again when the panel
   * does not read "Live on site" within 30 seconds, and a second press moves a provisional
   * start. Without a delay it is the public fold itself; with one it is a view of its own,
   * which the uploads keep moving (pubState is asked with every one), while the
   * page's delayed view moves when the page asks. Each is advanced fix by fix as today; late
   * data refolds each of them once (at most once per REFOLD_MIN_MS), so with a delay set a
   * late batch costs two full folds instead of one, and nothing more is folded per upload.
   */
  private liveFold(cfg: Config, now: number): View | null {
    if (cfg.overrides.delayS <= 0) return this.publicFold(cfg, now);
    if (cfg.primaryOff) return null;
    return this.viewFor(cfg, "live", now, now);
  }

  /** The slot liveFold folds into. */
  private liveSlot(cfg: Config): Slot {
    return cfg.overrides.delayS > 0 ? this.slots.live : this.slots.public;
  }

  /** What the public may see: nothing while paused. */
  private publicView(cfg: Config, now: number): View | null {
    return cfg.paused ? null : this.publicFold(cfg, now);
  }

  // ── answers ──

  pubState(dev: string, now: number): PubState {
    const cfg = this.cfg;
    if (!cfg) return "off";
    if (!cfg.approved.includes(dev)) return "unapproved";
    const hidden = cfg.overrides.hidden || cfg.sharingOff.has(dev);
    if (!Number.isFinite(now)) return hidden ? "hidden" : "armed";
    this.lastNow = now;
    // Called with every upload, so this is also what keeps the public run moving: as of
    // now, not of the delayed moment the page shows (liveFold).
    const view = this.liveFold(cfg, now);
    if (hidden) return "hidden";
    const run = cfg.paused ? null : (view?.run ?? null);
    if (!run) return "armed";
    return run.fin !== null ? "finished" : "live";
  }

  /** The state a feed falls back to when nothing can be computed. */
  blankState(now: number, preview: boolean): FeedState {
    const cfg = this.cfg;
    if (!cfg) return "off";
    if (cfg.paused && !preview) return "paused";
    return now < this.plan.depart ? "pre" : "overdue";
  }

  blank(now: number, preview: boolean): Feed {
    const o = this.cfg?.overrides;
    const kind: ViewKind = preview ? "preview" : "public";
    return blankFeed(this.plan, now, this.blankState(now, preview), {
      note: o?.note ?? null,
      showSpeed: o?.showSpeed ?? false,
      pathEpoch: this.slots[kind].epoch,
    });
  }

  /** Pick the view a request is about and the clock it runs on. */
  private resolve(
    now: number,
    opts: { preview: boolean; asOfLatest?: boolean }
  ): { cfg: Config; kind: ViewKind; view: View | null; clock: number; asOf: number } | null {
    const cfg = this.cfg;
    // A clock that is not a number never reaches a view (it would poison its sweep).
    if (!cfg || !Number.isFinite(now)) return null;
    this.lastNow = now;
    if (!opts?.preview) {
      const asOf = now - cfg.overrides.delayS * 1000;
      return { cfg, kind: "public", view: this.publicView(cfg, now), clock: now, asOf };
    }
    if (opts.asOfLatest) {
      // Follow the data's own clock: the newest fix is "now" (a replay of a simulated run).
      const newest = this.newestFixT(cfg);
      if (newest !== null) return { cfg, kind: "latest", view: this.viewFor(cfg, "latest", now, newest), clock: newest, asOf: newest };
    }
    return { cfg, kind: "preview", view: this.viewFor(cfg, "preview", now, now), clock: now, asOf: now };
  }

  feed(now: number, opts: { preview: boolean; asOfLatest?: boolean }): EngineFeed {
    const r = this.resolve(now, opts);
    if (!r || !r.view) return this.blank(r ? r.clock : now, opts?.preview === true);
    return this.render(r.cfg, r.kind, r.view, now, r.clock, Math.max(r.asOf, r.view.asOf));
  }

  path(from: number, now: number, opts: { preview: boolean; asOfLatest?: boolean }): PathChunk {
    const r = this.resolve(now, opts);
    const kind: ViewKind = r ? r.kind : opts?.preview ? "preview" : "public";
    const run = r?.view?.run ?? null;
    if (!r || !r.view || !run) return { epoch: r?.view ? r.view.epoch : this.slots[kind].epoch, from: 0, pts: [] };
    const n = run.pX.length;
    const first = Number.isFinite(from) && from > 0 ? Math.min(Math.floor(from), n) : 0;
    const last = Math.min(n, first + PATH_CHUNK_MAX);
    const pts: PathPoint[] = [];
    for (let i = first; i < last; i++) pts.push([run.pX[i], run.pY[i], run.pF[i]]);
    return { epoch: r.view.epoch, from: first, pts };
  }

  diag(now?: number, opts?: { run?: boolean }): LiveEngineDiag {
    const cfg = this.cfg;
    if (cfg && typeof now === "number" && Number.isFinite(now)) {
      this.lastNow = now;
      this.liveFold(cfg, now);
    }
    // The operator sees the real start and finish even while the page is hidden, and as of
    // now, not of the moment a delayed page shows (liveFold). "Silent for" only counts while
    // the page shows a run in progress.
    const view = cfg ? this.liveSlot(cfg).view : null;
    const run = view?.run ?? null;
    let liveSilentS: number | null = null;
    if (cfg && !cfg.paused && run && run.fin === null && this.lastNow !== null) {
      const heard = this.heardBy(cfg, Infinity);
      if (heard !== null) liveSilentS = Math.max(0, Math.round((this.lastNow - heard) / 1000));
    }
    const out: LiveEngineDiag = {
      start: run ? run.start : null,
      finish: run ? run.fin : null,
      foldMs: this.foldMs,
      liveSilentS,
      startKind: run && view ? view.startKind : null,
      startEstimated: run !== null && view !== null && view.startKind === "estimated",
      finishBy: run ? run.finBy : null,
      folds: this.folds,
      error: this.error,
      errors: this.errors,
    };
    // The run as a preview shows it, as of the last time the engine was told. Outside the
    // public window (a rehearsal) the public view has no run, and this is the one there is.
    // Asked with { run: false } the preview view is neither folded nor read.
    if (opts?.run !== false) {
      let rehearsal: LiveEngineDiag["run"] = null;
      if (cfg && this.lastNow !== null) {
        const shown = this.viewFor(cfg, "preview", this.lastNow, this.lastNow);
        if (shown && shown.run) rehearsal = { start: shown.run.start, finish: shown.run.fin, startKind: shown.startKind };
      }
      out.run = rehearsal;
    }
    return out;
  }

  /** The last time any usable device was heard at or before `at`. */
  private heardBy(cfg: Config, at: number): number | null {
    let heard: number | null = null;
    for (const id of cfg.cands) {
      const h = this.devs.get(id)?.heardBy(at) ?? null;
      if (h !== null && (heard === null || h > heard)) heard = h;
    }
    return heard;
  }

  // ── the feed ──

  /**
   * @param now    the real clock (only "how long ago was the car heard" uses it directly)
   * @param clock  the clock the viewer sees: `now`, or the newest fix for asOfLatest
   * @param asOf   the moment state is decided for: clock - delay
   */
  private render(cfg: Config, kind: ViewKind, view: View, now: number, clock: number, asOf: number): EngineFeed {
    const plan = this.plan;
    const o = cfg.overrides;
    const run = view.run;

    // Last heard, on the viewer's clock. A delayed feed shows what was heard by then. The
    // public feed says nothing about the phones while it has no run to show (before the
    // start: a rehearsal, testing, the phones being switched on), and nothing heard after
    // the finish or after the public window has closed.
    let heard: number | null;
    if (kind === "latest") {
      const h = this.heardBy(cfg, Infinity);
      heard = h === null ? null : clock - Math.max(0, now - h);
    } else if (kind === "public") {
      heard = run ? this.heardBy(cfg, Math.min(asOf, view.p.liveUntil, run.fin ?? Infinity)) : null;
    } else {
      heard = this.heardBy(cfg, Infinity);
    }

    if (!run) {
      const feed: EngineFeed = blankFeed(plan, clock, clock < plan.depart ? "pre" : "overdue", {
        note: o.note,
        showSpeed: o.showSpeed,
        pathEpoch: view.epoch,
      });
      feed.heard = heard;
      feed.stopsDone = 0;
      feed.asOf = asOf;
      return feed;
    }

    const r = run.route;
    const onPlanRoute = run.active === this.planIdx;
    const dim: RouteId[] = [];
    for (let i = 0; i < this.routes.length; i++) if (i !== run.active && run.dim[i]) dim.push(this.routes[i].id);

    let state: FeedState;
    let stateSince: number | null = null;
    let pos: Feed["pos"];
    let miles: number;
    let time: NonNullable<Feed["time"]>;
    let avg: number | null = null;
    let speedNow: number | null = null;
    let offRoute = run.offRoute;
    const planEnd = run.start + plan.totalS * 1000;

    if (run.fin !== null) {
      // Finished: frozen on the hotel, and nothing later is ever shown.
      state = "finished";
      const elapsedMs = run.fin - run.start;
      miles = r.miles;
      offRoute = false;
      pos = { lat: plan.finish.lat, lon: plan.finish.lon, hdg: null, t: run.fin };
      time = {
        elapsedS: Math.floor(elapsedMs / 1000),
        toGoS: 0,
        elapsedPct: 100,
        toGoPct: 0,
        eta: run.fin,
        aheadS: Math.round((planEnd - run.fin) / 1000),
        mode: o.etaMode,
      };
      avg = averageMph(run, miles, run.fin);
      speedNow = 0;
    } else {
      const est = view.estimate(run, asOf);
      state = est.state;
      // When that state began. A stop is timed from the first fix of the cluster the car
      // is standing in, so a parked phone's next fix does not start it over; a lost car
      // from the last fix it sent. (With no fix yet, either began at the start.)
      if (state === "stopped") stateSince = run.hasFix ? run.aT : run.start;
      else if (state === "lost") stateSince = run.hasFix ? run.lt : run.start;
      miles = run.M;
      if (run.hasFix) {
        pos = { lat: round5(run.llat), lon: round5(run.llon), hdg: Number.isFinite(run.lhdg) ? round1(run.lhdg) : null, t: run.lt };
      } else if (run.garage) {
        // No usable fix of its own yet: it is at the garage, where its start was placed.
        pos = { lat: round5(plan.start.lat), lon: round5(plan.start.lon), hdg: null, t: run.start };
      } else {
        pos = null;
      }
      const eta = publishEta(planEnd, est.sel);
      const elapsedMs = Math.max(0, clock - run.start);
      const toGoMs = Math.max(0, eta - clock);
      // Percentages of time, in whole tenths so the two always add up to exactly 100.
      const share = elapsedMs + toGoMs > 0 ? (100 * elapsedMs) / (elapsedMs + toGoMs) : 1;
      const tenths = clamp(Math.round(share * 10), 10, 990);
      time = {
        elapsedS: Math.floor(elapsedMs / 1000),
        toGoS: Math.ceil(toGoMs / 1000),
        elapsedPct: tenths / 10,
        toGoPct: (1000 - tenths) / 10,
        eta,
        aheadS: Math.round((planEnd - est.plan) / 1000),
        mode: o.etaMode,
      };
      avg = averageMph(run, miles, est.ref);
      if (state === "stopped") speedNow = 0;
      else if (state === "live" && run.wV.length > 0) speedNow = round1(median(run.wV) * MPS_TO_MPH);
    }

    // Who drove which stretch, and so who is driving: one phone's driver changes, read as
    // of the moment this view shows, or as of the finish once the run has finished; and on
    // the public feed never past the end of the public window (a preview's has no end).
    const said = this.driverSource(cfg, run, Math.min(run.fin ?? asOf, view.p.liveUntil));
    const done10 = Math.round(miles * 10);
    const stretches = driverLegs(said, run, done10, o.driver);
    const legs: FeedLeg[] = stretches.map((s, i) => ({
      name: s.name,
      fromMi: s.from / 10,
      toMi: (i + 1 < stretches.length ? stretches[i + 1].from : done10) / 10,
      since: s.since,
    }));
    // The driver is whoever has the last stretch, since it began: the route bar and the
    // name beside it cannot disagree. Nobody named and no name forced: no driver.
    const wheel = stretches[stretches.length - 1];
    const driver: Feed["driver"] = said !== null || o.driver !== null ? { name: wheel.name, since: wheel.since } : null;

    // The next planned stop and the nearest named place, on the plan route only.
    let next: Feed["next"] = null;
    if (onPlanRoute && run.fin === null) {
      for (let i = 0; i < r.stops.length; i++) {
        const s = r.stops[i];
        if (!run.used[i] && s.mi > miles) {
          next = { name: s.name, mi: s.mi, inMi: round1(s.mi - miles) };
          break;
        }
      }
    }

    const n = run.pX.length;
    const tail: PathPoint[] = [];
    for (let i = Math.max(0, n - PATH_TAIL); i < n; i++) tail.push([run.pX[i], run.pY[i], run.pF[i]]);

    const feed: EngineFeed = {
      v: 1,
      page: "",
      now: clock,
      // The moment everything below is as of: `now` less the publication delay (EngineFeed).
      asOf,
      pollSec: DEFAULT_POLL_S,
      state,
      plan: planSummary(plan),
      start: run.start,
      finish: run.fin,
      pos,
      heard,
      route: { id: r.id, totalMi: r.miles, offRoute, dim },
      mi: { done: done10 / 10, left: round1(Math.max(0, r.miles - miles)) },
      speed: { avg, now: o.showSpeed ? speedNow : null, plan: planSpeedMph(plan), show: o.showSpeed },
      time,
      driver,
      next,
      stopsDone: run.usedCount,
      near: onPlanRoute ? nearLabel(plan, miles) : null,
      path: { epoch: view.epoch, n, tail },
      note: o.note,
      legs,
      stateSince,
    };
    // The wall clock and daylight where the car is shown, at the moment it is shown for.
    // There is one exactly when there is a position.
    if (pos) feed.local = localAt(pos.lat, pos.lon, asOf);
    if (run.fin !== null) feed.result = this.resultOf(run, run.fin, legs);
    return feed;
  }

  /**
   * Feed.result for a finished run, from the legs as published (so a forced driver name is
   * in it too). Worked out once for each run and set of legs. Should it ever fail, the feed
   * goes out without it and the error is recorded like any other.
   */
  private resultOf(run: Run, fin: number, legs: readonly FeedLeg[]): FeedResult | null {
    const key = JSON.stringify(legs);
    if (run.result && run.result.key === key) return run.result.value;
    let value: FeedResult | null = null;
    try {
      value = { drivers: driverResult({ finish: fin, legs, stopT0: run.stopT0, stopT1: run.stopT1, topT: run.topT, topV: run.topV }) };
    } catch (e) {
      this.fail(`result: ${errorText(e)}`);
    }
    run.result = { key, value };
    return value;
  }

  /**
   * Whose word on who is driving counts as of `at`, and how much of it had been said by
   * then. The primary's, as soon as it has named anyone during this run: two phones in one
   * car each carry their own roster, and the public name must not follow whichever sent
   * the newest fix. Until the primary has, the phone supplying the position speaks. null
   * when neither had named a driver during the run by then (Device.driversOf: a name a
   * phone last sent before the run began is not this run's, whichever phone it is).
   *
   * (It follows that a primary which falls silent for good during the run keeps its last
   * word: names tapped on the other phone are not shown until the operator makes that
   * phone the primary, or forces the name.)
   */
  private driverSource(cfg: Config, run: Run, at: number): DriverSource | null {
    const primary = cfg.cands.length > 0 ? this.devs.get(cfg.cands[0]) : undefined;
    const said = primary ? primary.driversOf(run.start, at) : null;
    if (said) return said;
    const supplier = run.hasFix ? this.devs.get(run.ldev) : undefined;
    return supplier && supplier !== primary ? supplier.driversOf(run.start, at) : null;
  }
}

/**
 * One phone's driver changes, and which of them count for a run (see Device.driversOf):
 * `first` names the driver at the start (-1: nobody was named for it), and `next` to
 * `last` are the changes made during the run (none when `next` is past `last`).
 */
interface DriverSource {
  changes: readonly DriverChange[];
  first: number;
  next: number;
  last: number;
}

/** A stretch of the drive by one driver while Feed.legs is worked out: `from` in tenths of a mile, as published. */
interface Stretch {
  name: string;
  from: number;
  since: number;
}

/**
 * Who drove which stretch of a run (Feed.legs), oldest first, from one phone's driver
 * changes; with no source, one stretch by the unknown driver. `done10` is the miles done
 * as the feed publishes them, in tenths.
 *
 * The first stretch begins at mile 0 at the start, with whoever was driving then. Each
 * change after the start begins the next where the car was at that moment: the miles done
 * as of the newest accepted fix before it. Then, reading them in order:
 *   - the same name again is the same stretch carrying on (a second Start press, the
 *     phone restarted: no change of driver);
 *   - a stretch shorter than LEG_MIN_MI that is not the last was no stint at the wheel
 *     (a mis-tap, or a name changed again before the car moved): the stretch after it
 *     begins where, and when, the short one did;
 *   - a name forced by the operator goes on the last stretch;
 *   - past LEGS_MAX the oldest stretches become one, under the first driver's name (the
 *     name that block has always had, so it does not change as more are added).
 * Everything is worked in tenths of a mile, the way it is published, so the published
 * figures keep the rules to the digit: a stretch begins where the one before ended, none
 * but the last is shorter than half a mile, and the last ends at the miles done.
 */
function driverLegs(said: DriverSource | null, run: Run, done10: number, forced: string | null): Stretch[] {
  const start = run.start;
  const changes = said ? said.changes : [];
  // A change at or before the start only says who was driving then.
  const out: Stretch[] = [{ name: said && said.first >= 0 ? changes[said.first].name : UNKNOWN_DRIVER, from: 0, since: start }];

  const next = said ? said.next : 0;
  const n = said ? said.last - next + 1 : 0;
  if (n > 0) {
    // Where the car was at each change. On one route the miles done never go back, but a
    // switch of route renumbers them: no stretch may begin beyond the one after it, or
    // beyond the car.
    const from = new Array<number>(n);
    let limit = done10;
    for (let j = n - 1; j >= 0; j--) {
      limit = Math.min(limit, Math.round(run.milesAt(changes[next + j].t) * 10));
      from[j] = limit;
    }
    for (let j = 0; j < n; j++) {
      const c = changes[next + j];
      const top = out[out.length - 1];
      if (top.name === c.name) continue;
      if (from[j] - top.from >= LEG_MIN_TENTHS) {
        out.push({ name: c.name, from: from[j], since: c.t });
        continue;
      }
      // The stretch before this one was too short to be one: this one takes its place.
      out.pop();
      if (out.length > 0 && out[out.length - 1].name === c.name) continue;
      out.push({ name: c.name, from: top.from, since: top.since });
    }
  }

  if (forced !== null) {
    out[out.length - 1].name = forced;
    if (out.length > 1 && out[out.length - 2].name === forced) out.pop();
  }
  if (out.length > LEGS_MAX) {
    out.splice(1, out.length - LEGS_MAX);
    // (The stretch now second had a neighbour of another name, so only the first can match it.)
    if (out[1].name === out[0].name) out.splice(1, 1);
  }
  return out;
}

/** Pure pieces of the engine, exported for its tests only. */
export const ENGINE_INTERNALS = {
  interquartileMean,
  publishEta,
  nearLabel: (plan: TrackPlan, mile: number): string | null => nearLabel(plan, mile),
};

/** True when every point of `before`'s path is still there, unchanged, at the start of `after`'s. */
function pathIsPrefix(before: View, after: View): boolean {
  const a = before.run;
  if (!a || a.pX.length === 0) return true;
  const b = after.run;
  if (!b || b.pX.length < a.pX.length) return false;
  for (let i = 0; i < a.pX.length; i++) {
    if (a.pX[i] !== b.pX[i] || a.pY[i] !== b.pY[i] || a.pF[i] !== b.pF[i]) return false;
  }
  return true;
}

/**
 * Average speed in mph up to `ref`: miles done over the time since the start.
 *
 * Unless the run began on the road. A run first seen (Run.firstSeen) more than AVG_MIN_MI
 * along the route it is driving, and further than AVG_FROM_START_MAX_MPH from its start
 * allows, did not leave the garage at that start; all its miles over the time since a
 * start made out there would be no speed at all (say Start is pressed at mile 8: five
 * minutes later that would read 176 mph). It averages the miles and the time since it was
 * first seen instead.
 *
 * null until AVG_MIN_MS and AVG_MIN_MI have passed.
 */
function averageMph(run: Run, miles: number, ref: number): number | null {
  const seen = run.firstSeen;
  const at = seen ? seen.mile[run.active] : 0;
  const onRoad = seen !== null && at > AVG_MIN_MI && at > ((seen.t - run.start) / HOUR_MS) * AVG_FROM_START_MAX_MPH;
  const ms = ref - (onRoad ? seen.t : run.start);
  const mi = miles - (onRoad ? at : 0);
  return ms >= AVG_MIN_MS && mi >= AVG_MIN_MI ? round1(mi / (ms / HOUR_MS)) : null;
}

function median(values: readonly number[]): number {
  const s = values.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** "near X", "N mi to Y" (when Y is close ahead) or "N mi past X", from the plan's named places. */
function nearLabel(plan: TrackPlan, mile: number): string | null {
  const places = plan.places;
  if (!Array.isArray(places) || places.length === 0) return null;
  let behind = -1;
  let nearest = 0;
  for (let i = 0; i < places.length; i++) {
    if (places[i].mi <= mile) behind = i;
    if (Math.abs(places[i].mi - mile) < Math.abs(places[nearest].mi - mile)) nearest = i;
  }
  if (Math.abs(places[nearest].mi - mile) <= NEAR_MI) return `near ${places[nearest].name}`;
  const ahead = behind + 1 < places.length ? places[behind + 1] : null;
  if (ahead && (behind < 0 || ahead.mi - mile <= NEAR_AHEAD_MI)) return `${Math.round(ahead.mi - mile)} mi to ${ahead.name}`;
  return `${Math.round(mile - places[behind].mi)} mi past ${places[behind].name}`;
}

/**
 * Build the engine for a plan. Never throws: with no plan, or a plan the route index
 * cannot be built from, it returns an engine that only ever says "before the start".
 */
export function createLiveEngine(plan: TrackPlan | null): NumbersEngine {
  let engine: Engine | null = null;
  // Errors with no engine to hold them (the plan could not be indexed, a fallback failed).
  let error: string | null = null;
  let errors = 0;
  try {
    if (plan) engine = new Engine(plan);
  } catch (e) {
    error = `could not index the plan: ${errorText(e)}`;
    errors++;
  }
  // What answers when there is no engine, or when an engine call failed. A plan the engine
  // could not be built from is not trusted here either.
  const safePlan = engine ? plan : null;
  let bare: EngineConfig | null = null;
  let bareEpoch = 0;
  const bareFeed = (now: number, preview: boolean): Feed => {
    const hidden = bare !== null && bare.overrides?.hidden === true && !preview;
    // With no departure known (no plan), nothing is overdue.
    const depart = planSummary(safePlan).depart;
    const state: FeedState = !bare ? "off" : hidden ? "paused" : depart === null || now < depart ? "pre" : "overdue";
    return blankFeed(safePlan, now, state, {
      note: typeof bare?.overrides?.note === "string" ? bare.overrides.note : null,
      showSpeed: bare?.overrides?.showSpeed === true,
      pathEpoch: bareEpoch,
    });
  };
  const barePub = (dev: string): PubState => {
    if (!bare) return "off";
    if (!Array.isArray(bare.approved) || !bare.approved.includes(dev)) return "unapproved";
    if (bare.overrides?.hidden === true || (Array.isArray(bare.sharingOff) && bare.sharingOff.includes(dev))) return "hidden";
    return "armed";
  };
  const bareDiag = (withRun: boolean): LiveEngineDiag => {
    const d: LiveEngineDiag = {
      start: null,
      finish: null,
      foldMs: null,
      liveSilentS: null,
      startKind: null,
      startEstimated: false,
      finishBy: null,
      folds: 0,
      error: engine?.error ?? error,
      errors: (engine?.errors ?? 0) + errors,
    };
    if (withRun) d.run = null;
    return d;
  };

  /**
   * Run one engine call. On any error remember it and answer with `fallback`; should
   * even that fail, with `lastResort` (a plain value that cannot).
   */
  function guarded<T>(what: string, lastResort: T, fallback: () => T, call: (e: Engine) => T): T {
    if (engine) {
      try {
        return call(engine);
      } catch (e) {
        engine.fail(`${what}: ${errorText(e)}`);
      }
    }
    try {
      return fallback();
    } catch (e) {
      error = `${what} fallback: ${errorText(e)}`;
      errors++;
      return lastResort;
    }
  }

  return {
    onBatch(batch) {
      guarded("onBatch", undefined, () => undefined, (e) => e.onBatch(batch));
    },
    onConfig(cfg) {
      bare = cfg ?? null;
      guarded("onConfig", undefined, () => undefined, (e) => e.onConfig(cfg));
    },
    pubState(dev, now) {
      return guarded<PubState>("pubState", "armed", () => barePub(dev), (e) => e.pubState(dev, now));
    },
    feed(now, opts) {
      const preview = opts?.preview === true;
      const feed = guarded<EngineFeed>(
        "feed",
        blankFeed(null, now, "off", { note: null, showSpeed: false, pathEpoch: bareEpoch }),
        () => (engine ? engine.blank(now, preview) : bareFeed(now, preview)),
        (e) => e.feed(now, opts)
      );
      // Every feed says since when its state has held: null unless it is "stopped" or "lost"
      // (a feed with no run in it included; such a feed has no legs and no local at all).
      if (feed.stateSince === undefined) feed.stateSince = null;
      return feed;
    },
    path(from, now, opts) {
      const empty: PathChunk = { epoch: bareEpoch, from: 0, pts: [] };
      return guarded("path", empty, () => empty, (e) => e.path(from, now, opts));
    },
    diag(now?: number, opts?: { run?: boolean }) {
      const withRun = opts?.run !== false;
      return guarded("diag", bareDiag(withRun), () => bareDiag(withRun), (e) => {
        const d = e.diag(now, opts);
        return { ...d, error: d.error ?? error, errors: d.errors + errors };
      });
    },
    reset() {
      bareEpoch++;
      guarded("reset", undefined, () => undefined, (e) => e.reset());
    },
  };
}
