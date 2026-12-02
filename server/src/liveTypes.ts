/**
 * Live tracker — shared wire and file types.
 *
 * Three contracts live here:
 *
 *  1. INGEST (phone -> server). FROZEN once app OTA 1.3.4 ships: the phone cannot be
 *     updated while the car is moving, so the server must keep accepting exactly this
 *     shape for the whole run. Changes after the OTA must be additive and optional.
 *     The app carries its own copy of these types in app/src/cannonballUplink.ts
 *     (the app cannot import from server/). Keep the two in sync by hand.
 *
 *  2. PLAN FILE (server/data/track-plan.json), loaded at boot.
 *
 *  3. PUBLIC FEED + ADMIN (server <-> page / operator). Not frozen: both ends deploy
 *     together.
 *
 * Types only — no runtime code, no imports.
 */

// ───────────────────────────── 1. Ingest (frozen v1) ─────────────────────────────

/**
 * One real GPS fix: [tMs, lat, lon, speedMps, accuracyM, headingDeg, flags].
 *  - tMs         phone clock, epoch ms (the fix's own timestamp, never the send time)
 *  - speedMps    ground speed in m/s, or null when iOS reports it invalid (< 0)
 *  - accuracyM   horizontal accuracy in metres, or null
 *  - headingDeg  course over ground 0..360, or null when invalid
 *  - flags       bit 1 (PT_FLAG_BACKGROUND) = delivered by the background location task
 * Points are REAL fixes only. A heartbeat never carries a point.
 */
export type WirePoint = [
  tMs: number,
  lat: number,
  lon: number,
  speedMps: number | null,
  accuracyM: number | null,
  headingDeg: number | null,
  flags: number,
];

/** WirePoint flag bit: the fix was delivered by the background location task. */
export const PT_FLAG_BACKGROUND = 1;

/** Phone health, sent with every message (also on heartbeats). */
export interface PhoneHealth {
  /** App is foreground-active. */
  fg: boolean;
  /** Points still waiting in the phone's queue after this batch was built. */
  q: number;
  /** Location permission level. */
  bg: "always" | "wheninuse" | "denied" | "unknown";
  /** Screen keep-awake is active. */
  awake: boolean;
  /** Timestamp (phone clock ms) of the last REAL fix the phone received, or null. */
  lastFixT: number | null;
}

/** Trip events. Idempotent on (dev, t, type). */
export interface IngestEvent {
  /** Phone clock ms when it happened. */
  t: number;
  type: "start" | "stop" | "reset" | "driver";
  /** For "driver": the sanitised first name of the new driver. */
  name?: string;
}

/** POST /api/track/ingest body. */
export interface IngestBody {
  v: 1;
  /** Random per-install id, 16..64 chars of [A-Za-z0-9_-]. Never shown publicly. */
  dev: string;
  /** App notes version, e.g. "1.3.4" (informational). */
  app?: string;
  /** Phone clock ms when this message was built. */
  sentAt: number;
  /**
   * The "Share live" switch. true on every normal message. false is sent ONCE when the
   * switch goes off and means "hide this car" (the in-car hide switch).
   */
  share: boolean;
  /** Current trip: id = the trip's startedAt (ms). null when no run exists. */
  run: { id: number; active: boolean } | null;
  /** Current driver (sanitised first name) and when their leg began (ms), or null. */
  driver: { name: string; since: number } | null;
  st?: PhoneHealth;
  /** Trip events since the last acknowledged message (retried until acknowledged). */
  ev?: IngestEvent[];
  /** Queued real fixes, OLDEST FIRST, at most 300. Empty on a heartbeat. */
  pts: WirePoint[];
  /**
   * The newest real fix the phone holds (so the map can jump to "now" while a backlog
   * drains). May duplicate the last element of pts. null on a heartbeat.
   */
  head: WirePoint | null;
}

/**
 * What the public sees for this device right now:
 *  - "off"        the tracker module is disabled on the server
 *  - "unapproved" this device id has not been approved by the admin
 *  - "hidden"     hidden by the admin or by share:false
 *  - "armed"      approved and visible, but no public run has started yet
 *  - "live"       this car is live on the public page
 *  - "finished"   the run has finished (position frozen)
 */
export type PubState = "off" | "unapproved" | "hidden" | "armed" | "live" | "finished";

/** 200 reply to a well-formed ingest. */
export interface IngestReply {
  ok: true;
  /**
   * The phone may delete every queued point with t <= ack, and every queued event with
   * t <= ackEv. null when the message carried none.
   */
  ack: number | null;
  ackEv: number | null;
  pub: PubState;
  /** Server clock, epoch ms. */
  now: number;
  /** Cadence hints in seconds. The phone clamps them: sampleS 2..30, flushS 5..60, hbS 15..120. */
  cfg: { sampleS: number; flushS: number; hbS: number };
}

/**
 * Error reply (any non-200). Phone rule, as shipped in the first release:
 *  - 400 -> drop that batch: the server read it and refused its content, so it will never
 *    be accepted. This is the ONLY status on which the phone discards anything.
 *  - 413 -> halve the batch size and retry
 *  - every other non-200 (401, 403, 404, 408, 409, 429, 5xx ...), a network error or a
 *    timeout -> keep the batch, its events and a pending hide, and retry later with
 *    back-off. The ingest path itself only ever answers 200, 400, 401, 413, 429, 500 and
 *    503, so any other status comes from something in between (a proxy, or a deploy from
 *    before the tracker existed answering 404) and says nothing about the batch.
 *    (Before the first release the rule read "any other 4xx drops"; three reviews showed a
 *    single 404 emptying the queue, the Start press and the hide, so it was narrowed.)
 * The server must therefore never rely on the phone dropping anything on a status other
 * than 400.
 *
 * Further phone rules that are part of the frozen contract:
 *  - While the last reply said pub == "unapproved", the phone sends heartbeats only
 *    (pts empty, head null) and keeps queueing fixes; the server acks nothing (ack null)
 *    for an unapproved device, so no rehearsal data is lost while approval is pending.
 *  - DISPLAY CODE. Both the app (panel) and the server (admin status) show a short code
 *    for a device id so a human can match them. It is display-only, never an identifier:
 *      h = FNV-1a 32-bit over the UTF-16 code units of the id
 *          (h = 0x811c9dc5; for each unit: h ^= unit; h = Math.imul(h, 0x01000193) >>> 0)
 *      code = h.toString(16).padStart(8, "0").slice(0, 6).toUpperCase()
 *    Example: id "abcdefghijklmnop" -> compute with the rule above; both sides have a
 *    unit test pinning the same vector.
 */
export interface IngestError {
  ok: false;
  error: string;
}

// ───────────────────────────── 2. Plan file ─────────────────────────────

/**
 * A route's short name: lower-case letters, digits and dashes, starting with a letter, 1 to 24
 * characters (ROUTE_ID in livePlan.ts). The plan that ships has central, northern and southern;
 * a team's own plan (scripts/team-route.mjs) names its routes as it likes.
 */
export type RouteId = string;

/** A planned stop on a route (driver change + fuel). */
export interface PlanStop {
  /** Road miles from the garage. */
  mi: number;
  /** Planned dwell in seconds. */
  dwellS: number;
  /** Short label, e.g. "Driver change + fuel near St. Louis". */
  name: string;
  lat: number;
  lon: number;
}

/** One candidate route, garage door to hotel door. */
export interface PlanRoute {
  id: RouteId;
  name: string;
  /** Line colour on a dark map (hex). */
  color: string;
  /** Door-to-door road miles. */
  miles: number;
  /** Polyline as [lon, lat] pairs, garage -> hotel. */
  line: [number, number][];
  /** Road miles at each vertex of `line` (same length, non-decreasing, last == miles). */
  mi: number[];
  /**
   * Planned MOVING time: knots [roadMile, seconds], strictly increasing in both, first
   * [0, 0], last [miles, movingS]. Linear between knots. Excludes all stop dwell.
   */
  moving: [number, number][];
  /** Planned stops, ascending by mile. */
  stops: PlanStop[];
  /**
   * Named places along this route in its own road miles, ascending (optional). They name the
   * stops that settings place on it, and become the plan's `places` when it is the plan route.
   * A route without them takes the plan's `places` when it is the file's own plan route.
   */
  places?: PlanPlace[];
  /** moving seconds at the last knot + sum of stop dwell. */
  totalS: number;
}

/** A named place along the plan route, for "N mi past X" labels. */
export interface PlanPlace {
  name: string;
  /** Road miles from the garage on the plan route. */
  mi: number;
}

/**
 * Where the route lines come from and the credit their licence asks for. The lines are drawn
 * from OpenStreetMap data (scripts/route-geometry.mjs), whose licence wants that credit shown
 * wherever the lines are.
 */
export interface PlanSource {
  /** Whose data the lines are drawn from, e.g. "OpenStreetMap contributors". */
  geometry: string;
  /** The data's licence, e.g. "ODbL-1.0". */
  licence: string;
  /** Where the licence can be read. */
  licenceUrl?: string;
  /** The credit to show with the lines, e.g. "© OpenStreetMap contributors". */
  attribution: string;
  /** The routing server the lines were drawn with. */
  router?: string;
  /** When the lines were drawn (ISO). */
  generated?: string;
}

/** One end of the drive: the garage, the hotel. */
export interface PlanEnd {
  name: string;
  lat: number;
  lon: number;
  /** The short name at this end of the page's route bar, 12 letters at most ("NYC"). Optional. */
  label?: string;
  /**
   * The time zone the page tells this end's clocks in (a name Intl knows, "America/Chicago").
   * Optional: New York for the start and Los Angeles for the finish, as in the plan that ships.
   */
  zone?: string;
}

export interface TrackPlan {
  /** Format version of this file. */
  v: 1;
  /** Provenance: when the plan's miles and times were made (ISO) and when this file was built. */
  rev: string;
  builtAt: string;
  /** Where the lines come from. Optional: a plan file may have none. */
  source?: PlanSource;
  /** Planned departure, epoch ms. */
  depart: number;
  /** The route of record. */
  planRoute: RouteId;
  /** Plan total for the route of record in seconds, driver changes included, as the plan file gives it. */
  totalS: number;
  start: PlanEnd;
  finish: PlanEnd;
  /** Every route of the plan; the plan route first. */
  routes: PlanRoute[];
  /** Named places along the plan route, ascending by mile. */
  places: PlanPlace[];
}

// ───────────────────────────── 3. Public feed ─────────────────────────────

/** Page state. Staleness is decided on the server so every viewer agrees. */
export type FeedState =
  | "off" // module disabled
  | "pre" // before the planned departure, no public run
  | "overdue" // planned departure passed, no public run yet
  | "live" // moving and reporting
  | "stopped" // last fixes slowed to a stop
  | "lost" // nothing heard since a fix at speed (or GPS paused)
  | "paused" // hidden by the team or the admin
  | "finished";

/** GET /track/feed.json */
export interface Feed {
  v: 1;
  /** Changes when the page must reload itself (new deploy). */
  page: string;
  /** Server clock, epoch ms. Clocks on the page tick from this. */
  now: number;
  /**
   * The moment the feed's contents are as of, epoch ms: `now` less the publication delay
   * (the preview's own moment for a preview). Durations shown from the feed's times ("stopped
   * 4 min", "updated 8 s ago") count from here, not from `now`. Optional: absent on the
   * blank off and paused feeds, and from an engine that does not provide it.
   */
  asOf?: number;
  /** How often the page should poll, seconds. */
  pollSec: number;
  state: FeedState;
  /**
   * `depart` is null where the public page does not show the departure (livePublic.ts). `tag`
   * is the tag of the plan.json body the same request would be given: an open page fetches the
   * plan again when it changes. It is set on the way out; an engine leaves it out.
   */
  plan: { depart: number | null; totalS: number; route: RouteId; rev: string; tag?: string };
  /** Latched (or provisional) start, epoch ms; null before the start. */
  start: number | null;
  /** Finish time, epoch ms; null until finished. */
  finish: number | null;
  /** Last known position; null before the start and when paused. */
  pos: { lat: number; lon: number; hdg: number | null; t: number } | null;
  /** Server receive time of the last message from the car, epoch ms. */
  heard: number | null;
  route: { id: RouteId; totalMi: number; offRoute: boolean; dim: RouteId[] } | null;
  mi: { done: number; left: number } | null;
  speed: { avg: number | null; now: number | null; plan: number; show: boolean };
  time: {
    elapsedS: number;
    toGoS: number;
    elapsedPct: number;
    toGoPct: number;
    /** Projected finish, epoch ms (already rounded for display). */
    eta: number;
    /** Positive = ahead of plan, seconds. */
    aheadS: number;
    mode: "plan" | "paced";
  } | null;
  driver: { name: string; since: number } | null;
  next: { name: string; mi: number; inMi: number } | null;
  /**
   * How many of the plan route's planned stops have been used up (taken or passed), so
   * the page can mark the first N as done and the following one as next. Optional:
   * absent before the engine exists.
   */
  stopsDone?: number;
  /** e.g. "83 mi past Columbus, OH". */
  near: string | null;
  /** Path travelled: epoch bumps when the client must refetch from 0. */
  path: { epoch: number; n: number; tail: [lon: number, lat: number, inferred: 0 | 1][] };
  /** Operator banner (plain text), or null. */
  note: string | null;
  /**
   * Who drove which stretch, oldest first; the last one ends at the car. Public first
   * names only. Optional: absent before the start, while paused, and until the engine
   * provides it. Never more than 24 entries.
   */
  legs?: FeedLeg[];
  /**
   * The wall clock and daylight where the car is. Optional: present only together with
   * `pos` (so never before the start or while paused).
   */
  local?: FeedLocal | null;
  /**
   * When the current state began, epoch ms: for "stopped", when the car came to rest; for
   * "lost", when it was last heard. Optional; null or absent in every other state.
   */
  stateSince?: number | null;
  /**
   * After the finish only: what the server's own record of the drive says about each driver
   * (the page works out the rest from `legs`). Absent in every other state, on the blank
   * feeds and from an engine that does not provide it; null when it could not be worked out.
   */
  result?: FeedResult | null;
}

/** See Feed.result. */
export interface FeedResult {
  /** One per driver of `legs`, in order of first appearance (names matched as the page does). */
  drivers: FeedDriverResult[];
}

export interface FeedDriverResult {
  /** As in `legs`: the spelling of the driver's first stretch. */
  name: string;
  /** Their time at the wheel less the stops the engine saw in it, seconds. */
  movingS: number;
  /** Their miles over their moving time, to 0.1 mph; null under 5 minutes or 2 miles. */
  avgMph: number | null;
  /**
   * 1 for the driver with the highest speed held for a minute, 2 for the next, and so on;
   * speeds equal to 0.1 mph share a rank. Null without enough speed readings. The speeds
   * themselves are never published.
   */
  topRank: number | null;
}

/** One stretch of the drive by one driver (see Feed.legs). */
export interface FeedLeg {
  /** Sanitised first name ("Driver" when unknown). */
  name: string;
  /** Road miles, on the route being driven, where this stretch began and where it ended. */
  fromMi: number;
  toMi: number;
  /** When this stretch began, epoch ms. */
  since: number;
}

/** Wall clock and daylight at the car's position (see Feed.local). */
export interface FeedLocal {
  /** Minutes to add to UTC for the wall clock at the car (-300 = Eastern Standard). */
  offsetMin: number;
  /** Short zone label for display: "ET", "CT", "MT" or "PT". */
  abbr: string;
  /** True while the sun is up at the car. */
  daylight: boolean;
  /** The next sunset (while `daylight`) or sunrise (while dark), epoch ms; null if unknown. */
  nextSun: number | null;
}

/** GET /track/path.json?from=N */
export interface PathChunk {
  epoch: number;
  from: number;
  pts: [lon: number, lat: number, inferred: 0 | 1][];
}

// ───────────────────────────── Engine seam ─────────────────────────────

/** One validated, de-duplicated batch as stored (one line of fixes.ndjson). */
export interface StoredBatch {
  /** Server receive time, epoch ms. */
  rx: number;
  dev: string;
  sentAt: number;
  share: boolean;
  run: { id: number; active: boolean } | null;
  driver: { name: string; since: number } | null;
  st?: PhoneHealth;
  /** New events only (already de-duplicated). */
  ev: IngestEvent[];
  /** New real fixes only (already validated and de-duplicated), ascending by t. */
  pts: WirePoint[];
}

/** Runtime settings the admin can change; persisted in state.json. */
export interface LiveOverrides {
  hidden: boolean;
  /** Public window, epoch ms; null = default from the plan (depart - 3 h .. depart + 72 h). */
  liveFrom: number | null;
  liveUntil: number | null;
  /** Admin-forced start / finish, epoch ms; null = automatic. */
  start: number | null;
  finish: number | null;
  /**
   * Set by the admin "unfinish" action (to the time it was issued): automatic finish
   * detection ignores every fix at or before this time. Optional; absent = no effect.
   */
  noAutoFinishBefore?: number | null;
  /** Admin-forced driver name (already sanitised); null = from the phone. */
  driver: string | null;
  showSpeed: boolean;
  /**
   * Present only when the operator set `showSpeed`. Such a switch stays where the operator put
   * it across restarts; without the mark it follows TRACK_SHOW_SPEED at every start.
   */
  speedSet?: true;
  /** Publication delay in seconds (0 = live). */
  delayS: number;
  etaMode: "plan" | "paced";
  /** Banner text (already sanitised), or null. */
  note: string | null;
}

/**
 * A change the operator makes to LiveOverrides. `showSpeed: null` hands the speed switch back
 * to TRACK_SHOW_SPEED; the mark is the store's to set (liveStore.ts patchedOverrides).
 */
export type OverridesPatch = Partial<Omit<LiveOverrides, "showSpeed" | "speedSet">> & { showSpeed?: boolean | null };

/**
 * The seam between HTTP/storage and the numbers. liveHttp.ts talks to this interface
 * only; a stub implements it until liveEngine.ts lands.
 */
export interface LiveEngine {
  /** A batch from an APPROVED device was durably stored (or is being replayed at boot). */
  onBatch(batch: StoredBatch, opts: { replay: boolean }): void;
  /** Called after boot replay and whenever approvals/overrides change. */
  onConfig(cfg: { approved: string[]; primary: string | null; sharingOff: string[]; overrides: LiveOverrides }): void;
  /** Public state for one device, for the ingest reply. */
  pubState(dev: string, now: number): PubState;
  /** The public feed (or the preview feed, which ignores the public gates). */
  feed(now: number, opts: { preview: boolean; asOfLatest?: boolean }): Feed;
  path(from: number, now: number, opts: { preview: boolean; asOfLatest?: boolean }): PathChunk;
  /** Latched start/finish and timing diagnostics for the admin status. */
  diag(): { start: number | null; finish: number | null; foldMs: number | null; liveSilentS: number | null };
  /** Forget everything (admin reset). */
  reset(): void;
}

// ───────────────────────────── Admin ─────────────────────────────

/** The server process and its disk, for the operator's status. */
export interface ProcStatus {
  uptimeS: number;
  /** Node's version, e.g. "v24.16.0". */
  node: string;
  rssMb: number;
  heapMb: number;
  heapLimitMb: number;
  /** The disk the data directory is on; null when it could not be asked. */
  diskFreeMb: number | null;
  diskTotalMb: number | null;
  /** Unhandled rejections the process has survived, and the last one's text. */
  rejections: number;
  lastRejection: string | null;
}

/**
 * The run as the public page shows it at this moment, or would show it if nobody had hidden
 * the car and the page were not delayed: what the operator's guard compares, before a change
 * and after it. Times are epoch ms.
 */
export interface PublicRun {
  /** "unknown": it could not be worked out. */
  state: FeedState | "unknown";
  start: number | null;
  finish: number | null;
}

/**
 * 409 to an operator change (set, lockStart, approve, unapprove, primary) that would take a
 * run off the public page, finish it, take its finish back, move its start or finish by more
 * than a minute or the car back by miles; that sets a finish while there is no run to finish; or
 * whose effect could not be worked out. Nothing was changed. The same request with `force: true`
 * goes through, and its reply then carries the same sentence as `warning`.
 *
 * Approving a phone whose "Share live" is off takes the run off the page too: it pauses it, and
 * `after` is "paused".
 */
export interface AdminGuard {
  ok: false;
  guard: true;
  /** One sentence: what the change does to the run. */
  error: string;
  before: PublicRun;
  after: PublicRun;
}

/** One device as the admin sees it. Never exposed publicly. */
export interface AdminDevice {
  /** Full install id. */
  id: string;
  /** Short display code derived from the id (shown in the app's panel). */
  code: string;
  approved: boolean;
  primary: boolean;
  /** Server clock ms. */
  firstSeen: number;
  lastSeen: number;
  /** Last message's share flag. */
  share: boolean;
  app?: string;
  run: { id: number; active: boolean } | null;
  driver: string | null;
  st?: PhoneHealth;
  /** Stored real fixes from this device. */
  points: number;
  /** Timestamp of its newest stored fix (phone clock ms), or null. */
  lastFixT: number | null;
  /** Largest gap between consecutive stored fixes in the current run, seconds. */
  maxGapS: number;
}

export interface AdminStatus {
  ok: true;
  now: number;
  enabled: boolean;
  hidden: boolean;
  /** Public window, epoch ms. */
  liveFrom: number;
  liveUntil: number;
  start: number | null;
  finish: number | null;
  devices: AdminDevice[];
  store: {
    dir: string;
    points: number;
    bytes: number;
    lastAppend: number | null;
    lastError: string | null;
    /** ms taken by the last boot replay / last full fold. */
    replayMs: number | null;
    foldMs: number | null;
  };
  /**
   * The plan as the tracker runs it. `rev` is its revision, which follows the settings; `file`
   * the plan file's, the one the public sees. `sample`: the plan that ships, with no departure
   * set. `from`: the plan that ships or a file of the team's own. `settings`: the plan settings
   * that are set. `stops` and `miles`: the plan route's.
   */
  plan: {
    rev: string;
    depart: number;
    route: RouteId;
    totalS: number;
    file: string;
    sample: boolean;
    from: "shipped" | "file";
    settings: string[];
    stops: number;
    miles: number;
  };
  /** null when it could not be read: an extra, which must never cost the operator the status. */
  proc: ProcStatus | null;
}
