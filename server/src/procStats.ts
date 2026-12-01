/**
 * Process-wide counters. index.ts counts an unhandled rejection here (and goes on serving);
 * the operator's status shows them (liveHttp.ts, statusBody), so a defect that used to end
 * the process is still seen.
 */
export const procStats: { rejections: number; lastRejection: string | null; lastRejectionAt: number | null } = {
  rejections: 0,
  lastRejection: null,
  lastRejectionAt: null,
};
