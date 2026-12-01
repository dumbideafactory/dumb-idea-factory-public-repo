import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import * as Location from "expo-location";
import { Coords } from "./types";

export type LocationStatus =
  | "idle"
  | "requesting"
  | "ready"
  | "denied"
  | "error";

export interface VehicleLocation {
  /** Effective center: the override if set, otherwise live device GPS. */
  coords: Coords | null;
  status: LocationStatus;
  error: string | null;
  usingOverride: boolean;
  /** Pass coords to simulate a location, or null to return to live GPS. */
  setOverride: (c: Coords | null) => void;
}

/**
 * Live device GPS (the phone rides in the vehicle), with a dev override so you
 * can simulate a busy-airspace location even when your real sky is quiet.
 * While `enabled` is false the phone is asked for nothing (the status stays "idle").
 */
export function useVehicleLocation(enabled = true): VehicleLocation {
  const [coords, setCoords] = useState<Coords | null>(null);
  const [status, setStatus] = useState<LocationStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [override, setOverrideState] = useState<Coords | null>(null);
  const subRef = useRef<Location.LocationSubscription | null>(null);

  useEffect(() => {
    // Not yet: on a first run the welcome screen has not been read.
    if (!enabled) return;
    let mounted = true;
    let starting = false;
    // Whether we currently want an active foreground watch. Goes false while the app
    // is backgrounded so the 4s/Balanced watch doesn't run alongside — and defeat the
    // battery savings of — the sparse (60s/1.5km) background-alerts task. (With no
    // background task running, iOS suspends the foreground watch on its own anyway.)
    let want = true;

    const start = async () => {
      if (!want || starting || subRef.current) return;
      starting = true;
      setStatus("requesting");
      try {
        const { status: perm } =
          await Location.requestForegroundPermissionsAsync();
        if (!mounted) return;
        if (perm !== "granted") {
          setStatus("denied");
          setError("Location permission denied");
          return;
        }
        const sub = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.Balanced,
            timeInterval: 4000,
            distanceInterval: 25,
          },
          (loc) => {
            if (!mounted) return;
            setCoords({ lat: loc.coords.latitude, lon: loc.coords.longitude });
            setStatus("ready");
          }
        );
        // If we unmounted or backgrounded while awaiting, discard this subscription.
        if (!mounted || !want) {
          sub.remove();
          return;
        }
        subRef.current = sub;
      } catch (e: any) {
        if (mounted) {
          setStatus("error");
          setError(e?.message ?? "location error");
        }
      } finally {
        starting = false;
      }
    };

    const stop = () => {
      subRef.current?.remove();
      subRef.current = null;
    };

    void start();

    const appStateSub = AppState.addEventListener("change", (next) => {
      if (next === "active") {
        want = true;
        void start();
      } else {
        want = false;
        stop();
      }
    });

    return () => {
      mounted = false;
      want = false;
      appStateSub.remove();
      stop();
    };
  }, [enabled]);

  const setOverride = useCallback(
    (c: Coords | null) => setOverrideState(c),
    []
  );

  return {
    coords: override ?? coords,
    status: override ? "ready" : status,
    error,
    usingOverride: override !== null,
    setOverride,
  };
}
