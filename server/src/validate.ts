/**
 * Small, dependency-free input validators shared by the route handlers in
 * index.ts. Kept in their own module so they're unit-testable (validate.test.ts)
 * and so the bounds live in one place instead of being copy-pasted per route.
 */
import crypto from "node:crypto";

/** Finite number within [min, max] inclusive. */
export function inRange(n: number, min: number, max: number): boolean {
  return Number.isFinite(n) && n >= min && n <= max;
}

/** Valid WGS-84 latitude / longitude (also rejects NaN / Infinity). */
export function validLat(n: number): boolean {
  return inRange(n, -90, 90);
}
export function validLon(n: number): boolean {
  return inRange(n, -180, 180);
}

/**
 * Parse a `radius` query param → a clamped integer in [min, max], falling back
 * to `def` when the value is missing or non-finite. Without this, a non-numeric
 * `?radius=abc` becomes NaN and survives `Math.min(Math.max(Math.round(NaN)…))`
 * unchanged (all NaN-preserving), producing a `…/dist/NaN/` upstream URL.
 */
export function parseRadiusNm(raw: unknown, def = 25, min = 1, max = 250): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(Math.round(n), min), max);
}

/**
 * Validate a flight ident / callsign: trimmed, non-empty, length-bounded, and a
 * conservative charset (alphanumerics + hyphen covers ICAO callsigns like
 * "UAL123" and tail numbers like "N123AB" / "G-ABCD"). Returns the cleaned ident
 * or null. The length cap also stops an over-long value from building a giant
 * upstream URL.
 */
const IDENT_RE = /^[A-Za-z0-9-]{1,16}$/;
export function cleanIdent(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  return IDENT_RE.test(s) ? s : null;
}

/**
 * A whole number from a setting: the text, trimmed, must be 1 to 9 digits and lie in
 * [min, max]; anything else ("", "1.5", "-1", "1e3", "abc", a value that is not text) is
 * null. Number() alone would take some of those, and the NaN it makes of the rest reads as
 * "no limit" to a counter that compares against it.
 */
export function parseWhole(raw: unknown, min: number, max: number): number | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!/^\d{1,9}$/.test(text)) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
}

/** Apple Maps transport modes the directions endpoint supports. */
export type TransportMode = "Automobile" | "Walking" | "Cycling";
const MODES = new Set<string>(["Automobile", "Walking", "Cycling"]);
/** Whitelist the transport mode, defaulting to Automobile for anything else. */
export function parseMode(raw: unknown): TransportMode {
  const s = String(raw ?? "Automobile");
  return MODES.has(s) ? (s as TransportMode) : "Automobile";
}

/**
 * Constant-time string comparison. Hashing both sides to a fixed-length digest
 * first means `timingSafeEqual` never sees unequal-length buffers (which would
 * throw) and the comparison leaks neither the secret's length nor how many
 * leading characters matched. Used for the X-API-Key gate.
 */
export function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
