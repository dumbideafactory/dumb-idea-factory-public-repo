/**
 * Live tracker — synthetic drives for the engine tests (liveEngine.test.ts). Not a test
 * file itself, and not used by the server.
 *
 * simulateDrive() puts a car on one of the plan's routes and produces what the engine is
 * handed in production: StoredBatch objects (liveTypes.ts), i.e. what liveStore.ts passes
 * on after validating and de-duplicating a phone's uploads.
 *
 * The car follows the route's own plan clock — the moving-time curve, scaled by `speed`,
 * plus stops and crawls at chosen miles — so "exactly to plan" is the default. The phone
 * is modelled the way the app's uplink behaves:
 *   - a fix every `fixEveryS` while the car moves, none while it stands (iOS delivers by
 *     distance), plus one as it comes to rest and one as it moves off;
 *   - an upload every `flushS`, at most 300 fixes at a time, oldest first, with the newest
 *     fix riding along when a backlog is draining;
 *   - a heartbeat (no points) every `hbS` when there is nothing to send;
 *   - Start and Stop presses sent at once.
 *
 * What a drive can be given (SimOptions): another route; a speed scale; stops and crawls;
 * a dead zone (the phone keeps taking fixes and uploads them as a backlog afterwards); a
 * GPS pause with heartbeats; coarse fixes; no GPS until a given mile (a dead garage and a
 * slow exit); an early or a late Start press; a phone that is off for a while; a second
 * phone a few metres away with its own press (run it again with another `dev`, `offsetM`
 * and `pressT`, and merge the two with mergeBatches); a detour off the route; a way round
 * on another route's road; GPS jitter while parked; a Stop press and a drive away after
 * arriving; any stretch of the route at any time (a rehearsal far from New York); changes
 * of driver, at a time or a road mile, tapped on the phone the way the app reports them.
 * standingPhone() is an approved phone that is NOT in the car (left at the garage, waiting
 * at the hotel). shuffleBatches / duplicateBatches / delayBatches rearrange what was produced.
 *
 * Deterministic: no clock and no Math.random (shuffles take a seed).
 */
import {
  buildRouteIndex,
  mileAtMovingSeconds,
  movingSecondsAt,
  pointAtMile,
  project,
} from "./liveGeo.js";
import type { IngestEvent, LiveEngine, PlanRoute, RouteId, StoredBatch, TrackPlan, WirePoint } from "./liveTypes.js";

const M_PER_MI = 1609.344;
/** Metres per degree of latitude. */
const M_PER_DEG = 111_320;
/** Most fixes one upload carries (the ingest contract). */
const BATCH_MAX = 300;
/** Gap between uploads while a backlog drains. */
const DRAIN_GAP_MS = 2000;

export interface SimStop {
  /** Road mile where the car stops. */
  mi: number;
  /** How long it stands there, seconds. */
  durS: number;
}

export interface SimCrawl {
  /** Road mile where the crawl begins. */
  mi: number;
  /** How long it lasts, seconds. */
  durS: number;
  /** Speed during it. */
  mph: number;
}

export interface TimeWindow {
  fromT: number;
  toT: number;
}

/** A name tapped on the phone: who takes the wheel, and when. */
export interface SimDriverChange {
  /** The new driver's first name. */
  name: string;
  /** When it is tapped, epoch ms. Without it: the moment the car first reaches `mi` ... */
  t?: number;
  /** ... this road mile (where a stop is taken there, the moment it pulls up). */
  mi?: number;
  /** Seconds later than that. */
  afterS?: number;
}

export interface SimOptions {
  plan: TrackPlan;
  /** Route driven. Default: the plan route. */
  route?: RouteId;
  /** Device id. Default "sim-primary-device-01". */
  dev?: string;
  /** Driver name on every message; null for none. Default "Joe". */
  driver?: string | null;
  /**
   * Changes of driver during the drive. The phone reports each the way the app does: a
   * "driver" event sent at once, and from then on every message names the new driver and
   * the time their leg began. A name tapped after the Stop press opens no new leg: someone
   * who drove earlier in the run is reported with the start of the leg they drove.
   */
  changes?: SimDriverChange[];
  /** When the car starts moving, epoch ms. Default plan.depart. */
  departT?: number;
  /**
   * When Start is pressed, epoch ms. Default: departT. Earlier = pressed while still
   * parked; later = a late press (no fixes exist before it); null = no press on record
   * (fixes flow from departT).
   */
  pressT?: number | null;
  /** Stretch of the route driven, road miles. Default: all of it. */
  fromMile?: number;
  toMile?: number;
  /** Speed relative to the plan's moving-time curve (1.05 = 5% fast). Default 1. */
  speed?: number;
  /** Stops taken. Default "plan": the route's planned stops, for their planned dwell. */
  stops?: "plan" | SimStop[];
  crawls?: SimCrawl[];
  fixEveryS?: number;
  flushS?: number;
  hbS?: number;
  /** Phone-to-server delay, ms. */
  latencyMs?: number;
  /** Reported accuracy of a normal fix, metres. */
  accuracyM?: number;
  /** No GPS at all before this road mile (a dead garage and a slow exit). */
  gpsFromMile?: number;
  /** Fixes taken in these windows are coarse, with the given accuracy. */
  coarse?: (TimeWindow & { accM: number })[];
  /** No fixes in these windows; the phone keeps sending heartbeats. */
  gpsPauses?: TimeWindow[];
  /** No connectivity between these road miles: fixes queue and arrive as a backlog. */
  deadZones?: { fromMile: number; toMile: number }[];
  /** The same, by time. */
  offline?: TimeWindow[];
  /** The phone is off: no fixes, no messages, nothing queued. */
  outages?: TimeWindow[];
  /** Where this phone sits relative to the car's reference point, metres. */
  offsetM?: { north: number; east: number };
  /**
   * Detours: between these times the car runs `northM` metres to the north of the route
   * (alongside it, at the same pace), easing out and back over `rampS` seconds.
   */
  detours?: (TimeWindow & { northM: number; rampS: number })[];
  /**
   * Ways round: between these road miles of the route being driven the car is on ANOTHER
   * route's line (the through road round a city whose centre the driven route's own line
   * goes into), still on the driven route's clock. The two lines should meet at both ends.
   */
  via?: { route: RouteId; fromMile: number; toMile: number }[];
  /** Send fixes without a speed (null), as iOS does when it has none. */
  nullSpeed?: boolean;
  /**
   * GPS jitter while standing: a fix every `everyS` seconds, up to `meters` from where the
   * car really is, at walking-pace "speeds". (A parked phone under a fuel-station canopy
   * does this; without it a standing car produces no fixes at all.)
   */
  jitter?: { everyS: number; meters: number };
  /** What happens after reaching toMile. */
  end?: {
    /** Press Stop this many seconds after arriving. */
    stopPressAfterS?: number;
    /** Wait, then drive away in a straight line. */
    driveAway?: { afterS: number; km: number; bearingDeg: number; mps?: number };
    /** Keep sending heartbeats this long after the last movement, seconds. Default 900. */
    tailS?: number;
  };
}

export interface SimDrive {
  dev: string;
  route: PlanRoute;
  /** What the engine receives, ascending by receive time. */
  batches: StoredBatch[];
  /** Every fix the phone took, ascending by time (whether or not it was delivered yet). */
  fixes: WirePoint[];
  departT: number;
  pressT: number | null;
  /** When the car reaches toMile. */
  arriveT: number;
  /** The last instant the simulation covers. */
  endT: number;
  /** Road mile at a time (held at the ends). */
  mileAt(t: number): number;
  /** When the car first reaches a road mile. */
  timeAtMile(mile: number): number;
  /** Stops as taken. */
  stops: { mi: number; t0: number; t1: number }[];
  crawls: { mi0: number; mi1: number; t0: number; t1: number }[];
  /** Changes of driver as made, ascending by time. */
  changes: { t: number; name: string }[];
}

interface Leg {
  kind: "drive" | "still" | "crawl";
  t0: number;
  t1: number;
  m0: number;
  m1: number;
}

function inAny(windows: readonly TimeWindow[] | undefined, t: number): boolean {
  if (!windows) return false;
  for (const w of windows) if (t >= w.fromT && t < w.toT) return true;
  return false;
}

/** Compass bearing from one point to another, degrees, or null when they coincide. */
function bearing(lat1: number, lon1: number, lat2: number, lon2: number): number | null {
  const dy = (lat2 - lat1) * M_PER_DEG;
  const dx = (lon2 - lon1) * M_PER_DEG * Math.cos((lat1 * Math.PI) / 180);
  if (Math.hypot(dx, dy) < 1) return null;
  const deg = (Math.atan2(dx, dy) * 180) / Math.PI;
  return Math.round(((deg + 360) % 360) * 10) / 10;
}

export function simulateDrive(o: SimOptions): SimDrive {
  const plan = o.plan;
  const routeId = o.route ?? plan.planRoute;
  const route = plan.routes.find((r) => r.id === routeId);
  if (!route) throw new Error(`no route ${routeId} in the plan`);
  const ix = buildRouteIndex(route);
  const dev = o.dev ?? "sim-primary-device-01";
  const driver = o.driver === undefined ? "Joe" : o.driver;
  const departT = o.departT ?? plan.depart;
  const pressT = o.pressT === undefined ? departT : o.pressT;
  const fromMile = o.fromMile ?? 0;
  const toMile = o.toMile ?? route.miles;
  const speed = o.speed ?? 1;
  const fixMs = (o.fixEveryS ?? 5) * 1000;
  const flushMs = (o.flushS ?? 10) * 1000;
  const hbMs = (o.hbS ?? 30) * 1000;
  const latencyMs = o.latencyMs ?? 400;
  const accuracyM = o.accuracyM ?? 5;
  const offset = o.offsetM ?? { north: 0, east: 0 };

  // ── where the car is at every moment ──

  type Halt = { mi: number; durS: number; mph: number | null };
  const planned: SimStop[] = o.stops === undefined || o.stops === "plan" ? route.stops.map((s) => ({ mi: s.mi, durS: s.dwellS })) : o.stops;
  const halts: Halt[] = [
    ...planned.map((s) => ({ mi: s.mi, durS: s.durS, mph: null })),
    ...(o.crawls ?? []).map((c) => ({ mi: c.mi, durS: c.durS, mph: c.mph })),
  ]
    .filter((h) => h.mi > fromMile && h.mi < toMile)
    .sort((a, b) => a.mi - b.mi);

  const legs: Leg[] = [];
  const stops: SimDrive["stops"] = [];
  const crawls: SimDrive["crawls"] = [];
  let t = departT;
  let m = fromMile;
  const driveTo = (mile: number): void => {
    if (mile <= m) return;
    const t1 = t + ((movingSecondsAt(route, mile) - movingSecondsAt(route, m)) / speed) * 1000;
    legs.push({ kind: "drive", t0: t, t1, m0: m, m1: mile });
    t = t1;
    m = mile;
  };
  for (const h of halts) {
    if (h.mi < m) continue; // swallowed by a crawl that ran past it
    driveTo(h.mi);
    const t1 = t + h.durS * 1000;
    if (h.mph === null) {
      legs.push({ kind: "still", t0: t, t1, m0: m, m1: m });
      stops.push({ mi: m, t0: t, t1 });
    } else {
      const m1 = Math.min(toMile, m + (h.mph * h.durS) / 3600);
      legs.push({ kind: "crawl", t0: t, t1, m0: m, m1 });
      crawls.push({ mi0: m, mi1: m1, t0: t, t1 });
      m = m1;
    }
    t = t1;
  }
  driveTo(toMile);
  const arriveT = t;

  const legAt = (at: number): Leg | null => {
    let lo = 0;
    let hi = legs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (at < legs[mid].t0) hi = mid - 1;
      else if (at >= legs[mid].t1) lo = mid + 1;
      else return legs[mid];
    }
    return null;
  };

  const mileAt = (at: number): number => {
    if (at <= departT) return fromMile;
    if (at >= arriveT) return toMile;
    const leg = legAt(at);
    if (!leg) return toMile;
    if (leg.kind === "still") return leg.m0;
    if (leg.kind === "crawl") return leg.m0 + ((leg.m1 - leg.m0) * (at - leg.t0)) / (leg.t1 - leg.t0);
    return mileAtMovingSeconds(route, movingSecondsAt(route, leg.m0) + ((at - leg.t0) / 1000) * speed);
  };

  /** Ground speed at a time, m/s. */
  const mpsAt = (at: number): number => {
    if (at < departT || at >= arriveT) return 0;
    const leg = legAt(at);
    if (!leg || leg.kind === "still") return 0;
    if (leg.kind === "crawl") return ((leg.m1 - leg.m0) * M_PER_MI * 1000) / (leg.t1 - leg.t0);
    const s = movingSecondsAt(route, leg.m0) + ((at - leg.t0) / 1000) * speed;
    return (mileAtMovingSeconds(route, s + speed) - mileAtMovingSeconds(route, s)) * M_PER_MI;
  };

  const timeAtMile = (mile: number): number => {
    if (mile <= fromMile) return departT;
    for (const leg of legs) {
      if (leg.m1 <= leg.m0 || mile > leg.m1) continue;
      if (leg.kind === "crawl") return leg.t0 + ((mile - leg.m0) / (leg.m1 - leg.m0)) * (leg.t1 - leg.t0);
      return leg.t0 + ((movingSecondsAt(route, mile) - movingSecondsAt(route, leg.m0)) / speed) * 1000;
    }
    return arriveT;
  };

  // ── after arriving: stay, perhaps press Stop, perhaps drive away ──

  const end = o.end ?? {};
  const away = end.driveAway;
  const awayMps = away?.mps ?? 15;
  const awayT0 = away ? arriveT + away.afterS * 1000 : Infinity;
  const awayT1 = away ? awayT0 + ((away.km * 1000) / awayMps) * 1000 : Infinity;
  const stopPressT = end.stopPressAfterS !== undefined ? Math.round(arriveT + end.stopPressAfterS * 1000) : null;
  const lastMoveT = away ? awayT1 : arriveT;
  const endT = Math.round(Math.max(lastMoveT, stopPressT ?? 0) + (end.tailS ?? 900) * 1000);

  // Ways round: where each one leaves and rejoins, in the other route's own road miles.
  const ways = (o.via ?? []).map((w) => {
    const other = plan.routes.find((r) => r.id === w.route);
    if (!other) throw new Error(`no route ${w.route} in the plan`);
    const ox = buildRouteIndex(other);
    const a = pointAtMile(ix, w.fromMile);
    const b = pointAtMile(ix, w.toMile);
    return { fromMile: w.fromMile, toMile: w.toMile, ox, m0: project(ox, a.lat, a.lon).mile, m1: project(ox, b.lat, b.lon).mile };
  });

  const endPoint = pointAtMile(ix, toMile);
  const placeAt = (at: number): { lat: number; lon: number; mps: number } => {
    let lat: number;
    let lon: number;
    let mps: number;
    if (away && at > awayT0) {
      const d = awayMps * ((Math.min(at, awayT1) - awayT0) / 1000);
      const rad = (away.bearingDeg * Math.PI) / 180;
      lat = endPoint.lat + (d * Math.cos(rad)) / M_PER_DEG;
      lon = endPoint.lon + (d * Math.sin(rad)) / (M_PER_DEG * Math.cos((endPoint.lat * Math.PI) / 180));
      mps = at < awayT1 ? awayMps : 0;
    } else {
      const mile = mileAt(at);
      const way = ways.find((w) => mile > w.fromMile && mile < w.toMile);
      // On a way round: as far along the other line as the car is along its own stretch.
      const share = way ? (way.m1 - way.m0) / (way.toMile - way.fromMile) : 1;
      const p = way ? pointAtMile(way.ox, way.m0 + (mile - way.fromMile) * share) : pointAtMile(ix, mile);
      lat = p.lat;
      lon = p.lon;
      mps = mpsAt(at) * share;
    }
    let north = offset.north;
    for (const d of o.detours ?? []) {
      if (at <= d.fromT || at >= d.toT) continue;
      const ramp = Math.max(1, d.rampS * 1000);
      north += d.northM * Math.min(1, (at - d.fromT) / ramp, (d.toT - at) / ramp);
    }
    lat += north / M_PER_DEG;
    lon += offset.east / (M_PER_DEG * Math.cos((lat * Math.PI) / 180));
    return { lat, lon, mps };
  };

  // ── when the phone takes a fix ──

  const runT0 = Math.round(pressT ?? departT);
  /** time -> speed override (a fix as the car comes to rest or moves off), or null for "as driven" */
  const fixTimes = new Map<number, number | null>();
  /** Times of jitter fixes (a subset of fixTimes). */
  const jitterTimes = new Set<number>();
  const jitterRand = lcg(20261126);
  const jitterBetween = (from: number, to: number): void => {
    if (!o.jitter) return;
    for (let at = Math.round(from) + o.jitter.everyS * 1000; at < to - 2000; at += o.jitter.everyS * 1000) {
      if (at < runT0 || fixTimes.has(at)) continue;
      fixTimes.set(at, Math.round((0.2 + 0.6 * jitterRand()) * 100) / 100);
      jitterTimes.add(at);
    }
  };
  const moving = (at: number): boolean => {
    if (away && at > awayT0 && at <= awayT1) return true;
    if (at < departT || at >= arriveT) return false;
    const leg = legAt(at);
    return !!leg && leg.kind !== "still";
  };
  // The watch delivers a first fix as soon as the run starts.
  fixTimes.set(runT0, moving(runT0) ? null : 0);
  for (let at = runT0 + fixMs; at <= lastMoveT; at += fixMs) if (moving(at)) fixTimes.set(at, null);
  // Coming to rest and moving off again.
  const rest = (at: number): void => {
    if (at >= runT0) fixTimes.set(Math.round(at), 0);
  };
  const moveOff = (at: number): void => {
    if (at >= runT0) fixTimes.set(Math.round(at), 1);
  };
  if (runT0 < departT) {
    moveOff(departT);
    jitterBetween(runT0, departT);
  }
  for (const leg of legs) {
    if (leg.kind !== "still") continue;
    rest(leg.t0);
    moveOff(leg.t1);
    jitterBetween(leg.t0, leg.t1);
  }
  rest(arriveT);
  if (away) {
    moveOff(awayT0);
    rest(awayT1);
    jitterBetween(arriveT, awayT0);
    jitterBetween(awayT1, endT);
  } else {
    jitterBetween(arriveT, endT);
  }

  const fixes: WirePoint[] = [];
  const gpsFromT = o.gpsFromMile !== undefined ? timeAtMile(o.gpsFromMile) : -Infinity;
  let prev: { lat: number; lon: number } | null = null;
  for (const at of [...fixTimes.keys()].sort((a, b) => a - b)) {
    if (inAny(o.outages, at) || inAny(o.gpsPauses, at) || at < gpsFromT) continue;
    const here = placeAt(at);
    if (o.jitter && jitterTimes.has(at)) {
      here.lat += ((jitterRand() * 2 - 1) * o.jitter.meters * Math.SQRT1_2) / M_PER_DEG;
      here.lon += ((jitterRand() * 2 - 1) * o.jitter.meters * Math.SQRT1_2) / (M_PER_DEG * Math.cos((here.lat * Math.PI) / 180));
    }
    const forced = fixTimes.get(at) ?? null;
    const mps = forced ?? here.mps;
    let acc = accuracyM;
    for (const c of o.coarse ?? []) if (at >= c.fromT && at < c.toT) acc = c.accM;
    const lat = Math.round(here.lat * 1e6) / 1e6;
    const lon = Math.round(here.lon * 1e6) / 1e6;
    const hdg = prev ? bearing(prev.lat, prev.lon, lat, lon) : null;
    fixes.push([at, lat, lon, o.nullSpeed ? null : Math.round(mps * 100) / 100, acc, hdg, 0]);
    prev = { lat, lon };
  }

  // ── what the phone sends, and when the server gets it ──

  const offlineAt = (at: number): boolean => {
    if (inAny(o.offline, at)) return true;
    if (o.deadZones) {
      const mile = mileAt(at);
      for (const z of o.deadZones) if (mile >= z.fromMile && mile < z.toMile && at < arriveT) return true;
    }
    return false;
  };

  // Who the phone says is driving from `t` on, and since when (the start of their leg).
  const stints: { t: number; name: string; since: number }[] = [];
  if (driver !== null) stints.push({ t: -Infinity, name: driver, since: runT0 });
  const changes: SimDrive["changes"] = (o.changes ?? [])
    .map((c) => ({ t: Math.round((c.t ?? timeAtMile(c.mi ?? fromMile)) + (c.afterS ?? 0) * 1000), name: c.name }))
    .sort((a, b) => a.t - b.t);
  for (const c of changes) {
    // After Stop the app opens no new leg: someone who drove earlier keeps the start of theirs.
    const drove = stopPressT !== null && c.t >= stopPressT ? stints.filter((s) => s.name === c.name).pop() : undefined;
    stints.push({ t: c.t, name: c.name, since: drove ? drove.since : c.t });
  }
  const drivingAt = (at: number): StoredBatch["driver"] => {
    let who: StoredBatch["driver"] = null;
    for (const s of stints) if (s.t <= at) who = { name: s.name, since: s.since };
    return who;
  };

  const events: IngestEvent[] = [];
  if (pressT !== null) events.push({ t: runT0, type: "start" });
  if (stopPressT !== null) events.push({ t: stopPressT, type: "stop" });
  for (const c of changes) events.push({ t: c.t, type: "driver", name: c.name });
  events.sort((a, b) => a.t - b.t);

  const sendTimes = new Set<number>();
  for (let at = runT0; at <= endT; at += flushMs) sendTimes.add(at);
  for (const e of events) sendTimes.add(e.t); // presses go out at once

  const batches: StoredBatch[] = [];
  const queue: WirePoint[] = [];
  const evQueue: IngestEvent[] = [];
  let fi = 0;
  let ei = 0;
  let lastSent = -Infinity;
  let lastFixT: number | null = null;
  let rxFloor = -Infinity;
  const send = (at: number, pts: WirePoint[], ev: IngestEvent[]): void => {
    const active = stopPressT === null || at < stopPressT;
    // Receive times never run backwards for one phone.
    const rx = Math.max(at + latencyMs, rxFloor + 1);
    rxFloor = rx;
    batches.push({
      rx,
      dev,
      sentAt: at,
      share: true,
      run: { id: runT0, active },
      driver: drivingAt(at),
      st: { fg: true, q: queue.length, bg: "always", awake: true, lastFixT },
      ev,
      pts,
    });
    lastSent = at;
  };
  for (const at of [...sendTimes].sort((a, b) => a - b)) {
    while (fi < fixes.length && fixes[fi][0] <= at) {
      lastFixT = fixes[fi][0];
      queue.push(fixes[fi++]);
    }
    while (ei < events.length && events[ei].t <= at) evQueue.push(events[ei++]);
    if (inAny(o.outages, at) || offlineAt(at)) continue;
    if (queue.length === 0 && evQueue.length === 0) {
      if (at - lastSent >= hbMs) send(at, [], []);
      continue;
    }
    // Oldest first, at most BATCH_MAX at a time; the newest fix rides along with a backlog.
    let sendAt = at;
    let ev = evQueue.splice(0);
    while (queue.length > 0 || ev.length > 0) {
      const pts = queue.splice(0, BATCH_MAX);
      if (queue.length > 0) pts.push(queue.pop() as WirePoint);
      send(sendAt, pts, ev);
      ev = [];
      sendAt += DRAIN_GAP_MS;
    }
  }

  return { dev, route, batches, fixes, departT, pressT: pressT === null ? null : runT0, arriveT, endT, mileAt, timeAtMile, stops, crawls, changes };
}

// ───────────────────────────── a phone that is not in the car ─────────────────────────────

export interface StandingOptions {
  dev: string;
  /** Where it stands. */
  lat: number;
  lon: number;
  /** It reports from here to here, epoch ms: one upload per fix, a fix every `everyS` (default 5). */
  fromT: number;
  toT: number;
  everyS?: number;
  /** Reported accuracy, metres (default 5; over 100 the engine treats the fix as coarse). */
  accuracyM?: number;
  /** Start pressed at fromT (default true: a run is active on it, as it must be to send fixes). */
  press?: boolean;
  /** Stop pressed at this time. */
  stopPressT?: number;
  driver?: string | null;
}

/**
 * An approved phone that is somewhere else, standing still with a run active: one left at
 * the garage, or waiting at the hotel. (The engine takes a second phone's fixes whenever the
 * first has been quiet for 45 s, wherever that phone is.) The fixes sit a metre or two
 * apart, at walking-pace "speeds", as a parked phone's do.
 */
export function standingPhone(o: StandingOptions): StoredBatch[] {
  const stepMs = (o.everyS ?? 5) * 1000;
  const driver = o.driver === undefined ? "Sam" : o.driver;
  const fromT = Math.round(o.fromT);
  const batches: StoredBatch[] = [];
  const message = (at: number, ev: IngestEvent[], pts: WirePoint[], lastFixT: number | null): StoredBatch => ({
    rx: at + 400,
    dev: o.dev,
    sentAt: at,
    share: true,
    run: { id: fromT, active: o.stopPressT === undefined || at < o.stopPressT },
    driver: driver === null ? null : { name: driver, since: fromT },
    st: { fg: true, q: 0, bg: "always", awake: true, lastFixT },
    ev,
    pts,
  });
  if (o.press !== false) batches.push(message(fromT, [{ t: fromT, type: "start" }], [], null));
  let n = 0;
  for (let at = fromT + stepMs; at < o.toT; at += stepMs, n++) {
    // A metre or so of wander, the same every time.
    const lat = Math.round((o.lat + ((n % 3) - 1) * 1e-5) * 1e6) / 1e6;
    const lon = Math.round((o.lon + ((n % 2) - 0.5) * 1e-5) * 1e6) / 1e6;
    batches.push(message(at, [], [[at, lat, lon, 0.3, o.accuracyM ?? 5, null, 0]], at));
  }
  if (o.stopPressT !== undefined) {
    const at = Math.round(o.stopPressT);
    batches.push(message(at, [{ t: at, type: "stop" }], [], null));
  }
  return batches.sort((a, b) => a.rx - b.rx);
}

// ───────────────────────────── delivery helpers ─────────────────────────────

/** Several phones' batches as one stream, ascending by receive time. */
export function mergeBatches(...lists: StoredBatch[][]): StoredBatch[] {
  return lists.flat().sort((a, b) => a.rx - b.rx);
}

/** Deterministic pseudo-random numbers in [0, 1). */
export function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** The same batches in a scrambled order (Fisher-Yates with a seeded generator). */
export function shuffleBatches(batches: StoredBatch[], seed: number): StoredBatch[] {
  const out = batches.slice();
  const rand = lcg(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The same batches with roughly `share` of them handed over twice (the second copy right after or later). */
export function duplicateBatches(batches: StoredBatch[], seed: number, share = 0.2): StoredBatch[] {
  const rand = lcg(seed);
  const out: StoredBatch[] = [];
  const later: StoredBatch[] = [];
  for (const b of batches) {
    out.push(b);
    if (rand() < share) {
      if (rand() < 0.5) out.push(b);
      else later.push(b);
    }
    if (later.length > 0 && rand() < 0.3) out.push(later.shift() as StoredBatch);
  }
  return out.concat(later);
}

/** Batches with every receive time moved by `ms` (a phone whose uploads arrive late). */
export function delayBatches(batches: StoredBatch[], ms: number, when: (b: StoredBatch) => boolean = () => true): StoredBatch[] {
  return batches.map((b) => (when(b) ? { ...b, rx: b.rx + ms } : b)).sort((a, b) => a.rx - b.rx);
}

/** Hands an engine its batches, in the order of the list it was given. */
export interface Player {
  /**
   * Deliver every batch received at or before `now` (for a list in receive order: it
   * stops at the first batch that is later). Returns how many were delivered.
   */
  to(now: number): number;
  /** Deliver the next `count` batches whatever their receive time (for a scrambled list). */
  step(count?: number): number;
  /** Deliver everything that is left. */
  rest(): number;
  readonly left: number;
}

export function createPlayer(engine: Pick<LiveEngine, "onBatch">, batches: StoredBatch[]): Player {
  let i = 0;
  return {
    to(now) {
      const before = i;
      while (i < batches.length && batches[i].rx <= now) engine.onBatch(batches[i++], { replay: false });
      return i - before;
    },
    step(count = 1) {
      const before = i;
      while (i < batches.length && i - before < count) engine.onBatch(batches[i++], { replay: false });
      return i - before;
    },
    rest() {
      const before = i;
      while (i < batches.length) engine.onBatch(batches[i++], { replay: false });
      return i - before;
    },
    get left() {
      return batches.length - i;
    },
  };
}
