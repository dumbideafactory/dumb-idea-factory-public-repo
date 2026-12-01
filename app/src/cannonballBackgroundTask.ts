import * as TaskManager from "expo-task-manager";
import * as Location from "expo-location";
import {
  accrueSegment,
  applyFix,
  isForegroundActive,
  loadTrip,
  saveTrip,
} from "./cannonballStore";
import { errText, logEvent, logFlush } from "./cannonballLog";
import type { LogFields } from "./cannonballLog";
import { uplinkOfferFix, uplinkTick } from "./cannonballUplink";

// Background odometer for a Cannonball run. While the phone is locked / the app is
// backgrounded, iOS/Android wake us on movement; each delivered batch appends distance
// to the persisted trip so miles keep accruing with the screen off. While the app is
// foreground-active the hook's watch owns accumulation (FG flag set) and we skip, so a
// fix is never counted twice.
//
// NOTE: background location only runs in a custom dev/EAS build — NOT in Expo Go.
// Defining the task + the start/stop helpers is safe to import in Expo Go (it just won't
// deliver background updates there); foreground tracking still works.
//
// Wake-ups go to the phone's activity log (cannonballLog.ts): how many fixes iOS delivered
// and what the odometer did with them. Counts and times only, never a position (the uplink
// logs the fixes it keeps, and only while Share live is on).

export const BG_CANNONBALL_TASK = "flightradius-bg-cannonball";

// How long the task waits for a live-map upload it started before returning anyway.
// (The request itself gives up after 12 s; this only bounds a promise that never settles.)
const UPLINK_WAIT_MS = 15_000;

/** Resolves when `work` settles or after `ms`, whichever is first. Never rejects. */
function settledWithin(work: Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    work.then(done, done);
  });
}

// Activity log. While the app is open iOS still wakes this task for every fix (about once
// a second at speed) and the foreground watch counts those miles, so those wakes are summed
// into one line a minute. Every other wake (the app in the background, no run, an error)
// gets a line of its own: those are the ones that say what happened while nobody looked.
const FG_WAKES_LOG_EVERY_MS = 60_000;

interface WakeTally {
  since: number;
  wakes: number;
  fixes: number;
  first: number | null;
  last: number | null;
  acc: number | null;
}

let fgTally: WakeTally | null = null;

/** Write the foreground wakes summed so far (the app has left the foreground, or a minute is up). */
function flushForegroundWakes(): void {
  const tally = fgTally;
  fgTally = null;
  if (!tally || tally.wakes === 0) return;
  logEvent("bg-wake", {
    odo: "fg",
    wakes: tally.wakes,
    n: tally.fixes,
    first: tally.first,
    last: tally.last,
    acc: tally.acc,
  });
}

/** One wake for the log: summed while the app is open, a line of its own otherwise. */
function logWake(fields: LogFields & { odo: string; n: number }, now: number): void {
  if (fields.odo !== "fg") {
    flushForegroundWakes(); // what was summed so far goes first, in order
    logEvent("bg-wake", fields);
    return;
  }
  const tally = fgTally ?? { since: now, wakes: 0, fixes: 0, first: null, last: null, acc: null };
  tally.wakes += 1;
  tally.fixes += fields.n;
  if (tally.first == null && typeof fields.first === "number") tally.first = fields.first;
  if (typeof fields.last === "number") tally.last = fields.last;
  if (typeof fields.acc === "number" && (tally.acc == null || fields.acc < tally.acc)) {
    tally.acc = fields.acc;
  }
  fgTally = tally;
  if (now - tally.since >= FG_WAKES_LOG_EVERY_MS || now < tally.since) flushForegroundWakes();
}

/** The best (smallest) horizontal accuracy in a delivery, in metres, or null. */
function bestAccuracy(locs: Location.LocationObject[]): number | null {
  let best: number | null = null;
  for (const l of locs) {
    const a = l?.coords?.accuracy;
    if (typeof a === "number" && a >= 0 && (best == null || a < best)) best = a;
  }
  return best == null ? null : Math.round(best);
}

TaskManager.defineTask(BG_CANNONBALL_TASK, async ({ data, error }) => {
  if (error) {
    flushForegroundWakes();
    logEvent("bg-wake", { err: errText((error as any)?.message ?? error) });
    logFlush();
    return;
  }
  const locs = (data as any)?.locations as Location.LocationObject[] | undefined;
  if (!locs?.length) {
    flushForegroundWakes();
    logEvent("bg-wake", { n: 0 });
    logFlush();
    return;
  }
  const wokeAt = Date.now();
  // What the odometer did with this delivery, for the log line written at the end.
  let odo = "error";
  let added = 0;
  // Live map: hand every delivered fix to the uplink and let it send. This sits BEFORE the
  // foreground check below because iOS delivers to this task in every app state, which
  // makes it the one upload path that keeps working whether the app is open, locked or
  // was relaunched in the background. The uplink is started here but not awaited here:
  // the odometer below must never wait on the network (or on a bug in the uplink). The
  // `finally` at the bottom keeps the task alive until the upload has settled.
  let upload: Promise<void> | null = null;
  try {
    for (const l of locs) {
      uplinkOfferFix(
        {
          t: l.timestamp,
          lat: l.coords.latitude,
          lon: l.coords.longitude,
          speed: l.coords.speed,
          accuracy: l.coords.accuracy,
          heading: l.coords.heading,
        },
        true
      );
    }
    // Refreshes the run/driver context from storage when nobody has set it lately (as in
    // a runtime iOS just started), then sends if something is due.
    upload = uplinkTick(Date.now());
  } catch {
    // The uplink must never get in the way of the odometer below.
  }
  try {
    // Foreground watch is the accumulator while the app is active — don't double count.
    if (await isForegroundActive()) {
      odo = "fg";
      return;
    }
    const trip = await loadTrip();
    if (!trip.active) {
      odo = "no-run";
      return;
    }
    let { lastCoord, lastFixAt, miles, maxMph } = trip;
    const segments = trip.segments;
    for (const l of locs) {
      const r = applyFix(lastCoord, lastFixAt, {
        lat: l.coords.latitude,
        lon: l.coords.longitude,
        t: l.timestamp,
        accuracyM: l.coords.accuracy,
      });
      lastCoord = r.coord;
      lastFixAt = r.fixAt;
      miles += r.added;
      if (r.mph > maxMph) maxMph = r.mph;
      // Attribute miles/top-speed to the open driver leg (if a driver is set).
      accrueSegment(segments, trip.currentDriverId, r.added, r.mph);
    }
    await saveTrip({ ...trip, miles, maxMph, lastCoord, lastFixAt, segments });
    odo = "counted";
    added = miles - trip.miles;
  } catch {
    // Best-effort: a background task must never throw.
  } finally {
    // Runs after the early returns above too. settledWithin never rejects.
    if (upload) await settledWithin(upload, UPLINK_WAIT_MS);
    // Activity log. The flush puts the line on disk before iOS suspends us.
    try {
      const first = locs[0]?.timestamp;
      const last = locs[locs.length - 1]?.timestamp;
      logWake(
        {
          n: locs.length,
          first: typeof first === "number" ? Math.round(first) : null,
          last: typeof last === "number" ? Math.round(last) : null,
          acc: bestAccuracy(locs),
          odo,
          mi: odo === "counted" ? Math.round(added * 1000) / 1000 : undefined,
          ms: Date.now() - wokeAt,
        },
        Date.now()
      );
      logFlush();
    } catch {
      // the log never throws, and if it did it must not fail the task
    }
  }
});

/** Request "Always" location and start background updates for the in-progress trip. */
export async function startCannonballBackground(): Promise<{
  ok: boolean;
  error?: string;
}> {
  try {
    const fg = await Location.requestForegroundPermissionsAsync();
    if (fg.status !== "granted") {
      logEvent("bg-start", { ok: false, fg: fg.status });
      return { ok: false, error: "Location permission is required." };
    }
    const bg = await Location.requestBackgroundPermissionsAsync();
    if (bg.status !== "granted") {
      logEvent("bg-start", { ok: false, bg: bg.status });
      return {
        ok: false,
        error: "Allow location “Always” to keep tracking while the screen is off.",
      };
    }
    const already = await Location.hasStartedLocationUpdatesAsync(
      BG_CANNONBALL_TASK
    ).catch(() => false);
    if (already) {
      logEvent("bg-start", { ok: true, already: true });
      return { ok: true };
    }
    await Location.startLocationUpdatesAsync(BG_CANNONBALL_TASK, {
      accuracy: Location.Accuracy.High,
      timeInterval: 5_000,
      distanceInterval: 20, // ~20 m between background fixes — bounds battery
      activityType: Location.ActivityType.AutomotiveNavigation,
      pausesUpdatesAutomatically: false,
      showsBackgroundLocationIndicator: true,
      // Android keeps this notice up while location runs in the background: it says where
      // the position goes.
      foregroundService: {
        notificationTitle: "Trip in progress",
        notificationBody: "Counting miles and time. With Share live on, your position goes to your team's server.",
        notificationColor: "#1E5BB8",
      },
    });
    logEvent("bg-start", { ok: true });
    return { ok: true };
  } catch (e: any) {
    logEvent("bg-start", { ok: false, err: errText(e) });
    // Background location isn't available in Expo Go — needs a dev/EAS build.
    return {
      ok: false,
      error:
        e?.message ?? "Background tracking needs a development build (not Expo Go).",
    };
  }
}

export async function stopCannonballBackground(): Promise<void> {
  const started = await Location.hasStartedLocationUpdatesAsync(
    BG_CANNONBALL_TASK
  ).catch(() => false);
  if (started) await Location.stopLocationUpdatesAsync(BG_CANNONBALL_TASK);
  logEvent("bg-stop", { wasRunning: started === true });
}
