import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

/**
 * Tracks the iOS "Reduce Motion" accessibility setting (Settings → Accessibility →
 * Motion). Returns true when the user has asked to minimize animation; callers
 * should swap springs/timing/`animateToRegion` for instant state changes so the
 * UI honors the device-level preference. Updates live if the setting is toggled.
 */
export function useReduceMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let mounted = true;
    AccessibilityInfo.isReduceMotionEnabled().then((v) => {
      if (mounted) setReduced(v);
    });
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduced);
    return () => {
      mounted = false;
      sub.remove();
    };
  }, []);
  return reduced;
}

export default useReduceMotion;
