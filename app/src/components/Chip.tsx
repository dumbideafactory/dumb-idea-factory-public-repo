import React from "react";
import { Pressable, Text, StyleSheet } from "react-native";
import { color } from "../theme";

/**
 * Small pill toggle used across the menu drawer + search sheet (filter categories,
 * location presets, watch set, incident kinds). Lifted out of the retired
 * SearchPanel so every surface shares one chip style.
 */
export default function Chip({
  label,
  active,
  onPress,
  activeColor,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
  activeColor?: string;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={[
        styles.chip,
        active && (activeColor ? { backgroundColor: activeColor } : styles.chipActive),
      ]}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
    >
      <Text style={[styles.chipText, active && styles.chipTextActive]}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 16,
    backgroundColor: color.surface.alt,
  },
  chipActive: { backgroundColor: color.brand.accent },
  chipText: { fontSize: 13, color: color.text.secondary },
  chipTextActive: { color: color.text.onAccent, fontWeight: "600" },
});
