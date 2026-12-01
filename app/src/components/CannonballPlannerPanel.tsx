import React, { useEffect, useMemo, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  Modal,
  ScrollView,
  TextInput,
  Switch,
} from "react-native";
import { CannonballPriors, SavedRoute } from "../types";
import { ROUTE_PRESETS, routeColor } from "../routePresets";
import { CANNONBALL_DESTINATION } from "../config";
import { distanceNm } from "../geo";
import { MILES_PER_NM } from "../cannonballStore";
import { fmtMph, fmtTripDuration, fmtEtaDateTime, fmtDepart } from "../format";
import { loadJSON, saveJSON } from "../storage";
import { color, hit } from "../theme";

const STORAGE_KEY = "cannonball:planner";
const STOP_MINUTES = 10; // assumed time off the road per fuel stop
// Fraction of the tank the planner refuses to plan into. Without it the model assumed a
// bone-dry arrival at every pump (ceil(miles / full range) ran the tank to exactly 0),
// which under-counts stops for any real driver. 10% of a 16 gal tank ≈ 1.6 gal held back.
const FUEL_RESERVE_FRACTION = 0.1;
const METERS_PER_MILE = 1609.344;

interface PlannerInputs {
  avgSpeed: string; // mph (manual)
  tankGallons: string; // usable fuel
  mpg: string; // vehicle economy
  useGps: boolean; // pull the live Cannonball trip average instead of avgSpeed
}
// No pace by default: the planner asks for one.
const DEFAULT_INPUTS: PlannerInputs = {
  avgSpeed: "",
  tankGallons: "",
  mpg: "",
  useGps: false,
};

interface Props {
  visible: boolean;
  onClose: () => void;
  /** Home-indicator safe-area inset, passed from the screen (Modal breaks context). */
  bottomInset?: number;
  /** Built NYC→LA routes (carry distanceMeters + polyline for the distance basis). */
  savedRoutes: SavedRoute[];
  /** Live Cannonball trip average (miles / elapsed, incl. stops); null when no run. */
  gpsAvgMph: number | null;
  /** Per-route conditions ETA multipliers (routeId → factor ≥ 1) from the statistical
   *  model, time-weighted to `departAt` upstream so the slowdown reflects the chosen
   *  departure. Missing/empty → free-flow (factor 1). */
  etaFactors?: Record<string, number>;
  /** Shared "Leaving NYC" departure from the Routes page (null = now/live). Anchors the
   *  predicted-arrival clock so it reads "Leave Thu 3:30 PM → arrive ~ Sat 8:14 AM".
   *  Read-only here — it's set on the Routes page (tap the Departure row to jump there). */
  departAt?: Date | null;
  /** Reference figures from records of past runs. The planner shows only their elapsed
   *  times and fuel stops, under "Predicted finish": no speed from them is shown or used as
   *  a pace. Null until the first recommendation loads. */
  cannonballPriors?: CannonballPriors | null;
  /** Open the Routes panel so an unbuilt route can be built / the departure set. */
  onOpenRoutes: () => void;
}

// One route's full-distance basis: the Apple Maps road distance (distanceMeters) for
// the NYC→LA legs plus a straight-line hop from the polyline's end to the Portofino
// finish. Note this main-leg basis is road miles, NOT the chord-summed great-circle
// distance the live tracker uses for remaining-miles — road miles are the more accurate
// figure for planning, so the two screens can differ slightly on the same route.
interface RouteMiles {
  id: string;
  name: string;
  color: string;
  miles: number | null; // null → not built yet
  built: boolean;
}

// The computed prediction for one route at the current inputs.
interface Prediction {
  driveSec: number | null; // driving time AFTER the conditions adjustment
  freeFlowDriveSec: number | null; // before adjustment (distance ÷ speed) — for the delta
  stops: number | null; // fuel stops (needs a valid tank × mpg range)
  stopSec: number | null; // time off the road: stops × STOP_MINUTES
  totalSec: number | null; // adjusted driving + stopSec
  etaMs: number | null; // arrival = departure base (departEpoch, else now) + totalSec
  // Figures that move with EVERY tank/mpg keystroke, unlike `stops` (a step function).
  gallonsUsed: number | null; // fuel burned over the route (miles ÷ mpg)
  // What it would take to drop ONE stop, at the other input held fixed. Rounded UP to
  // 0.1 so the quoted figure actually achieves the drop (see ceil1). Null when already 0.
  nextDropMpg: number | null;
  nextDropTankGal: number | null;
}

/** Tank + economy as entered, plus the reserve fraction held back. */
export interface FuelInputs {
  tankGal: number;
  mpg: number;
  reserveFrac: number;
}

/** Miles the planner will actually run a tank before refuelling (reserve excluded). */
export function planningRangeMi(f: FuelInputs): number {
  return f.tankGal * f.mpg * (1 - f.reserveFrac);
}

// Round UP to 0.1. A threshold rounded DOWN (or to nearest) can quote an mpg that still
// leaves the old stop count once ceil() sees 6.0000001 tanks — up is always achievable.
function ceil1(x: number): number {
  return Math.ceil(x * 10) / 10;
}

function num(s: string): number {
  const v = parseFloat(s);
  return isFinite(v) ? v : NaN;
}

// Pure prediction core (exported for unit tests). Applies the conditions factor: an
// ABSOLUTE multiplier when `speed` is a manual free-flow guess, or a RELATIVE tilt
// (factor ÷ route-mean, clamped) when it's a measured GPS average that already embeds
// average conditions — so the realized slowdown isn't double-counted. Returns each route's
// prediction plus the fastest built route's id (which can shift off the shortest route).
export function computePredictions(
  routeMiles: RouteMiles[],
  opts: {
    speed: number;
    speedValid: boolean;
    /** Tank + economy, or null until both are entered. The planner derives the usable
     *  range from these so the reserve is applied in ONE place. */
    fuel: FuelInputs | null;
    etaFactors: Record<string, number>;
    gpsActive: boolean;
    now: number;
    /** Departure base (epoch ms) the elapsed time is added to. Omitted/undefined → `now`
     *  (today's "leave now" behavior). Set to the "Leaving NYC" date to anchor arrivals. */
    departEpoch?: number;
  }
): { predictions: Record<string, Prediction>; fastestId: string | null } {
  const { speed, speedValid, fuel, etaFactors, gpsActive, now, departEpoch } = opts;
  const base = departEpoch ?? now;
  const planRangeMi = fuel ? planningRangeMi(fuel) : null;
  const builtFactors = routeMiles
    .filter((r) => r.built)
    .map((r) => etaFactors[r.id])
    .filter((f): f is number => typeof f === "number" && isFinite(f));
  const meanFactor = builtFactors.length
    ? builtFactors.reduce((a, b) => a + b, 0) / builtFactors.length
    : 1;
  const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
  const preds: Record<string, Prediction> = {};
  let fastest: string | null = null;
  let fastestSec = Infinity;
  for (const r of routeMiles) {
    if (r.miles == null) {
      preds[r.id] = {
        driveSec: null,
        freeFlowDriveSec: null,
        stops: null,
        stopSec: null,
        totalSec: null,
        etaMs: null,
        gallonsUsed: null,
        nextDropMpg: null,
        nextDropTankGal: null,
      };
      continue;
    }
    const freeFlowDriveSec = speedValid ? (r.miles / speed) * 3600 : null;
    const routeFactor = etaFactors[r.id];
    const applied = gpsActive
      ? clamp((routeFactor ?? meanFactor) / meanFactor, 0.8, 1.25)
      : routeFactor ?? 1;
    const driveSec = freeFlowDriveSec != null ? freeFlowDriveSec * applied : null;
    // Tanks needed, then stops = tanks - 1 (you start full, and the last tank runs to
    // the finish). planRangeMi already excludes the reserve.
    const tanks = planRangeMi != null ? Math.ceil(r.miles / planRangeMi) : null;
    const stops = tanks != null ? Math.max(0, tanks - 1) : null;
    const stopSec = stops != null ? stops * STOP_MINUTES * 60 : null;
    const totalSec = driveSec != null ? driveSec + (stopSec ?? 0) : null;
    const etaMs = totalSec != null ? base + totalSec * 1000 : null;
    const gallonsUsed = fuel ? r.miles / fuel.mpg : null;
    // One fewer stop needs the route covered in (tanks - 1) tanks, i.e. a planning range
    // of miles / (tanks - 1). Solve that back into the mpg (tank fixed) or the tank size
    // (mpg fixed) that would get there. Undefined once no stop is left to drop.
    let nextDropMpg: number | null = null;
    let nextDropTankGal: number | null = null;
    if (fuel && tanks != null && tanks > 1) {
      const needRangeMi = r.miles / (tanks - 1);
      const usable = 1 - fuel.reserveFrac;
      nextDropMpg = ceil1(needRangeMi / (fuel.tankGal * usable));
      nextDropTankGal = ceil1(needRangeMi / (fuel.mpg * usable));
    }
    preds[r.id] = {
      driveSec,
      freeFlowDriveSec,
      stops,
      stopSec,
      totalSec,
      etaMs,
      gallonsUsed,
      nextDropMpg,
      nextDropTankGal,
    };
    if (totalSec != null && totalSec < fastestSec) {
      fastestSec = totalSec;
      fastest = r.id;
    }
  }
  return { predictions: preds, fastestId: fastest };
}

// Exported for unit tests (regression guard on stat-label wrapping).
export function StatCell({ value, label }: { value: string; label: string }) {
  return (
    <View style={styles.statCell}>
      <Text
        style={styles.statValue}
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.8}
        maxFontSizeMultiplier={1.3}
      >
        {value}
      </Text>
      <Text style={styles.statLabel} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

/**
 * Cannonball Time & Fuel Planner — a layer under the Cannonball that turns what we know
 * about the three NYC→LA routes into a predicted elapsed time to the Portofino. The
 * user dials in an average speed (or pulls the live GPS trip average), a fuel-tank size,
 * and the car's MPG; we derive how many fuel stops each route needs (10 min each, full
 * tank to start, refuelling before the reserve rather than on fumes) and add that to the
 * driving time. The stop COUNT is a step function, so each route also shows the figures
 * that track the inputs continuously — gallons burned, time standing at the pump, and
 * what it would take to drop a stop. Its own top-level modal, reachable
 * from Menu → Time & Fuel and from the Cannonball panel — NOT nested inside another
 * modal (iOS won't present a modal over a presented one).
 */
export default function CannonballPlannerPanel({
  visible,
  onClose,
  bottomInset = 0,
  savedRoutes,
  gpsAvgMph,
  etaFactors = {},
  departAt = null,
  cannonballPriors = null,
  onOpenRoutes,
}: Props) {
  const [inputs, setInputs] = useState<PlannerInputs>(DEFAULT_INPUTS);
  const [loaded, setLoaded] = useState(false);

  // Load persisted inputs once; save on every change after that (best-effort).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const saved = await loadJSON<PlannerInputs>(STORAGE_KEY, DEFAULT_INPUTS);
      if (!cancelled) {
        setInputs({ ...DEFAULT_INPUTS, ...saved });
        setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    if (loaded) void saveJSON(STORAGE_KEY, inputs);
  }, [inputs, loaded]);

  function set<K extends keyof PlannerInputs>(key: K, value: PlannerInputs[K]) {
    setInputs((prev) => ({ ...prev, [key]: value }));
  }

  // Per-route distance basis (NYC→LA + hop to the Portofino).
  const routeMiles = useMemo<RouteMiles[]>(() => {
    const dest = { lat: CANNONBALL_DESTINATION.lat, lon: CANNONBALL_DESTINATION.lon };
    return ROUTE_PRESETS.map((p) => {
      const built = savedRoutes.find((r) => r.id === p.id);
      let miles: number | null = null;
      if (built) {
        const last = built.polyline[built.polyline.length - 1];
        const hopMi = last ? distanceNm(last, dest) * MILES_PER_NM : 0;
        miles = built.distanceMeters / METERS_PER_MILE + hopMi;
      }
      return { id: p.id, name: p.name, color: routeColor(p.id), miles, built: !!built };
    });
  }, [savedRoutes]);

  // Effective inputs.
  const gpsReady = gpsAvgMph != null && isFinite(gpsAvgMph) && gpsAvgMph > 0;
  const gpsActive = inputs.useGps && gpsReady;
  const manualSpeed = num(inputs.avgSpeed);
  const speed = gpsActive ? (gpsAvgMph as number) : manualSpeed;
  const speedValid = isFinite(speed) && speed > 0;

  const tank = num(inputs.tankGallons);
  const mpg = num(inputs.mpg);
  // Memoised so the predictions memo below doesn't see a fresh object every render.
  const fuel = useMemo<FuelInputs | null>(
    () =>
      tank > 0 && mpg > 0
        ? { tankGal: tank, mpg, reserveFrac: FUEL_RESERVE_FRACTION }
        : null,
    [tank, mpg]
  );
  const tankRangeMi = fuel ? fuel.tankGal * fuel.mpg : null; // full tank, for reference
  const planRangeMi = fuel ? planningRangeMi(fuel) : null; // what we actually plan on

  // Arrival is anchored to the shared "Leaving NYC" departure when set; null → "leave now".
  const departEpoch = departAt ? departAt.getTime() : null;

  // Predictions, plus the fastest built route (lowest adjusted total) for a badge.
  const { predictions, fastestId } = useMemo(
    () =>
      computePredictions(routeMiles, {
        speed,
        speedValid,
        fuel,
        etaFactors,
        gpsActive,
        now: Date.now(),
        departEpoch: departEpoch ?? undefined,
      }),
    // gpsAvgMph drives `speed`/`gpsActive`; departEpoch pins the arrival clock — both listed
    // so the ETA refreshes when the live average moves or the departure changes. (Date.now()
    // is intentionally NOT a dep, so the "leave now" clock doesn't tick while the panel sits.)
    [routeMiles, speed, speedValid, fuel, etaFactors, gpsActive, departEpoch]
  );

  const anyBuilt = routeMiles.some((r) => r.built);
  const fuelIncomplete = fuel == null;

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} />
      <View style={[styles.card, { paddingBottom: 28 + bottomInset }]}>
        <ScrollView keyboardShouldPersistTaps="handled">
          <View style={styles.headerRow}>
            <Text style={styles.cardTitle}>⏱ Time &amp; Fuel Planner</Text>
            <Pressable onPress={onClose} hitSlop={12}>
              <Text style={styles.close}>✕</Text>
            </Pressable>
          </View>
          <Text style={styles.subtitle}>
            Predicts elapsed time to the Portofino on each route from your average speed,
            tank size, and MPG — adding {STOP_MINUTES} min per fuel stop.
          </Text>

          {/* --- Inputs --- */}
          <Text style={styles.section}>Average speed</Text>
          <View style={styles.switchRow}>
            <Text style={styles.switchLabel}>📍 Use GPS average speed</Text>
            <Switch
              value={inputs.useGps}
              onValueChange={(v) => set("useGps", v)}
              trackColor={{ true: color.brand.accentDeep, false: color.control.trackOff }}
              accessibilityLabel="Use GPS average speed"
            />
          </View>
          {inputs.useGps && !gpsReady && (
            <Text style={styles.warnNote}>
              No GPS average yet — start a Cannonball run to capture one.{" "}
              {speedValid ? "Using your entered speed for now." : "Until then, enter a speed below."}
            </Text>
          )}
          <View style={styles.fieldRow}>
            <TextInput
              style={[styles.input, gpsActive && styles.inputDisabled]}
              value={gpsActive ? String(Math.round(gpsAvgMph as number)) : inputs.avgSpeed}
              onChangeText={(t) => set("avgSpeed", t.replace(/[^0-9.]/g, ""))}
              editable={!gpsActive}
              keyboardType="decimal-pad"
              returnKeyType="done"
              placeholder="Your speed"
              placeholderTextColor={color.text.placeholder}
              accessibilityLabel="Average speed in mph"
            />
            <Text style={styles.unit} numberOfLines={1}>
              mph
            </Text>
          </View>
          <Text style={styles.fieldHint}>
            {gpsActive
              ? `Using your live trip average (${fmtMph(gpsAvgMph)}).`
              : speedValid
                ? "Your door-to-door average, including ordinary slowdowns."
                : "Enter the average speed you expect to hold, door to door. The planner does not assume one."}
          </Text>

          <Text style={styles.section}>Fuel</Text>
          <View style={styles.dualRow}>
            <View style={styles.dualField}>
              <Text style={styles.fieldLabel}>Tank (total)</Text>
              <View style={styles.fieldRow}>
                <TextInput
                  style={styles.input}
                  value={inputs.tankGallons}
                  onChangeText={(t) => set("tankGallons", t.replace(/[^0-9.]/g, ""))}
                  keyboardType="decimal-pad"
                  returnKeyType="done"
                  placeholder="16"
                  placeholderTextColor={color.text.placeholder}
                  accessibilityLabel="Fuel tank size in gallons"
                />
                <Text style={styles.unit} numberOfLines={1}>
                  gal
                </Text>
              </View>
            </View>
            <View style={styles.dualField}>
              <Text style={styles.fieldLabel} numberOfLines={1}>
                Economy
              </Text>
              <View style={styles.fieldRow}>
                <TextInput
                  style={styles.input}
                  value={inputs.mpg}
                  onChangeText={(t) => set("mpg", t.replace(/[^0-9.]/g, ""))}
                  keyboardType="decimal-pad"
                  returnKeyType="done"
                  placeholder="28"
                  placeholderTextColor={color.text.placeholder}
                  accessibilityLabel="Vehicle fuel economy in miles per gallon"
                />
                <Text style={styles.unit} numberOfLines={1}>
                  mpg
                </Text>
              </View>
            </View>
          </View>
          <Text style={styles.fieldHint}>
            {tankRangeMi != null && planRangeMi != null
              ? `≈ ${Math.round(tankRangeMi)} mi per tank — planning on ${Math.round(
                  planRangeMi
                )} mi of it, holding back a ${Math.round(
                  FUEL_RESERVE_FRACTION * 100
                )}% reserve. A stop goes in each time you'd drop into it.`
              : "Enter tank size and MPG to factor in fuel stops."}
          </Text>

          {/* --- Departure (referenced from the Routes page; read-only here) --- */}
          <Text style={styles.section}>Departure</Text>
          <Pressable
            style={styles.departRow}
            onPress={onOpenRoutes}
            accessibilityRole="button"
            accessibilityLabel="Leaving NYC departure — set it on the Routes screen"
          >
            <Text style={styles.departLabel} numberOfLines={1}>
              🕒 Leaving NYC
            </Text>
            <Text style={styles.departValue} numberOfLines={1}>
              {departAt ? fmtDepart(departAt) : "Now (live)"}
            </Text>
            <Text style={styles.departChange}>›</Text>
          </Pressable>
          <Text style={styles.fieldHint}>
            {departAt
              ? "Arrival times below are anchored to this departure — change it on the Routes screen."
              : "Set a departure on the Routes screen to anchor arrival times."}
          </Text>

          {/* --- Predictions --- */}
          <Text style={styles.section}>Predicted finish</Text>
          {cannonballPriors && (
            <Text style={styles.fieldHint} numberOfLines={2}>
              📊 Records (modern, same route, n={cannonballPriors.sampleSize}): median{" "}
              {fmtTripDuration(cannonballPriors.elapsedHoursMedian * 3600)} · range{" "}
              {fmtTripDuration(cannonballPriors.elapsedHoursRange[0] * 3600)}–
              {fmtTripDuration(cannonballPriors.elapsedHoursRange[1] * 3600)} · ~
              {cannonballPriors.fuelStopsMedian} fuel stops
            </Text>
          )}
          {!anyBuilt ? (
            <Text style={styles.hint}>
              Build the three NYC→LA routes to see a predicted finish time for each.
            </Text>
          ) : (
            routeMiles.map((r) => {
              const p = predictions[r.id];
              const isFastest = r.id === fastestId && r.built;
              return (
                <View key={r.id} style={styles.routeCard}>
                  <View style={styles.routeHead}>
                    <View style={[styles.dot, { backgroundColor: r.color }]} />
                    <Text style={styles.routeName} numberOfLines={1}>
                      {r.name}
                    </Text>
                    {isFastest && p.totalSec != null && (
                      <Text style={styles.fastBadge}>Fastest</Text>
                    )}
                  </View>

                  {!r.built ? (
                    <Pressable onPress={onOpenRoutes} hitSlop={6}>
                      <Text style={styles.notBuilt}>Not built — tap to build</Text>
                    </Pressable>
                  ) : (
                    <>
                      <View style={styles.statGrid}>
                        <StatCell
                          value={`${Math.round(r.miles as number)} mi`}
                          label="Distance"
                        />
                        <StatCell
                          value={p.stops != null ? String(p.stops) : "—"}
                          label="Fuel stops"
                        />
                        <StatCell
                          value={fmtTripDuration(p.driveSec)}
                          label="Drive time"
                        />
                        <StatCell value={fmtTripDuration(p.totalSec)} label="Total" />
                      </View>
                      {p.gallonsUsed != null && (
                        // The numbers that move on every keystroke — the stop COUNT is a
                        // step function, so on its own it reads as "nothing happened".
                        // numberOfLines 3, not 2: this line is near two full lines at
                        // default type, so a larger accessibility size would clip the
                        // threshold off the end.
                        <Text style={styles.fuelLine} numberOfLines={3}>
                          {`⛽ ${p.gallonsUsed.toFixed(1)} gal · ${fmtTripDuration(
                            p.stopSec
                          )} in stops`}
                          {p.nextDropMpg != null && p.nextDropTankGal != null
                            ? ` · drop a stop at ${p.nextDropMpg.toFixed(
                                1
                              )} mpg or ${p.nextDropTankGal.toFixed(1)} gal`
                            : ""}
                        </Text>
                      )}
                      <Text style={styles.etaLine}>
                        {p.etaMs != null
                          ? departAt
                            ? `Leave ${fmtDepart(departAt)} → arrive ~ ${fmtEtaDateTime(
                                p.etaMs
                              )}`
                            : `Arrive ~ ${fmtEtaDateTime(p.etaMs)} if you leave now`
                          : "Enter an average speed to estimate"}
                      </Text>
                      {(() => {
                        // Conditions delta vs free-flow. Hidden when ≈0 (no data / cold
                        // start) so the planner looks exactly like before when unadjusted.
                        const d =
                          p.driveSec != null && p.freeFlowDriveSec != null
                            ? p.driveSec - p.freeFlowDriveSec
                            : null;
                        if (d == null || Math.abs(d) < 60) return null;
                        return (
                          <Text style={styles.condLine}>
                            {d >= 0
                              ? `+${fmtTripDuration(d)} for traffic & weather`
                              : `−${fmtTripDuration(-d)} for lighter conditions`}
                          </Text>
                        );
                      })()}
                    </>
                  )}
                </View>
              );
            })
          )}
          {anyBuilt && fuelIncomplete && speedValid && (
            <Text style={styles.hint}>
              Totals are driving time only — add tank size and MPG above to include
              fuel stops.
            </Text>
          )}

          <Text style={styles.footnote}>
            Estimates assume a full tank at the start and a {STOP_MINUTES}-minute stop
            each time you'd drop into the {Math.round(FUEL_RESERVE_FRACTION * 100)}%
            reserve; the last leg into the finish needs no stop. Stops land on whole
            numbers, so the total moves in {STOP_MINUTES}-minute steps — the gallons and
            the "one fewer" threshold on each route track your inputs exactly.
            Distance is each route to the Portofino. Drive times are nudged by the traffic
            and weather the app expects for your departure on each route; with little data
            yet they stay at your plain speed.
          </Text>
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: color.surface.scrimSoft },
  card: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    maxHeight: "88%",
    backgroundColor: color.surface.base,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    paddingHorizontal: 18,
    paddingTop: 14,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  cardTitle: { fontSize: 18, fontWeight: "700", color: color.text.primary },
  close: { fontSize: 18, color: color.text.muted, paddingHorizontal: 4 },
  subtitle: { fontSize: 12.5, color: color.text.muted, marginTop: 4, marginBottom: 4, lineHeight: 17 },
  section: {
    fontSize: 12,
    fontWeight: "700",
    color: color.text.faint,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginTop: 16,
    marginBottom: 6,
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: hit.min,
  },
  switchLabel: { flex: 1, fontSize: 14.5, fontWeight: "600", color: color.text.bodyStrong },
  warnNote: { fontSize: 12, color: color.status.warning, marginTop: 2, marginBottom: 4, lineHeight: 16 },
  fieldRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  input: {
    flex: 1,
    height: 44,
    borderRadius: 10,
    paddingHorizontal: 12,
    fontSize: 16,
    color: color.text.primary,
    backgroundColor: color.surface.input,
    fontVariant: ["tabular-nums"],
  },
  inputDisabled: { color: color.text.muted, opacity: 0.85 },
  unit: { fontSize: 14, fontWeight: "600", color: color.text.muted, minWidth: 44, flexShrink: 0 },
  fieldHint: { fontSize: 12, color: color.text.muted, marginTop: 6, lineHeight: 16 },
  fieldLabel: { fontSize: 12, fontWeight: "600", color: color.text.tertiary, marginBottom: 4 },
  departRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: hit.min,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: color.surface.alt,
  },
  departLabel: { flex: 1, fontSize: 14.5, fontWeight: "600", color: color.text.bodyStrong },
  departValue: {
    fontSize: 14.5,
    fontWeight: "700",
    color: color.text.primary,
    fontVariant: ["tabular-nums"],
  },
  departChange: { fontSize: 18, fontWeight: "700", color: color.text.link },
  dualRow: { flexDirection: "row", gap: 12 },
  dualField: { flex: 1 },
  hint: { fontSize: 12.5, color: color.text.muted, lineHeight: 17, marginTop: 4 },
  routeCard: {
    marginTop: 10,
    padding: 12,
    borderRadius: 12,
    backgroundColor: color.surface.alt,
  },
  routeHead: { flexDirection: "row", alignItems: "center", gap: 8 },
  dot: { width: 12, height: 12, borderRadius: 6 },
  routeName: { flex: 1, fontSize: 15, fontWeight: "700", color: color.text.primary },
  fastBadge: {
    fontSize: 11,
    fontWeight: "800",
    color: color.text.success,
    backgroundColor: color.pill.recBg,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    overflow: "hidden",
  },
  notBuilt: { fontSize: 12.5, color: color.text.link, marginTop: 6 },
  statGrid: { flexDirection: "row", gap: 6, marginTop: 10 },
  statCell: { flex: 1, minWidth: 0, alignItems: "flex-start" },
  statValue: {
    fontSize: 15,
    fontWeight: "800",
    color: color.text.primary,
    fontVariant: ["tabular-nums"],
  },
  statLabel: { fontSize: 11, color: color.text.muted, marginTop: 1 },
  fuelLine: {
    fontSize: 11.5,
    color: color.text.muted,
    marginTop: 8,
    lineHeight: 16,
    fontWeight: "600",
  },
  etaLine: { fontSize: 12.5, color: color.text.secondary, marginTop: 10, fontWeight: "600" },
  condLine: { fontSize: 11.5, color: color.text.muted, marginTop: 3, fontWeight: "600" },
  footnote: { fontSize: 11.5, color: color.text.muted, marginTop: 16, lineHeight: 16 },
});
