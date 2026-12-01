import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import { requireOptionalNativeModule } from "expo";
import * as Location from "expo-location";
import * as Notifications from "expo-notifications";
import * as Speech from "expo-speech";
import { Coords, RouteObservation, SavedRoute } from "./types";
import { distanceNm, routeProgress } from "./geo";
import { ROUTE_PRESETS, routeColor } from "./routePresets";
import { CANNONBALL_CORRIDOR_NM, CANNONBALL_DESTINATION } from "./config";
import {
  Driver,
  DriverSegment,
  MILES_PER_NM,
  RouteSnapshot,
  TripStore,
  accrueSegment,
  applyFix,
  loadTrip,
  saveTrip,
  setForegroundActive,
} from "./cannonballStore";
import {
  startCannonballBackground,
  stopCannonballBackground,
} from "./cannonballBackgroundTask";
import { APP_VERSION, NOTES_VERSION } from "./changelog";
import { errText, logEvent, logFlush } from "./cannonballLog";
import {
  EMPTY_UPLINK_STATUS,
  PhoneHealth,
  UplinkContext,
  UplinkStatus,
  publicDriverName,
  tripContext,
  uplinkAlert,
  uplinkEvent,
  uplinkOfferFix,
  uplinkPersistNow,
  uplinkReady,
  uplinkSetContext,
  uplinkSetEnabled,
  uplinkStatus,
  uplinkTick,
} from "./cannonballUplink";

// --- screen awake -----------------------------------------------------------
// A run is driven with the app open and the screen on: iOS delivers locations most
// reliably that way. The keep-awake native module is in the installed build (expo ships
// expo-keep-awake), but its JS package is not a direct dependency of this app, so the
// native module is reached directly. It is null where the module is missing, and the
// try/catch keeps a surprise here from stopping the app at import time.
interface KeepAwakeModule {
  activate?: (tag: string) => unknown;
  deactivate?: (tag: string) => unknown;
}
let KeepAwake: KeepAwakeModule | null = null;
try {
  KeepAwake = requireOptionalNativeModule<KeepAwakeModule>("ExpoKeepAwake");
} catch {
  KeepAwake = null;
}
const KEEP_AWAKE_TAG = "cannonball";

/** Hold the screen on (true) or let it sleep again (false). True if the module took the call. */
function keepScreenAwake(on: boolean): boolean {
  try {
    const pending = on
      ? KeepAwake?.activate?.(KEEP_AWAKE_TAG)
      : KeepAwake?.deactivate?.(KEEP_AWAKE_TAG);
    // The native call answers with a promise; a rejection there is not worth a warning.
    Promise.resolve(pending).catch(() => {});
    return KeepAwake != null;
  } catch {
    return false;
  }
}

// --- live map helpers -------------------------------------------------------
// With no run active nothing ticks every second, so this slower timer gives the uplink
// its turn: the pre-run heartbeat that lets the server and the panel say "Armed", the
// last few fixes after Stop, and heartbeats while the app sits in the background.
const UPLINK_IDLE_TICK_MS = 15_000;

/** The location permission level, in the live map's terms. */
async function readLocationPermission(): Promise<PhoneHealth["bg"]> {
  const fg = await Location.getForegroundPermissionsAsync();
  if (fg.status !== "granted") return fg.status === "denied" ? "denied" : "unknown";
  if (fg.ios?.scope === "always") return "always";
  if (fg.ios?.scope === "whenInUse") return "wheninuse";
  const bg = await Location.getBackgroundPermissionsAsync();
  return bg.status === "granted" ? "always" : "wheninuse";
}

/** Say a live-map problem out loud and leave a notification, both best-effort. */
function announce(sentence: string): void {
  logEvent("alert", { text: sentence });
  try {
    Speech.speak(sentence);
  } catch {
    // speech is a nicety
  }
  try {
    Notifications.scheduleNotificationAsync({
      content: { title: "Cannonball live map", body: sentence, sound: true },
      trigger: null,
    }).catch(() => {});
  } catch {
    // so is the notification
  }
}

function sameLive(a: UplinkStatus, b: UplinkStatus): boolean {
  return (
    a.enabled === b.enabled &&
    a.code === b.code &&
    a.pub === b.pub &&
    a.lastOkAt === b.lastOkAt &&
    a.lastAttemptAt === b.lastAttemptAt &&
    a.lastError === b.lastError &&
    a.queued === b.queued &&
    a.sending === b.sending &&
    a.startPending === b.startPending &&
    a.startAckAt === b.startAckAt &&
    a.hidePending === b.hidePending &&
    a.hideFailed === b.hideFailed
  );
}

// --- tunables ---------------------------------------------------------------
const PACE_WINDOW_MS = 180_000; // rolling "current pace" looks back 3 min
const MIN_AVG_ELAPSED_S = 10; // don't show an average until the trip has some legs
const MIN_AVG_MILES = 0.05;
const PERSIST_EVERY_TICKS = 5; // throttle AsyncStorage writes to ~every 5 s
// Bound the conditions tilt so sparse/odd data can't wildly swing a live ETA.
const TILT_MIN = 0.8;
const TILT_MAX = 1.25;
const clampTilt = (x: number) => Math.min(TILT_MAX, Math.max(TILT_MIN, x));
// A run must be at least this substantial before it's reported as an ETA-calibration
// observation — filters out test taps and aborted starts.
const MIN_OBS_MILES = 25;
const MIN_OBS_ELAPSED_S = 30 * 60;
const METERS_PER_MILE = 1609.344;
// Activity log: while a run is active and the app is open, one line a minute says how
// many fixes the foreground watch delivered (a count, never a position). A GPS error that
// repeats (iOS can report "location unknown" every second indoors) is logged at most
// once a minute, with how many times it came.
const GPS_LOG_EVERY_MS = 60_000;

export interface CannonballRouteEta {
  id: string; // central | northern | southern
  name: string;
  color: string;
  remainingMiles: number | null;
  etaEpochMs: number | null;
  eliminated: boolean; // diverged past the corridor → frozen + grayed
  built: boolean; // false → route not built yet in the Routes panel
  // Route-mean-relative conditions tilt baked into etaEpochMs (>1 heavier, <1 lighter than
  // the other routes; ~1 / absent = no adjustment). For a small "heavier/lighter" tag.
  conditionsTilt?: number;
}

// Aggregated stats for a driver, either overall (all their legs) or last leg.
export interface DriverStat {
  miles: number;
  maxMph: number;
  elapsedSec: number;
  avgMph: number | null; // miles / elapsed (includes stops, like the trip avg)
}
export interface CannonballDriver {
  id: string;
  name: string;
  phone: string | null;
  fromContact: boolean;
  isCurrent: boolean;
  overall: DriverStat; // across every leg this driver has driven
  last: DriverStat | null; // their most recent leg (null if none yet)
}

export interface CannonballStats {
  active: boolean;
  startedAt: number | null;
  miles: number;
  maxMph: number; // trip-level top speed (statute mph)
  avgMph: number | null; // overall: miles / elapsed (includes stops)
  paceMph: number | null; // rolling last-N-minutes pace
  elapsedSec: number;
  routes: CannonballRouteEta[];
  drivers: CannonballDriver[];
  currentDriverId: string | null;
  /** Live-map upload status ("Share live" switch, what the server says, queue). */
  live: UplinkStatus;
}

export interface CannonballTracker extends CannonballStats {
  start: () => Promise<{ ok: boolean; error?: string }>;
  stop: () => void;
  reset: () => void;
  /** Flip the "Share live" switch (public live map upload). */
  setLiveEnabled: (on: boolean) => void;
  /** Add a driver to the roster. Returns the new driver's id. */
  addDriver: (name: string, phone: string | null, fromContact: boolean) => string;
  /** Remove a driver from the roster (their logged legs are kept). */
  removeDriver: (id: string) => void;
  /** Make this driver the current one — closes the open leg and opens a new one. */
  setCurrentDriver: (id: string) => void;
}

interface PaceSample {
  t: number;
  lat: number;
  lon: number;
}

const EMPTY_STATS: CannonballStats = {
  active: false,
  startedAt: null,
  miles: 0,
  maxMph: 0,
  avgMph: null,
  paceMph: null,
  elapsedSec: 0,
  routes: [],
  drivers: [],
  currentDriverId: null,
  live: EMPTY_UPLINK_STATUS,
};

// Aggregate a set of legs into one DriverStat (overall or a single last leg). An
// open leg (endedAt == null) is measured up to `now`.
function aggregateSegments(segs: DriverSegment[], now: number): DriverStat {
  let miles = 0;
  let maxMph = 0;
  let elapsedSec = 0;
  for (const s of segs) {
    miles += s.miles;
    if (s.maxMph > maxMph) maxMph = s.maxMph;
    elapsedSec += Math.max(0, ((s.endedAt ?? now) - s.startedAt) / 1000);
  }
  const avgMph =
    elapsedSec >= MIN_AVG_ELAPSED_S && miles > MIN_AVG_MILES
      ? miles / (elapsedSec / 3600)
      : null;
  return { miles, maxMph, elapsedSec, avgMph };
}

/**
 * Cannonball trip tracker. Owns a high-accuracy foreground GPS watch while a trip is
 * active, accumulating an odometer (statute miles), overall average speed, a rolling
 * "current pace", elapsed time, and a per-route ETA to the Portofino across the saved
 * NYC→LA routes. As the driver diverges from a route past the corridor, that route is
 * frozen + grayed. A 1 Hz tick decouples render rate from GPS callback rate. State is
 * persisted (shared with the background task) so a trip survives backgrounding + restart.
 */
export function useCannonballTracker(
  savedRoutes: SavedRoute[],
  /** Per-route conditions ETA multipliers (routeId → factor ≥ 1). Applied as a RELATIVE
   *  tilt (factor ÷ route-mean) so the realized GPS pace isn't double-counted. {} → off. */
  etaFactors: Record<string, number> = {},
  /** Called once at run end with a ground-truth observation for the route the driver
   *  followed (best-effort; only for a substantial run). Feeds the server's ETA calibrator. */
  onRunComplete?: (obs: RouteObservation) => void
): CannonballTracker {
  const [stats, setStats] = useState<CannonballStats>(EMPTY_STATS);

  // Running totals live in refs so the high-frequency watch callback never re-renders.
  const activeRef = useRef(false);
  const startedAtRef = useRef<number | null>(null);
  // When this session's run was stopped. A stopped run stays on the panel until the next
  // Start or Reset, and its clock has to stay stopped too (see recompute).
  const stoppedAtRef = useRef<number | null>(null);
  const milesRef = useRef(0);
  const maxMphRef = useRef(0);
  const lastCoordRef = useRef<Coords | null>(null);
  const lastFixAtRef = useRef<number | null>(null);
  const paceRef = useRef<PaceSample[]>([]);
  const routeStateRef = useRef<Record<string, RouteSnapshot>>({});
  // Driver roster + per-leg log live in refs so the high-frequency fix callback can
  // accrue to the open leg without re-rendering; recompute() derives the UI stats.
  const driversRef = useRef<Driver[]>([]);
  const segmentsRef = useRef<DriverSegment[]>([]);
  const currentDriverIdRef = useRef<string | null>(null);
  const subRef = useRef<Location.LocationSubscription | null>(null);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const tickCountRef = useRef(0);

  // Augmented polylines (each saved route + the Portofino as a final vertex), kept in a
  // ref so the tick reads the latest without being a dependency. Routes are matched to
  // ROUTE_PRESETS so unbuilt routes still show as rows.
  const augRoutesRef = useRef<
    { id: string; name: string; color: string; poly: Coords[] | null }[]
  >([]);
  const augRoutes = useMemo(() => {
    const dest = { lat: CANNONBALL_DESTINATION.lat, lon: CANNONBALL_DESTINATION.lon };
    return ROUTE_PRESETS.map((p) => {
      const built = savedRoutes.find((r) => r.id === p.id);
      return {
        id: p.id,
        name: p.name,
        color: routeColor(p.id),
        poly: built ? [...built.polyline, dest] : null,
      };
    });
  }, [savedRoutes]);
  useEffect(() => {
    augRoutesRef.current = augRoutes;
  }, [augRoutes]);
  // Latest conditions factors in a ref so the 1 Hz tick reads them without re-arming.
  const etaFactorsRef = useRef<Record<string, number>>(etaFactors);
  useEffect(() => {
    etaFactorsRef.current = etaFactors;
  }, [etaFactors]);
  // Latest run-complete callback + saved routes in refs so stop() (not high-frequency) can
  // emit an observation without re-arming the GPS watch or re-creating itself.
  const onRunCompleteRef = useRef(onRunComplete);
  useEffect(() => {
    onRunCompleteRef.current = onRunComplete;
  }, [onRunComplete]);
  const savedRoutesRef = useRef<SavedRoute[]>(savedRoutes);
  useEffect(() => {
    savedRoutesRef.current = savedRoutes;
  }, [savedRoutes]);

  // Route rows to show before a run produces live ones (so the panel always lists the 3
  // routes, with "—" ETAs and a "not built" hint where applicable).
  const previewRoutes = useMemo<CannonballRouteEta[]>(
    () =>
      augRoutes.map((r) => ({
        id: r.id,
        name: r.name,
        color: r.color,
        remainingMiles: null,
        etaEpochMs: null,
        eliminated: false,
        built: r.poly != null,
      })),
    [augRoutes]
  );

  const persist = useCallback(async () => {
    const trip: TripStore = {
      active: activeRef.current,
      startedAt: startedAtRef.current,
      miles: milesRef.current,
      maxMph: maxMphRef.current,
      lastCoord: lastCoordRef.current,
      lastFixAt: lastFixAtRef.current,
      routeState: routeStateRef.current,
      drivers: driversRef.current,
      segments: segmentsRef.current,
      currentDriverId: currentDriverIdRef.current,
    };
    await saveTrip(trip);
  }, []);

  // --- live map uplink ------------------------------------------------------
  // cannonballUplink.ts does the queueing and sending. The hook only tells it what it
  // cannot find out for itself (the run, the driver, the app's state) and gives it turns.
  const locationPermissionRef = useRef<PhoneHealth["bg"]>("unknown");
  const awakeRef = useRef(false);
  // Activity log: the permission level last logged, and the foreground fixes since the
  // last "gps" line.
  const loggedPermissionRef = useRef<PhoneHealth["bg"] | "error" | null>(null);
  const gpsLogRef = useRef({ at: 0, n: 0, acc: null as number | null, lastT: null as number | null });
  const gpsErrorRef = useRef({ reason: "", at: 0, repeats: 0 });

  const logGpsError = useCallback((reason: unknown) => {
    const text = typeof reason === "string" ? reason : errText(reason);
    const last = gpsErrorRef.current;
    const now = Date.now();
    if (text === last.reason && now - last.at < GPS_LOG_EVERY_MS) {
      last.repeats += 1;
      return;
    }
    const same = text === last.reason;
    logEvent("gps-error", {
      reason: text,
      // how many more times this reason came since its last line
      repeats: same && last.repeats ? last.repeats : undefined,
      // a different reason: how many more times the previous one came
      prev: !same && last.repeats ? last.reason : undefined,
      prevRepeats: !same && last.repeats ? last.repeats : undefined,
    });
    gpsErrorRef.current = { reason: text, at: now, repeats: 0 };
  }, []);

  const refreshPermission = useCallback(async () => {
    try {
      const level = await readLocationPermission();
      if (level !== loggedPermissionRef.current) {
        logEvent("permission", { level, was: loggedPermissionRef.current ?? undefined });
        loggedPermissionRef.current = level;
      }
      locationPermissionRef.current = level;
    } catch (e) {
      // keep the last answer (Expo Go cannot report the background permission)
      if (loggedPermissionRef.current !== "error") {
        logEvent("permission", { err: errText(e) });
        loggedPermissionRef.current = "error";
      }
    }
  }, []);

  // `fg` can be passed by a caller that already knows the state the app is moving to.
  // Start, Stop and the driver switch call this mid-way through their own work, so it
  // must never throw into them.
  const syncUplink = useCallback(
    (now: number, fg: boolean = AppState.currentState === "active") => {
      try {
        const context: UplinkContext = {
          ...tripContext({
            active: activeRef.current,
            startedAt: startedAtRef.current,
            drivers: driversRef.current,
            segments: segmentsRef.current,
            currentDriverId: currentDriverIdRef.current,
          }),
          fg,
          bg: locationPermissionRef.current,
          awake: fg && awakeRef.current,
          app: NOTES_VERSION,
        };
        uplinkSetContext(context, now);
      } catch {
        // the live map must never disturb the trip tracker
      }
    },
    []
  );

  // Copy the uplink's status into state (only when it changed) so the panel re-renders.
  const refreshLive = useCallback(() => {
    const live = uplinkStatus();
    setStats((s) => (sameLive(s.live, live) ? s : { ...s, live }));
  }, []);

  // One turn for the uplink: fresh context, a chance to send, and the in-car alert.
  const pumpUplink = useCallback(
    (now: number) => {
      try {
        syncUplink(now);
        void uplinkTick(now).then(refreshLive);
        const sentence = uplinkAlert(now);
        if (sentence) announce(sentence);
      } catch {
        // the live map must never disturb the trip tracker
      }
    },
    [syncUplink, refreshLive]
  );

  // Fold a fix into the odometer (foreground path). Mirrors the background task.
  const onFix = useCallback((loc: Location.LocationObject) => {
    if (!activeRef.current) return;
    const gps = gpsLogRef.current;
    gps.n += 1;
    gps.acc = typeof loc.coords.accuracy === "number" ? loc.coords.accuracy : null;
    gps.lastT = loc.timestamp;
    // Live map: a second feed of the same fix (the uplink does its own sampling).
    uplinkOfferFix(
      {
        t: loc.timestamp,
        lat: loc.coords.latitude,
        lon: loc.coords.longitude,
        speed: loc.coords.speed,
        accuracy: loc.coords.accuracy,
        heading: loc.coords.heading,
      },
      false
    );
    const r = applyFix(lastCoordRef.current, lastFixAtRef.current, {
      lat: loc.coords.latitude,
      lon: loc.coords.longitude,
      t: loc.timestamp,
      accuracyM: loc.coords.accuracy,
    });
    lastCoordRef.current = r.coord;
    lastFixAtRef.current = r.fixAt;
    milesRef.current += r.added;
    if (r.mph > maxMphRef.current) maxMphRef.current = r.mph;
    // Attribute miles/top-speed to the open driver leg (if a driver is set).
    accrueSegment(segmentsRef.current, currentDriverIdRef.current, r.added, r.mph);
    const buf = paceRef.current;
    buf.push({ t: loc.timestamp, lat: r.coord.lat, lon: r.coord.lon });
    const cutoff = loc.timestamp - PACE_WINDOW_MS;
    while (buf.length > 2 && buf[0].t < cutoff) buf.shift();
  }, []);

  // Recompute derived stats from refs and push to state. Runs at 1 Hz while active.
  const recompute = useCallback(() => {
    const now = Date.now();
    // Live map: this 1 Hz tick is what drives uploads and heartbeats while a run is active.
    pumpUplink(now);
    // Activity log: the foreground watch's fixes over the last minute (count, not where).
    const gps = gpsLogRef.current;
    if (activeRef.current && now - gps.at >= GPS_LOG_EVERY_MS) {
      if (gps.at > 0) {
        logEvent("gps", {
          n: gps.n,
          acc: gps.acc != null ? Math.round(gps.acc) : null,
          ageS: gps.lastT != null ? Math.round((now - gps.lastT) / 1000) : null,
        });
      }
      gpsLogRef.current = { at: now, n: 0, acc: gps.acc, lastT: gps.lastT };
    }
    const startedAt = startedAtRef.current;
    const miles = milesRef.current;
    // A stopped run is measured up to its Stop, not up to now. Picking or adding a driver
    // after the finish also comes through here, and it must not move the final time (or
    // the average, which follows from it).
    const clockEnd = activeRef.current ? now : stoppedAtRef.current ?? now;
    const elapsedSec = startedAt ? Math.max(0, (clockEnd - startedAt) / 1000) : 0;
    const avgMph =
      elapsedSec >= MIN_AVG_ELAPSED_S && miles > MIN_AVG_MILES
        ? miles / (elapsedSec / 3600)
        : null;

    // Rolling pace over the buffer window.
    const buf = paceRef.current;
    let paceMph: number | null = null;
    if (buf.length >= 2) {
      const spanH = (buf[buf.length - 1].t - buf[0].t) / 3_600_000;
      if (spanH > 5 / 3600) {
        let nm = 0;
        for (let i = 1; i < buf.length; i++) {
          nm += distanceNm(buf[i - 1], buf[i]);
        }
        const mi = nm * MILES_PER_NM;
        if (mi > 0.02) paceMph = mi / spanH;
      }
    }

    // Per-route ETA + divergence.
    const pos = lastCoordRef.current;
    // Conditions tilt reference: scale each route's remaining ETA by how its learned
    // traffic/weather compares to the others (factor ÷ route-mean). The realized avgMph
    // already embeds AVERAGE conditions, so only the deviation adjusts it — no double-count.
    // Sparse/equal data → all factors ≈ mean → tilt ≈ 1 → unchanged (today's behavior).
    const factors = etaFactorsRef.current;
    const builtFactors = augRoutesRef.current
      .filter((rt) => rt.poly != null)
      .map((rt) => factors[rt.id])
      .filter((f): f is number => typeof f === "number" && isFinite(f));
    const meanFactor = builtFactors.length
      ? builtFactors.reduce((a, b) => a + b, 0) / builtFactors.length
      : 1;
    const routes: CannonballRouteEta[] = augRoutesRef.current.map((r) => {
      if (!r.poly) {
        return {
          id: r.id,
          name: r.name,
          color: r.color,
          remainingMiles: null,
          etaEpochMs: null,
          eliminated: false,
          built: false,
        };
      }
      const prev = routeStateRef.current[r.id] ?? {
        eliminated: false,
        nearestIdx: 0,
        remainingMiles: null,
        etaEpochMs: null,
      };
      // Frozen once eliminated — keep the values captured at the decision point.
      if (prev.eliminated || !pos) {
        routeStateRef.current[r.id] = prev;
        return {
          id: r.id,
          name: r.name,
          color: r.color,
          remainingMiles: prev.remainingMiles,
          etaEpochMs: prev.etaEpochMs,
          eliminated: prev.eliminated,
          built: true,
        };
      }
      const p = routeProgress(r.poly, pos, prev.nearestIdx);
      const remainingMiles = p.remainingNm * MILES_PER_NM;
      const relFactor =
        meanFactor > 0 ? clampTilt((factors[r.id] ?? meanFactor) / meanFactor) : 1;
      const etaEpochMs =
        avgMph && avgMph > 1
          ? now + (remainingMiles / avgMph) * 3_600_000 * relFactor
          : null;
      const eliminated = p.offRouteNm > CANNONBALL_CORRIDOR_NM;
      const snap: RouteSnapshot = {
        eliminated,
        nearestIdx: p.nearestIdx,
        remainingMiles,
        etaEpochMs,
      };
      routeStateRef.current[r.id] = snap;
      return {
        id: r.id,
        name: r.name,
        color: r.color,
        remainingMiles,
        etaEpochMs,
        eliminated,
        built: true,
        conditionsTilt: relFactor,
      };
    });

    // Per-driver stats: overall (all their legs) + their most recent leg. The open
    // leg is measured up to `now` via aggregateSegments.
    const allSegs = segmentsRef.current;
    const drivers: CannonballDriver[] = driversRef.current.map((d) => {
      const segs = allSegs.filter((s) => s.driverId === d.id);
      const lastSeg = segs.length ? segs[segs.length - 1] : null;
      return {
        id: d.id,
        name: d.name,
        phone: d.phone,
        fromContact: d.fromContact,
        isCurrent: d.id === currentDriverIdRef.current,
        overall: aggregateSegments(segs, now),
        last: lastSeg ? aggregateSegments([lastSeg], now) : null,
      };
    });

    setStats({
      active: activeRef.current,
      startedAt,
      miles,
      maxMph: maxMphRef.current,
      avgMph,
      paceMph,
      elapsedSec,
      routes,
      drivers,
      currentDriverId: currentDriverIdRef.current,
      live: uplinkStatus(),
    });

    // Throttled persistence so a long trip isn't writing every second.
    tickCountRef.current += 1;
    if (tickCountRef.current % PERSIST_EVERY_TICKS === 0) void persist();
  }, [persist, pumpUplink]);

  const startTick = useCallback(() => {
    if (tickRef.current) return;
    recompute();
    tickRef.current = setInterval(recompute, 1000);
  }, [recompute]);

  const stopTick = useCallback(() => {
    if (tickRef.current) clearInterval(tickRef.current);
    tickRef.current = null;
  }, []);

  const startWatch = useCallback(async () => {
    if (subRef.current) return;
    try {
      subRef.current = await Location.watchPositionAsync(
        {
          accuracy: Location.Accuracy.High,
          timeInterval: 1000,
          distanceInterval: 10,
        },
        onFix,
        // iOS reports a watch error here (location turned off, say). Logged only.
        logGpsError
      );
      logEvent("gps-watch", { on: true });
    } catch (e) {
      logEvent("gps-watch", { on: false, err: errText(e) });
      throw e;
    }
  }, [onFix, logGpsError]);

  const stopWatch = useCallback(() => {
    if (subRef.current) logEvent("gps-watch", { on: false });
    subRef.current?.remove();
    subRef.current = null;
  }, []);

  // --- driver legs + roster -------------------------------------------------
  const closeOpenSegment = useCallback((at: number) => {
    const segs = segmentsRef.current;
    const open = segs.length ? segs[segs.length - 1] : null;
    if (open && open.endedAt == null) open.endedAt = at;
  }, []);
  const openSegment = useCallback((driverId: string, at: number) => {
    segmentsRef.current.push({
      driverId,
      startedAt: at,
      endedAt: null,
      miles: 0,
      maxMph: 0,
    });
  }, []);

  const addDriver = useCallback(
    (name: string, phone: string | null, fromContact: boolean): string => {
      const id = `${Date.now().toString(36)}${Math.floor(
        Math.random() * 1e6
      ).toString(36)}`;
      const clean = name.trim() || phone?.trim() || "Driver";
      driversRef.current = [
        ...driversRef.current,
        { id, phone: phone?.trim() || null, name: clean, fromContact },
      ];
      void persist();
      recompute();
      return id;
    },
    [persist, recompute]
  );

  const setCurrentDriver = useCallback(
    (id: string) => {
      if (currentDriverIdRef.current === id) return;
      const now = Date.now();
      closeOpenSegment(now);
      currentDriverIdRef.current = id;
      // Only open a live leg while a run is active — otherwise the leg opens when the
      // trip starts, so a leg's elapsed time reflects real driving, not idle time.
      if (activeRef.current) openSegment(id, now);
      // Live map: say who took the wheel, by first name only (the roster falls back to a
      // phone number when a driver is not in Contacts; publicDriverName never passes one).
      const roster = driversRef.current.find((d) => d.id === id);
      logEvent("driver", {
        name: roster ? publicDriverName(roster.name) : null,
        run: activeRef.current ? startedAtRef.current : undefined,
      });
      if (roster) {
        syncUplink(now);
        void uplinkEvent({ t: now, type: "driver", name: publicDriverName(roster.name) });
      }
      void persist();
      recompute();
    },
    [persist, recompute, closeOpenSegment, openSegment, syncUplink]
  );

  const removeDriver = useCallback(
    (id: string) => {
      driversRef.current = driversRef.current.filter((d) => d.id !== id);
      if (currentDriverIdRef.current === id) {
        closeOpenSegment(Date.now());
        currentDriverIdRef.current = null;
      }
      void persist();
      recompute();
    },
    [persist, recompute, closeOpenSegment]
  );

  const start = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    if (activeRef.current) {
      // A run is already under way. Normally there is then nothing to do (the steps below
      // do nothing when they are already running). The case that matters is a Start that
      // failed half-way: the run was marked active, saved and reported to the server, and
      // then the GPS watch could not be started. The panel still shows Start, and pressing
      // it again must finish that job, with the run's original start time, rather than
      // answer "ok" and leave a run with no watch, no tick and no miles.
      logEvent("start", { again: true, run: startedAtRef.current });
      await setForegroundActive(true);
      await startWatch();
      startTick();
      void startCannonballBackground()
        .then(refreshPermission)
        .catch(() => {});
      return { ok: true };
    }
    const perm = await Location.requestForegroundPermissionsAsync();
    if (perm.status !== "granted") {
      logEvent("start", { ok: false, perm: perm.status });
      return { ok: false, error: "Location permission is required to start." };
    }

    activeRef.current = true;
    startedAtRef.current = Date.now();
    stoppedAtRef.current = null;
    milesRef.current = 0;
    maxMphRef.current = 0;
    lastCoordRef.current = null;
    lastFixAtRef.current = null;
    paceRef.current = [];
    routeStateRef.current = {};
    tickCountRef.current = 0;
    // Fresh per-trip leg log; the driver roster + current selection carry over.
    segmentsRef.current = [];
    if (currentDriverIdRef.current)
      openSegment(currentDriverIdRef.current, startedAtRef.current);

    // A run is driven with the screen on (see keepScreenAwake above).
    awakeRef.current = keepScreenAwake(true);
    gpsLogRef.current = { at: startedAtRef.current, n: 0, acc: null, lastT: null };
    const firstDriver = driversRef.current.find((d) => d.id === currentDriverIdRef.current);
    logEvent("start", {
      run: startedAtRef.current,
      driver: firstDriver ? publicDriverName(firstDriver.name) : null,
      awake: awakeRef.current,
    });
    // Live map: the Start press goes out at once, before the first fix arrives.
    syncUplink(startedAtRef.current);
    void uplinkEvent({ t: startedAtRef.current, type: "start" });

    await setForegroundActive(true);
    await persist();
    await startWatch();
    startTick();
    // Best-effort background tracking (EAS build only; no-ops/ fails quietly in Expo Go).
    // It may ask for "Always", so re-read the permission level for the live map after.
    void startCannonballBackground()
      .then(refreshPermission)
      .catch(() => {});
    return { ok: true };
  }, [persist, startWatch, startTick, openSegment, syncUplink, refreshPermission]);

  const stop = useCallback(() => {
    const wasActive = activeRef.current;
    activeRef.current = false;
    stopWatch();
    stopTick();
    closeOpenSegment(Date.now()); // finalize the driver's current leg
    void setForegroundActive(false);
    void stopCannonballBackground();
    void persist();
    // Live map: the Stop press goes out at once, with whatever fixes are still queued
    // (near the hotel it is one of the things that marks the finish). The slow uplink
    // timer sends the rest now that the 1 Hz tick has stopped.
    logEvent("stop", {
      run: startedAtRef.current ?? undefined,
      wasActive,
      miles: Math.round(milesRef.current * 100) / 100,
      elapsedS:
        wasActive && startedAtRef.current
          ? Math.round((Date.now() - startedAtRef.current) / 1000)
          : undefined,
    });
    if (wasActive) {
      const stoppedAt = Date.now();
      // The run's clock ends here (recompute measures a stopped run up to this).
      stoppedAtRef.current = stoppedAt;
      syncUplink(stoppedAt);
      void uplinkEvent({ t: stoppedAt, type: "stop" }).then(refreshLive);
    }
    keepScreenAwake(false);
    awakeRef.current = false;
    // Report a ground-truth observation for the route the driver followed (the built route
    // they progressed furthest along) — best-effort, and only for a substantial run so a test
    // tap isn't logged. The server derives the free-flow baseline from the route's stored
    // duration × the driven fraction (`miles`), so we only send observed time + distance.
    // Only for the Stop that ended the run: a second Stop (two confirmations answered one
    // after the other) must not report the same run again, with a longer time.
    try {
      const startedAt = startedAtRef.current;
      const miles = milesRef.current;
      const elapsedSec = startedAt ? (Date.now() - startedAt) / 1000 : 0;
      const cb = onRunCompleteRef.current;
      if (
        wasActive &&
        cb &&
        startedAt &&
        elapsedSec >= MIN_OBS_ELAPSED_S &&
        miles >= MIN_OBS_MILES
      ) {
        let bestId: string | null = null;
        let bestProgress = 0;
        for (const sr of savedRoutesRef.current) {
          const totalMiles = sr.distanceMeters / METERS_PER_MILE;
          const remaining = routeStateRef.current[sr.id]?.remainingMiles;
          if (!(totalMiles > 0) || remaining == null) continue;
          const progress = Math.min(1, Math.max(0, (totalMiles - remaining) / totalMiles));
          if (progress > bestProgress) {
            bestProgress = progress;
            bestId = sr.id;
          }
        }
        if (bestId && bestProgress > 0) {
          cb({
            routeId: bestId,
            departISO: new Date(startedAt).toISOString(),
            observedSec: elapsedSec,
            miles,
          });
        }
      }
    } catch {
      // best-effort: calibration reporting must never interfere with stopping the run
    }
    // Freeze the readout in place (keep miles/avg/routes/driver stats visible).
    setStats((s) => ({ ...s, active: false }));
  }, [stopWatch, stopTick, persist, closeOpenSegment, syncUplink, refreshLive]);

  const reset = useCallback(() => {
    const hadRun = startedAtRef.current != null;
    logEvent("reset", {
      run: startedAtRef.current ?? undefined,
      wasActive: activeRef.current,
      miles: Math.round(milesRef.current * 100) / 100,
    });
    activeRef.current = false;
    stopWatch();
    stopTick();
    startedAtRef.current = null;
    stoppedAtRef.current = null;
    milesRef.current = 0;
    maxMphRef.current = 0;
    lastCoordRef.current = null;
    lastFixAtRef.current = null;
    paceRef.current = [];
    routeStateRef.current = {};
    // Wipe this trip's legs but KEEP the driver roster + current selection across a
    // reset (the people don't change between runs).
    segmentsRef.current = [];
    void setForegroundActive(false);
    void stopCannonballBackground();
    void persist();
    // Live map: tell the server the run was wiped (it decides what that means publicly).
    if (hadRun) {
      const resetAt = Date.now();
      syncUplink(resetAt);
      void uplinkEvent({ t: resetAt, type: "reset" });
    }
    keepScreenAwake(false);
    awakeRef.current = false;
    recompute();
  }, [stopWatch, stopTick, persist, recompute, syncUplink]);

  // The "Share live" switch. Off by default; turning it off mid-run hides the car.
  const setLiveEnabled = useCallback(
    (on: boolean) => {
      const now = Date.now();
      logEvent("share", { on, run: activeRef.current ? startedAtRef.current : undefined });
      // Fresh context first: the message that registers this phone carries run and driver,
      // and when a run is already under way the uplink reports its Start press from it.
      syncUplink(now);
      // Optimistic, so the switch does not bounce back while the setting is being saved.
      // Switching off owes the server a "hide" message, and that is shown as owed from
      // this moment: the panel must not read a plain "Off" before the server has it (with
      // no run active nothing else refreshes the status until that request settles, which
      // on a dead connection takes 12 s).
      setStats((s) => ({
        ...s,
        live: {
          ...s.live,
          enabled: on,
          hidePending: on ? false : s.live.enabled || s.live.hidePending,
          hideFailed: false,
        },
      }));
      void uplinkSetEnabled(on, now).then(refreshLive);
    },
    [syncUplink, refreshLive]
  );

  // Re-arm running totals from a persisted trip (resume after restart, or reload the
  // background-accumulated miles when returning to the foreground).
  const rearmFromStore = useCallback(async () => {
    const trip = await loadTrip();
    if (!trip.active) return false;
    startedAtRef.current = trip.startedAt;
    milesRef.current = trip.miles;
    maxMphRef.current = trip.maxMph ?? 0;
    lastCoordRef.current = trip.lastCoord;
    lastFixAtRef.current = trip.lastFixAt;
    routeStateRef.current = trip.routeState ?? {};
    driversRef.current = trip.drivers ?? [];
    segmentsRef.current = trip.segments ?? [];
    currentDriverIdRef.current = trip.currentDriverId ?? null;
    activeRef.current = true;
    return true;
  }, []);

  // Mount: resume an in-progress trip if one was persisted; always restore the
  // driver roster + their logged legs so stats survive an app restart even when no
  // run is currently active.
  useEffect(() => {
    let cancelled = false;
    // Live map: show the saved switch and device code as soon as they have been read. The
    // only other refresh waits for the first upload to be answered, which on a weak signal
    // takes up to 12 s; until then the panel would read "Off" with sharing on, and a Start
    // pressed in that time would be told that the run will not be shown.
    void uplinkReady().then(() => {
      if (!cancelled) refreshLive();
    });
    (async () => {
      const trip = await loadTrip();
      if (cancelled) return;
      // Activity log: this runtime's first word. "background" here means iOS relaunched
      // the app for a location (it was killed, or never opened since the phone started).
      logEvent("app-open", {
        state: AppState.currentState,
        notes: NOTES_VERSION,
        build: APP_VERSION,
        run: trip.startedAt ?? undefined,
        active: trip.active === true,
        miles: Math.round((trip.miles ?? 0) * 100) / 100,
      });
      driversRef.current = trip.drivers ?? [];
      segmentsRef.current = trip.segments ?? [];
      currentDriverIdRef.current = trip.currentDriverId ?? null;
      maxMphRef.current = trip.maxMph ?? 0;
      void refreshPermission();
      if (trip.active) {
        startedAtRef.current = trip.startedAt;
        milesRef.current = trip.miles;
        lastCoordRef.current = trip.lastCoord;
        lastFixAtRef.current = trip.lastFixAt;
        routeStateRef.current = trip.routeState ?? {};
        activeRef.current = true;
        awakeRef.current = keepScreenAwake(true);
        if (AppState.currentState === "active") {
          await setForegroundActive(true);
          await startWatch();
          startTick();
        } else {
          // iOS relaunched the app in the background (a location woke it mid-run). The
          // foreground watch is not running, so the background task must keep counting:
          // make sure the flag does not say otherwise (a previous process may have been
          // killed while it was true). The AppState "active" handler below takes over
          // (claims the flag, starts the watch and the tick) when the app is opened.
          await setForegroundActive(false);
          // Live map: no tick is running, so hand the uplink the run and driver now.
          pumpUplink(Date.now());
        }
        void startCannonballBackground();
      } else {
        // Surface the restored roster (recompute otherwise only ticks while active).
        // This also gives the live map its first turn (the "Armed" heartbeat).
        recompute();
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Foreground/background handoff: while backgrounded the watch is removed and the
  // background task accumulates; on return we reload its progress and resume the watch.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      logEvent("app-state", { state: next, run: activeRef.current ? startedAtRef.current : undefined });
      // Live map first (it applies with or without a run, and never throws).
      try {
        const now = Date.now();
        if (next === "active") {
          void refreshPermission();
          if (activeRef.current) awakeRef.current = keepScreenAwake(true);
          // With a run active the tick restarted below does this every second.
          else pumpUplink(now);
        } else {
          // Tell the uplink the app left the foreground, and make its queue durable in
          // case iOS ends the app while it is in the background (the log's lines too).
          syncUplink(now, false);
          void uplinkPersistNow();
          logFlush();
        }
      } catch {
        // the live map must never disturb the handoff below
      }
      if (!activeRef.current) return;
      if (next === "active") {
        (async () => {
          await rearmFromStore();
          await setForegroundActive(true);
          await startWatch();
          startTick();
        })();
      } else {
        stopWatch();
        stopTick();
        lastFixAtRef.current = null; // force a fresh anchor when we resume
        void setForegroundActive(false);
        void persist();
      }
    });
    return () => subscription.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Unmount: drop the watch + tick but leave the background task running and the FG flag
  // cleared so background accumulation can take over if the app keeps living.
  useEffect(() => {
    return () => {
      stopWatch();
      stopTick();
      void setForegroundActive(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Live map: the slow timer for whenever the 1 Hz tick is not running (see
  // UPLINK_IDLE_TICK_MS). The uplink decides for itself whether anything is due.
  useEffect(() => {
    const timer = setInterval(() => {
      if (tickRef.current) return; // the 1 Hz tick is already giving the uplink its turns
      pumpUplink(Date.now());
    }, UPLINK_IDLE_TICK_MS);
    return () => clearInterval(timer);
  }, [pumpUplink]);

  return {
    ...stats,
    routes: stats.routes.length ? stats.routes : previewRoutes,
    start,
    stop,
    reset,
    setLiveEnabled,
    addDriver,
    removeDriver,
    setCurrentDriver,
  };
}
