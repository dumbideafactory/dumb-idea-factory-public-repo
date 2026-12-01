/**
 * Design tokens — the single source of truth for the app's visual language.
 *
 * This is a STATIC module (plain consts, no Provider, no useColorScheme). There is
 * one LIGHT palette; we deliberately do not implement runtime light/dark theming.
 * The point of centralizing here is **categorical adjustability**: every color the
 * UI uses lives under `color.*`, grouped by purpose (text, surface, brand, status,
 * altitude, incident, severity, category, mapOverlay), so any category can be
 * retuned in exactly one place. `config.ts` imports its domain color fields from
 * here, so the map, legend, and list can never drift from the palette.
 *
 * Values mirror what the components used before this module existed, with ONE
 * intentional change: borderline-muted secondary text (#777/#888/#999/#aaa) is
 * consolidated to `color.text.muted` (#6B6B70) to clear WCAG AA on white.
 */

// --- spacing / sizing / shape ------------------------------------------------

// 4/8-based spacing scale. Use these instead of ad-hoc paddings/margins.
export const space = {
  xxs: 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const;

export const radius = {
  sm: 8,
  md: 10,
  lg: 14,
  xl: 18,
  pill: 999,
} as const;

// Apple HIG minimum touch target. Apply as `minHeight`/`minWidth` to controls.
export const hit = { min: 44 } as const;

// Dynamic Type ceilings. `default` is the app-wide cap (set on Text.defaultProps);
// `tight` is for numeric readouts in fixed-width slots that must never wrap.
export const maxFontScale = { default: 1.6, tight: 1.3 } as const;

// --- typography --------------------------------------------------------------

export const weight = {
  regular: "400",
  medium: "500",
  semibold: "600",
  bold: "700",
  heavy: "800",
} as const;

// Named type ramps replacing the scattered 11–22 pt literals. Spread into a style:
//   { ...type.body, fontWeight: weight.semibold, color: color.text.primary }
export const type = {
  caption2: { fontSize: 11, lineHeight: 14 },
  caption: { fontSize: 12.5, lineHeight: 17 },
  footnote: { fontSize: 13, lineHeight: 18 },
  subhead: { fontSize: 14, lineHeight: 19 },
  body: { fontSize: 15, lineHeight: 20 },
  headline: { fontSize: 16, lineHeight: 21 },
  title3: { fontSize: 18, lineHeight: 23 },
  title2: { fontSize: 20, lineHeight: 25 },
  title1: { fontSize: 22, lineHeight: 28 },
} as const;

// --- color (categorical) -----------------------------------------------------

export const color = {
  // Text on light surfaces (primary→muted ramp), plus on-dark + semantic text.
  text: {
    primary: "#111", // headings, key values
    bodyStrong: "#222", // switch / legend-key labels
    secondary: "#333", // body text, axis labels
    label: "#444", // segmented / profile / meta labels
    tertiary: "#555", // supporting meta
    quaternary: "#666", // list sub-rows
    muted: "#6B6B70", // hints/captions/✕ — WCAG-AA fix (was #777/#888/#999/#aaa)
    faint: "#8a8a8e", // ALL-CAPS section labels (AA at 12pt/700)
    onAccent: "#fff", // text on brand/accent fills
    onDark: "#fff", // text on the dark alert banner
    onDarkMuted: "#d8d8da", // secondary text on the dark banner
    onDarkFaint: "#9a9a9e", // ✕ on the dark banner
    link: "#007AFF",
    accentDeep: "#1E5BB8", // route-blue link/value text
    success: "#1f7a33", // positive copy (recommended route, improving trend)
    danger: "#c0392b", // error copy
    placeholder: "#9b9b9b", // TextInput placeholders
  },
  surface: {
    base: "#fff",
    screen: "#dfe4ea", // root background behind the map
    alt: "#ececef", // idle chips / segmented controls / secondary buttons
    input: "#f0f0f2", // text input fields
    dark: "rgba(20,20,22,0.96)", // alert banner
    glass: "rgba(255,255,255,0.97)", // top bar + list surface
    glassStrong: "rgba(255,255,255,0.98)", // bottom sheet
    hairline: "#e2e2e6", // dividers in cards
    hairlineSoft: "#eee", // drawer master-row dividers
    separator: "#e6e6e9", // list row separators
    border: "#e4e4e8", // drawer header border
    scrim: "rgba(0,0,0,0.35)", // drawer backdrop
    scrimSoft: "rgba(0,0,0,0.25)", // sheet backdrops
    scrimBackdrop: "rgba(0,0,0,0.45)", // onboarding / what's-new backdrop
    photoBg: "#eee",
  },
  control: {
    grabber: "#cfcfd4", // bottom-sheet grab handle
    trackOff: "#ccc", // Switch off track
    trackMax: "#d0d0d0", // slider remaining track
    thumb: "#fff", // slider thumb
    chevron: "#c4c4c9", // drawer ›
    selectedRow: "rgba(0,122,255,0.08)", // selected list row tint
    thumbBorder: "rgba(0,0,0,0.2)",
  },
  brand: {
    accent: "#007AFF", // primary accent (active chips, CTAs, slider fill)
    accentDeep: "#1E5BB8", // route blue / primary action buttons
    accentPill: "rgba(0,122,255,0.95)", // floating "show list" pill
  },
  status: {
    danger: "#FF3B30",
    warning: "#FF9500",
    success: "#34C759",
    info: "#5AC8FA",
  },
  // Confidence + recommendation pill tints (translucent so they read on white).
  pill: {
    high: "rgba(52,199,89,0.18)",
    med: "rgba(255,149,0,0.18)",
    neutral: "#ececef",
    recBg: "rgba(52,199,89,0.14)",
  },
  // Altitude bands → marker/list-dot color. Consumed by config.ALT_BANDS.
  altitude: {
    low: "#34C759", // < 5,000 ft
    mid: "#FF9500", // 5,000–18,000 ft
    high: "#FF3B30", // 18,000–30,000 ft
    veryHigh: "#007AFF", // > 30,000 ft
    onGround: "#8E8E93",
  },
  // Traffic congestion ramp. Consumed by config.SEVERITY_COLOR + format.scoreToColor.
  severity: {
    low: "#34C759",
    minor: "#FFD60A",
    major: "#FF9F0A",
    critical: "#FF3B30",
  },
  // Road-incident kinds. Consumed by config.INCIDENT_STYLE.
  incident: {
    accident: "#FF3B30",
    jam: "#FF9500",
    closure: "#FF3B30",
    roadworks: "#FF9F0A",
    hazard: "#FFCC00",
    weather: "#5AC8FA",
    police: "#1E5BB8",
    event: "#AF52DE",
  },
  // Aircraft categories. Consumed by config.CATEGORIES.
  category: {
    military: "#5C7A29",
    police: "#1E5BB8",
    government: "#8E44AD",
    interesting: "#B26B00",
  },
  // Map overlays — opacity-tuned to read over the map tiles. FlightMap composes
  // some of these inline; kept here so they're adjustable in one place.
  mapOverlay: {
    routeLine: "#4DA6FF", // base driving route polyline
    radiusStroke: "rgba(0,122,255,0.6)",
    radiusFill: "rgba(0,122,255,0.08)",
    haloStroke: "rgba(255,0,0,0.5)",
    haloFill: "rgba(255,0,0,0.10)",
    orbitStroke: "rgba(255,159,10,0.9)",
    orbitFill: "rgba(255,159,10,0.15)",
  },
} as const;

// Reusable elevation/shadow presets (iOS shadow + Android elevation).
export const shadow = {
  card: {
    shadowColor: "#000",
    shadowOpacity: 0.16,
    shadowRadius: 7,
    shadowOffset: { width: 0, height: 2 },
    elevation: 5,
  },
  modal: {
    shadowColor: "#000",
    shadowOpacity: 0.25,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 10,
  },
} as const;

export default { space, radius, hit, maxFontScale, weight, type, color, shadow };
