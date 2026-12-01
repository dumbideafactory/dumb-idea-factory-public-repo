/**
 * Pure ridge-regression calibration of the ETA inflation slopes from REAL observed runs.
 *
 * The live ETA model is  factor = 1 + bT·trafficContribution + bW·weatherContribution
 * (routeRisk.etaDelayFactor), where bT/bW default to UNCALIBRATED constants. Given a set of
 * ground-truth rows {tti, tC, wC} — observed Travel-Time Index paired with the model's own
 * traffic/weather contributions at the time of that run — we fit (bT, bW, bias) by least
 * squares with a RIDGE penalty that pulls the solution toward the current defaults. So with
 * few samples the fit stays at the defaults and only moves as evidence accumulates (the same
 * shrink-to-prior spirit as the segment smoothedRate), and the result is always well-posed
 * (λ > 0 ⇒ the normal matrix is invertible) even when the design is degenerate.
 *
 * The `bias` term absorbs systematic offset DURING the fit so it doesn't bleed into the
 * slopes, but it is reported only — NOT applied to the live factor, which must stay exactly 1
 * at zero contribution (cold start). No I/O, no clock → fully unit-testable.
 */

export interface EtaCalRow {
  tti: number; // observed Travel-Time Index (observedSec / freeFlowSec, ≥ ~0.5)
  tC: number; // model trafficContribution [0,1] for that run
  wC: number; // model weatherContribution [0,1] for that run
}
export interface EtaCalPrior {
  trafficInflation: number;
  weatherInflation: number;
}
export interface EtaCalParams {
  trafficInflation: number; // fitted bT (applied to the live factor)
  weatherInflation: number; // fitted bW (applied to the live factor)
  bias: number; // fitted intercept — reported only, NOT applied (factor stays 1 at zero)
  n: number; // clean rows used
  usingDefaults: boolean; // true when n < minSamples (params == prior, untouched behavior)
}

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

// Clamp bands for the fitted coefficients — keep a noisy fit physically sane.
const BT_MIN = 0.2;
const BT_MAX = 2.0;
const BW_MIN = 0;
const BW_MAX = 1.0;
const BIAS_MIN = -0.1;
const BIAS_MAX = 0.3;

/** Solve a 3×3 system A·x = b by Gaussian elimination with partial pivoting. Returns null if
 *  singular (won't happen with ridge λ > 0). Pure; mutates only local copies. */
function solve3(A: number[][], b: number[]): number[] | null {
  const M = A.map((row, i) => [row[0], row[1], row[2], b[i]]);
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++)
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-12) return null;
    const tmp = M[col];
    M[col] = M[piv];
    M[piv] = tmp;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      for (let c = col; c < 4; c++) M[r][c] -= f * M[col][c];
    }
  }
  return [M[0][3] / M[0][0], M[1][3] / M[1][1], M[2][3] / M[2][2]];
}

/** Fit the ETA inflation slopes from observed rows, ridge-shrunk toward `prior`. With fewer
 *  than `minSamples` clean rows, returns the prior verbatim (usingDefaults:true) so behavior
 *  is byte-identical to the uncalibrated model until enough real runs exist. Pure. */
export function fitEtaInflations(
  rows: EtaCalRow[],
  prior: EtaCalPrior,
  ridge = 1.0,
  minSamples = 30
): EtaCalParams {
  const clean = rows.filter(
    (r) =>
      Number.isFinite(r.tti) &&
      Number.isFinite(r.tC) &&
      Number.isFinite(r.wC) &&
      r.tti > 0
  );
  if (clean.length < minSamples) {
    return {
      trafficInflation: prior.trafficInflation,
      weatherInflation: prior.weatherInflation,
      bias: 0,
      n: clean.length,
      usingDefaults: true,
    };
  }
  // Features x = [tC, wC, 1], target y = tti - 1. Ridge toward β0 = [bT0, bW0, 0]:
  //   (XᵀX + λI) β = Xᵀy + λ β0.
  const beta0 = [prior.trafficInflation, prior.weatherInflation, 0];
  const A = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const bvec = [0, 0, 0];
  for (const r of clean) {
    const x = [r.tC, r.wC, 1];
    const y = r.tti - 1;
    for (let a = 0; a < 3; a++) {
      for (let bb = 0; bb < 3; bb++) A[a][bb] += x[a] * x[bb];
      bvec[a] += x[a] * y;
    }
  }
  const lam = ridge > 0 ? ridge : 1e-6;
  for (let d = 0; d < 3; d++) {
    A[d][d] += lam;
    bvec[d] += lam * beta0[d];
  }
  const sol = solve3(A, bvec);
  if (!sol) {
    return {
      trafficInflation: prior.trafficInflation,
      weatherInflation: prior.weatherInflation,
      bias: 0,
      n: clean.length,
      usingDefaults: true,
    };
  }
  return {
    trafficInflation: clamp(sol[0], BT_MIN, BT_MAX),
    weatherInflation: clamp(sol[1], BW_MIN, BW_MAX),
    bias: clamp(sol[2], BIAS_MIN, BIAS_MAX),
    n: clean.length,
    usingDefaults: false,
  };
}
