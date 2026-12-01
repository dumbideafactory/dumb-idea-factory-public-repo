/**
 * Persisted MONTHLY Waze (OpenWeb Ninja) usage counter.
 *
 * The hourly RateGuard can't bound a monthly spend (60/hr ≈ 43k/mo), so this is the
 * monthly backstop for the paid plan (default 10k/mo). It counts EVERY Waze upstream
 * call (live app + route monitor) so the combined total can't blow the plan, and it
 * reserves a fraction of the cap for live driving — the monitor pauses Waze sampling
 * once usage crosses that reserve, but the live app always proceeds. Persisted to
 * DATA_DIR so it survives restarts/deploys within a month; resets on month rollover.
 * Shutdown flush is coordinated centrally in index.ts.
 */
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";

const DATA_DIR = process.env.DATA_DIR || join(process.cwd(), ".data");
const FILE = join(DATA_DIR, "waze-budget.json");
const FLUSH_MS = 60_000;

const MONTHLY_CAP = Number(process.env.WAZE_MONTHLY_CAP ?? 10_000);
// Fraction of the monthly cap held back for the live app; the monitor only samples
// Waze while monthly usage is below (1 - RESERVE) * cap.
const RESERVE_FRACTION = Number(process.env.WAZE_MONTHLY_RESERVE_FRACTION ?? 0.2);

interface State {
  month: string; // YYYY-MM (UTC)
  used: number;
}
let state: State = { month: monthKey(), used: 0 };
let dirty = false;

function monthKey(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
function rollIfNeeded(): void {
  const m = monthKey();
  if (state.month !== m) {
    state = { month: m, used: 0 };
    dirty = true;
  }
}

// --- load on boot ---
try {
  mkdirSync(DATA_DIR, { recursive: true });
  if (existsSync(FILE)) {
    const raw = JSON.parse(readFileSync(FILE, "utf8")) as Partial<State>;
    if (typeof raw?.month === "string" && typeof raw?.used === "number")
      state = { month: raw.month, used: raw.used };
    rollIfNeeded();
  }
  console.log(
    `[waze-budget] ${state.used}/${MONTHLY_CAP} used this month (${state.month})`
  );
} catch (e: any) {
  console.warn(`[waze-budget] could not load: ${e?.message ?? e}`);
}

/** Record N Waze upstream calls against the monthly budget (call at the call site). */
export function recordWazeCalls(n = 1): void {
  rollIfNeeded();
  state.used += n;
  dirty = true;
}

/** Calls left this month before the hard cap. */
export function wazeMonthlyRemaining(): number {
  rollIfNeeded();
  return Math.max(0, MONTHLY_CAP - state.used);
}

/** True if the MONITOR may spend a Waze call now (usage below the live-app reserve).
 *  The live app ignores this — it always wins. */
export function wazeMonitorBudgetOk(): boolean {
  rollIfNeeded();
  return state.used < MONTHLY_CAP * (1 - RESERVE_FRACTION);
}

export function wazeBudgetStatus(): {
  month: string;
  used: number;
  cap: number;
  remaining: number;
} {
  rollIfNeeded();
  return {
    month: state.month,
    used: state.used,
    cap: MONTHLY_CAP,
    remaining: wazeMonthlyRemaining(),
  };
}

// --- persistence (atomic, throttled); exit coordinated centrally in index.ts ---
function flushNow(): void {
  if (!dirty) return;
  try {
    const tmp = FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, FILE);
    dirty = false;
  } catch (e: any) {
    console.warn(`[waze-budget] flush failed: ${e?.message ?? e}`);
  }
}
const timer = setInterval(flushNow, FLUSH_MS);
timer.unref?.();
process.on("SIGTERM", flushNow);
process.on("SIGINT", flushNow);
