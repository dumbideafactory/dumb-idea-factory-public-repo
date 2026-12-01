import React, { useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  Pressable,
  Linking,
  ActivityIndicator,
  Modal,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
} from "react-native";
import { searchPlaces, fetchHealth } from "../api";
import { loadJSON, saveJSON } from "../storage";
import { formatDistance, formatDuration } from "../format";
import { Coords, PlaceResult, RouteResult } from "../types";
import { color } from "../theme";

const RECENTS_KEY = "recentDestinations";
const MAX_RECENTS = 5;

interface Props {
  visible: boolean;
  onClose: () => void;
  /** Home-indicator safe-area inset, passed from the screen (Modal breaks context). */
  bottomInset?: number;
  near: Coords | null;
  destination: PlaceResult | null;
  route: RouteResult | null;
  routing: boolean;
  routeError?: string | null;
  onSetDestination: (p: PlaceResult) => void;
  onClearRoute: () => void;
  conditionsSummary?: string | null;
  conditionsError?: string | null;
  // Aircraft text search — drives the bottom list filter.
  searchText: string;
  onSearchTextChange: (t: string) => void;
  matchCount: number;
  totalCount: number;
}

// Warm the (possibly asleep) Render proxy when the user focuses the destination
// box, but at most once every few minutes — re-focusing the field shouldn't re-ping
// a discarded /api/health request on every keyboard focus.
let lastHealthPingAt = 0;
function warmServer() {
  const now = Date.now();
  if (now - lastHealthPingAt < 3 * 60_000) return;
  lastHealthPingAt = now;
  fetchHealth().catch(() => {});
}

/**
 * Keyboard-aware search modal. Holds the two text searches that used to live in the
 * always-on chrome: the destination place search (formerly RoutePanel) and the
 * aircraft callsign/registration/type filter. Inputs sit in a KeyboardAvoidingView
 * so the keyboard pushes the sheet up instead of covering them.
 */
export default function SearchSheet({
  visible,
  onClose,
  bottomInset = 0,
  near,
  destination,
  route,
  routing,
  routeError,
  onSetDestination,
  onClearRoute,
  conditionsSummary,
  conditionsError,
  searchText,
  onSearchTextChange,
  matchCount,
  totalCount,
}: Props) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PlaceResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchErr, setSearchErr] = useState<string | null>(null);
  const [recents, setRecents] = useState<PlaceResult[]>([]);
  const reqId = useRef(0);

  useEffect(() => {
    loadJSON<PlaceResult[]>(RECENTS_KEY, []).then(setRecents);
  }, []);

  // Debounced place search as the user types (skipped once a destination is set).
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2 || destination) {
      setResults([]);
      setSearching(false);
      setSearchErr(null);
      return;
    }
    const id = ++reqId.current;
    setSearching(true);
    setSearchErr(null);
    const t = setTimeout(() => {
      searchPlaces(q, near ?? undefined)
        .then((r) => {
          if (id !== reqId.current) return;
          setResults(r.results);
          setSearchErr(r.results.length === 0 ? "No matches" : null);
        })
        .catch((e: any) => {
          if (id !== reqId.current) return;
          setResults([]);
          setSearchErr(e?.message ?? "Search failed — check your connection");
        })
        .finally(() => {
          if (id === reqId.current) setSearching(false);
        });
    }, 300);
    return () => clearTimeout(t);
  }, [query, near, destination]);

  function pick(p: PlaceResult) {
    setQuery("");
    setResults([]);
    onSetDestination(p);
    const next = [
      p,
      ...recents.filter((r) => !(r.lat === p.lat && r.lon === p.lon)),
    ].slice(0, MAX_RECENTS);
    setRecents(next);
    saveJSON(RECENTS_KEY, next);
  }

  function openInAppleMaps() {
    if (!destination) return;
    const saddr = near ? `${near.lat},${near.lon}` : "";
    const url = `maps://?${saddr ? `saddr=${saddr}&` : ""}daddr=${destination.lat},${destination.lon}&dirflg=d`;
    Linking.openURL(url).catch(() => {});
  }

  const hasRoute = destination != null && (route != null || routing);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.fill}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : undefined}
          style={styles.kav}
          pointerEvents="box-none"
        >
          <View style={[styles.card, { paddingBottom: 24 + bottomInset }]}>
            <View style={styles.headerRow}>
              <Text style={styles.title}>Search</Text>
              <Pressable
                onPress={onClose}
                hitSlop={12}
                accessibilityRole="button"
                accessibilityLabel="Close search"
              >
                <Text style={styles.close}>✕</Text>
              </Pressable>
            </View>

            <ScrollView keyboardShouldPersistTaps="handled">
              <Text style={styles.section}>Destination</Text>
              {hasRoute ? (
                <View>
                  <View style={styles.summaryRow}>
                    <Text style={styles.routeIcon}>🧭</Text>
                    <View style={styles.summaryText}>
                      <Text style={styles.destName} numberOfLines={1}>
                        {destination!.name || "Destination"}
                      </Text>
                      {routing && !route ? (
                        <Text style={styles.metaMuted}>Routing…</Text>
                      ) : route ? (
                        <Text style={styles.meta}>
                          {formatDistance(route.distanceMeters)} ·{" "}
                          {formatDuration(route.durationSeconds)}
                          {route.hasTolls ? " · tolls" : ""}
                        </Text>
                      ) : null}
                    </View>
                    {routing && !route && (
                      <ActivityIndicator style={{ marginRight: 6 }} />
                    )}
                    <Pressable
                      onPress={openInAppleMaps}
                      style={styles.navBtn}
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityLabel="Open in Apple Maps"
                    >
                      <Text style={styles.navBtnText}>Maps ↗</Text>
                    </Pressable>
                  </View>
                  {conditionsSummary ? (
                    <Text style={styles.conditions}>⚠ {conditionsSummary} ahead</Text>
                  ) : conditionsError ? (
                    <Text style={styles.conditionsMuted}>{conditionsError}</Text>
                  ) : null}
                  {routeError && <Text style={styles.errorText}>{routeError}</Text>}
                  <Pressable
                    onPress={onClearRoute}
                    style={styles.clearRoute}
                    accessibilityRole="button"
                    accessibilityLabel="Clear route"
                  >
                    <Text style={styles.clearRouteText}>Clear route</Text>
                  </Pressable>
                </View>
              ) : (
                <View>
                  <View style={styles.inputRow}>
                    <Text style={styles.routeIcon}>🧭</Text>
                    <TextInput
                      style={styles.input}
                      placeholder="Set a destination…"
                      placeholderTextColor={color.text.placeholder}
                      value={query}
                      onChangeText={setQuery}
                      onFocus={warmServer}
                      autoCorrect={false}
                      clearButtonMode="while-editing"
                      returnKeyType="search"
                    />
                    {searching && <ActivityIndicator style={{ marginLeft: 6 }} />}
                  </View>
                  {results.length > 0 && (
                    <View style={styles.results}>
                      {results.map((p, i) => (
                        <Pressable
                          key={`${p.lat},${p.lon},${i}`}
                          style={[styles.resultRow, i > 0 && styles.resultDivider]}
                          onPress={() => pick(p)}
                        >
                          <Text style={styles.resultName} numberOfLines={1}>
                            {p.name}
                          </Text>
                          {!!p.address && (
                            <Text style={styles.resultAddr} numberOfLines={1}>
                              {p.address}
                            </Text>
                          )}
                        </Pressable>
                      ))}
                    </View>
                  )}
                  {results.length === 0 &&
                    query.trim().length < 2 &&
                    recents.length > 0 && (
                      <View style={styles.results}>
                        <Text style={styles.recentLabel}>Recent</Text>
                        {recents.map((p, i) => (
                          <Pressable
                            key={`r-${p.lat},${p.lon},${i}`}
                            style={[styles.resultRow, i > 0 && styles.resultDivider]}
                            onPress={() => pick(p)}
                            accessibilityRole="button"
                            accessibilityLabel={`Recent destination, ${p.name}`}
                          >
                            <Text style={styles.resultName} numberOfLines={1}>
                              🕘 {p.name}
                            </Text>
                            {!!p.address && (
                              <Text style={styles.resultAddr} numberOfLines={1}>
                                {p.address}
                              </Text>
                            )}
                          </Pressable>
                        ))}
                      </View>
                    )}
                  {!searching && searchErr && (
                    <Text
                      style={searchErr === "No matches" ? styles.hint : styles.errorText}
                    >
                      {searchErr}
                    </Text>
                  )}
                </View>
              )}

              <Text style={styles.section}>Aircraft</Text>
              <TextInput
                style={styles.search}
                placeholder="Callsign, registration, type…"
                placeholderTextColor="#9b9b9b"
                autoCapitalize="characters"
                autoCorrect={false}
                value={searchText}
                onChangeText={onSearchTextChange}
                clearButtonMode="while-editing"
              />
              <Text style={styles.hint}>
                Filters the list — {matchCount} of {totalCount} match.
              </Text>
              <View style={{ height: 8 }} />
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: color.surface.scrimSoft },
  kav: { flex: 1, justifyContent: "flex-end" },
  card: {
    backgroundColor: color.surface.base,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 24,
    maxHeight: "82%",
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 4,
  },
  title: { fontSize: 19, fontWeight: "800", color: color.text.primary },
  close: { fontSize: 18, color: color.text.muted, paddingHorizontal: 4 },
  section: {
    fontSize: 12,
    fontWeight: "700",
    color: color.text.faint,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginTop: 14,
    marginBottom: 8,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: color.surface.input,
    borderRadius: 10,
    paddingHorizontal: 12,
  },
  routeIcon: { fontSize: 16, marginRight: 8 },
  input: { flex: 1, fontSize: 15, color: color.text.primary, paddingVertical: 11 },
  search: {
    backgroundColor: color.surface.input,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 15,
    color: color.text.primary,
  },
  results: { marginTop: 6 },
  resultRow: { paddingVertical: 9 },
  resultDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.surface.hairline,
  },
  resultName: { fontSize: 15, color: color.text.primary, fontWeight: "600" },
  resultAddr: { fontSize: 12.5, color: color.text.muted, marginTop: 1 },
  summaryRow: { flexDirection: "row", alignItems: "center" },
  summaryText: { flex: 1, marginRight: 8 },
  destName: { fontSize: 16, fontWeight: "700", color: color.text.primary },
  meta: { fontSize: 13, color: color.text.label, marginTop: 1, fontVariant: ["tabular-nums"] },
  metaMuted: { fontSize: 13, color: color.text.muted, marginTop: 1 },
  navBtn: {
    backgroundColor: color.brand.accent,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  navBtnText: { color: color.text.onAccent, fontSize: 13, fontWeight: "700" },
  conditions: { color: color.text.tertiary, fontSize: 13, marginTop: 8 },
  conditionsMuted: { color: color.text.muted, fontSize: 13, marginTop: 8, fontStyle: "italic" },
  errorText: { color: color.text.danger, fontSize: 13, marginTop: 8 },
  hint: { color: color.text.muted, fontSize: 12.5, marginTop: 8 },
  clearRoute: {
    marginTop: 12,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: color.surface.alt,
    alignItems: "center",
  },
  clearRouteText: { color: color.text.danger, fontSize: 14, fontWeight: "700" },
  recentLabel: {
    fontSize: 11,
    fontWeight: "700",
    color: color.text.muted,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginBottom: 4,
  },
});
