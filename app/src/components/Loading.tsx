import React, { useEffect, useRef } from "react";
import {
  View,
  Text,
  ActivityIndicator,
  StyleSheet,
  Animated,
  StyleProp,
  ViewStyle,
  DimensionValue,
} from "react-native";
import { color } from "../theme";
import { useReduceMotion } from "../useReduceMotion";

/**
 * Standard busy indicator: a spinner + optional caption, announced to VoiceOver
 * as a progress/busy state. Centralizes the ad-hoc ActivityIndicator usages so
 * every loading affordance looks and reads the same.
 */
export function Loading({
  label,
  size = "small",
  style,
}: {
  label?: string;
  size?: "small" | "large";
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <View
      style={[styles.box, style]}
      accessibilityRole="progressbar"
      accessibilityLabel={label ?? "Loading"}
    >
      <ActivityIndicator size={size} color={color.brand.accent} />
      {label ? <Text style={styles.label}>{label}</Text> : null}
    </View>
  );
}

/**
 * A placeholder block that softly pulses while real content loads — a clearer
 * "content is coming" cue than a bare spinner. The pulse is gated on Reduce
 * Motion (it holds a static dim opacity when the user has minimized animation).
 */
export function Skeleton({
  width,
  height,
  radius = 6,
  style,
}: {
  width: DimensionValue;
  height: number;
  radius?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const reduceMotion = useReduceMotion();
  const pulse = useRef(new Animated.Value(0.5)).current;
  useEffect(() => {
    if (reduceMotion) {
      pulse.setValue(0.7);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 700, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0.5, duration: 700, useNativeDriver: true }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [reduceMotion, pulse]);
  return (
    <Animated.View
      style={[
        {
          width,
          height,
          borderRadius: radius,
          backgroundColor: color.surface.alt,
          opacity: pulse,
        },
        style,
      ]}
    />
  );
}

/** One placeholder list row (dot + two text lines) for the aircraft list. */
export function SkeletonRow() {
  return (
    <View style={styles.skelRow} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Skeleton width={10} height={10} radius={5} style={{ marginRight: 10 }} />
      <View style={{ flex: 1 }}>
        <Skeleton width="55%" height={13} />
        <Skeleton width="80%" height={11} style={{ marginTop: 6 }} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { alignItems: "center", justifyContent: "center", gap: 10, paddingVertical: 8 },
  label: { color: color.text.muted, fontSize: 14, textAlign: "center" },
  skelRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 12,
    paddingHorizontal: 14,
  },
});
