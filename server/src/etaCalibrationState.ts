/**
 * Stateful holder + persistence for the live ETA-calibration params — the I/O sibling of the
 * pure etaCalibration.ts. Loads the last fit on boot, recomputes from REAL observed runs on
 * the monitor's daily hook, and exposes the current slopes to scoreAllSavedRoutes (which feeds
 * them into etaDelayFactor) and to /api/monitor/diag. Until enough observed runs exist the
 * params equal the env defaults, so the ETA behavior is byte-identical to today.
 */
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { ETA_TRAFFIC_INFLATION, ETA_WEATHER_INFLATION } from "./routeRisk.js";
import {
  fitEtaInflations,
  type EtaCalParams,
  type EtaCalRow,
} from "./etaCalibration.js";

const DATA_DIR = process.env.DATA_DIR || join(process.cwd(), ".data");
const FILE = join(DATA_DIR, "eta-calibration.json");
const RIDGE = Number(process.env.ROUTE_ETA_CAL_RIDGE ?? 1.0);
const MIN_SAMPLES = Number(process.env.ROUTE_ETA_CAL_MIN_SAMPLES ?? 30);

const defaults = (): EtaCalParams => ({
  trafficInflation: ETA_TRAFFIC_INFLATION,
  weatherInflation: ETA_WEATHER_INFLATION,
  bias: 0,
  n: 0,
  usingDefaults: true,
});

let live: EtaCalParams = defaults();
let updatedAt = 0;

try {
  mkdirSync(DATA_DIR, { recursive: true });
  if (existsSync(FILE)) {
    const raw = JSON.parse(readFileSync(FILE, "utf8")) as {
      params?: EtaCalParams;
      updatedAt?: number;
    };
    if (
      raw.params &&
      Number.isFinite(raw.params.trafficInflation) &&
      Number.isFinite(raw.params.weatherInflation)
    ) {
      live = { ...defaults(), ...raw.params };
      updatedAt = raw.updatedAt ?? 0;
      console.log(
        `[eta-cal] loaded params (n=${live.n}, usingDefaults=${live.usingDefaults})`
      );
    }
  }
} catch (e: any) {
  console.warn(`[eta-cal] could not load: ${e?.message ?? e}`);
}

/** Current slopes for etaDelayFactor (always finite; env defaults until enough real runs). */
export function getLiveEtaInflations(): {
  trafficInflation: number;
  weatherInflation: number;
} {
  return {
    trafficInflation: live.trafficInflation,
    weatherInflation: live.weatherInflation,
  };
}

/** Full status for /api/monitor/diag. */
export function etaCalibrationStatus(): EtaCalParams & { updatedAt: number } {
  return { ...live, updatedAt };
}

/** Recompute from observed rows (daily monitor hook). Always fits against the env DEFAULTS as
 *  the ridge prior, so the live value can also relax back toward defaults if evidence weakens.
 *  Persists only when something changed. Returns the new params. */
export function recalibrateEta(rows: EtaCalRow[], now: number): EtaCalParams {
  const next = fitEtaInflations(
    rows,
    {
      trafficInflation: ETA_TRAFFIC_INFLATION,
      weatherInflation: ETA_WEATHER_INFLATION,
    },
    RIDGE,
    MIN_SAMPLES
  );
  const changed =
    next.trafficInflation !== live.trafficInflation ||
    next.weatherInflation !== live.weatherInflation ||
    next.bias !== live.bias ||
    next.n !== live.n ||
    next.usingDefaults !== live.usingDefaults;
  live = next;
  if (changed) {
    updatedAt = now;
    try {
      const tmp = FILE + ".tmp";
      writeFileSync(tmp, JSON.stringify({ params: live, updatedAt }));
      renameSync(tmp, FILE);
    } catch (e: any) {
      console.warn(`[eta-cal] persist failed: ${e?.message ?? e}`);
    }
  }
  return live;
}
