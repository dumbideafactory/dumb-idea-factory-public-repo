import React, { useCallback, useMemo, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  FlatList,
  ListRenderItemInfo,
} from "react-native";
import { Aircraft } from "../types";
import {
  altColor,
  classBadge,
  displayName,
  fmtAlt,
  fmtDist,
  fmtSpeed,
} from "../format";
import { color } from "../theme";
import { SkeletonRow } from "./Loading";

type SortKey = "near" | "alt" | "speed";

const SORTS: { key: SortKey; label: string }[] = [
  { key: "near", label: "Nearest" },
  { key: "alt", label: "Highest" },
  { key: "speed", label: "Fastest" },
];

interface Props {
  aircraft: Aircraft[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  loading?: boolean; // true only on the first load (no data yet)
  filtersActive?: boolean; // any filter set → empty state offers a clear action
  onClearFilters?: () => void;
}

// React.memo so an unrelated poll (a new `aircraft` array) doesn't repaint every
// visible row — only rows whose own props (a / selected) actually changed.
const Row = React.memo(function Row({
  a,
  selected,
  onSelect,
}: {
  a: Aircraft;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const badge = classBadge(a.classes);
  // One spoken string so the dot color is never the sole carrier of meaning.
  const label = `${displayName(a.callsign, a.registration)}${
    badge ? `, ${badge.chip}` : ""
  }, ${fmtAlt(a.altFt, a.onGround)}, ${fmtDist(a.distanceNm)} away`;
  return (
    <Pressable
      onPress={() => onSelect(a.id)}
      style={[styles.row, selected && styles.rowSelected]}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected }}
    >
      <View
        style={[
          styles.dot,
          { backgroundColor: badge ? badge.color : altColor(a.altFt, a.onGround) },
        ]}
      />
      <View style={styles.rowMain}>
        <Text style={styles.callsign} numberOfLines={1}>
          {displayName(a.callsign, a.registration)}
          {badge ? ` ${badge.emoji}` : ""}
        </Text>
        <Text style={styles.sub} numberOfLines={1}>
          {a.operator ? `${a.operator} · ` : ""}
          {a.type ?? "—"} · {fmtAlt(a.altFt, a.onGround)} ·{" "}
          {fmtSpeed(a.groundSpeedKt)}
        </Text>
      </View>
      <Text style={styles.dist}>{fmtDist(a.distanceNm)}</Text>
    </Pressable>
  );
});

function sortAircraft(list: Aircraft[], key: SortKey): Aircraft[] {
  const copy = [...list];
  // Finite-safe distance: a NaN/undefined distanceNm from the server would make the
  // comparator return NaN and leave the list in an unstable, effectively-unsorted order —
  // sink those to the end instead.
  const dist = (a: Aircraft) =>
    Number.isFinite(a.distanceNm) ? a.distanceNm : Infinity;
  if (key === "alt") copy.sort((a, b) => (b.altFt ?? -1) - (a.altFt ?? -1));
  else if (key === "speed")
    copy.sort((a, b) => (b.groundSpeedKt ?? -1) - (a.groundSpeedKt ?? -1));
  else copy.sort((a, b) => dist(a) - dist(b)); // default: nearest
  return copy;
}

const Separator = () => <View style={styles.sep} />;

export default function FlightList({
  aircraft,
  selectedId,
  onSelect,
  loading,
  filtersActive,
  onClearFilters,
}: Props) {
  const [sort, setSort] = useState<SortKey>("near");
  const data = useMemo(() => sortAircraft(aircraft, sort), [aircraft, sort]);

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<Aircraft>) => (
      <Row a={item} selected={item.id === selectedId} onSelect={onSelect} />
    ),
    [selectedId, onSelect]
  );

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.headerTitle}>
          Nearby aircraft{aircraft.length ? ` · ${aircraft.length}` : ""}
        </Text>
        <View style={styles.sortRow}>
          {SORTS.map((s) => (
            <Pressable
              key={s.key}
              onPress={() => setSort(s.key)}
              hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel={`Sort by ${s.label}`}
              accessibilityState={{ selected: sort === s.key }}
              style={[styles.sortChip, sort === s.key && styles.sortChipActive]}
            >
              <Text
                style={[
                  styles.sortChipText,
                  sort === s.key && styles.sortChipTextActive,
                ]}
              >
                {s.label}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>

      {aircraft.length === 0 ? (
        loading ? (
          <View
            accessibilityRole="progressbar"
            accessibilityLabel="Finding aircraft nearby"
          >
            {[0, 1, 2, 3, 4].map((i) => (
              <SkeletonRow key={i} />
            ))}
            <Text style={styles.empty}>Finding aircraft nearby…</Text>
          </View>
        ) : filtersActive ? (
          <View style={styles.emptyBox}>
            <Text style={styles.empty}>No aircraft match your filters.</Text>
            {onClearFilters && (
              <Pressable
                onPress={onClearFilters}
                style={styles.clearBtn}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Clear filters"
              >
                <Text style={styles.clearBtnText}>Clear filters</Text>
              </Pressable>
            )}
          </View>
        ) : (
          <Text style={styles.empty}>No aircraft in range right now.</Text>
        )
      ) : (
        <FlatList
          data={data}
          keyExtractor={(a) => a.id}
          keyboardShouldPersistTaps="handled"
          renderItem={renderItem}
          extraData={selectedId}
          ItemSeparatorComponent={Separator}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    // Sheet chrome (rounded top + grabber + top shadow) lives in BottomPanel; the
    // list renders flush beneath the handle on the same white surface.
    backgroundColor: color.surface.glass,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingBottom: 6,
  },
  headerTitle: { fontSize: 13, fontWeight: "700", color: color.text.tertiary },
  sortRow: { flexDirection: "row", gap: 6 },
  sortChip: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 12,
    backgroundColor: color.surface.alt,
  },
  sortChipActive: { backgroundColor: color.brand.accent },
  sortChipText: { fontSize: 11.5, color: color.text.tertiary, fontWeight: "600" },
  sortChipTextActive: { color: color.text.onAccent },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 10,
    paddingHorizontal: 14,
  },
  rowSelected: { backgroundColor: color.control.selectedRow },
  dot: { width: 10, height: 10, borderRadius: 5, marginRight: 10 },
  rowMain: { flex: 1 },
  callsign: { fontSize: 15, fontWeight: "600", color: color.text.primary },
  sub: { fontSize: 12.5, color: color.text.quaternary, marginTop: 1 },
  dist: {
    fontSize: 13,
    color: color.text.secondary,
    fontVariant: ["tabular-nums"],
    marginLeft: 8,
  },
  sep: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: color.surface.separator,
    marginLeft: 34,
  },
  emptyBox: { alignItems: "center", paddingVertical: 20, gap: 10 },
  empty: { textAlign: "center", color: color.text.muted, fontSize: 14 },
  clearBtn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 14,
    backgroundColor: color.surface.alt,
  },
  clearBtnText: { color: color.text.link, fontSize: 13, fontWeight: "600" },
});
