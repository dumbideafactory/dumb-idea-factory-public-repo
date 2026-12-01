import { Coords } from "./types";
import { loadJSON, saveJSON } from "./storage";
import { distanceNm } from "./geo";

/**
 * Shared persistence + odometer math for the Cannonball trip tracker. Both the
 * foreground hook (useCannonballTracker) and the background location task
 * (cannonballBackgroundTask) read/write the SAME persisted trip and accumulate
 * distance through the SAME `applyFix` filter, so a trip's odometer is continuous
 * whether the app is open or the phone is locked — and survives an app restart.
 *
 * Exactly one accumulator runs at a time: while the app is foreground-active the
 * hook's watch owns accumulation and sets FG_KEY=true; the background task checks
 * that flag and skips, so a fix is never counted twice.
 */

export const TRIP_KEY = "cannonball:trip";
export const FG_KEY = "cannonball:fg";

export const MILES_PER_NM = 1.15078;

// Segment filters (shared so foreground + background agree).
const MIN_SEGMENT_NM = 0.0027; // ~5 m — below this is stationary GPS drift
const MAX_ACCURACY_M = 50; // drop low-quality fixes (don't move the anchor)
const MAX_SEGMENT_MPH = 130; // implied speed above this = a glitch/teleport

export interface TimedFix {
  lat: number;
  lon: number;
  t: number; // epoch ms
  accuracyM?: number | null;
}

/** Frozen-or-live per-route readout, persisted so background/restart keeps eliminations. */
export interface RouteSnapshot {
  eliminated: boolean;
  nearestIdx: number;
  remainingMiles: number | null;
  etaEpochMs: number | null;
}

/** A person who can drive a leg. `name` is resolved from contacts when possible,
 *  else the raw phone number so it still works offline / when not in contacts. */
export interface Driver {
  id: string;
  phone: string | null;
  name: string;
  fromContact: boolean;
}

/** One leg driven by one driver — the stretch between driver switches. Miles + top
 *  speed accrue here while this is the open segment (endedAt == null). */
export interface DriverSegment {
  driverId: string;
  startedAt: number;
  endedAt: number | null;
  miles: number;
  maxMph: number;
}

export interface TripStore {
  active: boolean;
  startedAt: number | null;
  miles: number;
  maxMph: number; // trip-level top speed (statute mph)
  lastCoord: Coords | null;
  lastFixAt: number | null;
  routeState: Record<string, RouteSnapshot>;
  // --- driver tracking ---
  drivers: Driver[];
  segments: DriverSegment[];
  currentDriverId: string | null;
}

export const EMPTY_TRIP: TripStore = {
  active: false,
  startedAt: null,
  miles: 0,
  maxMph: 0,
  lastCoord: null,
  lastFixAt: null,
  routeState: {},
  drivers: [],
  segments: [],
  currentDriverId: null,
};

export async function loadTrip(): Promise<TripStore> {
  const t = await loadJSON<TripStore>(TRIP_KEY, EMPTY_TRIP);
  return {
    ...EMPTY_TRIP,
    ...t,
    routeState: t?.routeState ?? {},
    drivers: t?.drivers ?? [],
    segments: t?.segments ?? [],
    currentDriverId: t?.currentDriverId ?? null,
    maxMph: t?.maxMph ?? 0,
  };
}

/** Fold accepted miles + top speed into the currently-open driver segment (if any).
 *  Mutates `segments` in place. Shared by the foreground hook + background task so a
 *  driver's leg is attributed consistently whether the app is open or locked. */
export function accrueSegment(
  segments: DriverSegment[],
  currentDriverId: string | null,
  addedMiles: number,
  mph: number
): void {
  if (!currentDriverId || addedMiles <= 0) return;
  const open = segments.length ? segments[segments.length - 1] : null;
  if (open && open.driverId === currentDriverId && open.endedAt == null) {
    open.miles += addedMiles;
    if (mph > open.maxMph) open.maxMph = mph;
  }
}

export async function saveTrip(t: TripStore): Promise<void> {
  await saveJSON(TRIP_KEY, t);
}

export async function clearTrip(): Promise<void> {
  await saveJSON(TRIP_KEY, EMPTY_TRIP);
}

export async function setForegroundActive(active: boolean): Promise<void> {
  await saveJSON(FG_KEY, active);
}

export async function isForegroundActive(): Promise<boolean> {
  return loadJSON<boolean>(FG_KEY, false);
}

/**
 * Fold one GPS fix into the running odometer. Returns the (possibly unchanged) anchor
 * coord/time to carry forward and the accepted segment distance in miles (0 when the
 * fix was filtered out as drift, low-quality, or a teleport glitch).
 */
export function applyFix(
  prevCoord: Coords | null,
  prevFixAt: number | null,
  fix: TimedFix
): { coord: Coords; fixAt: number; added: number; mph: number } {
  const coord = { lat: fix.lat, lon: fix.lon };
  // Low-quality fix: ignore it entirely and keep waiting for a good one.
  if (fix.accuracyM != null && fix.accuracyM > MAX_ACCURACY_M) {
    return {
      coord: prevCoord ?? coord,
      fixAt: prevFixAt ?? fix.t,
      added: 0,
      mph: 0,
    };
  }
  // First fix of the trip — just set the anchor.
  if (!prevCoord || prevFixAt == null) {
    return { coord, fixAt: fix.t, added: 0, mph: 0 };
  }
  const segNm = distanceNm(prevCoord, coord);
  // Stationary drift — hold the anchor where it is so jitter can't inflate the odometer.
  if (segNm < MIN_SEGMENT_NM) {
    return { coord: prevCoord, fixAt: prevFixAt, added: 0, mph: 0 };
  }
  const segMiles = segNm * MILES_PER_NM;
  const dtHours = Math.max(1e-6, (fix.t - prevFixAt) / 3_600_000);
  const impliedMph = segMiles / dtHours;
  // Teleport/glitch — advance the anchor (so the next real segment isn't double-long) but
  // don't credit the bogus distance.
  if (impliedMph > MAX_SEGMENT_MPH) {
    return { coord, fixAt: fix.t, added: 0, mph: 0 };
  }
  return { coord, fixAt: fix.t, added: segMiles, mph: impliedMph };
}
