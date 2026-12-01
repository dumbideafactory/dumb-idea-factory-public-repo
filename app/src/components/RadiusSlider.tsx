import React, { useRef, useState } from "react";
import {
  View,
  StyleSheet,
  PanResponder,
  LayoutChangeEvent,
  ViewStyle,
  StyleProp,
} from "react-native";
import { color } from "../theme";

interface Props {
  min: number;
  max: number;
  value: number;
  step?: number;
  onChange: (v: number) => void;
  minimumTrackTintColor?: string;
  maximumTrackTintColor?: string;
  thumbColor?: string;
  style?: StyleProp<ViewStyle>;
}

const THUMB = 22;

/**
 * Pure-JS slider — deliberately has NO native dependency. We dropped
 * @react-native-community/slider because its 5.x iOS code is Fabric-only
 * (no legacy view manager) and unconditionally imports a codegen header that
 * doesn't exist when the New Architecture is disabled, which broke the EAS
 * build. The app must keep newArchEnabled:false for react-native-maps, so a
 * gesture-driven View slider is the robust replacement.
 */
export default function RadiusSlider({
  min,
  max,
  value,
  step = 1,
  onChange,
  minimumTrackTintColor = color.brand.accent,
  maximumTrackTintColor = color.control.trackMax,
  thumbColor = color.control.thumb,
  style,
}: Props) {
  const [trackW, setTrackW] = useState(0);
  const widthRef = useRef(0);
  // Raw (un-snapped) value where the gesture began, so drag deltas don't drift.
  const grantRawRef = useRef(value);

  const range = max - min || 1;
  const clamp = (v: number) => Math.min(max, Math.max(min, v));
  const snap = (v: number) => clamp(Math.round((v - min) / step) * step + min);

  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: (evt) => {
        const w = widthRef.current || 1;
        const raw = clamp(min + (evt.nativeEvent.locationX / w) * range);
        grantRawRef.current = raw;
        onChange(snap(raw));
      },
      onPanResponderMove: (_evt, gesture) => {
        const w = widthRef.current || 1;
        const raw = grantRawRef.current + (gesture.dx / w) * range;
        onChange(snap(raw));
      },
    })
  ).current;

  function onLayout(e: LayoutChangeEvent) {
    const w = e.nativeEvent.layout.width;
    widthRef.current = w;
    setTrackW(w);
  }

  const pct = (clamp(value) - min) / range;
  const thumbLeft = Math.max(0, Math.min(trackW - THUMB, pct * trackW - THUMB / 2));

  // VoiceOver: expose as an adjustable with a coarse step, since the pan gesture
  // the sighted UI uses is intercepted by the screen reader.
  const a11yStep = Math.max(step, 5);

  return (
    <View
      style={[styles.wrap, style]}
      onLayout={onLayout}
      {...responder.panHandlers}
      hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Search radius"
      accessibilityValue={{
        min,
        max,
        now: Math.round(value),
        text: `${Math.round(value)} nautical miles`,
      }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e) =>
        onChange(
          snap(
            value +
              (e.nativeEvent.actionName === "increment" ? a11yStep : -a11yStep)
          )
        )
      }
    >
      <View style={[styles.track, { backgroundColor: maximumTrackTintColor }]}>
        <View
          style={[
            styles.fill,
            { backgroundColor: minimumTrackTintColor, width: `${pct * 100}%` },
          ]}
        />
      </View>
      <View
        pointerEvents="none"
        style={[styles.thumb, { left: thumbLeft, backgroundColor: thumbColor }]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, height: 36, justifyContent: "center" },
  track: { height: 4, borderRadius: 2, overflow: "hidden" },
  fill: { height: 4, borderRadius: 2 },
  thumb: {
    position: "absolute",
    top: 7,
    width: THUMB,
    height: THUMB,
    borderRadius: THUMB / 2,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.control.thumbBorder,
    shadowColor: "#000",
    shadowOpacity: 0.25,
    shadowRadius: 2,
    shadowOffset: { width: 0, height: 1 },
    elevation: 3,
  },
});
