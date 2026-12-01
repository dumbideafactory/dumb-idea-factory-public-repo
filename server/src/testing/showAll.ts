/**
 * The four page settings (livePublic.ts) at the values the page had before they existed: the
 * planned departure with its countdown, every stop with its place and length from the start, and
 * the current speed. Not used by the server.
 *
 * A tracker that sets none of them is quiet. The tests written before that start their trackers
 * with these, so that they go on asserting what they asserted.
 */
export const SHOW_ALL = {
  TRACK_SHOW_DEPARTURE: "true",
  TRACK_SHOW_STOPS: "always",
  TRACK_STOP_DETAIL: "exact",
  TRACK_SHOW_SPEED: "true",
} as const;
