/**
 * Test fixture: three synthetic New York → Los Angeles routes shaped like the saved ones
 * (a northern, a central and a southern line of ~100–130 half-degree cells each, sharing
 * cells where they leave New York and where they come into Los Angeles), in the on-disk
 * format of DATA_DIR/saved-routes.json. Lets a test have saved routes without Apple Maps,
 * and without committing anyone's real routes. Not imported by production code.
 */
export type Pt = { lat: number; lon: number };

const NYC: Pt = { lat: 40.76, lon: -74.0 };
const LA: Pt = { lat: 34.05, lon: -118.24 };
const HARRISBURG: Pt = { lat: 40.27, lon: -76.88 };
const BARSTOW: Pt = { lat: 34.9, lon: -117.02 };
/** A waypoint only the Central route passes. */
export const ST_LOUIS: Pt = { lat: 38.63, lon: -90.2 };

const WAYPOINTS: Record<string, Pt[]> = {
  central: [
    NYC, HARRISBURG, { lat: 39.96, lon: -83.0 }, { lat: 39.77, lon: -86.16 }, ST_LOUIS,
    { lat: 35.47, lon: -97.52 }, { lat: 35.19, lon: -101.83 }, { lat: 35.08, lon: -106.65 },
    { lat: 35.2, lon: -111.65 }, BARSTOW, LA,
  ],
  northern: [
    NYC, { lat: 41.5, lon: -81.69 }, { lat: 41.6, lon: -87.6 }, { lat: 41.59, lon: -93.62 },
    { lat: 41.26, lon: -95.93 }, { lat: 41.14, lon: -104.82 }, { lat: 40.76, lon: -111.89 },
    { lat: 36.17, lon: -115.14 }, BARSTOW, LA,
  ],
  southern: [
    NYC, HARRISBURG, { lat: 37.27, lon: -79.94 }, { lat: 35.96, lon: -83.92 }, { lat: 36.16, lon: -86.78 },
    { lat: 35.15, lon: -90.05 }, { lat: 34.75, lon: -92.29 }, { lat: 32.78, lon: -96.8 },
    { lat: 31.76, lon: -106.49 }, { lat: 32.22, lon: -110.97 }, { lat: 33.45, lon: -112.07 }, LA,
  ],
};

/** Route ids in the order they are stored — and therefore listed, warmed and (before the
 *  forecast budget was shared out) served. */
export const ROUTE_IDS = ["central", "northern", "southern"] as const;

/** The 0.5° cell a point falls in — the same key routeStats.segKey produces by default. */
export const cellOf = (p: Pt) => `${Math.floor(p.lat / 0.5)}:${Math.floor(p.lon / 0.5)}`;

function densify(wps: Pt[], stepDeg = 0.05): Pt[] {
  const out: Pt[] = [wps[0]];
  for (let i = 1; i < wps.length; i++) {
    const a = wps[i - 1];
    const b = wps[i];
    const n = Math.max(1, Math.ceil(Math.hypot(b.lat - a.lat, b.lon - a.lon) / stepDeg));
    for (let k = 1; k <= n; k++)
      out.push({ lat: a.lat + ((b.lat - a.lat) * k) / n, lon: a.lon + ((b.lon - a.lon) * k) / n });
  }
  return out;
}

function metres(poly: Pt[]): number {
  const R = 6_371_000;
  const rad = (d: number) => (d * Math.PI) / 180;
  let m = 0;
  for (let i = 1; i < poly.length; i++) {
    const [p, q] = [poly[i - 1], poly[i]];
    const h =
      Math.sin(rad(q.lat - p.lat) / 2) ** 2 +
      Math.cos(rad(p.lat)) * Math.cos(rad(q.lat)) * Math.sin(rad(q.lon - p.lon) / 2) ** 2;
    m += 2 * R * Math.asin(Math.sqrt(h));
  }
  return m;
}

export interface SyntheticRoute {
  id: string;
  name: string;
  waypoints: Pt[];
  polyline: Pt[];
  distanceMeters: number;
  durationSeconds: number;
  builtAt: number;
  events: never[];
}

export function syntheticRoutes(): SyntheticRoute[] {
  return ROUTE_IDS.map((id) => {
    const polyline = densify(WAYPOINTS[id]);
    const distanceMeters = metres(polyline);
    return {
      id,
      name: id,
      waypoints: WAYPOINTS[id],
      polyline,
      distanceMeters,
      durationSeconds: distanceMeters / 29, // ~65 mph → roughly 40 hours
      builtAt: Date.now(),
      events: [],
    };
  });
}

/** The distinct cells one route crosses. */
export const routeCells = (r: SyntheticRoute) => new Set(r.polyline.map(cellOf));
/** The distinct cells all the routes cross between them (shared cells counted once). */
export const allCells = (routes: SyntheticRoute[]) =>
  new Set(routes.flatMap((r) => r.polyline.map(cellOf)));
