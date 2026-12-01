/**
 * Visual Crossing Timeline API — the single upstream for BOTH the multi-year
 * historical climatology baseline (weatherClimatology.ts) and the ≤15-day live
 * forecast (weatherForecast.ts). One key, one endpoint, contiguous date ranges:
 *   .../timeline/{lat},{lon}/{start}/{end}?unitGroup=metric&include=days&key=…
 * Past dates return observed history; future dates (within ~15 days) return the
 * forecast. Metric units throughout (precip mm, snow cm, wind km/h, vis km, °C).
 *
 * Degrades gracefully: a missing key or any upstream failure returns [] (callers
 * treat a segment as "no baseline / no forecast" → lower confidence, never a 500).
 * Read process.env at CALL time so the host can set the key without a redeploy.
 */
import {
  TTLCache,
  RateGuard,
  SingleFlight,
  fetchWithTimeout,
  redactSecrets,
} from "../cache.js";

export interface VcDay {
  date: string; // YYYY-MM-DD
  precipMm: number | null;
  snowCm: number | null;
  windKmh: number | null;
  visKm: number | null;
  tempMinC: number | null;
}

const BASE =
  "https://weather.visualcrossing.com/VisualCrossingWebServices/rest/services/timeline";
// History pulls are one-time-per-segment and cached to JSON forever, so a day-long
// TTL is plenty to coalesce a build burst without re-hitting the metered API.
const cache = new TTLCache<VcDay[]>(86_400_000, 600); // 24h
const inflight = new SingleFlight<VcDay[]>();
// Internal hourly throttle for the HISTORY path (NOT the upstream's cost limit), sized so
// the one-time all-season climatology backfill completes in ~1–2 days instead of ~8. It
// counts CALLS, and a history call is billed one record per day returned (a half-month
// bin-year ≈ 15), so 1000/h is ≈ 15k records/h while a build runs. What keeps that inside
// the plan's 10M/mo is that the build is finite (cells × 24 bins × years ≈ 0.6M records for
// today's routes, then idle until a bin goes stale) — this cap only paces it. The live
// forecast does not draw on it: fetchVcForecast below runs under the warmer's own, smaller
// cap. On a free/low tier the upstream still 429s first (handled gracefully); env-tunable
// via WEATHER_HOURLY_CAP.
const guard = new RateGuard(Number(process.env.WEATHER_HOURLY_CAP ?? 1000));

export function vcConfigured(): boolean {
  return Boolean(process.env.VISUAL_CROSSING_KEY);
}
export function vcRemaining(): number {
  return guard.remaining;
}

/** Live one-shot diagnostic of the Visual Crossing key — skips our cache and rate
 *  guard, fetches a tiny 1-day historical window, and surfaces the raw HTTP status +
 *  day count. A 429/401/over-limit here explains why climatology coverage is stuck.
 *  Never returns secrets. */
export interface VcProbe {
  ok: boolean;
  configured: boolean;
  status: number | null;
  days: number;
  note: string;
}
export async function vcProbe(
  lat: number,
  lon: number,
  start: string,
  end: string
): Promise<VcProbe> {
  const configured = vcConfigured();
  if (!configured) return { ok: false, configured, status: null, days: 0, note: "no VISUAL_CROSSING_KEY" };
  const k = process.env.VISUAL_CROSSING_KEY!;
  const elements = "datetime,precip,snow,windspeed,visibility,tempmin";
  const url =
    `${BASE}/${lat.toFixed(4)},${lon.toFixed(4)}/${start}/${end}` +
    `?unitGroup=metric&include=days&elements=${elements}&key=${k}&contentType=json`;
  try {
    const res = await fetchWithTimeout(url, {}, 15_000);
    if (!res.ok) {
      const body = redactSecrets(await res.text()).slice(0, 160);
      return { ok: false, configured, status: res.status, days: 0, note: `HTTP ${res.status}: ${body}` };
    }
    const data: any = await res.json();
    return { ok: true, configured, status: res.status, days: (data.days ?? []).length, note: "ok" };
  } catch (e: any) {
    return {
      ok: false,
      configured,
      status: null,
      days: 0,
      note: `fetch threw: ${redactSecrets(String(e?.message ?? e)).slice(0, 120)}`,
    };
  }
}

function num(v: unknown): number | null {
  const n = typeof v === "string" ? parseFloat(v) : (v as number);
  return Number.isFinite(n) ? n : null;
}

/** YYYY-MM-DD for a UTC instant (Timeline treats dates as the location's local day). */
export function ymd(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

// The daily fields both callers reduce to an adverse-weather probability.
const DAY_ELEMENTS = "datetime,precip,snow,windspeed,visibility,tempmin";

function timelineUrl(
  lat: number,
  lon: number,
  start: string,
  end: string,
  elements: string,
  key: string
): string {
  return (
    `${BASE}/${lat.toFixed(4)},${lon.toFixed(4)}/${start}/${end}` +
    `?unitGroup=metric&include=days&elements=${elements}` +
    `&key=${key}&contentType=json`
  );
}

function toVcDay(d: any): VcDay {
  return {
    date: String(d.datetime ?? ""),
    precipMm: num(d.precip),
    snowCm: num(d.snow),
    windKmh: num(d.windspeed),
    visKm: num(d.visibility),
    tempMinC: num(d.tempmin),
  };
}

/** Fetch daily weather for [start,end] at a point. Safe: returns [] on any error
 *  or when unconfigured / over the hourly cap. Cached + single-flighted by key. */
export async function fetchVcDays(
  lat: number,
  lon: number,
  start: string,
  end: string
): Promise<VcDay[]> {
  if (!vcConfigured()) return [];
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}:${start}:${end}`;
  const hit = cache.get(key);
  if (hit) return hit;

  return inflight.run(key, async () => {
    if (!guard.tryConsume()) return cache.getStale(key, 30 * 86_400_000) ?? [];
    const k = process.env.VISUAL_CROSSING_KEY!;
    const url = timelineUrl(lat, lon, start, end, DAY_ELEMENTS, k);
    try {
      const res = await fetchWithTimeout(url, {}, 15_000);
      if (!res.ok) {
        console.error(
          `[visualcrossing] ${res.status}: ${redactSecrets(
            await res.text()
          ).slice(0, 200)}`
        );
        return [];
      }
      const data: any = await res.json();
      const out: VcDay[] = [];
      for (const d of data.days ?? []) out.push(toVcDay(d));
      cache.set(key, out);
      return out;
    } catch (e: any) {
      console.error(`[visualcrossing] fetch failed: ${e?.message ?? e}`);
      return [];
    }
  });
}

/** One day of a location's forecast window, with Visual Crossing's own label for where the
 *  numbers came from: "fcst" (model forecast), "comb" (today — observations so far plus
 *  forecast), "obs" (a day already observed) or "stats" (a climatological stand-in for a
 *  date the forecast models do not reach). */
export interface VcForecastDay extends VcDay {
  source: string | null;
}
export type VcForecastResult =
  | {
      ok: true;
      days: VcForecastDay[];
      queryCost: number | null;
      /** The location's current UTC offset in hours (e.g. -5), as Visual Crossing reports
       *  it. `days[].date` are calendar days at THAT offset — the location's local days —
       *  not UTC days. null when the response did not carry one. */
      tzOffsetHours: number | null;
    }
  | { ok: false; status: number | null; note: string };

/** Fetch a location's forecast for [start,end] — the request behind the live-forecast
 *  warmer (weatherForecast.ts). It differs from fetchVcDays on purpose:
 *   - NO response cache. fetchVcDays keeps every answer for 24h (right for history, which
 *     never changes); a forecast read back from that cache would be up to a day old while
 *     the warmer believed it fresh. The warmer keeps its own freshness clock instead.
 *   - NOT counted against the history `guard`. The warmer has its own hourly cap sized to
 *     the forecast job, so a climatology rebuild cannot starve forecasts or the reverse.
 *   - Reports WHY a fetch failed, and what Visual Crossing charged (`queryCost`), so the
 *     warmer can back off and /api/monitor/diag can show real record usage.
 *  Safe: never throws, never returns secrets. */
export async function fetchVcForecast(
  lat: number,
  lon: number,
  start: string,
  end: string
): Promise<VcForecastResult> {
  const k = process.env.VISUAL_CROSSING_KEY;
  if (!k) return { ok: false, status: null, note: "no VISUAL_CROSSING_KEY" };
  const url = timelineUrl(lat, lon, start, end, `${DAY_ELEMENTS},source`, k);
  try {
    const res = await fetchWithTimeout(url, {}, 15_000);
    if (!res.ok) {
      const body = redactSecrets(await res.text()).slice(0, 160);
      console.error(`[visualcrossing] forecast ${res.status}: ${body}`);
      return { ok: false, status: res.status, note: `HTTP ${res.status}: ${body}` };
    }
    const data: any = await res.json();
    const days: VcForecastDay[] = [];
    for (const d of data.days ?? []) {
      days.push({
        ...toVcDay(d),
        source: typeof d.source === "string" ? d.source : null,
      });
    }
    const tz = num(data.tzoffset);
    return {
      ok: true,
      days,
      queryCost: num(data.queryCost),
      tzOffsetHours: tz != null && Math.abs(tz) <= 14 ? tz : null,
    };
  } catch (e: any) {
    const why = redactSecrets(String(e?.message ?? e)).slice(0, 120);
    console.error(`[visualcrossing] forecast fetch failed: ${why}`);
    return { ok: false, status: null, note: `fetch threw: ${why}` };
  }
}
