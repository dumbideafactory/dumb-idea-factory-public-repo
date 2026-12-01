import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Animated,
  PanResponder,
  Pressable,
  Text,
  View,
  StyleSheet,
  Dimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { color } from "../theme";
import { useReduceMotion } from "../useReduceMotion";

/**
 * The one bottom sheet — replaces the old BottomPanel + FlightDetailSheet stack.
 * It draggably snaps between three detents (hidden / peek / expanded) and shows
 * EITHER the aircraft list OR, when one is selected, the detail view IN PLACE (no
 * separate modal). Built on RN-core Animated + PanResponder (no sheet/gesture libs).
 *
 * The PanResponder is attached only to the grab handle, so it never competes with
 * the FlatList scroll / detail ScrollView inside `list` / `detail`. The sheet body
 * is translated (never unmounted), so list scroll + sort state survive hide/show.
 */
export type Detent = "hidden" | "peek" | "expanded";

const SCREEN_H = Dimensions.get("window").height;
const EXPANDED_H = Math.round(SCREEN_H * 0.62);
const PEEK_H = 176; // handle + header + ~2 rows
// translateY offset (px down from fully-expanded) for each detent.
const OFFSET: Record<Detent, number> = {
  expanded: 0,
  peek: EXPANDED_H - PEEK_H,
  hidden: EXPANDED_H + 32,
};
const DETENTS: Detent[] = ["expanded", "peek", "hidden"];

interface Props {
  /** True when an aircraft is selected → show `detail` and auto-expand. */
  showDetail: boolean;
  count: number;
  list: React.ReactNode;
  detail: React.ReactNode;
}

export default function BottomSheet({ showDetail, count, list, detail }: Props) {
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotion();
  const [detent, setDetent] = useState<Detent>("peek");
  const ty = useRef(new Animated.Value(OFFSET.peek)).current;
  const baseRef = useRef(OFFSET.peek);

  const animateTo = useCallback(
    (d: Detent) => {
      setDetent(d);
      baseRef.current = OFFSET[d];
      // Reduce Motion: jump to the detent instead of springing.
      if (reduceMotion) {
        ty.setValue(OFFSET[d]);
        return;
      }
      Animated.spring(ty, {
        toValue: OFFSET[d],
        useNativeDriver: true,
        bounciness: 2,
        speed: 14,
      }).start();
    },
    [ty, reduceMotion]
  );

  // Selecting an aircraft brings the sheet up to the detail; closing the detail
  // while still expanded eases back to peek so the map reappears.
  const prevDetail = useRef(showDetail);
  useEffect(() => {
    if (showDetail && !prevDetail.current) animateTo("expanded");
    else if (!showDetail && prevDetail.current && detent === "expanded")
      animateTo("peek");
    prevDetail.current = showDetail;
  }, [showDetail, detent, animateTo]);

  const pan = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_e, g) =>
        Math.abs(g.dy) > 6 && Math.abs(g.dy) > Math.abs(g.dx),
      onPanResponderMove: (_e, g) => {
        const next = Math.min(OFFSET.hidden, Math.max(0, baseRef.current + g.dy));
        ty.setValue(next);
      },
      onPanResponderRelease: (_e, g) => {
        const landed = baseRef.current + g.dy;
        let d: Detent;
        if (g.vy < -0.8) d = "expanded"; // a clear flick up always expands
        else if (g.vy > 0.8)
          d = baseRef.current >= OFFSET.peek - 1 ? "hidden" : "peek"; // flick down
        else
          d = DETENTS.reduce((best, c) =>
            Math.abs(OFFSET[c] - landed) < Math.abs(OFFSET[best] - landed)
              ? c
              : best
          );
        animateTo(d);
      },
    })
  ).current;

  return (
    <>
      <Animated.View
        style={[styles.sheet, { height: EXPANDED_H, transform: [{ translateY: ty }] }]}
      >
        {/* Grab handle: drag to snap, tap to toggle peek↔expanded. */}
        <Pressable
          onPress={() =>
            animateTo(detent === "expanded" ? "peek" : "expanded")
          }
          style={styles.handle}
          accessibilityRole="button"
          accessibilityLabel={
            detent === "expanded" ? "Collapse list" : "Expand list"
          }
          {...pan.panHandlers}
        >
          <View style={styles.grabber} />
        </Pressable>
        <View style={[styles.body, { paddingBottom: insets.bottom }]}>
          {showDetail ? detail : list}
        </View>
      </Animated.View>

      {detent === "hidden" && (
        <Pressable
          style={[styles.pill, { bottom: 26 + insets.bottom }]}
          onPress={() => animateTo("peek")}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Show aircraft list"
        >
          <Text style={styles.pillText}>
            ▴ Aircraft{count ? ` · ${count}` : ""}
          </Text>
        </Pressable>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  sheet: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: color.surface.glassStrong,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    shadowColor: "#000",
    shadowOpacity: 0.14,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: -2 },
    elevation: 8,
  },
  handle: {
    alignItems: "center",
    paddingTop: 9,
    paddingBottom: 7,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
  },
  grabber: { width: 38, height: 5, borderRadius: 3, backgroundColor: color.control.grabber },
  body: { flex: 1 },
  pill: {
    position: "absolute",
    alignSelf: "center",
    bottom: 26,
    paddingHorizontal: 16,
    paddingVertical: 7,
    borderRadius: 16,
    backgroundColor: color.brand.accentPill,
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  pillText: { color: color.text.onAccent, fontWeight: "700", fontSize: 13 },
});
