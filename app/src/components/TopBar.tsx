import React from "react";
import { View, Text, StyleSheet, Pressable, ActivityIndicator } from "react-native";
import { PlaceResult, RouteResult } from "../types";
import { formatDistance, formatDuration } from "../format";
import { color } from "../theme";

interface Props {
  topInset: number;
  onMenu: () => void;
  onSearch: () => void;
  destination: PlaceResult | null;
  route: RouteResult | null;
  routing: boolean;
  /** Compact "2 police · 1 closure" string, or null when nothing notable. */
  conditionsSummary?: string | null;
  onClearRoute: () => void;
}

/**
 * Persistent top chrome: a ☰ menu button + a slim pill. With no active route the
 * pill is a search affordance; with a route it becomes a compact summary chip
 * (destination · ETA · ⚠ conditions) with a ✕ to clear. Tapping the pill opens the
 * Search sheet. Replaces the always-expanded SearchPanel header + RoutePanel.
 */
function TopBar({
  topInset,
  onMenu,
  onSearch,
  destination,
  route,
  routing,
  conditionsSummary,
  onClearRoute,
}: Props) {
  const hasRoute = destination != null && (route != null || routing);

  return (
    <View style={[styles.wrap, { paddingTop: topInset }]} pointerEvents="box-none">
      <View style={styles.row}>
        <Pressable
          style={styles.menuBtn}
          onPress={onMenu}
          accessibilityRole="button"
          accessibilityLabel="Open menu"
          hitSlop={6}
        >
          <Text style={styles.menuGlyph}>☰</Text>
        </Pressable>

        <Pressable
          style={styles.pill}
          onPress={onSearch}
          accessibilityRole="button"
          accessibilityLabel={
            hasRoute ? "Edit destination or search aircraft" : "Search"
          }
        >
          {hasRoute ? (
            <View style={styles.routeChip}>
              <Text style={styles.routeIcon}>🧭</Text>
              <View style={styles.routeText}>
                <Text style={styles.routeName} numberOfLines={1}>
                  {destination!.name || "Destination"}
                </Text>
                {routing && !route ? (
                  <Text style={styles.routeMetaMuted}>Routing…</Text>
                ) : route ? (
                  <Text style={styles.routeMeta} numberOfLines={1}>
                    {formatDistance(route.distanceMeters)} ·{" "}
                    {formatDuration(route.durationSeconds)}
                    {conditionsSummary ? `  ⚠ ${conditionsSummary}` : ""}
                  </Text>
                ) : null}
              </View>
              {routing && !route && (
                <ActivityIndicator style={{ marginRight: 4 }} />
              )}
              <Pressable
                onPress={onClearRoute}
                hitSlop={12}
                accessibilityRole="button"
                accessibilityLabel="Clear route"
                style={styles.clearBtn}
              >
                <Text style={styles.clearText}>✕</Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.searchChip}>
              <Text style={styles.searchGlyph}>🔍</Text>
              <Text style={styles.searchPlaceholder} numberOfLines={1}>
                Destination or aircraft…
              </Text>
            </View>
          )}
        </Pressable>
      </View>
    </View>
  );
}

// Memoized: TopBar is always on screen, so skipping its re-render on every 15s
// aircraft poll (when route/destination/routing are unchanged) avoids real paint
// work. App now passes stable onMenu/onSearch/onClearRoute callbacks.
export default React.memo(TopBar);

const SHADOW = {
  shadowColor: "#000",
  shadowOpacity: 0.16,
  shadowRadius: 7,
  shadowOffset: { width: 0, height: 2 },
  elevation: 5,
} as const;

const styles = StyleSheet.create({
  wrap: { position: "absolute", top: 0, left: 0, right: 0, paddingHorizontal: 10 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  menuBtn: {
    width: 44,
    height: 44,
    borderRadius: 14,
    backgroundColor: color.surface.glass,
    alignItems: "center",
    justifyContent: "center",
    ...SHADOW,
  },
  menuGlyph: { fontSize: 20, color: color.text.primary },
  pill: {
    flex: 1,
    minHeight: 44,
    borderRadius: 14,
    backgroundColor: color.surface.glass,
    justifyContent: "center",
    paddingHorizontal: 12,
    ...SHADOW,
  },
  searchChip: { flexDirection: "row", alignItems: "center" },
  searchGlyph: { fontSize: 15, marginRight: 8 },
  searchPlaceholder: { flex: 1, fontSize: 15, color: color.text.faint },
  routeChip: { flexDirection: "row", alignItems: "center", paddingVertical: 5 },
  routeIcon: { fontSize: 15, marginRight: 8 },
  routeText: { flex: 1, marginRight: 6 },
  routeName: { fontSize: 14, fontWeight: "700", color: color.text.primary },
  routeMeta: {
    fontSize: 11.5,
    color: color.text.tertiary,
    marginTop: 1,
    fontVariant: ["tabular-nums"],
  },
  routeMetaMuted: { fontSize: 11.5, color: color.text.muted, marginTop: 1 },
  clearBtn: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: color.surface.alt,
    alignItems: "center",
    justifyContent: "center",
  },
  clearText: { color: color.text.tertiary, fontSize: 13, fontWeight: "700" },
});
