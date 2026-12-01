import React from "react";
import { View, Text, ActivityIndicator, StyleSheet } from "react-native";
import { color, space, radius, type as typeScale, weight, shadow } from "../theme";

export type LoadingLayer = { key: string; label: string };

/**
 * Small stacked "what's loading" card shown in the top toast column. Dumb — the
 * parent decides which layers are relevant + actually loading (and debounces the
 * flicker). One compact spinner + label row per layer; renders nothing when empty.
 */
export default function LayerLoadingHud({ layers }: { layers: LoadingLayer[] }) {
  if (layers.length === 0) return null;
  const summary = layers.map((l) => l.label.replace(/…$/, "")).join(", ");
  return (
    <View
      style={styles.card}
      pointerEvents="none"
      accessibilityLiveRegion="polite"
      accessibilityLabel={`Loading: ${summary}`}
    >
      {layers.map((l) => (
        <View key={l.key} style={styles.row}>
          <ActivityIndicator size="small" color={color.text.onDark} />
          <Text style={styles.label} numberOfLines={1}>
            {l.label}
          </Text>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    alignSelf: "flex-start",
    marginTop: space.sm,
    backgroundColor: color.surface.dark,
    borderRadius: radius.lg,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    gap: space.xs,
    ...shadow.card,
  },
  row: { flexDirection: "row", alignItems: "center", gap: space.sm },
  label: {
    ...typeScale.caption,
    color: color.text.onDark,
    fontWeight: weight.semibold,
  },
});
