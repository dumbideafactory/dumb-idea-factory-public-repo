import React, { useEffect, useRef } from "react";
import { Animated, View, Text, StyleSheet, Pressable } from "react-native";
import { color } from "../theme";
import { useReduceMotion } from "../useReduceMotion";

export interface AlertItem {
  id: string; // aircraft id, so tapping can open its detail
  title: string;
  body: string;
  color: string;
}

interface Props {
  alert: AlertItem | null;
  onDismiss: () => void;
  onPress: (id: string) => void;
}

/** Transient in-app banner shown when a watched aircraft enters the radius. */
export default function AlertBanner({ alert, onDismiss, onPress }: Props) {
  const reduceMotion = useReduceMotion();
  const translateY = useRef(new Animated.Value(-16)).current;
  const opacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!alert) return;
    // Slide + fade in (RN-core Animated, native driver) — same pattern as TopPanel —
    // so the app's headline event reads as an arrival rather than a flicker. With
    // Reduce Motion on, appear in place (the 6 s auto-dismiss timer still runs).
    if (reduceMotion) {
      translateY.setValue(0);
      opacity.setValue(1);
    } else {
      translateY.setValue(-16);
      opacity.setValue(0);
      Animated.parallel([
        Animated.spring(translateY, {
          toValue: 0,
          useNativeDriver: true,
          bounciness: 6,
          speed: 14,
        }),
        Animated.timing(opacity, {
          toValue: 1,
          duration: 180,
          useNativeDriver: true,
        }),
      ]).start();
    }
    const t = setTimeout(onDismiss, 6000);
    return () => clearTimeout(t);
    // re-run the animation + auto-dismiss only when a different alert appears
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [alert?.id]);

  if (!alert) return null;
  return (
    <Animated.View style={{ transform: [{ translateY }], opacity }}>
      <Pressable
        style={[styles.banner, { borderLeftColor: alert.color }]}
        accessibilityRole="button"
        accessibilityLabel={`${alert.title}. ${alert.body}`}
        accessibilityHint="Tap to view this aircraft"
        onPress={() => {
          onPress(alert.id);
          onDismiss();
        }}
      >
        <View style={styles.textCol}>
          <Text style={styles.title} numberOfLines={1}>
            {alert.title}
          </Text>
          <Text style={styles.body} numberOfLines={1}>
            {alert.body}
          </Text>
        </View>
        <Pressable
          onPress={onDismiss}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel="Dismiss alert"
        >
          <Text style={styles.close}>✕</Text>
        </Pressable>
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  banner: {
    marginTop: 8,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: color.surface.dark,
    borderLeftWidth: 5,
    borderRadius: 10,
    paddingVertical: 9,
    paddingHorizontal: 12,
    shadowColor: "#000",
    shadowOpacity: 0.25,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 5,
  },
  textCol: { flex: 1 },
  title: { color: color.text.onDark, fontSize: 14, fontWeight: "700" },
  body: { color: color.text.onDarkMuted, fontSize: 12.5, marginTop: 1 },
  close: { color: color.text.onDarkFaint, fontSize: 16, paddingLeft: 10 },
});
