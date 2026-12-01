/**
 * Aircraft classification — tag live aircraft as military / police / government /
 * interesting.
 *
 *  - military / interesting come "free" from the ADSBExchange `dbFlags` bitmask
 *    on every radius response (dbFlags & 1 = military, dbFlags & 2 = interesting).
 *  - police / government / (supplemental military) come from the community
 *    plane-alert-db dataset (https://github.com/sdr-enthusiasts/plane-alert-db,
 *    ODbL 1.0) bundled under server/data/, matched by ICAO 24-bit hex.
 *
 * US scope: the app only ever queries radii centered on the user's US location,
 * so the live feed is inherently US-local — we load the full dataset and let the
 * radius query do the geographic scoping (this also correctly tags a police or
 * government aircraft that drifts near a US border). Attribution (ODbL) lives in
 * the project README.
 */
import { readFileSync } from "node:fs";

export type AircraftClass = "military" | "police" | "government" | "interesting";

interface DbEntry {
  classes: AircraftClass[];
  operator: string | null;
}

const db = new Map<string, DbEntry>();
let loaded = false;

// Which bundled file confers which class. The $Operator column (index 2) is kept
// for display (e.g. "New Jersey State Police").
const FILES: { file: string; cls: AircraftClass }[] = [
  { file: "plane-alert-mil.csv", cls: "military" },
  { file: "plane-alert-pol.csv", cls: "police" },
  { file: "plane-alert-gov.csv", cls: "government" },
];

/** Normalize an ICAO 24-bit hex to the dataset key form: lowercase, no ~, 6 chars. */
export function normalizeHex(hex: string): string {
  return hex.trim().toLowerCase().replace(/^~/, "").padStart(6, "0");
}

/** Minimal RFC-4180-ish CSV line splitter (handles quoted fields containing commas). */
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      out.push(field);
      field = "";
    } else {
      field += c;
    }
  }
  out.push(field);
  return out;
}

function loadFile(file: string, cls: AircraftClass): number {
  let text: string;
  try {
    // import.meta.url-relative so it resolves regardless of cwd (e.g. on Render).
    const url = new URL(`../data/${file}`, import.meta.url);
    text = readFileSync(url, "utf8");
  } catch {
    return 0; // missing file → degrade gracefully (dbFlags-only classification)
  }
  const lines = text.split(/\r?\n/);
  let n = 0;
  for (let i = 1; i < lines.length; i++) {
    // skip header row 0
    const line = lines[i];
    if (!line) continue;
    const cols = parseCsvLine(line);
    const hex = normalizeHex(cols[0] ?? "");
    if (!/^[0-9a-f]{6}$/.test(hex)) continue;
    const operator = (cols[2] ?? "").trim() || null;
    const existing = db.get(hex);
    if (existing) {
      if (!existing.classes.includes(cls)) existing.classes.push(cls);
      if (!existing.operator && operator) existing.operator = operator;
    } else {
      db.set(hex, { classes: [cls], operator });
    }
    n++;
  }
  return n;
}

/** Load the bundled datasets into memory once. Idempotent. */
export function loadPlaneAlertDb(): { rows: number; entries: number } {
  if (loaded) return { rows: db.size, entries: db.size };
  let rows = 0;
  for (const { file, cls } of FILES) rows += loadFile(file, cls);
  loaded = true;
  return { rows, entries: db.size };
}

/** Classify a live aircraft by ICAO hex + dbFlags bitmask. */
export function classify(
  hex: string,
  dbFlags: number | null
): { classes: AircraftClass[]; operator: string | null } {
  if (!loaded) loadPlaneAlertDb();
  const classes: AircraftClass[] = [];
  if (dbFlags != null) {
    if (dbFlags & 1) classes.push("military");
    if (dbFlags & 2) classes.push("interesting");
  }
  let operator: string | null = null;
  const entry = db.get(normalizeHex(hex));
  if (entry) {
    operator = entry.operator;
    for (const c of entry.classes) if (!classes.includes(c)) classes.push(c);
  }
  return { classes, operator };
}
