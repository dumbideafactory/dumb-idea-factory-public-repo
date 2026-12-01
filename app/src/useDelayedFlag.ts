import { useEffect, useRef, useState } from "react";

/**
 * Debounced + minimum-duration boolean for loading cues.
 *
 * - Turns TRUE only after `active` has stayed true for `delayMs` — so fast/cached
 *   loads (and quick background polls) resolve before the cue would ever appear.
 * - Once TRUE, stays TRUE for at least `minMs` after `active` drops — so a fetch
 *   that finishes moments after the cue appears doesn't strobe.
 *
 * Call this once per known flag (never inside a loop over dynamic data) to respect
 * the rules of hooks.
 */
export function useDelayedFlag(
  active: boolean,
  { delayMs = 300, minMs = 600 }: { delayMs?: number; minMs?: number } = {}
): boolean {
  const [shown, setShown] = useState(false);
  const shownAtRef = useRef(0);

  useEffect(() => {
    let appearTimer: ReturnType<typeof setTimeout> | undefined;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;

    if (active) {
      if (!shown) {
        appearTimer = setTimeout(() => {
          shownAtRef.current = Date.now();
          setShown(true);
        }, delayMs);
      }
    } else if (shown) {
      const elapsed = Date.now() - shownAtRef.current;
      const remaining = Math.max(0, minMs - elapsed);
      hideTimer = setTimeout(() => setShown(false), remaining);
    }

    return () => {
      if (appearTimer) clearTimeout(appearTimer);
      if (hideTimer) clearTimeout(hideTimer);
    };
  }, [active, shown, delayMs, minMs]);

  return shown;
}

export default useDelayedFlag;
