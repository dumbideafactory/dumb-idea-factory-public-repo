/**
 * Pure weather → driving-DELAY-risk scorer. Shared by the climatology baseline
 * reduction (weatherClimatology.ts) and the live forecast (weatherForecast.ts) so
 * both emit the SAME 0–1 "adverse-weather probability" and are directly comparable
 * for the better/worse-than-normal delta.
 *
 * 0 = clear, fast driving; 1 = severe, expect big delays. Snow/ice dominate
 * cross-country delay (esp. the I-70/I-80 mountain segments); heavy rain, high
 * wind, and low visibility (fog) add graded bands. Blended so ONE severe factor
 * reads high even when the others are calm (a blizzard isn't averaged away by light
 * wind), while a second adverse factor still pushes the score up a bit.
 * No I/O, no clock → unit-testable.
 */
export interface WeatherSample {
  precipMm?: number | null; // liquid-equivalent precipitation for the day/window
  snowCm?: number | null; // snowfall (cm)
  freezing?: boolean | null; // at/below 0°C (with precip → ice)
  windKmh?: number | null; // max sustained wind
  visKm?: number | null; // visibility (km); low = fog
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** 0–1 adverse-weather (driving-delay) risk for one place at one time. Pure. */
export function weatherAdverseProb(s: WeatherSample): number {
  const precip = Math.max(0, s.precipMm ?? 0);
  const snow = Math.max(0, s.snowCm ?? 0);
  const wind = Math.max(0, s.windKmh ?? 0);
  const vis = s.visKm == null ? Infinity : Math.max(0, s.visKm);
  const freezing = Boolean(s.freezing);

  // Snow — the dominant delay driver. A dusting already slows a route; ~6 cm is a
  // serious slow-down. Freezing + any precip = ice, nearly as bad as snow.
  const snowRisk = snow > 0 ? clamp01(0.5 + snow / 12) : 0;
  const iceRisk = freezing && precip > 0 ? 0.85 : 0;
  // Rain — graded; ~18 mm/day reads as heavy.
  const rainRisk = clamp01(precip / 18);
  // Wind — plains crosswinds; bites above ~35 km/h, strong by ~80.
  const windRisk = clamp01((wind - 35) / 45);
  // Fog/low visibility — under 5 km starts to matter, <1 km severe.
  const fogRisk = vis < 5 ? clamp01((5 - vis) / 4) : 0;

  // One severe factor should carry (max), plus a fraction of the rest so a snowy
  // AND windy day reads worse than snowy alone — capped at 1.
  const factors = [snowRisk, iceRisk, rainRisk, windRisk, fogRisk];
  const top = Math.max(...factors);
  const rest = factors.reduce((a, b) => a + b, 0) - top;
  return clamp01(top + 0.25 * rest);
}

/** Reduce a span of daily samples into the climatology aggregates for one bin. */
export function reduceDays(samples: WeatherSample[]): {
  adverseProb: number;
  pPrecip: number;
  pSnow: number;
  meanWindKmh: number;
  lowVisFrac: number;
  days: number;
} {
  const n = samples.length;
  if (!n)
    return {
      adverseProb: 0,
      pPrecip: 0,
      pSnow: 0,
      meanWindKmh: 0,
      lowVisFrac: 0,
      days: 0,
    };
  let adv = 0;
  let precipDays = 0;
  let snowDays = 0;
  let windSum = 0;
  let lowVis = 0;
  for (const s of samples) {
    adv += weatherAdverseProb(s);
    if ((s.precipMm ?? 0) > 0.2) precipDays += 1;
    if ((s.snowCm ?? 0) > 0) snowDays += 1;
    windSum += Math.max(0, s.windKmh ?? 0);
    if (s.visKm != null && s.visKm < 5) lowVis += 1;
  }
  return {
    adverseProb: adv / n,
    pPrecip: precipDays / n,
    pSnow: snowDays / n,
    meanWindKmh: windSum / n,
    lowVisFrac: lowVis / n,
    days: n,
  };
}
