import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, View, Text, Pressable } from "react-native";
import MapView, {
  Marker,
  Circle,
  Polyline,
  PROVIDER_DEFAULT,
  Region,
} from "react-native-maps";
import {
  Aircraft,
  Coords,
  FuelStation,
  HeatCell,
  PatrolRisk,
  RoadIncident,
  RouteResult,
} from "../types";
import { altColor, classBadge, displayName, fmtAlt, fmtDist } from "../format";
import { projectAhead } from "../geo";
import { useReduceMotion } from "../useReduceMotion";
import {
  DEFAULT_RADIUS_NM,
  POLICE_HALO_NM,
  VECTOR_MINUTES,
  CLUSTER_THRESHOLD,
  CLUSTER_GRID,
  DECLUTTER,
  INCIDENT_STYLE,
  ROUTE_LINE_COLOR,
  SEVERITY_COLOR,
  FUEL_MARKER_GLYPH,
  fuelBrandColor,
  HEAT_COLORS,
  HEAT_RATE_YELLOW_PER_DAY,
  HEAT_RATE_RED_PER_DAY,
} from "../config";
import { color } from "../theme";

interface Props {
  center: Coords;
  radiusNm: number;
  aircraft: Aircraft[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  route: RouteResult | null;
  destination: Coords | null;
  /** Live position of an aircraft to keep centered (follow mode); null = off. */
  followCoords?: Coords | null;
  /** Recent-position paths to draw behind aircraft (selected-only or all). */
  trails?: { id: string; coords: Coords[] }[];
  /** Ids of aircraft detected as orbiting/loitering — drawn with an amber ring. */
  orbiters?: Set<string>;
  /** Aggregated road incidents (route corridor + visible viewport). */
  incidents?: RoadIncident[];
  /** Gas stations along the active route (when the layer is on); declutter-gated. */
  fuelStations?: FuelStation[];
  /** Historical patrol-risk heat cells for the visible area (when the layer is on). */
  heat?: { cells: HeatCell[]; max: number } | null;
  /** Whether the heat layer is enabled (heat + route toggles now live in the drawer). */
  heatOn?: boolean;
  /** Enforcement-presence risk for the current cell — shown as a pill when heat is on. */
  patrolRisk?: PatrolRisk;
  /** Saved monitored-route polylines (each with a color); only visible ones drawn. */
  routePolylines?: { id: string; coords: Coords[]; color: string; visible: boolean }[];
  /** Accumulated police-presence heat for the selected saved route. */
  policeHeat?: { cells: HeatCell[]; max: number } | null;
  /** Top offset (px) for the right-hand control column — keeps it clear of the top bar. */
  controlsTop?: number;
  /** Fires when the visible map region settles — lifts the viewport to App so it
   *  can fetch incidents for the area in view (debounced/snapped there). */
  onRegionChange?: (r: Region) => void;
}

const NM_TO_M = 1852;
// Halo radius as a fraction of the current view radius → constant on-screen size.
const HALO_FRACTION = POLICE_HALO_NM / DEFAULT_RADIUS_NM;
// Patrol-risk heat: each grid cell is ~0.05°; draw a circle a bit over half that so
// adjacent cells blend into a soft blob.
const HEAT_CELL_RADIUS_M = 3200;

// Patrol-heat color from an ABSOLUTE Waze report rate (per day): green = occasional,
// yellow = frequent, red = very frequent. Thresholds live in config so the Layers legend
// reads from the same source of truth.
function heatColorByRate(perDay: number): string {
  if (perDay >= HEAT_RATE_RED_PER_DAY) return HEAT_COLORS.red;
  if (perDay >= HEAT_RATE_YELLOW_PER_DAY) return HEAT_COLORS.yellow;
  return HEAT_COLORS.green;
}

// RELATIVE (viewport-scaled) heat color — still used by the per-route police-presence
// overlay, whose intensity is a blended count, not a per-day rate.
function heatColor(ratio: number): string {
  if (ratio >= 0.75) return "rgba(255,45,40,0.42)"; // red
  if (ratio >= 0.5) return "rgba(255,120,0,0.38)"; // orange
  if (ratio >= 0.25) return "rgba(255,200,0,0.33)"; // amber
  return "rgba(120,190,60,0.26)"; // green
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

const RISK_COLOR: Record<string, string> = {
  low: color.status.success,
  medium: color.status.warning,
  high: color.status.danger,
  none: color.altitude.onGround,
};
const RISK_LABEL: Record<string, string> = {
  low: "Patrol: Low",
  medium: "Patrol: Med",
  high: "Patrol: High",
  none: "",
};

function regionFor(center: Coords, radiusNm: number): Region {
  // Show a bit more than the full radius so the circle isn't flush to the edge.
  const meters = radiusNm * NM_TO_M;
  const latDelta = (meters / 111_320) * 2.4;
  return {
    latitude: center.lat,
    longitude: center.lon,
    latitudeDelta: latDelta,
    longitudeDelta: latDelta,
  };
}

function FlightMap({
  center,
  radiusNm,
  aircraft,
  selectedId,
  onSelect,
  route,
  destination,
  followCoords,
  trails,
  orbiters,
  incidents,
  fuelStations,
  heat,
  heatOn,
  patrolRisk,
  routePolylines,
  policeHeat,
  controlsTop,
  onRegionChange,
}: Props) {
  const mapRef = useRef<MapView>(null);
  // Honor the device "Reduce Motion" setting — camera moves jump instead of pan.
  const reduceMotion = useReduceMotion();
  // Which destination we've already framed, so position-driven re-routes don't
  // keep snapping the map while you drive (we only fit once per new destination).
  const fittedDestRef = useRef<string | null>(null);
  const [mapType, setMapType] = useState<"standard" | "hybrid">("standard");
  // Current visible region — used to grid-cluster. Seeded from the radius view.
  const [region, setRegion] = useState<Region>(() => regionFor(center, radiusNm));
  // Fan the settled-region event into both the internal clustering state and the
  // parent (for viewport incident fetching). useCallback so React.memo holds.
  const handleRegionChange = useCallback(
    (r: Region) => {
      setRegion(r);
      onRegionChange?.(r);
    },
    [onRegionChange]
  );

  // Let markers re-render briefly when the SET changes, then freeze for perf.
  // (Intentionally NOT keyed on selectedId — selection is shown via the native
  // Marker `opacity` prop below, which updates without a re-rasterize.)
  // Signature of EVERY custom-content marker set (aircraft + incidents +
  // destination), so the re-rasterize window reopens whenever any of them
  // changes. Incident/destination markers mount on the route-conditions cadence,
  // NOT the aircraft poll — keying only on aircraft.length left them frozen with
  // tracksViewChanges=false, which makes iOS custom markers rasterize blank.
  const incidentSig = useMemo(
    () => (incidents ?? []).map((i) => i.id).join(","),
    [incidents]
  );
  const fuelSig = useMemo(
    () => (fuelStations ?? []).map((f) => f.id).join(","),
    [fuelStations]
  );
  const [tracks, setTracks] = useState(true);
  useEffect(() => {
    setTracks(true);
    const t = setTimeout(() => setTracks(false), 1200);
    return () => clearTimeout(t);
  }, [
    aircraft.length,
    incidentSig,
    fuelSig,
    destination ? `${destination.lat},${destination.lon}` : "",
  ]);

  // Follow the vehicle / radius when there is NO active route and we're not
  // following a specific aircraft.
  useEffect(() => {
    if (route || followCoords) return;
    fittedDestRef.current = null; // re-fit if the same destination is picked again
    mapRef.current?.animateToRegion(regionFor(center, radiusNm), reduceMotion ? 0 : 400);
  }, [center.lat, center.lon, radiusNm, route, followCoords, reduceMotion]);

  // Follow a selected aircraft: keep the camera locked on its live position each
  // time it updates (tighter zoom than the full radius). Yields to an active route.
  useEffect(() => {
    if (!followCoords || route) return;
    mapRef.current?.animateToRegion(
      regionFor(followCoords, Math.min(radiusNm, 15)),
      reduceMotion ? 0 : 600
    );
  }, [followCoords?.lat, followCoords?.lon, radiusNm, route, reduceMotion]);

  // Frame the whole route once, when a NEW destination's route first arrives.
  useEffect(() => {
    if (!route || route.polyline.length < 2) return;
    const destKey = `${route.destination.lat},${route.destination.lon}`;
    if (fittedDestRef.current === destKey) return;
    fittedDestRef.current = destKey;
    const coords = route.polyline.map((p) => ({
      latitude: p.lat,
      longitude: p.lon,
    }));
    coords.push({ latitude: route.origin.lat, longitude: route.origin.lon });
    coords.push({
      latitude: route.destination.lat,
      longitude: route.destination.lon,
    });
    mapRef.current?.fitToCoordinates(coords, {
      edgePadding: { top: 190, right: 60, bottom: 230, left: 60 },
      animated: !reduceMotion,
    });
  }, [route, reduceMotion]);

  const haloRadiusM = radiusNm * HALO_FRACTION * NM_TO_M;

  // Progressive declutter, driven by the CONTINUOUS visible span (latitudeDelta) —
  // no preset zoom levels. As the view widens, detail sheds in stages.
  const span = region.latitudeDelta;
  const showIncidents = span <= DECLUTTER.INCIDENT_HIDE_SPAN_DEG;
  const showHeat = span <= DECLUTTER.HEAT_HIDE_SPAN_DEG;
  // Cluster sooner the wider the view: the effective threshold ramps from
  // CLUSTER_THRESHOLD (tight) down toward CLUSTER_FAR_MIN (wide).
  const farT = clamp01(
    (span - DECLUTTER.CLUSTER_NEAR_SPAN_DEG) /
      (DECLUTTER.CLUSTER_FAR_SPAN_DEG - DECLUTTER.CLUSTER_NEAR_SPAN_DEG)
  );
  const effThreshold = Math.round(
    CLUSTER_THRESHOLD - farT * (CLUSTER_THRESHOLD - DECLUTTER.CLUSTER_FAR_MIN)
  );
  const clustering =
    span > DECLUTTER.CLUSTER_NEAR_SPAN_DEG && aircraft.length > effThreshold;
  // Beyond an extreme zoom-out, collapse the non-police fleet to one count marker.
  const collapse = span > DECLUTTER.PLANES_COLLAPSE_SPAN_DEG;

  // --- element builders (closures over selectedId/tracks/onSelect) ---
  const markerEl = (a: Aircraft) => {
    const dim = selectedId != null && selectedId !== a.id;
    const badge = classBadge(a.classes);
    const color = badge ? badge.color : altColor(a.altFt, a.onGround);
    const rotor = a.airframe === "rotor";
    // ❋ = rotor; ✈︎ = airplane forced to text (monochrome) presentation so it
    // keeps the tint color.
    const glyph = rotor ? "❋" : "✈︎";
    const label = `${displayName(a.callsign, a.registration)}, ${
      rotor ? "helicopter" : "aircraft"
    }, ${fmtAlt(a.altFt, a.onGround)}, ${fmtDist(a.distanceNm)} away${
      badge ? `, ${badge.chip}` : ""
    }${orbiters?.has(a.id) ? ", orbiting" : ""}`;
    return (
      <Marker
        key={a.id}
        coordinate={{ latitude: a.lat, longitude: a.lon }}
        anchor={{ x: 0.5, y: 0.5 }}
        flat
        rotation={rotor ? 0 : a.trackDeg ?? 0}
        onPress={() => onSelect(a.id)}
        tracksViewChanges={tracks}
        opacity={dim ? 0.35 : 1}
        accessibilityLabel={label}
      >
        <Text style={[styles.plane, { color, fontSize: badge ? 30 : 22 }]}>
          {glyph}
        </Text>
      </Marker>
    );
  };

  const vectorEl = (a: Aircraft) => {
    if (
      a.onGround ||
      a.trackDeg == null ||
      a.groundSpeedKt == null ||
      a.groundSpeedKt < 30
    ) {
      return null;
    }
    const ahead = projectAhead(
      a.lat,
      a.lon,
      a.trackDeg,
      a.groundSpeedKt * (VECTOR_MINUTES / 60)
    );
    const badge = classBadge(a.classes);
    const color = badge ? badge.color : altColor(a.altFt, a.onGround);
    return (
      <Polyline
        key={`__vec-${a.id}`}
        coordinates={[
          { latitude: a.lat, longitude: a.lon },
          { latitude: ahead.lat, longitude: ahead.lon },
        ]}
        strokeColor={color}
        strokeWidth={2}
      />
    );
  };

  // IMPORTANT: react-native-maps under the New Architecture (Expo Go) crashes in
  // -[AIRMap insertReactSubview:atIndex:] when its children include Fragments or
  // boolean entries. So we build ONE FLAT ARRAY of real <Marker>/<Circle>/
  // <Polyline> elements; never Fragments, never booleans, never wrappers.
  const children: React.ReactNode[] = [];

  // Radius circle.
  children.push(
    <Circle
      key="__radius"
      center={{ latitude: center.lat, longitude: center.lon }}
      radius={radiusNm * NM_TO_M}
      strokeColor="rgba(0,122,255,0.6)"
      fillColor="rgba(0,122,255,0.08)"
      strokeWidth={2}
    />
  );

  // Historical patrol-risk heat (opt-in) — translucent cells colored by intensity,
  // drawn low so aircraft + incidents read over them. (react-native-maps' <Heatmap>
  // is Google-only and doesn't render on Apple Maps, so we paint our own grid blobs.)
  if (showHeat && heatOn && heat && heat.cells.length > 0) {
    for (const cell of heat.cells) {
      children.push(
        <Circle
          key={`__heat-${cell.lat.toFixed(3)}-${cell.lon.toFixed(3)}`}
          center={{ latitude: cell.lat, longitude: cell.lon }}
          radius={HEAT_CELL_RADIUS_M}
          strokeColor="transparent"
          strokeWidth={0}
          fillColor={heatColorByRate(cell.rate ?? 0)}
        />
      );
    }
  }

  // Saved monitored-route lines — only the toggled-on routes, each in its own color.
  if (routePolylines) {
    for (const r of routePolylines) {
      if (!r.visible || r.coords.length < 2) continue;
      children.push(
        <Polyline
          key={`__mroute-${r.id}`}
          coordinates={r.coords.map((c) => ({ latitude: c.lat, longitude: c.lon }))}
          strokeColor={r.color}
          strokeWidth={4}
          zIndex={2}
        />
      );
    }
  }

  // Accumulated police-presence heat for the selected saved route.
  if (showHeat && policeHeat && policeHeat.max > 0) {
    for (const cell of policeHeat.cells) {
      children.push(
        <Circle
          key={`__police-${cell.lat.toFixed(3)}-${cell.lon.toFixed(3)}`}
          center={{ latitude: cell.lat, longitude: cell.lon }}
          radius={HEAT_CELL_RADIUS_M}
          strokeColor="transparent"
          strokeWidth={0}
          fillColor={heatColor(cell.intensity / policeHeat.max)}
        />
      );
    }
  }

  // Driving route (overlays always paint beneath markers on Apple Maps).
  if (route && route.polyline.length > 1) {
    children.push(
      <Polyline
        key="__route"
        coordinates={route.polyline.map((p) => ({
          latitude: p.lat,
          longitude: p.lon,
        }))}
        strokeColor={ROUTE_LINE_COLOR}
        strokeWidth={5}
        zIndex={1}
      />
    );
  }

  // Road incidents along the active route (TomTom + HERE, aggregated server-side).
  // Congestion renders as a colored road line only; point events (accidents,
  // closures, roadworks, hazards) get a pin (+ a line when they span a stretch).
  // Hidden when zoomed out past the declutter span (they're noise across a region).
  if (incidents && showIncidents) {
    for (const inc of incidents) {
      const style = INCIDENT_STYLE[inc.kind] ?? INCIDENT_STYLE.hazard;
      const isJam = inc.kind === "jam";
      const hasLine = !!inc.geometry && inc.geometry.length > 1;
      // Congestion lines are colored green→red by severity; other incidents
      // (closures etc.) use their kind color. zIndex keeps them above the
      // light-blue route line.
      const lineColor = isJam
        ? SEVERITY_COLOR[inc.severity] ?? SEVERITY_COLOR.minor
        : style.color;
      if (hasLine) {
        children.push(
          <Polyline
            key={`__inc-line-${inc.id}`}
            coordinates={inc.geometry!.map((c) => ({
              latitude: c.lat,
              longitude: c.lon,
            }))}
            strokeColor={lineColor}
            strokeWidth={isJam ? 6 : 5}
            zIndex={3}
          />
        );
      }
      // Jams with a line skip the pin (the colored road line is the cue); a jam
      // with no line still gets a pin so it isn't invisible.
      if (!isJam || !hasLine) {
        children.push(
          <Marker
            key={`__inc-${inc.id}`}
            coordinate={{ latitude: inc.lat, longitude: inc.lon }}
            anchor={{ x: 0.5, y: 0.5 }}
            tracksViewChanges={tracks}
            accessibilityLabel={`${style.label}${
              inc.description ? `: ${inc.description}` : ""
            }`}
          >
            <View style={[styles.incidentBadge, { borderColor: style.color }]}>
              <Text style={styles.incidentGlyph}>{style.glyph}</Text>
            </View>
          </Marker>
        );
      }
    }
  }

  // Gas stations along the route (when the layer is on). Same declutter gate as
  // incidents — POI pins are noise across a wide region. Brand-colored ⛽ badge so
  // the few that show read at a glance without overloading the map.
  if (fuelStations && showIncidents) {
    for (const f of fuelStations) {
      children.push(
        <Marker
          key={`__fuel-${f.id}`}
          coordinate={{ latitude: f.lat, longitude: f.lon }}
          anchor={{ x: 0.5, y: 0.5 }}
          tracksViewChanges={tracks}
          accessibilityLabel={`${f.brand ?? "Gas station"}${
            f.name && f.name !== f.brand ? `: ${f.name}` : ""
          }`}
        >
          <View
            style={[styles.fuelBadge, { borderColor: fuelBrandColor(f.brand) }]}
          >
            <Text style={styles.fuelGlyph}>{FUEL_MARKER_GLYPH}</Text>
          </View>
        </Marker>
      );
    }
  }

  // Trails — suppressed while clustering (would be noise at that density).
  if (!clustering && trails) {
    for (const t of trails) {
      if (t.coords.length < 2) continue;
      children.push(
        <Polyline
          key={`__trail-${t.id}`}
          coordinates={t.coords.map((c) => ({
            latitude: c.lat,
            longitude: c.lon,
          }))}
          strokeColor="rgba(0,122,255,0.45)"
          strokeWidth={2.5}
        />
      );
    }
  }

  // Red awareness halos around police aircraft (always shown).
  for (const a of aircraft) {
    if (!a.classes.includes("police")) continue;
    children.push(
      <Circle
        key={`__halo-${a.id}`}
        center={{ latitude: a.lat, longitude: a.lon }}
        radius={haloRadiusM}
        strokeColor="rgba(255,0,0,0.5)"
        fillColor="rgba(255,0,0,0.25)"
        strokeWidth={1}
      />
    );
  }

  // Amber awareness rings around orbiting/loitering aircraft (likely patrol, news,
  // surveillance, or a medevac holding). Sized just inside the police halo so the
  // two read clearly when an aircraft is both circling AND police.
  if (orbiters) {
    for (const a of aircraft) {
      if (!orbiters.has(a.id)) continue;
      children.push(
        <Circle
          key={`__orbit-${a.id}`}
          center={{ latitude: a.lat, longitude: a.lon }}
          radius={haloRadiusM * 0.82}
          strokeColor="rgba(255,159,10,0.9)"
          fillColor="rgba(255,159,10,0.12)"
          strokeWidth={2}
        />
      );
    }
  }

  // Vehicle position.
  children.push(
    <Marker
      key="__vehicle"
      coordinate={{ latitude: center.lat, longitude: center.lon }}
      anchor={{ x: 0.5, y: 0.5 }}
      tracksViewChanges={tracks}
      accessibilityLabel="Your location"
    >
      <View style={styles.vehicleOuter}>
        <View style={styles.vehicleDot} />
      </View>
    </Marker>
  );

  // Aircraft — collapsed to a single count at continent scale, grid-clustered at
  // high density, otherwise individual. Police always stay individual (drawn with
  // their halos above), at every zoom.
  if (collapse) {
    let nonPolice = 0;
    for (const a of aircraft) {
      if (a.classes.includes("police")) children.push(markerEl(a));
      else nonPolice++;
    }
    if (nonPolice > 0) {
      children.push(
        <Marker
          key="__count"
          coordinate={{ latitude: region.latitude, longitude: region.longitude }}
          anchor={{ x: 0.5, y: 0.5 }}
          tracksViewChanges={tracks}
          accessibilityLabel={`${nonPolice} aircraft in view — zoom in to see them`}
        >
          <View style={styles.cluster}>
            <Text style={styles.clusterText}>{nonPolice}</Text>
          </View>
        </Marker>
      );
    }
  } else if (clustering) {
    const latMin = region.latitude - region.latitudeDelta / 2;
    const lonMin = region.longitude - region.longitudeDelta / 2;
    const cellLat = region.latitudeDelta / CLUSTER_GRID;
    const cellLon = region.longitudeDelta / CLUSTER_GRID;
    const cells = new Map<string, Aircraft[]>();
    for (const a of aircraft) {
      // Police are a safety signal — never clustered; always individual.
      if (a.classes.includes("police")) {
        children.push(markerEl(a));
        continue;
      }
      const cx = Math.floor((a.lat - latMin) / cellLat);
      const cy = Math.floor((a.lon - lonMin) / cellLon);
      const key = `${cx}-${cy}`;
      const arr = cells.get(key);
      if (arr) arr.push(a);
      else cells.set(key, [a]);
    }
    for (const [key, items] of cells) {
      if (items.length < 2) {
        children.push(markerEl(items[0]));
        continue;
      }
      const cLat = items.reduce((s, a) => s + a.lat, 0) / items.length;
      const cLon = items.reduce((s, a) => s + a.lon, 0) / items.length;
      children.push(
        <Marker
          key={`__cl-${key}`}
          coordinate={{ latitude: cLat, longitude: cLon }}
          anchor={{ x: 0.5, y: 0.5 }}
          tracksViewChanges={tracks}
          onPress={() =>
            mapRef.current?.animateToRegion(
              {
                latitude: cLat,
                longitude: cLon,
                latitudeDelta: region.latitudeDelta / 2.2,
                longitudeDelta: region.longitudeDelta / 2.2,
              },
              reduceMotion ? 0 : 350
            )
          }
          accessibilityLabel={`Cluster of ${items.length} aircraft — tap to zoom in`}
        >
          <View style={styles.cluster}>
            <Text style={styles.clusterText}>{items.length}</Text>
          </View>
        </Marker>
      );
    }
  } else {
    for (const a of aircraft) {
      const v = vectorEl(a);
      if (v) children.push(v);
      children.push(markerEl(a));
    }
  }

  // Destination pin.
  if (destination) {
    children.push(
      <Marker
        key="__dest"
        coordinate={{ latitude: destination.lat, longitude: destination.lon }}
        anchor={{ x: 0.5, y: 1 }}
        tracksViewChanges={tracks}
        accessibilityLabel="Destination"
      >
        <Text style={styles.destPin}>📍</Text>
      </Marker>
    );
  }

  return (
    <View style={StyleSheet.absoluteFill}>
      <MapView
        ref={mapRef}
        style={StyleSheet.absoluteFill}
        provider={PROVIDER_DEFAULT}
        mapType={mapType}
        initialRegion={regionFor(center, radiusNm)}
        onRegionChangeComplete={handleRegionChange}
      >
        {children}
      </MapView>

      <View
        style={[styles.controls, controlsTop != null && { top: controlsTop }]}
        pointerEvents="box-none"
      >
        {heatOn && patrolRisk && patrolRisk !== "none" ? (
          <View
            style={[styles.riskPill, { backgroundColor: RISK_COLOR[patrolRisk] }]}
          >
            <Text style={styles.riskText}>{RISK_LABEL[patrolRisk]}</Text>
          </View>
        ) : null}
        <Pressable
          style={styles.ctrlBtn}
          onPress={() =>
            setMapType((m) => (m === "standard" ? "hybrid" : "standard"))
          }
          accessibilityRole="button"
          accessibilityLabel={
            mapType === "standard"
              ? "Switch to satellite map"
              : "Switch to standard map"
          }
        >
          <Text style={styles.ctrlGlyph}>{mapType === "standard" ? "🛰" : "🗺"}</Text>
        </Pressable>
        <Pressable
          style={styles.ctrlBtn}
          onPress={() =>
            mapRef.current?.animateToRegion(
              regionFor(center, radiusNm),
              reduceMotion ? 0 : 400
            )
          }
          accessibilityRole="button"
          accessibilityLabel="Recenter on my location"
        >
          <Text style={styles.ctrlGlyph}>◎</Text>
        </Pressable>
      </View>
    </View>
  );
}

// Memoized so renders driven by unrelated parent state don't rebuild the markers.
export default React.memo(FlightMap);

const styles = StyleSheet.create({
  vehicleOuter: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: "rgba(0,122,255,0.25)",
    alignItems: "center",
    justifyContent: "center",
  },
  vehicleDot: {
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: color.brand.accent,
    borderWidth: 2,
    borderColor: color.surface.base,
  },
  plane: {
    fontSize: 22,
    textShadowColor: "rgba(0,0,0,0.35)",
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 2,
  },
  destPin: { fontSize: 30 },
  incidentBadge: {
    minWidth: 28,
    height: 28,
    paddingHorizontal: 3,
    borderRadius: 14,
    backgroundColor: color.surface.base,
    borderWidth: 2.5,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOpacity: 0.3,
    shadowRadius: 2,
    shadowOffset: { width: 0, height: 1 },
  },
  incidentGlyph: { fontSize: 15 },
  fuelBadge: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: color.surface.base,
    borderWidth: 2.5,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOpacity: 0.3,
    shadowRadius: 2,
    shadowOffset: { width: 0, height: 1 },
  },
  fuelGlyph: { fontSize: 13 },
  cluster: {
    minWidth: 34,
    height: 34,
    paddingHorizontal: 6,
    borderRadius: 17,
    backgroundColor: "rgba(0,122,255,0.92)",
    borderWidth: 2,
    borderColor: color.surface.base,
    alignItems: "center",
    justifyContent: "center",
  },
  clusterText: { color: color.text.onAccent, fontWeight: "800", fontSize: 14 },
  controls: {
    position: "absolute",
    right: 12,
    top: 100, // default; App passes controlsTop to clear the top bar exactly
    alignItems: "flex-end",
    gap: 10,
  },
  ctrlBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: "rgba(255,255,255,0.95)",
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  ctrlGlyph: { fontSize: 19 },
  ctrlBtnActive: { backgroundColor: "rgba(255,149,0,0.95)" },
  riskPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 13,
    alignSelf: "flex-end",
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
  },
  riskText: { color: color.text.onAccent, fontWeight: "800", fontSize: 12 },
});
