import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  StyleSheet,
  View,
  Text,
  TextInput,
  Pressable,
  Linking,
  Alert,
  AppState,
  InteractionManager,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import * as Notifications from "expo-notifications";
import * as Haptics from "expo-haptics";
import * as Speech from "expo-speech";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
  focusManager,
} from "@tanstack/react-query";
import { Region } from "react-native-maps";
import {
  SafeAreaProvider,
  useSafeAreaInsets,
  initialWindowMetrics,
} from "react-native-safe-area-context";

import FlightMap from "./src/components/FlightMap";
import TopBar from "./src/components/TopBar";
import SearchSheet from "./src/components/SearchSheet";
import MenuDrawer from "./src/components/MenuDrawer";
import BottomSheet from "./src/components/BottomSheet";
import FlightList from "./src/components/FlightList";
import FlightDetailContent from "./src/components/FlightDetailContent";
import AlertBanner, { AlertItem } from "./src/components/AlertBanner";
import Onboarding from "./src/components/Onboarding";
import SavedRoutesPanel from "./src/components/SavedRoutesPanel";
import CannonballPanel from "./src/components/CannonballPanel";
import CannonballPlannerPanel from "./src/components/CannonballPlannerPanel";
import DriversPanel from "./src/components/DriversPanel";
import DataSourcesPanel from "./src/components/DataSourcesPanel";
import { Loading } from "./src/components/Loading";
import WhatsNew, { WhatsNewSection } from "./src/components/WhatsNew";
import LayerLoadingHud, { LoadingLayer } from "./src/components/LayerLoadingHud";
import { NOTES_VERSION, APP_CHANGELOG } from "./src/changelog";
import { useDelayedFlag } from "./src/useDelayedFlag";
import { routeColor } from "./src/routePresets";
import { useVehicleLocation } from "./src/useVehicleLocation";
import { useCannonballTracker } from "./src/useCannonballTracker";
import { classBadge } from "./src/format";
import {
  fetchAircraft,
  fetchAircraftHeat,
  fetchAreaConditions,
  fetchDirections,
  fetchRouteConditions,
  fetchRouteFuel,
  fetchRouteRecommendation,
  fetchRoutes,
  fetchRoutePolicePresence,
  fetchVersion,
  postRouteObservation,
  ChangelogEntry,
} from "./src/api";
import { bearingCardinal, distanceNm } from "./src/geo";
import { isOrbiting } from "./src/loiter";
import {
  startBackgroundAlerts,
  stopBackgroundAlerts,
  isBackgroundAlertsRunning,
} from "./src/backgroundAircraftTask";
import { loadJSON, saveJSON } from "./src/storage";
import { contactsAvailable } from "./src/contacts";
import { onlyFromWaze, useWazeOn, visibleIncidents } from "./src/serverFeatures";
import {
  DEFAULT_INCIDENT_KINDS,
  API_BASE_URL,
  SERVER_CONFIGURED,
  DEFAULT_RADIUS_NM,
  DEFAULT_ALERT_DISTANCE_NM,
  ROUTE_ALERT_CORRIDOR_NM,
  RE_ANNOUNCE_RATIO,
  IS_LAN_DEV,
  POLL_INTERVAL_MS,
  ROUTE_CONDITIONS_REFETCH_MS,
  TEST_LOCATIONS,
  TRAIL_MAX_POINTS,
  MAX_VIEWPORT_INCIDENTS,
  VIEWPORT_INCIDENT_DEBOUNCE_MS,
  VIEWPORT_INCIDENT_MAX_SPAN_DEG,
  VIEWPORT_INCIDENT_SNAP_DEG,
  HEAT_REFETCH_MS,
  HEAT_MAX_SPAN_DEG,
  FUEL_REFETCH_MS,
  fuelBrandMatches,
  DECLUTTER,
} from "./src/config";
import {
  Aircraft,
  AlertMode,
  AudioMode,
  CannonballPriors,
  Coords,
  Filters,
  FuelStation,
  PlaceResult,
  RoadIncident,
  RouteObservation,
  RouteRecommendation,
  RouteResult,
  SavedRoute,
  TrailsMode,
} from "./src/types";
import { color, maxFontScale } from "./src/theme";

const queryClient = new QueryClient();

// Wire React Query's focusManager to React Native's AppState. WITHOUT this, RN's
// focusManager is permanently "focused", so `refetchIntervalInBackground: false` on
// the polling queries (aircraft 15s, route-conditions/area/heat/police 120s, fuel
// 300s) is a no-op — they keep firing while the app is backgrounded, waking the
// radio + Render dyno and burning ADSBExchange quota. With it, all those polls pause
// on background and resume on foreground (the expo background-alert task handles
// alerts while backgrounded). This does NOT affect server-side route data collection:
// the proxy's route monitor runs independently of whether any app is polling.
focusManager.setEventListener((handleFocus) => {
  const sub = AppState.addEventListener("change", (state) => {
    handleFocus(state === "active");
  });
  return () => sub.remove();
});

// Global Dynamic Type ceiling so very large accessibility text sizes can't break
// tight fixed-width rows. Individual Texts still scale up to this; the tightest
// ones (e.g. the slider value) cap lower locally.
const TextAny = Text as any;
TextAny.defaultProps = {
  ...(TextAny.defaultProps ?? {}),
  maxFontSizeMultiplier: maxFontScale.default,
};
const TextInputAny = TextInput as any;
TextInputAny.defaultProps = {
  ...(TextInputAny.defaultProps ?? {}),
  maxFontSizeMultiplier: maxFontScale.default,
};

const DEFAULT_FILTERS: Filters = {
  search: "",
  hideOnGround: false,
  minAltFt: 0,
  classes: [],
  incidentKinds: DEFAULT_INCIDENT_KINDS,
  fuelEnabled: false,
  fuelBrands: [],
};
const DEFAULT_WATCH = ["military", "police"];
// Incident severity ordering — viewport extras are kept highest-severity first.
const SEV_RANK: Record<string, number> = {
  low: 0,
  minor: 1,
  major: 2,
  critical: 3,
};

// Mirrors the user's alert-sound preference into the (module-level) notification
// handler, so "off"/"voice" audio modes don't play the system chime when the app is
// foregrounded. Kept in sync by an effect in Screen().
let alertSoundOn = true;

// Required so iOS shows our local notifications while the app is foregrounded.
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: alertSoundOn,
    shouldSetBadge: false,
  }),
});

function applyFilters(list: Aircraft[], f: Filters): Aircraft[] {
  const q = f.search.trim().toUpperCase();
  return list.filter((a) => {
    if (f.classes.length && !a.classes.some((c) => f.classes.includes(c)))
      return false;
    if (f.hideOnGround && a.onGround) return false;
    if (f.minAltFt > 0 && (a.onGround || (a.altFt ?? 0) < f.minAltFt)) return false;
    if (q) {
      const hay = `${a.callsign ?? ""} ${a.registration ?? ""} ${a.type ?? ""}`.toUpperCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

// Does the point {lat,lon} sit within `corridorNm` of a part of the active route
// that is AHEAD of the driver (at or past the route point nearest the driver)? Used
// by the "ahead on route" alert mode + the road/police voice alerts so you're only
// pinged about things on the drive in front of you.
function pointAheadOnRoute(
  route: RouteResult,
  center: Coords,
  lat: number,
  lon: number,
  corridorNm: number
): boolean {
  const poly = route.polyline;
  if (poly.length < 2) return false;
  let ahead = 0;
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const d = distanceNm(center, poly[i]);
    if (d < best) {
      best = d;
      ahead = i;
    }
  }
  const p = { lat, lon };
  for (let i = ahead; i < poly.length; i++) {
    if (distanceNm(p, poly[i]) <= corridorNm) return true;
  }
  return false;
}
function aheadOnRoute(
  route: RouteResult,
  center: Coords,
  a: Aircraft,
  corridorNm: number
): boolean {
  return pointAheadOnRoute(route, center, a.lat, a.lon, corridorNm);
}

/** Flattened notes for every changelog entry newer than `lastSeen` (lists are
 *  newest-first, so we collect from the top until we reach the last-seen version). */
function notesSince(changelog: ChangelogEntry[], lastSeen: string): string[] {
  const out: string[] = [];
  for (const e of changelog) {
    if (e.version === lastSeen) break;
    out.push(...e.notes);
  }
  return out;
}

/** Notes for a specific version's entry (falls back to the newest entry). */
function notesForVersion(changelog: ChangelogEntry[], version: string): string[] {
  return (changelog.find((c) => c.version === version) ?? changelog[0])?.notes ?? [];
}

// Pull the per-route conditions ETA multipliers (routeId → factor ≥ 1) out of a route
// recommendation. Shared by the tracker's "now" set and the planner's departure-weighted
// set — only the request's departISO differs, never this extraction.
function extractEtaFactors(rec: RouteRecommendation): Record<string, number> {
  const m: Record<string, number> = {};
  for (const r of rec.routes) {
    // Prefer the forward, horizon-blended factor (external typical-traffic ETA mixed in for the
    // chosen departure — best for a future-dated estimate); fall back to the live measured one.
    const f = r.eta?.blendedFactor ?? r.eta?.factor;
    if (typeof f === "number" && Number.isFinite(f) && f >= 1) m[r.id] = f;
  }
  return m;
}

function Screen() {
  const insets = useSafeAreaInsets();
  // null until the saved settings have been read; false on a first run, until "Get started".
  const [onboarded, setOnboarded] = useState<boolean | null>(null);
  // The phone is asked for location only after the welcome screen has been read.
  const loc = useVehicleLocation(onboarded === true);
  const [radiusNm, setRadiusNm] = useState(DEFAULT_RADIUS_NM);
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [followId, setFollowId] = useState<string | null>(null);
  const [sourceKey, setSourceKey] = useState("gps");
  const [watchClasses, setWatchClasses] = useState<string[]>(DEFAULT_WATCH);
  const [alertDistanceNm, setAlertDistanceNm] = useState(DEFAULT_ALERT_DISTANCE_NM);
  const [alertMode, setAlertMode] = useState<AlertMode>("approaching");
  const [alert, setAlert] = useState<AlertItem | null>(null);
  const [destination, setDestination] = useState<PlaceResult | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [trailsMode, setTrailsMode] = useState<TrailsMode>("selected");
  const [heatOn, setHeatOn] = useState(false);
  const [bgAlerts, setBgAlerts] = useState(false);
  const [savedRoutes, setSavedRoutes] = useState<SavedRoute[]>([]);
  // Per-route conditions-adjusted ETA multipliers (routeId → factor ≥ 1) from the
  // statistical model. `etaFactors` is the "now" set — fed to the live in-run tracker so a
  // running trip's ETAs reflect CURRENT traffic + weather. Empty → free-flow (factor 1).
  const [etaFactors, setEtaFactors] = useState<Record<string, number>>({});
  // The Time & Fuel planner instead uses factors time-weighted to its "Leaving NYC" date,
  // so its predicted finish reflects the traffic + weather for WHEN you'd pass each area —
  // that's the whole point of the date picker. Refetched on planner-open + departure change.
  const [plannerEtaFactors, setPlannerEtaFactors] = useState<Record<string, number>>({});
  // Reference figures from records of past runs (pace, elapsed time, plausibility band) from
  // the server, shown in the Time & Fuel planner as a reference, never as a pace. Null until
  // the first recommendation.
  const [cannonballPriors, setCannonballPriors] = useState<CannonballPriors | null>(null);
  // NYC departure time chosen on the Routes panel (null = now/live). Lifted to App so the
  // Time & Fuel planner can reference the SAME value and anchor its predicted arrival to it.
  // Ephemeral by design — not persisted — matching the Routes panel's prior behavior.
  const [departAt, setDepartAt] = useState<Date | null>(null);
  // Cannonball trip tracker — owns its own GPS watch + odometer while a run is active,
  // so logging continues whether this menu/panel is open or closed.
  // Feed real run times back to the server's ETA calibrator at run end (fire-and-forget).
  const reportRunObservation = useCallback((obs: RouteObservation) => {
    postRouteObservation(obs).catch(() => {});
  }, []);
  const cannonball = useCannonballTracker(
    savedRoutes,
    etaFactors,
    reportRunObservation
  );
  // One-overlay rule: at most one modal surface open at a time. The bottom sheet +
  // detail are separate (driven by selectedId); opening any of these closes the rest.
  const [activeSheet, setActiveSheet] = useState<
    "search" | "drawer" | "routes" | "cannonball" | "drivers" | "planner" | "sources" | null
  >(null);
  const [visibleRouteIds, setVisibleRouteIds] = useState<string[]>([]);
  const insideRef = useRef<Set<string>>(new Set());
  // Previous-poll distance per aircraft id, so "approaching" mode can tell whether a
  // contact is closing in. Updated for every aircraft each poll (even outside the
  // ring) so closure is known the moment one crosses the alert distance.
  const prevDistRef = useRef<Map<string, number>>(new Map());
  // Distance at which each tracked aircraft was last announced, so we can re-call it
  // out once it's closed significantly (see RE_ANNOUNCE_RATIO).
  const announcedRef = useRef<Map<string, number>>(new Map());
  const trailsRef = useRef<Map<string, Coords[]>>(new Map());
  const [trailsVersion, setTrailsVersion] = useState(0);
  const [notifStatus, setNotifStatus] = useState<string | null>(null);
  const [notifHintDismissed, setNotifHintDismissed] = useState(false);
  const [audioMode, setAudioMode] = useState<AudioMode>("chime");
  // Expanded voice/sound alerts (no OS notification): announce road conditions
  // ahead, Waze police reports ahead, and entering an area with very frequent police
  // reports (a red patrol-heat cell). All opt-in; spoken when the Sound mode includes voice.
  const [alertExtras, setAlertExtras] = useState<{
    road: boolean;
    waze: boolean;
    hotspot: boolean;
  }>({ road: false, waze: false, hotspot: false });
  // Waze reports, the patrol heat built from them, and the alerts and switches for them
  // show only while the server says Waze is on (serverFeatures.ts). The saved choices stay
  // as the user left them; while Waze is off they count as off.
  const wazeOn = useWazeOn(SERVER_CONFIGURED);
  const heatShown = heatOn && wazeOn;
  const wazeAlertsOn = alertExtras.waze && wazeOn;
  const enforcementAlertsOn = alertExtras.hotspot && wazeOn;
  // Visible map region (lifted from FlightMap) + its debounced copy, used to fetch
  // incidents for the area in view while a route is active.
  const [region, setRegion] = useState<Region | null>(null);
  const [debouncedViewport, setDebouncedViewport] = useState<Region | null>(null);
  // "What's New" card payload (null = nothing to show).
  const [whatsNew, setWhatsNew] = useState<{
    version: string;
    serverVersion: string | null;
    sections: WhatsNewSection[];
  } | null>(null);
  // True when the user was ALREADY onboarded at app start (i.e. an existing user,
  // not a brand-new install). Lets the What's New card show the current app notes
  // once to upgraders, while a fresh install just baselines silently.
  const wasOnboardedAtStart = useRef(false);

  const center = loc.coords;

  // Stable identity for the FlightMap `center` prop: the value only gets a new
  // object reference when the position changes by ~11 m (4 decimal places), so GPS
  // jitter can't hand the memoized map a fresh `center` every fix and force a full
  // marker rebuild while the vehicle is effectively parked. The live `center`
  // (unrounded) still drives the aircraft query, proximity alerts, and bearings.
  const mapCenter = useMemo(
    () => (center ? { lat: center.lat, lon: center.lon } : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [center && center.lat.toFixed(4), center && center.lon.toFixed(4)]
  );

  // Hydrate persisted settings once; write-through effects below stay disabled
  // until this completes so defaults can't clobber stored values.
  useEffect(() => {
    (async () => {
      const [r, ad, am, f, w, tm, ob, nh, au, ts, ho, vr, ae] = await Promise.all([
        loadJSON<number>("radius", DEFAULT_RADIUS_NM),
        loadJSON<number>("alertDistance", DEFAULT_ALERT_DISTANCE_NM),
        loadJSON<AlertMode>("alertMode", "approaching"),
        loadJSON<Filters>("filters", DEFAULT_FILTERS),
        loadJSON<string[]>("watch", DEFAULT_WATCH),
        loadJSON<TrailsMode>("trailsMode", "selected"),
        loadJSON<boolean>("onboarded", false),
        loadJSON<boolean>("notifDeniedHintSeen", false),
        loadJSON<string>("audioMode", ""),
        loadJSON<boolean>("ttsEnabled", false),
        loadJSON<boolean>("heatOn", false),
        loadJSON<string[]>("visibleRoutes", []),
        loadJSON<{ road: boolean; waze: boolean; hotspot: boolean }>(
          "alertExtras",
          { road: false, waze: false, hotspot: false }
        ),
      ]);
      if (typeof r === "number" && Number.isFinite(r)) setRadiusNm(r);
      if (typeof ad === "number" && Number.isFinite(ad)) setAlertDistanceNm(ad);
      if (am === "radius" || am === "approaching" || am === "route")
        setAlertMode(am);
      // Restore structural filters but never a stale search string.
      if (f && typeof f === "object")
        setFilters({ ...DEFAULT_FILTERS, ...f, search: "" });
      if (Array.isArray(w)) setWatchClasses(w);
      if (tm === "off" || tm === "selected" || tm === "all") setTrailsMode(tm);
      wasOnboardedAtStart.current = ob === true;
      setOnboarded(ob === true);
      if (nh === true) setNotifHintDismissed(true);
      // Migrate the legacy ttsEnabled flag → audioMode when no explicit mode stored.
      const validAudio =
        au === "off" || au === "chime" || au === "voice" || au === "both";
      setAudioMode(validAudio ? (au as AudioMode) : ts ? "both" : "chime");
      if (ho === true) setHeatOn(true);
      if (Array.isArray(vr)) setVisibleRouteIds(vr);
      if (ae && typeof ae === "object")
        setAlertExtras({
          road: !!ae.road,
          waze: !!ae.waze,
          hotspot: !!ae.hotspot,
        });
      setHydrated(true);
    })();
  }, []);

  // "What's New" — once past onboarding, show a one-time card for any app OR server
  // version the user hasn't seen yet. The first time we have no baseline (fresh
  // install, or an existing user upgrading into this feature) we seed it silently,
  // so no card pops for the build they just installed; cards start on the NEXT bump.
  useEffect(() => {
    if (!hydrated || onboarded !== true) return;
    let cancelled = false;
    (async () => {
      const [seenApp, seenServer] = await Promise.all([
        loadJSON<string | null>("lastSeenAppVersion", null),
        loadJSON<string | null>("lastSeenServerVersion", null),
      ]);
      const sections: WhatsNewSection[] = [];
      // App side (bundled, works offline). No baseline + an existing user = an
      // upgrader who hasn't seen this build → show the current notes once; a fresh
      // install (no baseline, not previously onboarded) just baselines silently.
      if (seenApp == null) {
        if (wasOnboardedAtStart.current) {
          const notes = notesForVersion(APP_CHANGELOG, NOTES_VERSION);
          if (notes.length) sections.push({ label: "App", notes });
        } else {
          saveJSON("lastSeenAppVersion", NOTES_VERSION);
        }
      } else if (seenApp !== NOTES_VERSION) {
        const notes = notesSince(APP_CHANGELOG, seenApp);
        if (notes.length) sections.push({ label: "App", notes });
      }
      // Server side (best-effort — offline/asleep just omits server notes). A null
      // baseline always seeds silently: the server's current entry predates this
      // mechanism, so we only surface server notes on FUTURE backend bumps.
      let serverVersion: string | null = null;
      try {
        // Throttle the server version/changelog fetch — it's the only network call
        // in this startup effect, and a backend changelog rarely changes. At most
        // once per 6h via a stored timestamp, so most cold launches skip it entirely
        // (a backend "What's New" still surfaces within 6h of a deploy).
        const lastCheck = (await loadJSON<number>("lastVersionCheckAt", 0)) ?? 0;
        const now = Date.now();
        if (now - lastCheck > 6 * 60 * 60_000) {
          saveJSON("lastVersionCheckAt", now);
          const v = await fetchVersion();
          serverVersion = v.serverVersion;
          if (seenServer == null) {
            saveJSON("lastSeenServerVersion", serverVersion);
          } else if (seenServer !== serverVersion) {
            const notes = notesSince(v.changelog, seenServer);
            if (notes.length) sections.push({ label: "Server", notes });
          }
        }
      } catch {
        // ignore — show whatever app-side notes we have
      }
      if (cancelled || sections.length === 0) return;
      setWhatsNew({ version: NOTES_VERSION, serverVersion, sections });
    })();
    return () => {
      cancelled = true;
    };
  }, [hydrated, onboarded]);

  // Persist (debounce the radius since the slider fires continuously).
  useEffect(() => {
    if (!hydrated) return;
    const t = setTimeout(() => saveJSON("radius", radiusNm), 400);
    return () => clearTimeout(t);
  }, [radiusNm, hydrated]);
  useEffect(() => {
    if (!hydrated) return;
    const t = setTimeout(() => saveJSON("alertDistance", alertDistanceNm), 400);
    return () => clearTimeout(t);
  }, [alertDistanceNm, hydrated]);
  useEffect(() => {
    if (!hydrated) return;
    saveJSON("alertMode", alertMode);
  }, [alertMode, hydrated]);
  useEffect(() => {
    if (!hydrated) return;
    saveJSON("filters", { ...filters, search: "" });
    // Depend on the persisted (structural) fields only — typing in the search box
    // mutates filters.search (which is never persisted) and must not spam writes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    filters.hideOnGround,
    filters.minAltFt,
    filters.classes,
    filters.incidentKinds,
    filters.fuelEnabled,
    filters.fuelBrands,
    hydrated,
  ]);
  useEffect(() => {
    if (!hydrated) return;
    saveJSON("watch", watchClasses);
  }, [watchClasses, hydrated]);
  useEffect(() => {
    if (!hydrated) return;
    saveJSON("trailsMode", trailsMode);
  }, [trailsMode, hydrated]);
  useEffect(() => {
    if (!hydrated) return;
    saveJSON("heatOn", heatOn);
  }, [heatOn, hydrated]);
  useEffect(() => {
    if (!hydrated) return;
    saveJSON("visibleRoutes", visibleRouteIds);
  }, [visibleRouteIds, hydrated]);
  // Reflect an already-running background task (it persists across app restarts).
  useEffect(() => {
    isBackgroundAlertsRunning().then(setBgAlerts);
  }, []);
  useEffect(() => {
    if (!hydrated) return;
    saveJSON("audioMode", audioMode);
  }, [audioMode, hydrated]);
  useEffect(() => {
    if (!hydrated) return;
    saveJSON("alertExtras", alertExtras);
  }, [alertExtras, hydrated]);
  // Keep the foreground notification handler's sound flag in sync with the mode.
  useEffect(() => {
    alertSoundOn = audioMode === "chime" || audioMode === "both";
  }, [audioMode]);

  // Aircraft are fetched out to the LARGER of the display radius and the alert
  // distance, so alerts keep their data even when the map is zoomed in tighter than
  // the alert ring (and the map circle still only draws the display radius).
  const fetchRadiusNm = Math.max(radiusNm, alertDistanceNm);
  const query = useQuery({
    queryKey: [
      "aircraft",
      center?.lat.toFixed(2),
      center?.lon.toFixed(2),
      Math.round(fetchRadiusNm),
    ],
    queryFn: () => fetchAircraft(center!, fetchRadiusNm),
    enabled: center != null,
    refetchInterval: POLL_INTERVAL_MS,
    // Don't keep polling (waking the radio + Render dyno) while backgrounded.
    refetchIntervalInBackground: false,
    // Revisiting a recent key (e.g. driving back into a grid cell) within the
    // poll window reuses cache instead of cold-fetching.
    staleTime: POLL_INTERVAL_MS,
    placeholderData: (prev) => prev,
    // One quick retry instead of the default 3× exponential — the 40 s fetch
    // timeout + the 15 s poll already provide resilience; more just delays the
    // error banner on a hard-down server.
    retry: 1,
    retryDelay: 800,
  });

  // Driving route from current position to the chosen destination. Origin is
  // rounded to ~3 decimals (+ staleTime) so GPS jitter doesn't re-route/burn quota.
  const routeQuery = useQuery({
    queryKey: [
      "directions",
      destination?.lat,
      destination?.lon,
      center?.lat.toFixed(3),
      center?.lon.toFixed(3),
    ],
    queryFn: () =>
      fetchDirections(center!, { lat: destination!.lat, lon: destination!.lon }),
    enabled: center != null && destination != null,
    staleTime: 5 * 60_000,
    placeholderData: (prev) => prev,
    retry: 1,
    retryDelay: 800,
  });
  const route = destination ? routeQuery.data ?? null : null;

  // Road incidents along the active route — the polyline is POSTed and the server
  // returns only incidents within the route corridor. Keyed on the ACTUAL route
  // (origin/destination/length), NOT live `center`, so it refetches once the
  // recomputed route has settled (e.g. after switching GPS → a test location)
  // rather than firing with the previous route's stale polyline.
  const routeConditionsQuery = useQuery({
    queryKey: [
      "route-conditions",
      route?.origin.lat.toFixed(3),
      route?.origin.lon.toFixed(3),
      route?.destination.lat.toFixed(3),
      route?.destination.lon.toFixed(3),
      route?.polyline.length,
    ],
    queryFn: () => fetchRouteConditions(route!.polyline),
    enabled: route != null && route.polyline.length > 1,
    refetchInterval: ROUTE_CONDITIONS_REFETCH_MS,
    refetchIntervalInBackground: false,
    staleTime: ROUTE_CONDITIONS_REFETCH_MS,
    placeholderData: (prev) => prev,
    retry: 1,
    retryDelay: 800,
  });
  // Gas stations along the active route (opt-in layer). Brand-filtered server-side;
  // keyed on the route + selected brands so it refetches when either changes. Only
  // runs when the layer is on AND a route exists, so it costs nothing by default.
  const fuelBrandKey = [...filters.fuelBrands].sort().join(",");
  const routeFuelQuery = useQuery({
    queryKey: [
      "route-fuel",
      route?.origin.lat.toFixed(3),
      route?.origin.lon.toFixed(3),
      route?.destination.lat.toFixed(3),
      route?.destination.lon.toFixed(3),
      route?.polyline.length,
      fuelBrandKey,
    ],
    queryFn: () =>
      fetchRouteFuel(route!.polyline, fuelBrandMatches(filters.fuelBrands)),
    enabled: filters.fuelEnabled && route != null && route.polyline.length > 1,
    refetchInterval: FUEL_REFETCH_MS,
    refetchIntervalInBackground: false,
    staleTime: FUEL_REFETCH_MS,
    placeholderData: (prev) => prev,
    retry: 1,
    retryDelay: 800,
  });
  const fuelStations = useMemo<FuelStation[]>(
    () =>
      filters.fuelEnabled && route ? routeFuelQuery.data?.stations ?? [] : [],
    [filters.fuelEnabled, route, routeFuelQuery.data]
  );

  // --- Viewport incidents (only while a route is active) ---
  // Debounce the lifted map region so a drag-pan fires one fetch, not dozens.
  useEffect(() => {
    if (!region) return;
    const t = setTimeout(
      () => setDebouncedViewport(region),
      VIEWPORT_INCIDENT_DEBOUNCE_MS
    );
    return () => clearTimeout(t);
  }, [region]);

  // Snap the debounced viewport to a coarse grid (floor mins / ceil maxes so the
  // box always contains the view). Small pans collapse to the same key → the query
  // doesn't refetch and the server's 90s bbox cache absorbs repeats. This snap is
  // the key quota guardrail (Waze is pay-per-call).
  const viewportBbox = useMemo(() => {
    if (!debouncedViewport) return null;
    const S = VIEWPORT_INCIDENT_SNAP_DEG;
    const lo = (v: number) => Math.floor(v / S) * S;
    const hi = (v: number) => Math.ceil(v / S) * S;
    const r = debouncedViewport;
    return {
      minLat: lo(r.latitude - r.latitudeDelta / 2),
      maxLat: hi(r.latitude + r.latitudeDelta / 2),
      minLon: lo(r.longitude - r.longitudeDelta / 2),
      maxLon: hi(r.longitude + r.longitudeDelta / 2),
    };
  }, [debouncedViewport]);

  // Fetch incidents for the visible map area whenever it's zoomed in enough to fit
  // the server's 3° bbox guard — route or not. The snapped bbox + debounce keep the
  // upstream call count bounded. (A wide country/region view exceeds 3° → no fetch.)
  const areaConditionsQuery = useQuery({
    queryKey: [
      "area-conditions",
      viewportBbox?.minLat.toFixed(3),
      viewportBbox?.minLon.toFixed(3),
      viewportBbox?.maxLat.toFixed(3),
      viewportBbox?.maxLon.toFixed(3),
    ],
    queryFn: () => fetchAreaConditions(viewportBbox!),
    enabled:
      viewportBbox != null &&
      debouncedViewport != null &&
      viewportBbox.maxLat - viewportBbox.minLat <= VIEWPORT_INCIDENT_MAX_SPAN_DEG &&
      viewportBbox.maxLon - viewportBbox.minLon <= VIEWPORT_INCIDENT_MAX_SPAN_DEG,
    refetchInterval: ROUTE_CONDITIONS_REFETCH_MS,
    refetchIntervalInBackground: false,
    staleTime: ROUTE_CONDITIONS_REFETCH_MS,
    placeholderData: (prev) => prev,
    retry: 1,
    retryDelay: 800,
  });

  // Historical patrol-risk heat for the visible area (opt-in). Local proxy query, no
  // upstream cost; keyed on the snapped viewport + a coarse center so the risk readout
  // refreshes as you drive without thrashing the query.
  const heatQuery = useQuery({
    queryKey: [
      "aircraft-heat",
      // "full" (visual layer on → fetch the cell grid) vs "risk" (layer off, only
      // the very-frequent-reports alert → fetch just the current-cell risk). In the
      // key so toggling the heat layer refetches the right shape instead of serving the
      // cached point-only response.
      heatShown ? "full" : "risk",
      viewportBbox?.minLat.toFixed(2),
      viewportBbox?.minLon.toFixed(2),
      viewportBbox?.maxLat.toFixed(2),
      viewportBbox?.maxLon.toFixed(2),
      center ? center.lat.toFixed(2) : null,
      center ? center.lon.toFixed(2) : null,
    ],
    queryFn: () => fetchAircraftHeat(viewportBbox!, center ?? undefined, !heatShown),
    enabled:
      // Also fetch (for the current-cell risk readout) when the very-frequent-reports
      // alert is on, even if the visual heat layer is off. Both need Waze on (wazeOn).
      (heatShown || enforcementAlertsOn) &&
      viewportBbox != null &&
      viewportBbox.maxLat - viewportBbox.minLat <= HEAT_MAX_SPAN_DEG &&
      viewportBbox.maxLon - viewportBbox.minLon <= HEAT_MAX_SPAN_DEG,
    refetchInterval: HEAT_REFETCH_MS,
    refetchIntervalInBackground: false,
    staleTime: HEAT_REFETCH_MS,
    placeholderData: (prev) => prev,
    retry: 1,
    retryDelay: 800,
  });
  const heat = heatShown ? heatQuery.data ?? null : null;

  // Saved monitored routes + the selected route's accumulated police-presence heat.
  const refetchRoutes = useCallback(() => {
    fetchRoutes()
      .then((r) => setSavedRoutes(r.routes))
      .catch(() => {});
  }, []);
  useEffect(() => {
    // Deprioritize the initial saved-routes load so it doesn't race the aircraft
    // poll for the cold dyno's first response (saved routes aren't needed at first
    // paint). It still runs automatically right after interactions settle, so the
    // route-overlay restoration, the Cannonball tracker, and the menu badge are all
    // populated within a frame — nothing about route data collection is deferred.
    const task = InteractionManager.runAfterInteractions(() => refetchRoutes());
    return () => task.cancel();
  }, [refetchRoutes]);

  // "Now"-based conditions multipliers for the live in-run tracker. No departISO/profile —
  // the factor is profile-independent and assessed for right now. Failure (offline / cold
  // dyno / older server) leaves it empty → every surface falls back to free-flow.
  const refreshEtaFactors = useCallback(() => {
    fetchRouteRecommendation()
      .then((rec) => setEtaFactors(extractEtaFactors(rec)))
      .catch(() => {});
  }, []);
  // Same multipliers, but time-weighted to the chosen "Leaving NYC" departure (departISO),
  // so the planner's predicted finish reflects conditions for when you'd actually pass each
  // area. departAt null → "now" (identical to the tracker's set).
  const refreshPlannerEtaFactors = useCallback(() => {
    fetchRouteRecommendation(departAt?.toISOString())
      .then((rec) => {
        setPlannerEtaFactors(extractEtaFactors(rec));
        if (rec.cannonballPriors) setCannonballPriors(rec.cannonballPriors);
      })
      .catch(() => {});
  }, [departAt]);
  useEffect(() => {
    // Deferred initial load, same rationale as the saved-routes load above.
    const task = InteractionManager.runAfterInteractions(() => refreshEtaFactors());
    return () => task.cancel();
  }, [refreshEtaFactors]);
  useEffect(() => {
    // Keep the live tracker's "now" factors fresh on a light interval while a run is active
    // (current conditions move). Idle → no polling.
    if (!cannonball.active) return;
    refreshEtaFactors();
    const id = setInterval(refreshEtaFactors, 5 * 60 * 1000);
    return () => clearInterval(id);
  }, [cannonball.active, refreshEtaFactors]);
  const plannerOpen = activeSheet === "planner";
  useEffect(() => {
    // Refresh the planner's departure-weighted factors when it opens and whenever the
    // departure changes while it's open (refreshPlannerEtaFactors closes over departAt).
    if (!plannerOpen) return;
    refreshPlannerEtaFactors();
  }, [plannerOpen, refreshPlannerEtaFactors]);
  const visibleKey = [...visibleRouteIds].sort().join(",");
  const policeQuery = useQuery({
    queryKey: ["route-police", visibleKey],
    queryFn: async () => {
      const lists = await Promise.all(
        visibleRouteIds.map((id) =>
          fetchRoutePolicePresence(id)
            .then((p) => p.cells)
            .catch(() => [])
        )
      );
      const cells = lists.flat();
      const max = cells.reduce((m, c) => Math.max(m, c.intensity), 0);
      return { cells, max };
    },
    enabled: visibleRouteIds.length > 0,
    refetchInterval: HEAT_REFETCH_MS,
    refetchIntervalInBackground: false,
    staleTime: HEAT_REFETCH_MS,
    placeholderData: (prev) => prev,
    retry: 1,
    retryDelay: 800,
  });
  const policeHeat = visibleRouteIds.length ? policeQuery.data ?? null : null;
  const routePolylines = useMemo(
    () =>
      savedRoutes.map((r) => ({
        id: r.id,
        coords: r.polyline,
        color: routeColor(r.id),
        visible: visibleRouteIds.includes(r.id),
      })),
    [savedRoutes, visibleRouteIds]
  );

  // Unified incident list = route corridor + visible viewport, deduped by id, then
  // the client-side kind filter (instant toggling; closures stay opt-in/off). The
  // isPlaceholderData gates clear stale incidents on a route switch or a pan to a
  // new cell; corridor copy is inserted first so it wins on a dup. Reports that only
  // Waze made are left out while the server says Waze is off.
  const incidents = useMemo<RoadIncident[]>(() => {
    const kinds = filters.incidentKinds;
    const byId = new Map<string, RoadIncident>();
    // Route-corridor incidents (only when a route is set) are always kept.
    if (route && !routeConditionsQuery.isPlaceholderData) {
      for (const i of visibleIncidents(routeConditionsQuery.data?.incidents ?? [], wazeOn))
        if (kinds.includes(i.kind)) byId.set(i.id, i);
    }
    // Viewport incidents (whenever zoomed in, route or not) fill the remaining
    // slots, highest-severity first, capped so dense metros stay iOS-friendly.
    if (!areaConditionsQuery.isPlaceholderData) {
      const extras = visibleIncidents(areaConditionsQuery.data?.incidents ?? [], wazeOn)
        .filter((i) => kinds.includes(i.kind) && !byId.has(i.id))
        .sort((a, b) => (SEV_RANK[b.severity] ?? 0) - (SEV_RANK[a.severity] ?? 0));
      for (const i of extras) {
        if (byId.size >= MAX_VIEWPORT_INCIDENTS) break;
        byId.set(i.id, i);
      }
    }
    return [...byId.values()];
  }, [
    route,
    routeConditionsQuery.data,
    routeConditionsQuery.isPlaceholderData,
    areaConditionsQuery.data,
    areaConditionsQuery.isPlaceholderData,
    filters.incidentKinds,
    wazeOn,
  ]);

  // --- "Layers loading" HUD --------------------------------------------------
  // Surface which map overlays are still loading, especially after a pan/zoom.
  // `viewportSettling` covers the ~600ms debounce window before a viewport refetch
  // even starts (region updates immediately; debouncedViewport lags), so the cue
  // tracks the whole perceived wait. Each flag passes through useDelayedFlag so
  // fast/cached loads (incl. the routine 15s aircraft poll) never flash a row, and
  // each is gated by the same DECLUTTER spans FlightMap uses — a layer hidden by
  // zoom never claims to be loading.
  const span = region
    ? Math.max(region.latitudeDelta, region.longitudeDelta)
    : Infinity;
  const viewportSettling = region != null && region !== debouncedViewport;

  const aircraftPending = useDelayedFlag(center != null && query.isFetching);
  const incidentsPending = useDelayedFlag(
    span <= DECLUTTER.INCIDENT_HIDE_SPAN_DEG &&
      (viewportSettling ||
        areaConditionsQuery.isFetching ||
        (route != null && routeConditionsQuery.isFetching))
  );
  const heatPending = useDelayedFlag(
    heatShown &&
      span <= DECLUTTER.HEAT_HIDE_SPAN_DEG &&
      (viewportSettling || heatQuery.isFetching)
  );
  const policePending = useDelayedFlag(
    visibleRouteIds.length > 0 &&
      span <= DECLUTTER.HEAT_HIDE_SPAN_DEG &&
      policeQuery.isFetching
  );
  const loadingLayers = useMemo<LoadingLayer[]>(() => {
    const out: LoadingLayer[] = [];
    if (incidentsPending) out.push({ key: "incidents", label: "Incidents…" });
    if (heatPending) out.push({ key: "heat", label: "Patrol heat…" });
    if (policePending) out.push({ key: "police", label: "Route police…" });
    if (aircraftPending) out.push({ key: "aircraft", label: "Aircraft…" });
    return out;
  }, [incidentsPending, heatPending, policePending, aircraftPending]);

  // Compact "2 police · 1 closure · congestion" string for the active route — shown
  // in the top bar chip + the search sheet. Mirrors the old RoutePanel summary.
  const conditionsSummary = useMemo<string | null>(() => {
    const count = (k: string) => incidents.filter((i) => i.kind === k).length;
    const parts: string[] = [];
    const police = count("police");
    if (police) parts.push(`${police} police`);
    const accidents = count("accident");
    if (accidents) parts.push(`${accidents} accident${accidents > 1 ? "s" : ""}`);
    const closures = count("closure");
    if (closures) parts.push(`${closures} closure${closures > 1 ? "s" : ""}`);
    const works = count("roadworks");
    if (works) parts.push(`${works} roadworks`);
    const hazards = count("hazard");
    if (hazards) parts.push(`${hazards} hazard${hazards > 1 ? "s" : ""}`);
    const weather = count("weather");
    if (weather) parts.push(`${weather} weather`);
    const events = count("event");
    if (events) parts.push(`${events} event${events > 1 ? "s" : ""}`);
    if (count("jam")) parts.push("congestion");
    return parts.length ? parts.join(" · ") : null;
  }, [incidents]);
  const conditionsError = routeConditionsQuery.isError
    ? /too large/i.test((routeConditionsQuery.error as Error)?.message ?? "")
      ? "Route too long for live traffic."
      : "Live traffic unavailable."
    : null;
  const routeError = routeQuery.isError
    ? (routeQuery.error as Error)?.message ?? "Couldn't get directions"
    : null;

  const clearRoute = useCallback(() => setDestination(null), []);

  // Stable callback identities so React.memo on the always-mounted panels (and the
  // always-visible TopBar) can skip re-rendering on every 15s poll. All are pure
  // state dispatchers or functional updates, so empty deps are correct (no stale
  // closures). The plain setX setters passed straight through are already stable.
  const closeSheet = useCallback(() => setActiveSheet(null), []);
  const openSearch = useCallback(() => setActiveSheet("search"), []);
  const openDrawer = useCallback(() => setActiveSheet("drawer"), []);
  const openRoutes = useCallback(() => setActiveSheet("routes"), []);
  const openCannonball = useCallback(() => setActiveSheet("cannonball"), []);
  const openDrivers = useCallback(() => setActiveSheet("drivers"), []);
  const openPlanner = useCallback(() => setActiveSheet("planner"), []);
  const openSources = useCallback(() => setActiveSheet("sources"), []);
  const toggleWatch = useCallback(
    (key: string) =>
      setWatchClasses((prev) =>
        prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
      ),
    []
  );
  const toggleHeat = useCallback(() => setHeatOn((v) => !v), []);
  const toggleAlertExtra = useCallback(
    (key: "road" | "waze" | "hotspot") =>
      setAlertExtras((p) => ({ ...p, [key]: !p[key] })),
    []
  );
  const toggleVisibleRoute = useCallback(
    (id: string) =>
      setVisibleRouteIds((prev) =>
        prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
      ),
    []
  );

  const all = query.data?.aircraft ?? [];
  const filtered = useMemo(() => applyFilters(all, filters), [all, filters]);
  const selected = useMemo(
    () => all.find((a) => a.id === selectedId) ?? null,
    [all, selectedId]
  );

  // Stable object identities so React.memo(FlightMap) can skip re-renders driven
  // by unrelated state.
  const destCoords = useMemo(
    () => (destination ? { lat: destination.lat, lon: destination.lon } : null),
    [destination?.lat, destination?.lon]
  );
  const followCoords = useMemo(() => {
    const f = followId ? all.find((a) => a.id === followId) : null;
    return f ? { lat: f.lat, lon: f.lon } : null;
  }, [all, followId]);

  // Derived trail paths to draw on the map. Default "selected" keeps this to 0–1
  // entries; recomputed when trailsRef is refreshed (trailsVersion bumps).
  const trails = useMemo(() => {
    if (trailsMode === "off") return [];
    const m = trailsRef.current;
    if (trailsMode === "selected") {
      const c = selectedId ? m.get(selectedId) : undefined;
      return c && c.length > 1 ? [{ id: selectedId as string, coords: c }] : [];
    }
    return filtered
      .map((a) => ({ id: a.id, coords: m.get(a.id) ?? [] }))
      .filter((t) => t.coords.length > 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trailsVersion, trailsMode, selectedId, filtered]);

  // Aircraft whose recent trail looks like a circling/loitering pattern (likely
  // patrol, news, surveillance, or a medevac holding). Recomputed when trails
  // refresh; drives a distinct map ring + a raised alert priority below.
  const orbiters = useMemo(() => {
    const m = trailsRef.current;
    const s = new Set<string>();
    for (const a of all) if (isOrbiting(m.get(a.id), a)) s.add(a.id);
    return s;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trailsVersion, all]);

  // Keep the latest center + orbiters in refs. The foreground-alert effect below
  // fires once per poll (its `query.data` dep) and reads these via .current, so it
  // always sees fresh values WITHOUT listing them as deps — listing them would
  // re-run the alert scan on every GPS tick / trail refresh and risk alert spam.
  const centerRef = useRef(center);
  centerRef.current = center;
  const orbitersRef = useRef(orbiters);
  orbitersRef.current = orbiters;

  const filtersActive =
    filters.hideOnGround ||
    filters.minAltFt > 0 ||
    filters.classes.length > 0 ||
    filters.search.trim().length > 0;

  const following = selected != null && followId === selected.id;
  function toggleFollow() {
    setFollowId((cur) =>
      selected && cur === selected.id ? null : selected?.id ?? null
    );
  }

  // Stop following an aircraft that has left the feed.
  useEffect(() => {
    if (followId && !all.some((a) => a.id === followId)) setFollowId(null);
  }, [all, followId]);

  // Accumulate recent positions per aircraft for trails (bounded + pruned).
  useEffect(() => {
    const data = query.data;
    if (!data) return;
    const m = trailsRef.current;
    const present = new Set<string>();
    for (const a of data.aircraft) {
      present.add(a.id);
      const arr = m.get(a.id) ?? [];
      const last = arr[arr.length - 1];
      if (!last || last.lat !== a.lat || last.lon !== a.lon) {
        arr.push({ lat: a.lat, lon: a.lon });
        if (arr.length > TRAIL_MAX_POINTS)
          arr.splice(0, arr.length - TRAIL_MAX_POINTS);
        m.set(a.id, arr);
      }
    }
    for (const id of Array.from(m.keys())) if (!present.has(id)) m.delete(id);
    setTrailsVersion((v) => v + 1);
  }, [query.data]);

  const handleSelectSource = useCallback(
    (key: string) => {
      setSourceKey(key);
      if (key === "gps") {
        loc.setOverride(null);
      } else {
        const t = TEST_LOCATIONS.find((x) => x.key === key);
        if (t) loc.setOverride(t.coords);
      }
    },
    // loc.setOverride is itself a stable useCallback in useVehicleLocation.
    [loc.setOverride]
  );

  const toggleBackgroundAlerts = useCallback(async () => {
    if (bgAlerts) {
      await stopBackgroundAlerts();
      setBgAlerts(false);
      return;
    }
    const res = await startBackgroundAlerts();
    if (res.ok) setBgAlerts(true);
    else
      Alert.alert(
        "Background alerts",
        res.error ?? "Couldn't enable background alerts."
      );
  }, [bgAlerts]);

  // Notification permission: capture the result so we can hint if it's denied.
  // Requested once when `onboarded` becomes true — at hydration for returning
  // users, or right after the onboarding "Get started" tap for first-run users.
  const requestNotif = useCallback(async () => {
    try {
      const { status } = await Notifications.requestPermissionsAsync();
      setNotifStatus(status);
    } catch {
      // ignore
    }
  }, []);
  useEffect(() => {
    if (onboarded === true) requestNotif();
  }, [onboarded, requestNotif]);

  function finishOnboarding() {
    // Flipping onboarded false→true drives the effect above, which primes the
    // permission once, and starts the location watch (useVehicleLocation) — no
    // explicit request needed here.
    setOnboarded(true);
    saveJSON("onboarded", true);
  }
  function dismissNotifHint() {
    setNotifHintDismissed(true);
    saveJSON("notifDeniedHintSeen", true);
  }
  function dismissWhatsNew() {
    saveJSON("lastSeenAppVersion", NOTES_VERSION);
    if (whatsNew?.serverVersion)
      saveJSON("lastSeenServerVersion", whatsNew.serverVersion);
    setWhatsNew(null);
  }
  const showNotifHint =
    notifStatus === "denied" && watchClasses.length > 0 && !notifHintDismissed;

  // Foreground alert: fire when a watched-category aircraft is within the (stable)
  // alert distance AND satisfies the chosen mode. The alert distance is DECOUPLED
  // from the display radius, so panning/zooming or dragging the radius slider never
  // moves the trigger. `approaching` requires the contact to be closing in; `route`
  // requires it to be near/ahead on the active drive. An already-flagged contact is
  // re-announced once it has closed to RE_ANNOUNCE_RATIO of its last call-out range.
  useEffect(() => {
    const data = query.data;
    if (!data) return;
    // Snapshot the latest center + orbiters from their refs for this run (they are
    // intentionally NOT effect deps — see the refs above), so the alert logic uses
    // current values without the effect re-firing on every GPS/trail update.
    const center = centerRef.current;
    const orbiters = orbitersRef.current;
    const watched = new Set(watchClasses);
    const nowInside = new Set<string>();
    const nextPrev = new Map<string, number>();
    const announce: { a: Aircraft; closing: boolean; isNew: boolean }[] = [];
    for (const a of data.aircraft) {
      // Record every contact's distance so "approaching" knows the closure the
      // instant one crosses the ring (even if it was outside last poll).
      nextPrev.set(a.id, a.distanceNm);
      // Ignore stale ADS-B contacts so a dropped-then-reappearing aircraft
      // doesn't re-fire as a fresh event.
      const fresh = a.seenSec == null || a.seenSec <= 60;
      if (!fresh) continue;
      if (a.distanceNm > alertDistanceNm) continue;
      if (!a.classes.some((c) => watched.has(c))) continue;
      const prev = prevDistRef.current.get(a.id);
      // First sighting (no prior distance) counts as closing so a contact that pops
      // up already inside the ring still alerts.
      const closing = prev == null || a.distanceNm < prev - 0.05;
      let candidate = true;
      if (alertMode === "approaching") candidate = closing;
      else if (alertMode === "route")
        candidate =
          route && center
            ? aheadOnRoute(route, center, a, ROUTE_ALERT_CORRIDOR_NM)
            : false;
      // An orbiting watched aircraft (likely patrol/news/surveillance) always
      // qualifies — it holds a near-constant distance, which "approaching" misses.
      if (orbiters.has(a.id)) candidate = true;
      if (!candidate) continue;
      nowInside.add(a.id);
      if (!insideRef.current.has(a.id)) {
        announce.push({ a, closing, isNew: true });
      } else {
        // Already tracked — re-announce only once it's meaningfully closer.
        const last = announcedRef.current.get(a.id);
        if (
          last != null &&
          a.distanceNm <= last * RE_ANNOUNCE_RATIO &&
          a.distanceNm >= 0.4
        )
          announce.push({ a, closing, isNew: false });
      }
    }
    insideRef.current = nowInside;
    prevDistRef.current = nextPrev;
    // Forget announce-distance memory for contacts no longer inside the ring.
    for (const id of Array.from(announcedRef.current.keys()))
      if (!nowInside.has(id)) announcedRef.current.delete(id);
    if (!announce.length) return;

    // Surface the nearest, preferring brand-new contacts over re-announcements.
    announce.sort(
      (x, y) =>
        Number(y.isNew) - Number(x.isNew) || x.a.distanceNm - y.a.distanceNm
    );
    for (const item of announce)
      announcedRef.current.set(item.a.id, item.a.distanceNm);

    const { a, closing, isNew } = announce[0];
    const orbiting = orbiters.has(a.id);
    const badge = classBadge(a.classes);
    const cls = a.classes.find((c) => watched.has(c)) ?? a.classes[0];
    const clsName = cls.charAt(0).toUpperCase() + cls.slice(1);
    const name = a.callsign || a.registration || a.id.toUpperCase();
    const newCount = announce.reduce((n, x) => n + (x.isNew ? 1 : 0), 0);
    const extra = newCount > 1 ? ` +${newCount - 1} more` : "";
    const motion = orbiting
      ? " orbiting"
      : closing && alertMode !== "radius"
        ? " inbound"
        : "";
    const lead = isNew ? "" : "Closer — ";
    const title = `${badge?.emoji ?? "✈"} ${lead}${clsName} aircraft${motion}`;
    const body = `${name} · ${a.operator ? a.operator + " · " : ""}${a.distanceNm.toFixed(1)} nm${extra}`;

    const chime = audioMode === "chime" || audioMode === "both";
    const speak = audioMode === "voice" || audioMode === "both";

    setAlert({ id: a.id, title, body, color: badge?.color ?? "#FF3B30" });
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(
      () => {}
    );
    Notifications.scheduleNotificationAsync({
      content: { title, body, sound: chime },
      trigger: null,
    }).catch(() => {});

    if (speak) {
      const airframe = a.airframe === "rotor" ? "helicopter" : "aircraft";
      const bearing = center
        ? bearingCardinal(center, { lat: a.lat, lon: a.lon })
        : "";
      Speech.speak(
        `${clsName} ${airframe}, ${a.distanceNm.toFixed(0)} nautical miles${
          bearing ? `, ${bearing}` : ""
        }${orbiting ? ", orbiting overhead" : closing ? ", inbound" : ""}`
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.data, watchClasses, alertDistanceNm, alertMode, audioMode, route]);

  // De-dupe memory for the expanded road/police voice alerts: each incident is
  // announced once (forgotten when it's no longer ahead so a re-encounter re-fires),
  // and the very-frequent-reports alert fires on the rising edge into a high-risk cell.
  const announcedExtraRef = useRef<Set<string>>(new Set());
  const hotspotActiveRef = useRef(false);

  // Expanded alerts: road conditions (traffic/accident/road work) + Waze police
  // reports AHEAD on the route, and entering an area with very frequent police reports.
  // Voice + haptic + in-app banner only — deliberately NO OS notification (by design:
  // sound, not notifications). Spoken only when the Sound mode includes voice. Reads the
  // route-corridor incidents directly so it's independent of the map's display
  // kind-filter. While the server says Waze is off, nothing that only Waze reported is
  // announced, and neither are the Waze and very-frequent-reports alerts.
  useEffect(() => {
    const center = centerRef.current;
    const speak = audioMode === "voice" || audioMode === "both";
    const ROAD_KINDS = new Set(["jam", "accident", "roadworks"]);

    const candidates: { id: string; kind: string; distMi: number }[] = [];
    const present = new Set<string>();
    if (route && center) {
      for (const i of routeConditionsQuery.data?.incidents ?? []) {
        if (!wazeOn && onlyFromWaze(i)) continue;
        const isWazePolice = i.kind === "police" && i.sources.includes("waze");
        const isRoad = ROAD_KINDS.has(i.kind);
        const wanted =
          (alertExtras.road && isRoad) || (wazeAlertsOn && isWazePolice);
        if (!wanted) continue;
        if (!pointAheadOnRoute(route, center, i.lat, i.lon, ROUTE_ALERT_CORRIDOR_NM))
          continue;
        present.add(i.id);
        if (announcedExtraRef.current.has(i.id)) continue;
        const distMi = distanceNm(center, { lat: i.lat, lon: i.lon }) * 1.15078;
        candidates.push({ id: i.id, kind: i.kind, distMi });
      }
    }
    // Forget ids no longer ahead so a later re-encounter can re-announce.
    for (const id of Array.from(announcedExtraRef.current))
      if (!present.has(id)) announcedExtraRef.current.delete(id);

    if (candidates.length) {
      candidates.sort((a, b) => a.distMi - b.distMi);
      const nearest = candidates[0];
      for (const c of candidates) announcedExtraRef.current.add(c.id);
      const more = candidates.length - 1;
      const META: Record<string, { word: string; emoji: string; color: string }> = {
        jam: { word: "Heavy traffic", emoji: "🐌", color: color.severity.major },
        accident: { word: "Accident", emoji: "💥", color: color.incident.accident },
        roadworks: { word: "Road work", emoji: "🚧", color: color.incident.roadworks },
        police: { word: "Police reported", emoji: "🚓", color: color.incident.police },
      };
      const meta = META[nearest.kind] ?? META.roadworks;
      const miles = Math.max(1, Math.round(nearest.distMi));
      setAlert({
        id: `extra-${nearest.id}`,
        title: `${meta.emoji} ${meta.word} ahead`,
        body: `${miles} mi ahead${more ? ` · +${more} more` : ""}`,
        color: meta.color,
      });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(
        () => {}
      );
      if (speak)
        Speech.speak(`${meta.word} ahead, ${miles} mile${miles === 1 ? "" : "s"}.`);
    }

    // Very frequent police reports: rising edge into a high-risk cell (a red patrol-heat
    // cell, "Very frequent" in the key) at the current position.
    const inHotspot = enforcementAlertsOn && heatQuery.data?.risk === "high";
    if (inHotspot && !hotspotActiveRef.current) {
      setAlert({
        id: "extra-hotspot",
        title: "📍 Very frequent police reports",
        body: "Police are reported in this area very often.",
        color: color.status.danger,
      });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(
        () => {}
      );
      if (speak) Speech.speak("Entering an area with very frequent police reports.");
    }
    hotspotActiveRef.current = !!inHotspot;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeConditionsQuery.data, heatQuery.data, route, alertExtras, audioMode, wazeOn]);

  // Real safe-area top inset (Dynamic Island / notch) instead of the old
  // status-bar-height guess, so the top chrome clears the island on iPhone 16/17.
  const topInset = insets.top + 6;

  return (
    <View style={styles.root}>
      {center ? (
        <FlightMap
          center={mapCenter ?? center}
          radiusNm={radiusNm}
          aircraft={filtered}
          selectedId={selectedId}
          onSelect={setSelectedId}
          route={route}
          destination={destCoords}
          followCoords={followCoords}
          trails={trails}
          orbiters={orbiters}
          incidents={incidents}
          fuelStations={fuelStations}
          heat={heat}
          heatOn={heatShown}
          patrolRisk={heat?.risk}
          routePolylines={routePolylines}
          policeHeat={policeHeat}
          controlsTop={topInset + 52}
          onRegionChange={setRegion}
        />
      ) : (
        <View style={styles.placeholder} accessibilityLiveRegion="polite">
          {loc.status === "denied" || loc.status === "error" ? (
            <>
              <Text style={styles.placeholderIcon}>📍</Text>
              <Text style={styles.placeholderText}>
                {loc.status === "denied"
                  ? "Location access is off — turn it on in Settings, or open ☰ Menu → Location to pick a test location."
                  : `${loc.error ?? "Couldn't get your location"}. Open ☰ Menu → Location to pick a test location.`}
              </Text>
            </>
          ) : (
            <Loading size="large" label="Waiting for GPS fix…" />
          )}
        </View>
      )}

      {/* Persistent top chrome: ☰ menu + search/route pill (replaces the old
          always-on SearchPanel header + RoutePanel). */}
      <TopBar
        topInset={topInset}
        onMenu={openDrawer}
        onSearch={openSearch}
        destination={destination}
        route={route}
        routing={routeQuery.isFetching}
        conditionsSummary={conditionsSummary}
        onClearRoute={clearRoute}
      />

      {/* Transient top toasts (alert / errors / hints) — their own layer below the
          top bar, inset on the right so the map's control column never overlaps. */}
      <View
        style={[styles.toasts, { top: topInset + 52 }]}
        pointerEvents="box-none"
      >
        {/* Stacked "what's loading" HUD — one row per relevant map layer that's
            still fetching (debounced so fast loads don't flash). */}
        <LayerLoadingHud layers={loadingLayers} />
        <AlertBanner
          alert={alert}
          onDismiss={() => setAlert(null)}
          onPress={(id) => setSelectedId(id)}
        />
        {/* A build made without a server address asks nobody, so no request fails:
            this banner says why the map has no aircraft, from the first second. */}
        {!SERVER_CONFIGURED ? (
          <View style={styles.errorBanner} accessibilityRole="alert">
            <Text style={styles.errorText}>This build has no server set up</Text>
            <Text style={styles.errorSub}>
              It was made without a server address, so it cannot show aircraft, routes
              or the live map. Whoever made this build needs to add the address and
              build again.
            </Text>
          </View>
        ) : query.isError && (
          <View style={styles.errorBanner}>
            <Text style={styles.errorText}>
              {(query.error as Error)?.message ?? "Cannot reach proxy server"}
            </Text>
            <Text style={styles.errorSub}>
              {IS_LAN_DEV
                ? `Trying ${API_BASE_URL} — is the server running on the same Wi-Fi?`
                : "The server may be waking up (first request can take ~30 s). Check your connection and try again."}
            </Text>
          </View>
        )}
        {showNotifHint && (
          <View style={styles.notifHint}>
            <Text style={styles.notifHintText}>
              🔕 Alerts are off — enable notifications in Settings to get pinged
              when watched aircraft appear.
            </Text>
            <View style={styles.notifHintRow}>
              <Pressable
                onPress={() => Linking.openURL("app-settings:")}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Open Settings"
              >
                <Text style={styles.notifHintBtn}>Open Settings</Text>
              </Pressable>
              <Pressable
                onPress={dismissNotifHint}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Dismiss notification hint"
              >
                <Text style={styles.notifHintDismiss}>Dismiss</Text>
              </Pressable>
            </View>
          </View>
        )}
      </View>

      {/* One bottom sheet: the aircraft list, swapping in place to the detail view
          when an aircraft is selected (replaces BottomPanel + FlightDetailSheet). */}
      {center && (
        <BottomSheet
          showDetail={selected != null}
          count={filtered.length}
          list={
            <FlightList
              aircraft={filtered}
              selectedId={selectedId}
              onSelect={setSelectedId}
              loading={query.isLoading}
              filtersActive={filtersActive}
              onClearFilters={() => setFilters(DEFAULT_FILTERS)}
            />
          }
          detail={
            selected ? (
              <FlightDetailContent
                aircraft={selected}
                onBack={() => setSelectedId(null)}
                following={following}
                onToggleFollow={toggleFollow}
              />
            ) : null
          }
        />
      )}

      {/* Modal surfaces — one-overlay-gated by activeSheet. */}
      <SearchSheet
        visible={activeSheet === "search"}
        onClose={closeSheet}
        bottomInset={insets.bottom}
        near={center}
        destination={destination}
        route={route}
        routing={routeQuery.isFetching}
        routeError={routeError}
        onSetDestination={setDestination}
        onClearRoute={clearRoute}
        conditionsSummary={conditionsSummary}
        conditionsError={conditionsError}
        searchText={filters.search}
        onSearchTextChange={(t) => setFilters({ ...filters, search: t })}
        matchCount={filtered.length}
        totalCount={all.length}
      />
      <MenuDrawer
        visible={activeSheet === "drawer"}
        onClose={closeSheet}
        topInset={insets.top}
        bottomInset={insets.bottom}
        filters={filters}
        onFiltersChange={setFilters}
        radiusNm={radiusNm}
        onRadiusChange={setRadiusNm}
        watchClasses={watchClasses}
        onToggleWatch={toggleWatch}
        alertDistanceNm={alertDistanceNm}
        onAlertDistanceChange={setAlertDistanceNm}
        alertMode={alertMode}
        onAlertModeChange={setAlertMode}
        audioMode={audioMode}
        onAudioModeChange={setAudioMode}
        alertExtras={alertExtras}
        onToggleAlertExtra={toggleAlertExtra}
        bgAlerts={bgAlerts}
        onToggleBackground={toggleBackgroundAlerts}
        wazeOn={wazeOn}
        heatOn={heatOn}
        onToggleHeat={toggleHeat}
        trailsMode={trailsMode}
        onTrailsModeChange={setTrailsMode}
        routeCount={savedRoutes.length}
        onOpenRoutes={openRoutes}
        onOpenCannonball={openCannonball}
        onOpenDrivers={openDrivers}
        onOpenPlanner={openPlanner}
        sourceKey={sourceKey}
        onSelectSource={handleSelectSource}
        onOpenSources={openSources}
      />
      <Onboarding visible={onboarded === false} onDone={finishOnboarding} />
      <WhatsNew
        visible={whatsNew != null && activeSheet === null}
        version={whatsNew?.version ?? NOTES_VERSION}
        sections={whatsNew?.sections ?? []}
        onDone={dismissWhatsNew}
      />
      <SavedRoutesPanel
        visible={activeSheet === "routes"}
        onClose={closeSheet}
        bottomInset={insets.bottom}
        routes={savedRoutes}
        onChanged={refetchRoutes}
        visibleRouteIds={visibleRouteIds}
        onToggleVisible={toggleVisibleRoute}
        departAt={departAt}
        onChangeDepartAt={setDepartAt}
        wazeOn={wazeOn}
      />
      <CannonballPanel
        visible={activeSheet === "cannonball"}
        onClose={closeSheet}
        bottomInset={insets.bottom}
        stats={cannonball}
        onStart={cannonball.start}
        onStop={cannonball.stop}
        onReset={cannonball.reset}
        onOpenRoutes={openRoutes}
        onOpenDrivers={openDrivers}
        onOpenPlanner={openPlanner}
        live={cannonball.live}
        onToggleLive={cannonball.setLiveEnabled}
        onSetCurrentDriver={cannonball.setCurrentDriver}
        onAddDriver={cannonball.addDriver}
        serverConfigured={SERVER_CONFIGURED}
      />
      <CannonballPlannerPanel
        visible={activeSheet === "planner"}
        onClose={closeSheet}
        bottomInset={insets.bottom}
        savedRoutes={savedRoutes}
        gpsAvgMph={cannonball.avgMph}
        etaFactors={plannerEtaFactors}
        departAt={departAt}
        cannonballPriors={cannonballPriors}
        onOpenRoutes={openRoutes}
      />
      <DriversPanel
        visible={activeSheet === "drivers"}
        onClose={closeSheet}
        bottomInset={insets.bottom}
        drivers={cannonball.drivers}
        runActive={cannonball.active}
        onAddDriver={cannonball.addDriver}
        onRemoveDriver={cannonball.removeDriver}
        onSetCurrentDriver={cannonball.setCurrentDriver}
        contactsLookup={contactsAvailable()}
      />
      <DataSourcesPanel
        visible={activeSheet === "sources"}
        onClose={closeSheet}
        bottomInset={insets.bottom}
        serverConfigured={SERVER_CONFIGURED}
      />
      <StatusBar style="dark" />
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <QueryClientProvider client={queryClient}>
        <Screen />
      </QueryClientProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: color.surface.screen },
  placeholder: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 32,
    gap: 12,
  },
  placeholderIcon: { fontSize: 44 },
  placeholderText: { color: color.text.tertiary, fontSize: 15, textAlign: "center" },
  // Transient toast column under the top bar. Inset on the right so the map's
  // control column (recenter + map type) never sits underneath a banner.
  toasts: { position: "absolute", left: 10, right: 64 },
  errorBanner: {
    marginTop: 8,
    backgroundColor: "rgba(255,59,48,0.95)",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  errorText: { color: color.text.onAccent, fontSize: 13, fontWeight: "600" },
  errorSub: { color: color.text.onAccent, fontSize: 11, marginTop: 2, opacity: 0.9 },
  notifHint: {
    marginTop: 8,
    backgroundColor: "rgba(255,255,255,0.96)",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderLeftWidth: 4,
    borderLeftColor: color.status.warning,
  },
  notifHintText: { color: color.text.secondary, fontSize: 12.5, lineHeight: 17 },
  notifHintRow: { flexDirection: "row", gap: 18, marginTop: 6 },
  notifHintBtn: { color: color.text.link, fontSize: 13, fontWeight: "700" },
  notifHintDismiss: { color: color.text.muted, fontSize: 13, fontWeight: "600" },
});
