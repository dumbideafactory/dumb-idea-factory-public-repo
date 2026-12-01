/**
 * Pure math for comparing our learned ETA factor against an EXTERNAL traffic-aware baseline
 * (Apple /v1/etas, optionally Google Routes), and for optionally blending toward it. No I/O.
 *
 * external TTI = expectedTravelTimeSeconds / staticTravelTimeSeconds (≥ 1; 1 = free-flow) — the
 * same dimensionless shape as our model `factor`. The deviation is |factor − externalTTI|,
 * banded for a quick "is our ETA sane vs a third party" health read. The blend optionally
 * shrinks our factor toward the external one, trusting our model more the more data it has.
 */
export type DeviationBand = "ok" | "warn" | "alert";

export interface EtaDeviation {
  absDelta: number; // |modelFactor − externalTti|
  ratio: number; // modelFactor / externalTti (1 = perfect agreement)
  band: DeviationBand;
}

const WARN = Number(process.env.ROUTE_ETA_DEV_WARN ?? 0.1);
const ALERT = Number(process.env.ROUTE_ETA_DEV_ALERT ?? 0.25);
// Days-out at/above which the forward external ETA fully dominates the blend (our recent data
// is unrepresentative of a date that far away).
const HORIZON_FULL_DAYS = Number(process.env.ROUTE_ETA_HORIZON_DAYS ?? 14);

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** External Travel-Time Index from an expected/static pair. Never below 1 (free-flow). NaN /
 *  non-positive static → null (no usable baseline). Pure. */
export function externalTti(expectedSec: number, staticSec: number): number | null {
  if (!Number.isFinite(expectedSec) || !Number.isFinite(staticSec) || !(staticSec > 0))
    return null;
  const tti = expectedSec / staticSec;
  return tti >= 1 ? tti : 1;
}

/** Banded deviation of our model factor from the external TTI. Bands are |Δ| thresholds:
 *  ok < warn ≤ warn-band < alert ≤ alert-band. Pure. */
export function etaDeviation(
  modelFactor: number,
  externalTtiVal: number,
  warn: number = WARN,
  alert: number = ALERT
): EtaDeviation {
  const absDelta = Math.abs(modelFactor - externalTtiVal);
  const ratio = externalTtiVal > 0 ? modelFactor / externalTtiVal : 1;
  const band: DeviationBand =
    absDelta >= alert ? "alert" : absDelta >= warn ? "warn" : "ok";
  return { absDelta, ratio, band };
}

/** Horizon-aware blend of our model factor toward a FORWARD external ETA — for predicting a
 *  run on a fixed future date. Far out, this server's own recent data isn't representative
 *  of that date, so the external typical-traffic ETA should dominate; near the date — and when
 *  our own data is confident — our measured live conditions take over. The external weight `w`
 *  rises with `daysUntil` (→1 at/above `fullDays`) and also with low model confidence. Bounded
 *  ≥ 1. Pure. */
export function horizonBlend(
  modelFactor: number,
  modelConfidence: number,
  externalTtiVal: number,
  daysUntil: number,
  fullDays: number = HORIZON_FULL_DAYS
): { factor: number; weight: number } {
  if (!Number.isFinite(externalTtiVal) || !(externalTtiVal > 0))
    return { factor: modelFactor, weight: 0 };
  const byHorizon = clamp01((daysUntil ?? 0) / Math.max(1e-9, fullDays));
  const byConfidence =
    1 - clamp01((Number.isFinite(modelConfidence) ? modelConfidence : 0) / 100);
  const w = clamp01(Math.max(byHorizon, byConfidence));
  const factor = (1 - w) * modelFactor + w * externalTtiVal;
  return { factor: factor < 1 ? 1 : factor, weight: w };
}

/** Blend our model factor toward the external TTI. `alpha` is the MAX pull (0 → pure model =
 *  today's behavior); the effective pull also shrinks with our model `confidence` (0–100), so a
 *  well-sampled model is trusted more and pulled less. Bounded ≥ 1. Pure. */
export function blendFactor(
  modelFactor: number,
  externalTtiVal: number,
  confidence: number,
  alpha: number
): number {
  if (!(alpha > 0) || !Number.isFinite(externalTtiVal)) return modelFactor;
  const conf = Math.max(0, Math.min(100, Number.isFinite(confidence) ? confidence : 0)) / 100;
  const w = Math.max(0, Math.min(1, alpha)) * (1 - conf); // low confidence → pull harder
  const blended = (1 - w) * modelFactor + w * externalTtiVal;
  return blended < 1 ? 1 : blended;
}
