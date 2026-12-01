import React, { useEffect, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  Modal,
  ScrollView,
  ActivityIndicator,
  Switch,
  Platform,
} from "react-native";
import DateTimePicker from "@react-native-community/datetimepicker";
import {
  putRoute,
  deleteRoute,
  fetchRouteRecommendation,
  fetchRouteTrend,
} from "../api";
import { formatDistance, scoreToColor, fmtDepart, formatDuration } from "../format";
import InfoDialog from "./InfoDialog";
import {
  AxisHealth,
  AxisScore,
  ConfidenceLabel,
  DailySnap,
  RouteRecommendation,
  RouteTrend,
  SavedRoute,
  WeightProfile,
} from "../types";
import { ROUTE_PRESETS } from "../routePresets";
import { loadJSON, saveJSON } from "../storage";
import { color, hit } from "../theme";
import Chip from "./Chip";

// User-selectable weighting profiles (sent as ?profile= → re-weights the 5 axes). The
// "radar" profile weighs the police axis most (WEIGHT_PROFILES in server/src/routeRisk.ts).
const PROFILES: { key: WeightProfile; label: string }[] = [
  { key: "time", label: "Fastest time" },
  { key: "balanced", label: "Balanced" },
  { key: "radar", label: "Police-weighted" },
];

interface Props {
  visible: boolean;
  onClose: () => void;
  /** Home-indicator safe-area inset, passed from the screen (Modal breaks context). */
  bottomInset?: number;
  routes: SavedRoute[];
  onChanged: () => void;
  visibleRouteIds: string[];
  onToggleVisible: (id: string) => void;
  /** Shared NYC departure time (null = now). Lifted to App so the Cannonball Time & Fuel
   *  planner can reference the same value and anchor its predicted arrival to it. */
  departAt: Date | null;
  onChangeDepartAt: (d: Date | null) => void;
  /** Whether the server says Waze is on (serverFeatures.ts): only then does the police
   *  score's description name Waze reports (see POLICE_DESC). */
  wazeOn?: boolean;
}

function confBg(label?: ConfidenceLabel): string {
  if (label === "High") return color.pill.high;
  if (label === "Med") return color.pill.med;
  return color.pill.neutral;
}

/** A non-working axis → its indicator dot color + short status text. "down" (provider
 *  configured but no data → broken) is red; "off" (provider not set up) is orange.
 *  Returns null for a healthy axis (or an older server that omits health). */
function healthInfo(health?: AxisHealth): { color: string; text: string } | null {
  if (health === "down") return { color: color.status.danger, text: "no data" };
  if (health === "off") return { color: color.status.warning, text: "not set up" };
  return null;
}

function TrendArrow({ trend }: { trend?: "up" | "down" | "flat" }) {
  if (!trend) return null;
  const glyph = trend === "up" ? "↑" : trend === "down" ? "↓" : "→";
  // up = more police = worse (red); down = less (green); flat = grey.
  const color = trend === "up" ? "#c0392b" : trend === "down" ? "#1f7a33" : "#999";
  return <Text style={[styles.trendArrow, { color }]}>{glyph}</Text>;
}

/** Weather "vs seasonal normal" indicator from the live forecast: ↑ worse / ↓ better
 *  / → normal. delta null = beyond the forecast horizon → show the baseline is seasonal. */
function WeatherDelta({
  delta,
}: {
  delta?: "up" | "down" | "flat" | null;
}) {
  if (delta == null) return <Text style={styles.normalTag}>seasonal</Text>;
  const glyph = delta === "up" ? "↑" : delta === "down" ? "↓" : "→";
  const color = delta === "up" ? "#c0392b" : delta === "down" ? "#1f7a33" : "#999";
  return <Text style={[styles.trendArrow, { color }]}>{glyph}</Text>;
}

function Sparkline({ snaps }: { snaps: DailySnap[] }) {
  if (!snaps || snaps.length < 2) return null;
  const last = snaps.slice(-16);
  const max = Math.max(1, ...last.map((s) => s.scoreIndex));
  return (
    <View style={styles.spark}>
      {last.map((s, i) => (
        <View
          key={i}
          style={[styles.sparkBar, { height: 3 + 12 * (s.scoreIndex / max) }]}
        />
      ))}
    </View>
  );
}

function Pill({ label, bg }: { label: string; bg: string }) {
  return (
    <View style={[styles.confPill, { backgroundColor: bg }]}>
      <Text style={styles.confText}>{label}</Text>
    </View>
  );
}

// Which score row the user tapped to explain. "overall" is the fused rating; the rest
// are the five contributing axes.
type AxisKey = "overall" | "police" | "accident" | "construction" | "traffic" | "weather";

/** The police axis, described by what feeds it. Reports recorded while Waze was on still
 *  count after it is switched off (they fade over months), so neither text says aircraft only. */
const POLICE_DESC = {
  withWaze: "Police aircraft seen along the route, plus past Waze police reports.",
  withoutWaze: "Police aircraft seen along the route, plus any police reports recorded earlier.",
};

const AXIS_DEFS: { key: AxisKey; label: string; desc: string }[] = [
  {
    key: "police",
    label: "🚓 Police",
    desc: POLICE_DESC.withoutWaze,
  },
  {
    key: "accident",
    label: "💥 Accidents",
    desc: "Crash reports from the road-incident feeds (TomTom / HERE).",
  },
  {
    key: "construction",
    label: "🚧 Construction",
    desc: "Roadwork and lane-closure reports along the corridor.",
  },
  {
    key: "traffic",
    label: "🚦 Traffic",
    desc: "Live speed vs. free-flow — how congested it's running right now.",
  },
  {
    key: "weather",
    label: "🌦 Weather",
    desc: "Forecast vs. the seasonal normal for your departure time.",
  },
];

/** The body of the "what do these numbers mean" dialog. The tapped axis is highlighted. */
function ScoreExplainer({ focus, wazeOn }: { focus: AxisKey; wazeOn: boolean }) {
  return (
    <>
      <Text style={styles.explainHeading}>The number (e.g. 42/100)</Text>
      <Text style={styles.explainBody}>
        A ranking across your saved routes — <Text style={styles.explainStrong}>lower
        is better</Text> (safer / faster). It's relative, not a grade: even three calm
        routes still spread out 0–100 against each other.
      </Text>
      <Text style={styles.explainHeading}>Confidence (the %)</Text>
      <Text style={styles.explainBody}>
        How much data backs that score. It starts low and climbs as the monitor samples
        over days. High ≥67%, Med ≥34% — a low % means the score is still settling.
      </Text>
      <Text style={styles.explainHeading}>
        {focus === "overall" ? "Overall + the five axes" : "The five axes"}
      </Text>
      {focus === "overall" && (
        <Text style={styles.explainBody}>
          Overall blends the five axes below, weighted by your chosen profile (Fastest /
          Balanced / Police-weighted).
        </Text>
      )}
      {AXIS_DEFS.map((a) => {
        const on = a.key === focus;
        return (
          <Text
            key={a.key}
            style={[styles.explainAxis, on && styles.explainAxisOn]}
          >
            <Text style={styles.explainStrong}>{a.label}</Text> —{" "}
            {a.key === "police" && wazeOn ? POLICE_DESC.withWaze : a.desc}
          </Text>
        );
      })}
    </>
  );
}

const AXIS_TITLE: Record<AxisKey, string> = {
  overall: "Overall rating",
  police: "Police score",
  accident: "Accidents score",
  construction: "Construction score",
  traffic: "Traffic score",
  weather: "Weather score",
};

/** One axis (police / accident / construction): "Label NN/100" + confidence pill,
 *  with optional trailing nodes (the police row gets the trend arrow + sparkline).
 *  When the axis isn't working (health "down"/"off") it shows a red/orange dot + a
 *  status word instead of a meaningless score, and drops the trailing nodes. */
function AxisRow({
  label,
  axis,
  trailing,
  onPress,
}: {
  label: string;
  axis?: AxisScore;
  trailing?: React.ReactNode;
  onPress?: () => void;
}) {
  if (!axis) return null;
  const hi = healthInfo(axis.health);
  if (hi) {
    return (
      <Pressable
        style={styles.scoreRow}
        onPress={onPress}
        accessibilityRole="button"
        accessibilityHint="Explain what these scores mean"
      >
        <View style={[styles.healthDot, { backgroundColor: hi.color }]} />
        <Text style={[styles.axisText, styles.axisTextDim]} numberOfLines={1}>
          {label} <Text style={{ color: hi.color, fontWeight: "700" }}>· {hi.text}</Text>
        </Text>
      </Pressable>
    );
  }
  return (
    <Pressable
      style={styles.scoreRow}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityHint="Explain what these scores mean"
    >
      <Text style={styles.axisText} numberOfLines={1}>
        {label}{" "}
        <Text style={{ color: scoreToColor(axis.scoreIndex), fontWeight: "800" }}>
          {axis.scoreIndex}
        </Text>
        /100
      </Text>
      <Pill
        label={`${axis.confidenceLabel} ${axis.confidence}%`}
        bg={confBg(axis.confidenceLabel)}
      />
      {trailing}
    </Pressable>
  );
}

function SavedRoutesPanel({
  visible,
  onClose,
  bottomInset = 0,
  routes,
  onChanged,
  visibleRouteIds,
  onToggleVisible,
  departAt,
  onChangeDepartAt,
  wazeOn = false,
}: Props) {
  const [rec, setRec] = useState<RouteRecommendation | null>(null);
  const [trends, setTrends] = useState<Record<string, RouteTrend>>({});
  const [creating, setCreating] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Which axis the user tapped to explain (null = dialog closed). The dialog explains
  // all the numbers; the tapped axis is just highlighted.
  const [info, setInfo] = useState<AxisKey | null>(null);
  // NYC departure time (null = now/untimed) is owned by App and passed in, so the Cannonball
  // planner shares it. `showPicker` stays local — it's this panel's own UI.
  const [showPicker, setShowPicker] = useState(false);
  // User-selectable weighting profile (persisted) → which axes drive the rating.
  const [profile, setProfile] = useState<WeightProfile>("time");

  // Restore the last-chosen profile once on mount.
  useEffect(() => {
    loadJSON<WeightProfile>("routeProfile", "time").then(setProfile);
  }, []);

  function pickProfile(p: WeightProfile) {
    setProfile(p);
    saveJSON("routeProfile", p);
  }

  // Ranking — refetch when the panel opens, routes change, or the departure time /
  // weighting profile changes (so the score re-weights to when you'd pass each place
  // and to what you're optimizing for).
  useEffect(() => {
    if (!visible) return;
    fetchRouteRecommendation(departAt?.toISOString(), profile)
      .then(setRec)
      .catch(() => setRec(null));
  }, [visible, routes, departAt, profile]);

  // Per-route daily trends (police-only; independent of departure time).
  useEffect(() => {
    if (!visible) return;
    Promise.all(
      routes.map((r) =>
        fetchRouteTrend(r.id)
          .then((t) => [r.id, t] as const)
          .catch(() => null)
      )
    ).then((pairs) => {
      const next: Record<string, RouteTrend> = {};
      for (const p of pairs) if (p) next[p[0]] = p[1];
      setTrends(next);
    });
  }, [visible, routes]);

  async function create(presetId: string) {
    const preset = ROUTE_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setCreating((c) => [...c, presetId]);
    setError(null);
    try {
      await putRoute(
        preset.id,
        preset.name,
        preset.waypoints.map((w) => ({ lat: w.lat, lon: w.lon }))
      );
      onChanged();
    } catch (e: any) {
      setError(e?.message ?? "Couldn't build that route — try again.");
    } finally {
      setCreating((c) => c.filter((x) => x !== presetId));
    }
  }

  async function createAll() {
    for (const p of ROUTE_PRESETS) {
      if (!routes.some((r) => r.id === p.id)) await create(p.id);
    }
  }

  async function remove(id: string) {
    try {
      await deleteRoute(id);
      if (visibleRouteIds.includes(id)) onToggleVisible(id);
      onChanged();
    } catch {
      // ignore
    }
  }

  const allBuilt = ROUTE_PRESETS.every((p) => routes.some((r) => r.id === p.id));
  const recScore = rec?.routes.find((r) => r.id === rec.recommended);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <Pressable style={styles.backdrop} onPress={onClose} />
      <View style={[styles.card, { paddingBottom: 28 + bottomInset }]}>
        <ScrollView>
          <View style={styles.headerRow}>
            <Text style={styles.cardTitle}>NYC → LA routes</Text>
            <Pressable onPress={onClose} hitSlop={12}>
              <Text style={styles.close}>✕</Text>
            </Pressable>
          </View>
          <Text style={styles.hint}>
            Toggle a route to show it + its heat. Five axes — police, accidents,
            construction, traffic, weather — fuse into one Overall rating (lower = faster).
            Weather shows the live forecast vs. its seasonal normal. A 🔴 dot means that
            data source is down, 🟠 means it's not set up — either way it's left out of the
            rating. Pick what to optimize for, and a departure time to weight each place by
            when you'd actually pass it.
          </Text>

          {/* Weighting profile — re-weights the 5 axes for the rating. */}
          <View style={styles.profileRow}>
            <Text style={styles.profileLabel}>⚖️ Optimize for</Text>
            {PROFILES.map((p) => (
              <Chip
                key={p.key}
                label={p.label}
                active={profile === p.key}
                onPress={() => pickProfile(p.key)}
              />
            ))}
          </View>

          {/* Departure time → time-of-day-weighted ranking (native picker). */}
          <View style={styles.departRow}>
            <Text style={styles.departLabel}>🕒 Leaving NYC</Text>
            <Pressable
              style={styles.departBtn}
              onPress={() => setShowPicker((s) => !s)}
              accessibilityRole="button"
              accessibilityLabel="Set NYC departure time"
            >
              <Text style={styles.departBtnText}>
                {departAt ? fmtDepart(departAt) : "Now (live)"}
              </Text>
            </Pressable>
            {departAt && (
              <Pressable
                onPress={() => {
                  onChangeDepartAt(null);
                  setShowPicker(false);
                }}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Clear departure time"
              >
                <Text style={styles.departClear}>Clear</Text>
              </Pressable>
            )}
          </View>
          {showPicker && (
            <View style={styles.pickerWrap}>
              <DateTimePicker
                value={departAt ?? new Date()}
                mode="datetime"
                display={Platform.OS === "ios" ? "spinner" : "default"}
                onChange={(e, d) => {
                  if (Platform.OS !== "ios") setShowPicker(false);
                  if (e.type === "dismissed") return;
                  if (d) onChangeDepartAt(d);
                }}
              />
              {Platform.OS === "ios" && (
                <Pressable
                  style={styles.pickerDone}
                  onPress={() => setShowPicker(false)}
                >
                  <Text style={styles.pickerDoneText}>Done</Text>
                </Pressable>
              )}
            </View>
          )}

          {recScore && routes.length > 1 && (
            <View style={styles.recBanner}>
              <Text style={styles.recText} numberOfLines={2}>
                {(recScore.overall?.confidenceLabel ?? recScore.confidenceLabel) ===
                "Low"
                  ? `Leaning ${recScore.name} — still gathering data`
                  : `✓ Best${departAt ? ` for ${fmtDepart(departAt)}` : " overall"}: ${recScore.name}`}
              </Text>
            </View>
          )}

          {ROUTE_PRESETS.map((preset) => {
            const route = routes.find((r) => r.id === preset.id);
            const isCreating = creating.includes(preset.id);
            const on = visibleRouteIds.includes(preset.id);
            const patrols =
              route?.events.filter((e) => e.kind === "patrol").length ?? 0;
            const orbits =
              route?.events.filter((e) => e.kind === "orbit").length ?? 0;
            const rs = rec?.routes.find((x) => x.id === preset.id);
            return (
              <View key={preset.id} style={styles.row}>
                {/* Header: swatch + name + the visibility toggle / Create, all on
                    ONE line. Keeping the Switch here (never beside the multi-line
                    score block) is what removes the old toggle↔text overlap. */}
                <View style={styles.rowHeader}>
                  <View style={[styles.swatch, { backgroundColor: preset.color }]} />
                  <Text style={styles.name} numberOfLines={1}>
                    {preset.name}
                  </Text>
                  {isCreating ? (
                    <ActivityIndicator />
                  ) : route ? (
                    <View style={styles.controls}>
                      <Switch
                        value={on}
                        onValueChange={() => onToggleVisible(preset.id)}
                        trackColor={{ true: preset.color, false: color.control.trackOff }}
                      />
                      <Pressable
                        onPress={() => remove(preset.id)}
                        hitSlop={8}
                        style={styles.del}
                        accessibilityLabel={`Rebuild ${preset.name}`}
                      >
                        <Text style={styles.delText}>🗑</Text>
                      </Pressable>
                    </View>
                  ) : (
                    <Pressable
                      style={styles.createBtn}
                      onPress={() => create(preset.id)}
                    >
                      <Text style={styles.createText}>Create</Text>
                    </Pressable>
                  )}
                </View>

                {/* Score block — full width below the header so axis rows can wrap
                    freely without colliding with the toggle. */}
                {route && rs ? (
                  rs.overall && rs.axes ? (
                    <View style={styles.body}>
                      <Pressable
                        style={styles.scoreRow}
                        onPress={() => setInfo("overall")}
                        accessibilityRole="button"
                        accessibilityHint="Explain what these scores mean"
                      >
                        <Text style={styles.overallText} numberOfLines={1}>
                          Overall{" "}
                          <Text
                            style={{
                              color: scoreToColor(rs.overall.scoreIndex),
                              fontWeight: "800",
                            }}
                          >
                            {rs.overall.scoreIndex}
                          </Text>
                          /100
                        </Text>
                        <Pill
                          label={`${rs.overall.confidenceLabel} ${rs.overall.confidence}%`}
                          bg={confBg(rs.overall.confidenceLabel)}
                        />
                        {rs.timed && <Text style={styles.timeBadge}>⏱</Text>}
                        <Text style={styles.infoGlyph}>ⓘ</Text>
                      </Pressable>
                      <AxisRow
                        label="🚓 Police"
                        axis={rs.axes.police}
                        onPress={() => setInfo("police")}
                        trailing={
                          <>
                            <TrendArrow trend={trends[preset.id]?.trend} />
                            <Sparkline snaps={trends[preset.id]?.snaps ?? []} />
                          </>
                        }
                      />
                      <AxisRow
                        label="💥 Accidents"
                        axis={rs.axes.accident}
                        onPress={() => setInfo("accident")}
                      />
                      <AxisRow
                        label="🚧 Construction"
                        axis={rs.axes.construction}
                        onPress={() => setInfo("construction")}
                      />
                      <AxisRow
                        label="🚦 Traffic"
                        axis={rs.axes.traffic}
                        onPress={() => setInfo("traffic")}
                      />
                      <AxisRow
                        label="🌦 Weather"
                        axis={rs.axes.weather}
                        onPress={() => setInfo("weather")}
                        trailing={<WeatherDelta delta={rs.axes.weather?.delta} />}
                      />
                      {typeof rs.eta?.incidentDelaySec === "number" &&
                        rs.eta.incidentDelaySec >= 60 && (
                          <Text style={styles.subMeta} numberOfLines={1}>
                            🚧 Road incidents: ~{formatDuration(rs.eta.incidentDelaySec)} added
                          </Text>
                        )}
                      {typeof rs.eta?.nightFraction === "number" &&
                        rs.eta.nightFraction >= 0.05 && (
                          <Text style={styles.subMeta} numberOfLines={1}>
                            🌙 {Math.round(rs.eta.nightFraction * 100)}% after dark
                          </Text>
                        )}
                      <Text style={styles.subMeta} numberOfLines={2}>
                        {formatDistance(route.distanceMeters)} · {patrols} patrol /{" "}
                        {orbits} orbit
                      </Text>
                    </View>
                  ) : (
                    <View style={styles.body}>
                      <View style={styles.scoreRow}>
                        <Text style={styles.riskText} numberOfLines={2}>
                          Risk {rs.scoreIndex}/100 · ≈
                          {rs.expectedEncounters.toFixed(1)} sightings
                        </Text>
                        <TrendArrow trend={trends[preset.id]?.trend} />
                      </View>
                      <View style={styles.scoreRow}>
                        <Pill
                          label={`Confidence: ${rs.confidenceLabel} (${rs.confidence}%)`}
                          bg={confBg(rs.confidenceLabel)}
                        />
                        <Sparkline snaps={trends[preset.id]?.snaps ?? []} />
                      </View>
                      <Text style={styles.subMeta} numberOfLines={2}>
                        {formatDistance(route.distanceMeters)} · {patrols} patrol /{" "}
                        {orbits} orbit
                      </Text>
                    </View>
                  )
                ) : route ? (
                  <Text style={[styles.metaMuted, styles.body]} numberOfLines={2}>
                    {formatDistance(route.distanceMeters)} · gathering data…
                  </Text>
                ) : (
                  <Text style={[styles.metaMuted, styles.body]} numberOfLines={2}>
                    {preset.waypoints.length} waypoints · not built yet
                  </Text>
                )}
              </View>
            );
          })}

          {!allBuilt && (
            <Pressable
              style={[styles.allBtn, creating.length > 0 && styles.allBtnDim]}
              onPress={createAll}
              disabled={creating.length > 0}
            >
              {creating.length > 0 ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text style={styles.allText}>Build all 3 routes</Text>
              )}
            </Pressable>
          )}
          {error && <Text style={styles.error}>{error}</Text>}
          <Text style={styles.footnote}>
            Building a route traces it through ~12 cities via the map service — a few
            seconds. The risk score + ↑/↓ trend fill in over days as the monitor samples.
          </Text>
        </ScrollView>
        <InfoDialog
          visible={info != null}
          title={info ? AXIS_TITLE[info] : ""}
          emoji="📊"
          onClose={() => setInfo(null)}
        >
          {info && <ScoreExplainer focus={info} wazeOn={wazeOn} />}
        </InfoDialog>
      </View>
    </Modal>
  );
}

// Memoized so the always-mounted panel doesn't re-render on every 15s aircraft poll.
// App passes only stable props now; the panel's own fetches are already gated on
// `visible`, so it only does real work when open.
export default React.memo(SavedRoutesPanel);

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.25)" },
  card: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    maxHeight: "85%",
    backgroundColor: "#fff",
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 28,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  cardTitle: { fontSize: 18, fontWeight: "700", color: color.text.primary },
  close: { fontSize: 18, color: color.text.muted, paddingHorizontal: 4 },
  hint: { fontSize: 12.5, color: color.text.muted, marginTop: 6, marginBottom: 8, lineHeight: 17 },
  recBanner: {
    backgroundColor: color.pill.recBg,
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 7,
    marginBottom: 6,
  },
  recText: { color: color.text.success, fontSize: 13, fontWeight: "700" },
  // Route row is now a COLUMN: a single-line header (swatch + name + toggle) over a
  // full-width score block, so the Switch never overlaps the wrapping axis text.
  row: {
    paddingVertical: 11,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.surface.hairline,
  },
  rowHeader: { flexDirection: "row", alignItems: "center", minHeight: hit.min },
  swatch: { width: 14, height: 14, borderRadius: 4, marginRight: 10 },
  // Score block, indented to line up under the route name (past the swatch).
  body: { marginLeft: 24, marginTop: 2 },
  name: { flex: 1, fontSize: 15, fontWeight: "600", color: color.text.primary, marginRight: 8 },
  scoreRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    columnGap: 6,
    rowGap: 2,
    marginTop: 3,
  },
  riskText: { fontSize: 12.5, color: color.text.secondary, fontWeight: "600", flexShrink: 1 },
  overallText: { fontSize: 13.5, color: color.text.primary, fontWeight: "800" },
  axisText: { fontSize: 12.5, color: color.text.secondary, fontWeight: "600", flexShrink: 1 },
  axisTextDim: { color: color.text.muted },
  healthDot: { width: 8, height: 8, borderRadius: 4, marginRight: 1 },
  timeBadge: { fontSize: 12 },
  infoGlyph: { fontSize: 13, color: color.text.faint, marginLeft: 2 },
  // "What do these numbers mean" dialog body.
  explainHeading: {
    fontSize: 13,
    fontWeight: "800",
    color: color.text.primary,
    marginTop: 12,
    marginBottom: 4,
  },
  explainBody: { fontSize: 14, color: color.text.secondary, lineHeight: 20 },
  explainStrong: { color: color.text.primary, fontWeight: "700" },
  explainAxis: {
    fontSize: 13.5,
    color: color.text.secondary,
    lineHeight: 19,
    marginTop: 6,
  },
  explainAxisOn: {
    backgroundColor: color.surface.alt,
    borderRadius: 6,
    overflow: "hidden",
  },
  trendArrow: { fontSize: 14, fontWeight: "800" },
  normalTag: { fontSize: 10.5, color: color.text.muted, fontStyle: "italic" },
  confPill: {
    borderRadius: 8,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  profileRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    marginBottom: 8,
    gap: 6,
  },
  profileLabel: { fontSize: 13, color: color.text.label, fontWeight: "600", marginRight: 2 },
  departRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    marginBottom: 8,
    gap: 10,
  },
  departLabel: { fontSize: 13, color: color.text.label, fontWeight: "600" },
  departBtn: {
    backgroundColor: color.surface.alt,
    borderRadius: 9,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  departBtnText: { fontSize: 13, color: color.text.accentDeep, fontWeight: "700" },
  departClear: { fontSize: 12.5, color: color.text.danger, fontWeight: "600" },
  pickerWrap: { alignItems: "center", marginBottom: 6 },
  pickerDone: {
    alignSelf: "flex-end",
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  pickerDoneText: { fontSize: 15, color: color.text.link, fontWeight: "700" },
  confText: { fontSize: 11, color: color.text.label, fontWeight: "600" },
  spark: { flexDirection: "row", alignItems: "flex-end", height: 16, gap: 1 },
  sparkBar: { width: 3, borderRadius: 1, backgroundColor: "#9aa0a6" }, // data-viz gray
  subMeta: { fontSize: 11.5, color: color.text.muted, marginTop: 3 },
  metaMuted: { fontSize: 12, color: color.text.muted, marginTop: 2, fontStyle: "italic" },
  controls: { flexDirection: "row", alignItems: "center" },
  del: { paddingHorizontal: 4, paddingVertical: 4, marginLeft: 6 },
  delText: { fontSize: 15 },
  createBtn: {
    backgroundColor: color.brand.accentDeep,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  createText: { color: color.text.onAccent, fontSize: 13, fontWeight: "700" },
  allBtn: {
    backgroundColor: color.brand.accentDeep,
    borderRadius: 11,
    paddingVertical: 11,
    alignItems: "center",
    marginTop: 12,
  },
  allBtnDim: { opacity: 0.5 },
  allText: { color: color.text.onAccent, fontSize: 15, fontWeight: "700" },
  error: { color: color.text.danger, fontSize: 12.5, marginTop: 8 },
  footnote: { fontSize: 11.5, color: color.text.muted, marginTop: 12, lineHeight: 16 },
});
