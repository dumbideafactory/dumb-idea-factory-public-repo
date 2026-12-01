/** Color an aircraft marker by altitude band (gray when on the ground). Reads
 *  ALT_BANDS so markers, list dots, and the in-app legend can never drift. */
export function altColor(altFt: number | null, onGround: boolean): string {
  if (onGround) return ON_GROUND_COLOR;
  const a = altFt ?? 0;
  for (const b of ALT_BANDS) if (a < b.max) return b.color;
  return ALT_BANDS[ALT_BANDS.length - 1].color;
}

export function fmtAlt(altFt: number | null, onGround: boolean): string {
  if (onGround) return "on ground";
  if (altFt == null) return "—";
  return `${altFt.toLocaleString()} ft`;
}

export function fmtSpeed(kt: number | null): string {
  return kt == null ? "—" : `${Math.round(kt)} kt`;
}

export function fmtDist(nm: number): string {
  return `${nm.toFixed(1)} nm`;
}

export function fmtTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function displayName(callsign: string | null, registration: string | null): string {
  return callsign || registration || "Unknown";
}

/** Meters → miles, e.g. "12.4 mi" (or feet under ~0.1 mi). */
export function formatDistance(meters: number): string {
  const miles = meters / 1609.344;
  if (miles < 0.1) return `${Math.round(meters * 3.280839895)} ft`;
  return `${miles.toFixed(miles < 10 ? 1 : 0)} mi`;
}

/** Vehicle ground speed in mph, e.g. "63 mph" (em dash when unknown). Distinct from
 *  fmtSpeed, which formats aircraft KNOTS. */
export function fmtMph(mph: number | null): string {
  return mph == null || !isFinite(mph) ? "—" : `${Math.round(mph)} mph`;
}

/** Epoch-ms arrival time → local clock, e.g. "3:42 PM" (em dash when unknown). */
export function fmtArrivalTime(epochMs: number | null): string {
  if (epochMs == null || !isFinite(epochMs)) return "—";
  return new Date(epochMs).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}

/** Seconds → compact duration, e.g. "1 h 12 m" or "8 min". */
export function formatDuration(seconds: number): string {
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} h ${m} m` : `${h} h`;
}

/** Seconds → multi-day trip duration, e.g. "1d 16h 12m" / "16h 12m" / "42m". Used by
 *  the Cannonball planner, whose cross-country totals routinely exceed a day (where
 *  formatDuration's "40 h 12 m" loses the day intuition). Em dash when unknown. */
export function fmtTripDuration(seconds: number | null): string {
  if (seconds == null || !isFinite(seconds) || seconds < 0) return "—";
  const totalMin = Math.round(seconds / 60);
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return m ? `${d}d ${h}h ${m}m` : h ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

/** Epoch-ms → weekday + clock, e.g. "Tue 4:12 PM". Like fmtArrivalTime but carries the
 *  weekday, since a multi-day ETA lands on a different day than departure. */
export function fmtEtaDateTime(epochMs: number | null): string {
  if (epochMs == null || !isFinite(epochMs)) return "—";
  return new Date(epochMs).toLocaleString([], {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** A chosen NYC departure Date → "Thu 3:30 PM" (weekday + clock). Shared by the Routes
 *  panel and the Cannonball planner so the "Leaving NYC" label reads identically on both.
 *  Callers handle the null → "Now (live)" case themselves (it's UI copy, not formatting). */
export function fmtDepart(d: Date): string {
  return d.toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

import { ALT_BANDS, CATEGORIES, ON_GROUND_COLOR, SEVERITY_COLOR } from "./config";

/** Color a 0–100 route risk index (lower = better/faster). Green → yellow → orange →
 *  red so the rating number makes its trend obvious at a glance. Mirrors the
 *  altColor band pattern + reuses SEVERITY_COLOR so route + incident colors agree. */
export function scoreToColor(scoreIndex: number): string {
  if (scoreIndex < 25) return SEVERITY_COLOR.low; // green
  if (scoreIndex < 50) return SEVERITY_COLOR.minor; // yellow
  if (scoreIndex < 75) return SEVERITY_COLOR.major; // orange
  return SEVERITY_COLOR.critical; // red
}

/**
 * Badge for the highest-priority category an aircraft belongs to
 * (priority = CATEGORIES order: military > police > government > interesting).
 * Returns null for ordinary aircraft.
 */
export function classBadge(
  classes: string[]
): { emoji: string; color: string; chip: string } | null {
  for (const c of CATEGORIES) {
    if (classes.includes(c.key)) {
      return { emoji: c.emoji, color: c.color, chip: c.chip };
    }
  }
  return null;
}
