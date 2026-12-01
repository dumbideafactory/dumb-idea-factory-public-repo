import React, { useEffect, useRef, useState } from "react";
import {
  Animated,
  View,
  Text,
  StyleSheet,
  Pressable,
  Modal,
  ScrollView,
  Dimensions,
  Switch,
} from "react-native";
import Chip from "./Chip";
import RadiusSlider from "./RadiusSlider";
import {
  ALT_BANDS,
  ALT_PRESETS,
  CATEGORIES,
  FUEL_BRANDS,
  INCIDENT_CATEGORIES,
  INCIDENT_STYLE,
  MAX_ALERT_DISTANCE_NM,
  MAX_RADIUS_NM,
  MIN_ALERT_DISTANCE_NM,
  MIN_RADIUS_NM,
  ON_GROUND_COLOR,
  SEVERITY_COLOR,
  TEST_LOCATIONS,
  HEAT_COLORS,
  HEAT_RATE_YELLOW_PER_DAY,
  HEAT_RATE_RED_PER_DAY,
} from "../config";
import { AlertMode, AudioMode, Filters, TrailsMode } from "../types";
import { useReduceMotion } from "../useReduceMotion";
import { color, hit } from "../theme";

const DRAWER_W = Math.min(360, Math.round(Dimensions.get("window").width * 0.86));

type Group =
  | "filters"
  | "alerts"
  | "layers"
  | "routes"
  | "cannonball"
  | "drivers"
  | "planner"
  | "location"
  | "about";
const GROUPS: { key: Group; icon: string; label: string; sub: string }[] = [
  { key: "filters", icon: "🔎", label: "Filters", sub: "Categories · altitude · radius" },
  { key: "alerts", icon: "🔔", label: "Alerts", sub: "Watch set · distance · sound" },
  { key: "layers", icon: "🗺", label: "Layers", sub: "Heat · trails · incidents · key" },
  { key: "routes", icon: "🛣️", label: "Routes", sub: "Monitored NYC→LA routes" },
  { key: "cannonball", icon: "🏁", label: "Cannonball", sub: "Time your drive to the finish" },
  { key: "drivers", icon: "🧑‍✈️", label: "Driver Info", sub: "Add drivers · per-driver stats" },
  { key: "planner", icon: "⏱", label: "Time & Fuel", sub: "Predicted finish per route" },
  { key: "location", icon: "📍", label: "Location", sub: "GPS or a test location" },
  { key: "about", icon: "ℹ️", label: "About", sub: "Data sources · licences" },
];
/** The Layers subtitle while the server has Waze off: no patrol heat to list. */
const LAYERS_SUB_WITHOUT_HEAT = "Trails · incidents · key";

const ALERT_MODES: { key: AlertMode; label: string }[] = [
  { key: "radius", label: "In range" },
  { key: "approaching", label: "Approaching" },
  { key: "route", label: "On route" },
];
const AUDIO_MODES: { key: AudioMode; label: string }[] = [
  { key: "off", label: "🔇 Off" },
  { key: "chime", label: "🔔 Chime" },
  { key: "voice", label: "🗣 Voice" },
  { key: "both", label: "🔊 Both" },
];
const TRAIL_MODES: { key: TrailsMode; label: string }[] = [
  { key: "off", label: "Off" },
  { key: "selected", label: "Selected" },
  { key: "all", label: "All" },
];

export interface MenuDrawerProps {
  visible: boolean;
  onClose: () => void;
  /** Safe-area insets, passed from the screen (Modal breaks the SA context). */
  topInset?: number;
  bottomInset?: number;
  // Filters
  filters: Filters;
  onFiltersChange: (f: Filters) => void;
  radiusNm: number;
  onRadiusChange: (v: number) => void;
  // Alerts
  watchClasses: string[];
  onToggleWatch: (key: string) => void;
  alertDistanceNm: number;
  onAlertDistanceChange: (v: number) => void;
  alertMode: AlertMode;
  onAlertModeChange: (m: AlertMode) => void;
  audioMode: AudioMode;
  onAudioModeChange: (m: AudioMode) => void;
  // Expanded voice/sound alerts: road conditions + police (Waze / aircraft / areas with
  // very frequent police reports).
  alertExtras: { road: boolean; waze: boolean; hotspot: boolean };
  onToggleAlertExtra: (key: "road" | "waze" | "hotspot") => void;
  bgAlerts: boolean;
  onToggleBackground: () => void;
  /** Whether the server says Waze is on (serverFeatures.ts). While it is off, nothing built
   *  from Waze reports is offered: the Waze and very-frequent-reports alerts, the patrol heat
   *  and its key, and the Police incident chip (police incidents only ever come from Waze). */
  wazeOn: boolean;
  // Layers
  heatOn: boolean;
  onToggleHeat: () => void;
  trailsMode: TrailsMode;
  onTrailsModeChange: (m: TrailsMode) => void;
  // Routes
  routeCount: number;
  onOpenRoutes: () => void;
  // Cannonball
  onOpenCannonball: () => void;
  // Driver Info
  onOpenDrivers: () => void;
  // Time & Fuel Planner
  onOpenPlanner: () => void;
  // Location
  sourceKey: string;
  onSelectSource: (key: string) => void;
  // About: data sources and licences
  onOpenSources: () => void;
}

// Exported for unit tests (regression guard on segment-label wrapping).
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  activeColor,
}: {
  options: { key: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  activeColor?: string;
}) {
  const segActive = activeColor ?? color.brand.accent;
  // Lay out 4 options as a clean 2×2; 3 (or fewer) fit one row. Prevents the old
  // 3+1 wrap from the fixed 30% basis.
  const basis = options.length === 4 ? "48%" : "31%";
  return (
    <View style={styles.segRow}>
      {options.map((o) => {
        const active = value === o.key;
        return (
          <Pressable
            key={o.key}
            onPress={() => onChange(o.key)}
            style={[
              styles.seg,
              { flexBasis: basis },
              active && { backgroundColor: segActive },
            ]}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={o.label}
          >
            <Text
              style={[styles.segText, active && styles.segTextActive]}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.75}
            >
              {o.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

// Native on/off row: a label + the platform Switch (iOS UISwitch). Replaces the old
// custom pill toggle so settings feel native.
function SwitchRow({
  label,
  value,
  onValueChange,
  onColor,
}: {
  label: string;
  value: boolean;
  onValueChange: () => void;
  onColor?: string;
}) {
  return (
    <View style={styles.switchRow}>
      <Text style={styles.switchLabel} numberOfLines={2}>
        {label}
      </Text>
      <Switch
        value={value}
        onValueChange={onValueChange}
        trackColor={{ true: onColor ?? color.brand.accentDeep, false: color.control.trackOff }}
        accessibilityLabel={label}
      />
    </View>
  );
}

// A tappable action (not a boolean) — e.g. opening the routes manager.
function ActionButton({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      style={styles.actionBtn}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <Text style={styles.actionText}>{label}</Text>
    </Pressable>
  );
}

function Swatch({ color }: { color: string }) {
  return <View style={[styles.swatch, { backgroundColor: color }]} />;
}

function MenuDrawer(props: MenuDrawerProps) {
  const { visible, onClose, topInset = 0, bottomInset = 0 } = props;
  const reduceMotion = useReduceMotion();
  const [group, setGroup] = useState<Group | null>(null);
  const tx = useRef(new Animated.Value(-DRAWER_W)).current;
  const fade = useRef(new Animated.Value(0)).current;

  // Slide in from the left every time the drawer opens; reset to the master list.
  // With Reduce Motion on, snap straight to the open state (no slide/fade).
  useEffect(() => {
    if (!visible) return;
    setGroup(null);
    if (reduceMotion) {
      tx.setValue(0);
      fade.setValue(1);
      return;
    }
    tx.setValue(-DRAWER_W);
    fade.setValue(0);
    Animated.parallel([
      Animated.timing(tx, { toValue: 0, duration: 240, useNativeDriver: true }),
      Animated.timing(fade, { toValue: 1, duration: 240, useNativeDriver: true }),
    ]).start();
  }, [visible, tx, fade, reduceMotion]);

  function requestClose() {
    if (reduceMotion) {
      tx.setValue(-DRAWER_W);
      fade.setValue(0);
      onClose();
      return;
    }
    Animated.parallel([
      Animated.timing(tx, {
        toValue: -DRAWER_W,
        duration: 200,
        useNativeDriver: true,
      }),
      Animated.timing(fade, { toValue: 0, duration: 200, useNativeDriver: true }),
    ]).start(() => onClose());
  }

  const active = GROUPS.find((g) => g.key === group);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      onRequestClose={requestClose}
    >
      <Animated.View style={[styles.backdrop, { opacity: fade }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={requestClose} />
      </Animated.View>

      <Animated.View style={[styles.drawer, { transform: [{ translateX: tx }] }]}>
        <View style={[styles.header, { paddingTop: topInset + 8 }]}>
          {group ? (
            <Pressable
              onPress={() => setGroup(null)}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Back to menu"
              style={styles.headerBack}
            >
              <Text style={styles.headerBackText}>‹</Text>
            </Pressable>
          ) : null}
          <Text style={styles.headerTitle}>{active ? active.label : "Menu"}</Text>
          <Pressable
            onPress={requestClose}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel="Close menu"
          >
            <Text style={styles.close}>✕</Text>
          </Pressable>
        </View>

        {group == null ? (
          <ScrollView
            contentContainerStyle={[
              styles.masterContent,
              { paddingBottom: bottomInset + 6 },
            ]}
          >
            {GROUPS.map((g) => (
              <Pressable
                key={g.key}
                onPress={() => setGroup(g.key)}
                style={styles.masterRow}
                accessibilityRole="button"
                accessibilityLabel={`${g.label}. ${
                  g.key === "layers" && !props.wazeOn ? LAYERS_SUB_WITHOUT_HEAT : g.sub
                }`}
              >
                <Text style={styles.masterIcon}>{g.icon}</Text>
                <View style={styles.masterText}>
                  <Text style={styles.masterLabel} numberOfLines={1}>
                    {g.label}
                  </Text>
                  <Text style={styles.masterSub} numberOfLines={2}>
                    {g.key === "layers" && !props.wazeOn ? LAYERS_SUB_WITHOUT_HEAT : g.sub}
                  </Text>
                </View>
                <Text style={styles.chevron}>›</Text>
              </Pressable>
            ))}
          </ScrollView>
        ) : (
          <ScrollView
            contentContainerStyle={[
              styles.detailContent,
              { paddingBottom: bottomInset + 40 },
            ]}
            keyboardShouldPersistTaps="handled"
          >
            {group === "filters" && <FiltersGroup {...props} />}
            {group === "alerts" && <AlertsGroup {...props} />}
            {group === "layers" && <LayersGroup {...props} />}
            {group === "routes" && <RoutesGroup {...props} />}
            {group === "cannonball" && <CannonballGroup {...props} />}
            {group === "drivers" && <DriversGroup {...props} />}
            {group === "planner" && <PlannerGroup {...props} />}
            {group === "location" && <LocationGroup {...props} />}
            {group === "about" && <AboutGroup {...props} />}
          </ScrollView>
        )}
      </Animated.View>
    </Modal>
  );
}

// --- groups ---

function FiltersGroup({
  filters,
  onFiltersChange,
  radiusNm,
  onRadiusChange,
}: MenuDrawerProps) {
  return (
    <>
      <Text style={styles.section}>Categories</Text>
      <View style={styles.wrap}>
        {CATEGORIES.map((c) => {
          const on = filters.classes.includes(c.key);
          return (
            <Chip
              key={c.key}
              label={`${c.emoji} ${c.chip}`}
              active={on}
              activeColor={c.color}
              onPress={() =>
                onFiltersChange({
                  ...filters,
                  classes: on
                    ? filters.classes.filter((x) => x !== c.key)
                    : [...filters.classes, c.key],
                })
              }
            />
          );
        })}
      </View>

      <Text style={styles.section}>Altitude</Text>
      <View style={styles.wrap}>
        <Chip
          label={filters.hideOnGround ? "✈ Airborne only" : "Incl. ground"}
          active={filters.hideOnGround}
          onPress={() =>
            onFiltersChange({ ...filters, hideOnGround: !filters.hideOnGround })
          }
        />
        {ALT_PRESETS.map((p) => (
          <Chip
            key={p.value}
            label={p.label}
            active={filters.minAltFt === p.value}
            onPress={() => onFiltersChange({ ...filters, minAltFt: p.value })}
          />
        ))}
      </View>

      <Text style={styles.section}>Display radius</Text>
      <View style={styles.sliderRow}>
        <RadiusSlider
          style={styles.slider}
          min={MIN_RADIUS_NM}
          max={MAX_RADIUS_NM}
          step={1}
          value={radiusNm}
          onChange={onRadiusChange}
          minimumTrackTintColor="#007AFF"
          maximumTrackTintColor="#d0d0d0"
        />
        <Text style={styles.sliderLabel} maxFontSizeMultiplier={1.3}>
          {Math.round(radiusNm)} nm
        </Text>
      </View>
      <Text style={styles.hint}>How far out the map circle + list reach.</Text>
    </>
  );
}

function AlertsGroup({
  watchClasses,
  onToggleWatch,
  alertDistanceNm,
  onAlertDistanceChange,
  alertMode,
  onAlertModeChange,
  audioMode,
  onAudioModeChange,
  alertExtras,
  onToggleAlertExtra,
  bgAlerts,
  onToggleBackground,
  wazeOn,
}: MenuDrawerProps) {
  return (
    <>
      <Text style={styles.section}>Watch set</Text>
      <View style={styles.wrap}>
        {CATEGORIES.map((c) => (
          <Chip
            key={c.key}
            label={`${c.emoji} ${c.chip}`}
            active={watchClasses.includes(c.key)}
            activeColor={c.color}
            onPress={() => onToggleWatch(c.key)}
          />
        ))}
      </View>
      <Text style={styles.hint}>Which categories trigger an alert.</Text>

      <Text style={styles.section}>Alert distance</Text>
      <View style={styles.sliderRow}>
        <RadiusSlider
          style={styles.slider}
          min={MIN_ALERT_DISTANCE_NM}
          max={MAX_ALERT_DISTANCE_NM}
          step={1}
          value={alertDistanceNm}
          onChange={onAlertDistanceChange}
          minimumTrackTintColor="#FF3B30"
          maximumTrackTintColor="#d0d0d0"
        />
        <Text style={styles.sliderLabel} maxFontSizeMultiplier={1.3}>
          {Math.round(alertDistanceNm)} nm
        </Text>
      </View>
      <Text style={styles.hint}>Separate from the map radius — zoom never moves it.</Text>

      <Text style={styles.section}>Alert mode</Text>
      <Segmented
        options={ALERT_MODES}
        value={alertMode}
        onChange={onAlertModeChange}
        activeColor={color.status.danger}
      />

      <Text style={styles.section}>Sound</Text>
      <Segmented options={AUDIO_MODES} value={audioMode} onChange={onAudioModeChange} />

      <Text style={styles.section}>Road conditions</Text>
      <SwitchRow
        label="🚧 Announce road conditions ahead"
        value={alertExtras.road}
        onValueChange={() => onToggleAlertExtra("road")}
        onColor={color.status.warning}
      />
      <Text style={styles.hint}>
        Speaks traffic, accidents, and road work coming up on your route. Needs Sound
        set to Voice or Both.
      </Text>

      <Text style={styles.section}>Police alerts</Text>
      <SwitchRow
        label="🚓 Police aircraft"
        value={watchClasses.includes("police")}
        onValueChange={() => onToggleWatch("police")}
        onColor={color.category.police}
      />
      {wazeOn && (
        <>
          <SwitchRow
            label="📡 Waze police reports"
            value={alertExtras.waze}
            onValueChange={() => onToggleAlertExtra("waze")}
            onColor={color.category.police}
          />
          <SwitchRow
            label="📍 Areas with very frequent police reports"
            value={alertExtras.hotspot}
            onValueChange={() => onToggleAlertExtra("hotspot")}
            onColor={color.status.danger}
          />
          <Text style={styles.hint}>
            Each police source gets its own callout. Waze reports are announced when they
            are ahead on your route. Areas with very frequent police reports are the red
            cells of the patrol heat. Each is announced as you enter it.
          </Text>
        </>
      )}

      <Text style={styles.section}>Background</Text>
      <SwitchRow
        label="🌙 Background alerts"
        value={bgAlerts}
        onValueChange={onToggleBackground}
      />
      <Text style={styles.hint}>Keep alerting with the app closed (uses location).</Text>
    </>
  );
}

function LayersGroup({
  heatOn,
  onToggleHeat,
  trailsMode,
  onTrailsModeChange,
  filters,
  onFiltersChange,
  wazeOn,
}: MenuDrawerProps) {
  return (
    <>
      {wazeOn && (
        <>
          <Text style={styles.section}>Patrol heat</Text>
          <SwitchRow
            label="🔥 Patrol heat"
            value={heatOn}
            onValueChange={onToggleHeat}
            onColor={color.status.warning}
          />
          <Text style={styles.hint}>
            Built from past Waze police reports — along your saved routes and the area
            you're viewing. A spot cools off when it goes quiet, so red means police are
            reported there very often. See the key below.
          </Text>
        </>
      )}

      <Text style={styles.section}>Trails</Text>
      <Segmented options={TRAIL_MODES} value={trailsMode} onChange={onTrailsModeChange} />
      <Text style={styles.hint}>A fading path behind recent positions.</Text>

      <Text style={styles.section}>Route incidents</Text>
      <View style={styles.wrap}>
        {INCIDENT_CATEGORIES.filter((c) => wazeOn || c.key !== "police").map((c) => {
          const on = filters.incidentKinds.includes(c.key);
          return (
            <Chip
              key={c.key}
              label={`${c.emoji} ${c.chip}`}
              active={on}
              activeColor={c.color}
              onPress={() =>
                onFiltersChange({
                  ...filters,
                  incidentKinds: on
                    ? filters.incidentKinds.filter((x) => x !== c.key)
                    : [...filters.incidentKinds, c.key],
                })
              }
            />
          );
        })}
      </View>

      <Text style={styles.section}>Gas stations</Text>
      <SwitchRow
        label="⛽ Gas stations on route"
        value={filters.fuelEnabled}
        onValueChange={() =>
          onFiltersChange({ ...filters, fuelEnabled: !filters.fuelEnabled })
        }
        onColor={color.status.success}
      />
      {filters.fuelEnabled && (
        <>
          <View style={styles.wrap}>
            {FUEL_BRANDS.map((b) => {
              const on = filters.fuelBrands.includes(b.key);
              return (
                <Chip
                  key={b.key}
                  label={b.label}
                  active={on}
                  activeColor={b.color}
                  onPress={() =>
                    onFiltersChange({
                      ...filters,
                      fuelBrands: on
                        ? filters.fuelBrands.filter((x) => x !== b.key)
                        : [...filters.fuelBrands, b.key],
                    })
                  }
                />
              );
            })}
          </View>
          <Text style={styles.hint}>
            Pick brands to show only those — none selected shows all. Appears along
            an active route once you set a destination.
          </Text>
        </>
      )}

      <Text style={styles.section}>Map key</Text>
      {wazeOn && (
        <>
          <Text style={styles.hint}>Patrol heat (Waze police reports):</Text>
          <View style={styles.keyRow}>
            <Swatch color={HEAT_COLORS.green} />
            <Text style={styles.keyText}>
              Occasional · under ~{HEAT_RATE_YELLOW_PER_DAY}/day
            </Text>
          </View>
          <View style={styles.keyRow}>
            <Swatch color={HEAT_COLORS.yellow} />
            <Text style={styles.keyText}>
              Frequent · ~{HEAT_RATE_YELLOW_PER_DAY}–{HEAT_RATE_RED_PER_DAY}/day
            </Text>
          </View>
          <View style={styles.keyRow}>
            <Swatch color={HEAT_COLORS.red} />
            <Text style={styles.keyText}>
              Very frequent · {HEAT_RATE_RED_PER_DAY}+/day
            </Text>
          </View>
        </>
      )}
      {ALT_BANDS.map((b) => (
        <View key={b.label} style={styles.keyRow}>
          <Swatch color={b.color} />
          <Text style={styles.keyText}>{b.label}</Text>
        </View>
      ))}
      <View style={styles.keyRow}>
        <Swatch color={ON_GROUND_COLOR} />
        <Text style={styles.keyText}>On the ground</Text>
      </View>
      <View style={styles.keyRow}>
        <Text style={styles.keyGlyph}>✈︎</Text>
        <Text style={styles.keyText}>Fixed-wing (points along heading)</Text>
      </View>
      <View style={styles.keyRow}>
        <Text style={styles.keyGlyph}>❋</Text>
        <Text style={styles.keyText}>Helicopter / rotorcraft</Text>
      </View>
      <View style={styles.keyRow}>
        <View style={styles.halo} />
        <Text style={styles.keyText}>Police awareness halo</Text>
      </View>
      <View style={styles.keyRow}>
        <View style={styles.orbitRing} />
        <Text style={styles.keyText}>Orbiting / loitering (patrol, news, medevac)</Text>
      </View>
      {Object.entries(INCIDENT_STYLE)
        .filter(([k]) => k !== "jam" && (wazeOn || k !== "police"))
        .map(([k, s]) => (
          <View key={k} style={styles.keyRow}>
            <Text style={styles.keyGlyph}>{s.glyph}</Text>
            <Text style={styles.keyText}>{s.label}</Text>
          </View>
        ))}
      <View style={styles.keyRow}>
        <View style={styles.trafficScale}>
          <View style={[styles.trafficSeg, { backgroundColor: SEVERITY_COLOR.low }]} />
          <View style={[styles.trafficSeg, { backgroundColor: SEVERITY_COLOR.minor }]} />
          <View style={[styles.trafficSeg, { backgroundColor: SEVERITY_COLOR.major }]} />
          <View
            style={[styles.trafficSeg, { backgroundColor: SEVERITY_COLOR.critical }]}
          />
        </View>
        <Text style={styles.keyText}>Traffic: light → heavy</Text>
      </View>
    </>
  );
}

function RoutesGroup({ routeCount, onOpenRoutes }: MenuDrawerProps) {
  return (
    <>
      <Text style={styles.section}>Monitored routes</Text>
      <Text style={styles.hint}>
        Up to 3 saved NYC→LA routes accumulate police-presence history and a risk
        score over time. Toggle which ones draw on the map, and read each route's
        score, confidence, and trend.
      </Text>
      <ActionButton
        label={`🛣️ Manage routes${routeCount ? ` · ${routeCount}` : ""}`}
        onPress={onOpenRoutes}
      />
    </>
  );
}

function CannonballGroup({ onOpenCannonball }: MenuDrawerProps) {
  return (
    <>
      <Text style={styles.section}>Cannonball run</Text>
      <Text style={styles.hint}>
        Start a timed run to the Portofino Hotel in Redondo Beach — the classic Cannonball
        finish. Logs your miles, average speed, current pace, and elapsed time, and shows a
        live ETA down each of your three NYC→LA routes, graying one out once you've
        committed past it.
      </Text>
      <ActionButton label="🏁 Open Cannonball" onPress={onOpenCannonball} />
    </>
  );
}

function DriversGroup({ onOpenDrivers }: MenuDrawerProps) {
  return (
    <>
      <Text style={styles.section}>Driver Info</Text>
      <Text style={styles.hint}>
        Manage the Cannonball crew: add drivers, tap who's driving to hand off the wheel,
        and read each driver's miles, average speed, top speed, and time — overall and
        for their last leg.
      </Text>
      <ActionButton label="🧑‍✈️ Open Driver Info" onPress={onOpenDrivers} />
    </>
  );
}

function PlannerGroup({ onOpenPlanner }: MenuDrawerProps) {
  return (
    <>
      <Text style={styles.section}>Time &amp; Fuel Planner</Text>
      <Text style={styles.hint}>
        Predict the elapsed time to the Portofino on each of your three routes. Enter the
        average speed you expect (or use your live GPS average), tank size, and MPG — it works
        out the fuel stops (10 min each) and adds them to the drive time, then flags the fastest.
      </Text>
      <ActionButton label="⏱ Open Time & Fuel" onPress={onOpenPlanner} />
    </>
  );
}

function LocationGroup({ sourceKey, onSelectSource }: MenuDrawerProps) {
  return (
    <>
      <Text style={styles.section}>Location source</Text>
      <View style={styles.wrap}>
        <Chip
          label="📍 My GPS"
          active={sourceKey === "gps"}
          onPress={() => onSelectSource("gps")}
        />
        {TEST_LOCATIONS.map((t) => (
          <Chip
            key={t.key}
            label={t.label}
            active={sourceKey === t.key}
            onPress={() => onSelectSource(t.key)}
          />
        ))}
      </View>
      <Text style={styles.hint}>
        Jump to busy airspace (DC / San Diego show gov / military / police traffic).
      </Text>
    </>
  );
}

function AboutGroup({ onOpenSources }: MenuDrawerProps) {
  return (
    <>
      <Text style={styles.section}>About</Text>
      <Text style={styles.hint}>
        Where the data comes from, and the open-source software in this app.
      </Text>
      <ActionButton label="Data sources and licences" onPress={onOpenSources} />
    </>
  );
}

// Memoized so the always-mounted drawer doesn't re-render on every 15s aircraft
// poll. App now passes only stable callbacks, so props compare equal unless the
// menu's own inputs (filters / radius / watch / alert settings) actually change.
export default React.memo(MenuDrawer);

const styles = StyleSheet.create({
  backdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: color.surface.scrim },
  drawer: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    width: DRAWER_W,
    backgroundColor: color.surface.base,
    shadowColor: "#000",
    shadowOpacity: 0.25,
    shadowRadius: 16,
    shadowOffset: { width: 2, height: 0 },
    elevation: 16,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    // paddingTop is set inline from the safe-area top inset (Dynamic Island).
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.surface.border,
  },
  headerBack: { paddingRight: 10 },
  headerBackText: { fontSize: 28, color: color.text.link, lineHeight: 28 },
  headerTitle: { flex: 1, fontSize: 20, fontWeight: "800", color: color.text.primary },
  close: { fontSize: 18, color: color.text.muted, paddingHorizontal: 4 },
  masterContent: { paddingVertical: 6 },
  // Tighter rows (was paddingVertical 15) but still a ≥44pt touch target.
  masterRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: hit.min,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.surface.hairlineSoft,
  },
  masterIcon: { fontSize: 19, width: 30 },
  masterText: { flex: 1 },
  masterLabel: { fontSize: 15, fontWeight: "700", color: color.text.primary },
  masterSub: { fontSize: 12.5, color: color.text.muted, marginTop: 1 },
  chevron: { fontSize: 22, color: color.control.chevron },
  detailContent: { paddingHorizontal: 16, paddingBottom: 40 },
  section: {
    fontSize: 12,
    fontWeight: "700",
    color: color.text.faint,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginTop: 16,
    marginBottom: 8,
  },
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: 7 },
  sliderRow: { flexDirection: "row", alignItems: "center" },
  slider: { flex: 1, height: 36 },
  sliderLabel: {
    width: 56,
    textAlign: "right",
    fontSize: 13,
    color: color.text.secondary,
    fontVariant: ["tabular-nums"],
  },
  hint: { fontSize: 12, color: color.text.muted, marginTop: 7, lineHeight: 16 },
  segRow: { flexDirection: "row", flexWrap: "wrap", gap: 4 },
  seg: {
    flexGrow: 1,
    paddingVertical: 9,
    borderRadius: 9,
    backgroundColor: color.surface.alt,
    alignItems: "center",
  },
  segText: { fontSize: 12, fontWeight: "600", color: color.text.label },
  segTextActive: { color: color.text.onAccent },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 6,
  },
  switchLabel: { flex: 1, marginRight: 8, fontSize: 14, color: color.text.bodyStrong, fontWeight: "600" },
  actionBtn: {
    marginTop: 6,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: color.brand.accentDeep,
    alignItems: "center",
  },
  actionText: { fontSize: 14, fontWeight: "700", color: color.text.onAccent },
  // map key
  keyRow: { flexDirection: "row", alignItems: "center", paddingVertical: 4 },
  swatch: { width: 18, height: 18, borderRadius: 4, marginRight: 10 },
  keyGlyph: {
    width: 18,
    fontSize: 16,
    textAlign: "center",
    marginRight: 10,
    color: color.text.label,
  },
  keyText: { fontSize: 13.5, color: color.text.bodyStrong, flex: 1 },
  halo: {
    width: 18,
    height: 18,
    borderRadius: 9,
    marginRight: 10,
    borderWidth: 2,
    borderColor: "rgba(255,0,0,0.6)",
    backgroundColor: "rgba(255,0,0,0.18)",
  },
  orbitRing: {
    width: 18,
    height: 18,
    borderRadius: 9,
    marginRight: 10,
    borderWidth: 2,
    borderColor: "rgba(255,159,10,0.9)",
    backgroundColor: "rgba(255,159,10,0.15)",
  },
  trafficScale: {
    flexDirection: "row",
    width: 18,
    height: 8,
    borderRadius: 2,
    overflow: "hidden",
    marginRight: 10,
    alignSelf: "center",
  },
  trafficSeg: { flex: 1 },
});
