import * as TaskManager from "expo-task-manager";
import * as Location from "expo-location";
import * as Notifications from "expo-notifications";
import { fetchAircraft } from "./api";
import { loadJSON, saveJSON } from "./storage";
import { classBadge } from "./format";
import { APP_NAME, BACKGROUND_RADIUS_NM, DEFAULT_ALERT_DISTANCE_NM } from "./config";

// Background alerts. While the app is backgrounded / screen-off, iOS/Android wake us
// on significant movement; we fetch aircraft for a FIXED radius around the new
// position and notify on watched contacts inside the alert distance. This is a
// deliberately simpler predicate than the foreground effect (no approaching/orbit —
// those need the live trail history, which a cold background task doesn't carry);
// dedup is a per-aircraft cooldown persisted to storage so it survives task re-spawns.
//
// NOTE: background location only runs in a custom dev/EAS build — NOT in Expo Go.
// Defining the task + the start/stop helpers here is safe to import in Expo Go (it
// just won't deliver background updates there).

export const BG_LOCATION_TASK = "flightradius-bg-aircraft";

const COOLDOWN_MS = 8 * 60_000; // don't re-notify the same contact within 8 min

TaskManager.defineTask(BG_LOCATION_TASK, async ({ data, error }) => {
  if (error) return;
  const locs = (data as any)?.locations as Location.LocationObject[] | undefined;
  const loc = locs?.[locs.length - 1];
  if (!loc) return;
  try {
    const watch = await loadJSON<string[]>("watch", []);
    if (!watch.length) return;
    const alertDistanceNm = await loadJSON<number>(
      "alertDistance",
      DEFAULT_ALERT_DISTANCE_NM
    );
    const center = { lat: loc.coords.latitude, lon: loc.coords.longitude };
    const resp = await fetchAircraft(center, BACKGROUND_RADIUS_NM);

    const watched = new Set(watch);
    const inRange = resp.aircraft.filter(
      (a) =>
        (a.seenSec == null || a.seenSec <= 60) &&
        !a.onGround &&
        a.distanceNm <= alertDistanceNm &&
        a.classes.some((c) => watched.has(c))
    );
    if (!inRange.length) return;

    // Cooldown dedup (persisted) so a lingering contact doesn't notify every wake-up.
    const now = Date.now();
    const seen = await loadJSON<Record<string, number>>("bgSeen", {});
    const fresh = inRange
      .filter((a) => !seen[a.id] || now - seen[a.id] > COOLDOWN_MS)
      .sort((a, b) => a.distanceNm - b.distanceNm);
    if (!fresh.length) return;
    for (const a of fresh) seen[a.id] = now;
    for (const id of Object.keys(seen))
      if (now - seen[id] > COOLDOWN_MS * 4) delete seen[id]; // prune
    await saveJSON("bgSeen", seen);

    const a = fresh[0];
    const badge = classBadge(a.classes);
    const cls = a.classes.find((c) => watched.has(c)) ?? a.classes[0];
    const clsName = cls.charAt(0).toUpperCase() + cls.slice(1);
    const name = a.callsign || a.registration || a.id.toUpperCase();
    const extra = fresh.length > 1 ? ` +${fresh.length - 1} more` : "";
    await Notifications.scheduleNotificationAsync({
      content: {
        title: `${badge?.emoji ?? "✈"} ${clsName} aircraft nearby`,
        body: `${name} · ${a.operator ? a.operator + " · " : ""}${a.distanceNm.toFixed(
          1
        )} nm${extra}`,
        sound: true,
      },
      trigger: null,
    });
  } catch {
    // Best-effort: a background task must never throw.
  }
});

/** Request the needed permissions and start background location updates. */
export async function startBackgroundAlerts(): Promise<{
  ok: boolean;
  error?: string;
}> {
  try {
    const fg = await Location.requestForegroundPermissionsAsync();
    if (fg.status !== "granted")
      return { ok: false, error: "Location permission is required." };
    const bg = await Location.requestBackgroundPermissionsAsync();
    if (bg.status !== "granted")
      return {
        ok: false,
        error: "Allow location “Always” to get background alerts.",
      };
    const already = await Location.hasStartedLocationUpdatesAsync(
      BG_LOCATION_TASK
    ).catch(() => false);
    if (already) return { ok: true };
    await Location.startLocationUpdatesAsync(BG_LOCATION_TASK, {
      accuracy: Location.Accuracy.Balanced,
      timeInterval: 60_000,
      distanceInterval: 1500, // ~1.5 km between checks — bounds quota + battery
      deferredUpdatesInterval: 60_000,
      pausesUpdatesAutomatically: false,
      showsBackgroundLocationIndicator: false,
      // Android keeps this notice up while location runs in the background: it says why.
      foregroundService: {
        notificationTitle: APP_NAME,
        notificationBody: "Sending your location to your team's server to check for aircraft near you",
        notificationColor: "#1E5BB8",
      },
    });
    return { ok: true };
  } catch (e: any) {
    // Background location isn't available in Expo Go — needs a dev/EAS build.
    return {
      ok: false,
      error:
        e?.message ?? "Background alerts need a development build (not Expo Go).",
    };
  }
}

export async function stopBackgroundAlerts(): Promise<void> {
  const started = await Location.hasStartedLocationUpdatesAsync(
    BG_LOCATION_TASK
  ).catch(() => false);
  if (started) await Location.stopLocationUpdatesAsync(BG_LOCATION_TASK);
}

export async function isBackgroundAlertsRunning(): Promise<boolean> {
  return Location.hasStartedLocationUpdatesAsync(BG_LOCATION_TASK).catch(
    () => false
  );
}
