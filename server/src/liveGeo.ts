/**
 * Route geometry for the live tracker: turn a GPS fix into "road mile M on route R".
 *
 * A plan route (liveTypes.ts) is a polyline with the road mile at every vertex. Its middle
 * is sparse — segments run up to 5 miles — so a fix is projected onto the nearest point
 * of a SEGMENT, never snapped to a vertex, and the road mile is interpolated along it.
 *
 * project() runs once per fix and tens of thousands of times in a full refold, so it looks
 * only at a small window of segments around the previous answer (the "hint") and widens
 * only when that answer is implausibly far from the fix, or is off the line while the line
 * runs right under the fix somewhere else.
 *
 * Pure: no I/O, no clock, nothing remembered between calls.
 */
import { haversineNm } from "./cache.js";
import type { PlanRoute, RouteId } from "./liveTypes.js";

const DEG = Math.PI / 180;
const NM_TO_MI = 1852 / 1609.344;
/** Statute miles per degree of latitude, on the same sphere haversineNm uses. */
const MI_PER_DEG = 3440.065 * NM_TO_MI * DEG;

// Search window around the hint, in segments. A car moves forward, so the window reaches
// much further ahead than back; "back" only has to absorb GPS jitter.
const WINDOW_BACK = 8;
const WINDOW_AHEAD = 60;
/** Second-stage window (each way) when the first answer is more than WIDEN_OFF_MI away. */
const WIDE_WINDOW = 400;
const WIDEN_OFF_MI = 2;
/** Beyond this the hint is not trusted at all and every segment is considered. */
const GLOBAL_OFF_MI = 5;
/**
 * A hinted answer further off than this is checked against the nearest point anywhere on
 * the route, which is taken instead when it lies within RECHECK_ON_MI of the fix. After a
 * long gap on the densely drawn first 53 to 62 and last 89 to 93 miles the car can have
 * outrun even the second-stage window, whose best point is then miles off the line and short
 * of the car.
 */
const RECHECK_OFF_MI = 0.3;
const RECHECK_ON_MI = 0.1;
/** Segments per bounding box. Boxes let a wide search skip whole stretches of the route. */
const CHUNK = 16;

/** Great-circle distance in statute miles. */
export function haversineMiles(lat1: number, lon1: number, lat2: number, lon2: number): number {
  return haversineNm(lat1, lon1, lat2, lon2) * NM_TO_MI;
}

/** What projection needs, precomputed once per route by buildRouteIndex(). */
export interface RouteIndex {
  readonly id: RouteId;
  /** Number of vertices; segment s joins vertex s and s + 1. */
  readonly n: number;
  /** Road miles at the last vertex. */
  readonly miles: number;
  readonly lat: Float64Array;
  readonly lon: Float64Array;
  /** Road miles at each vertex (non-decreasing). */
  readonly mi: Float64Array;
  /** Per chunk of CHUNK segments: minLat, maxLat, minLon, maxLon of its vertices. */
  readonly boxes: Float64Array;
}

/** Where a fix falls on a route. */
export interface Projection {
  /** Road miles from the garage at the nearest point of the route. */
  mile: number;
  /**
   * Distance from the fix to that point, statute miles. Several miles is not yet "off the
   * route": the plan's lines pass through city centres, so a car on the through road can be
   * 4.8 miles from its own route's line (I-81 round Harrisburg) and nearer to another route's.
   */
  offMi: number;
  /** Index of the segment the point is on. Pass it back as the next call's hint. */
  seg: number;
  /** Position along that segment, 0 (its first vertex) to 1 (its second). */
  t: number;
}

/** A point on a route. */
export interface RoutePoint {
  lat: number;
  lon: number;
  /** Index of the segment the point is on. */
  seg: number;
}

/**
 * Precompute typed arrays and bounding boxes for a route. Throws on a route that could
 * not be projected onto (fewer than two points, or miles that do not match the line);
 * validateTrackPlan() rejects those before the engine ever gets here.
 */
export function buildRouteIndex(route: PlanRoute): RouteIndex {
  const n = Array.isArray(route?.line) ? route.line.length : 0;
  if (n < 2 || !Array.isArray(route.mi) || route.mi.length !== n) {
    throw new RangeError(`route ${String(route?.id)}: needs at least two points and one road mile per point`);
  }
  const lat = new Float64Array(n);
  const lon = new Float64Array(n);
  const mi = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    lon[i] = route.line[i][0];
    lat[i] = route.line[i][1];
    mi[i] = route.mi[i];
  }
  const chunks = Math.ceil((n - 1) / CHUNK);
  const boxes = new Float64Array(chunks * 4);
  for (let c = 0; c < chunks; c++) {
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLon = Infinity;
    let maxLon = -Infinity;
    // A chunk's segments share their end vertex with the next chunk, hence the inclusive end.
    const end = Math.min(n - 1, (c + 1) * CHUNK);
    for (let v = c * CHUNK; v <= end; v++) {
      if (lat[v] < minLat) minLat = lat[v];
      if (lat[v] > maxLat) maxLat = lat[v];
      if (lon[v] < minLon) minLon = lon[v];
      if (lon[v] > maxLon) maxLon = lon[v];
    }
    boxes.set([minLat, maxLat, minLon, maxLon], c * 4);
  }
  return { id: route.id, n, miles: mi[n - 1], lat, lon, mi, boxes };
}

/** Best candidate so far, in the local flat frame (degrees of latitude, squared). */
interface Best {
  d2: number;
  seg: number;
  t: number;
}

/**
 * Squared distance from the fix to chunk c's bounding box, in the local flat frame: zero
 * inside the box, and never more than the distance to anything the chunk contains.
 */
function boxGap2(boxes: Float64Array, c: number, lat: number, lon: number, cosLat: number): number {
  const b = c * 4;
  const gapLat = lat < boxes[b] ? boxes[b] - lat : lat > boxes[b + 1] ? lat - boxes[b + 1] : 0;
  const gapLon = (lon < boxes[b + 2] ? boxes[b + 2] - lon : lon > boxes[b + 3] ? lon - boxes[b + 3] : 0) * cosLat;
  return gapLat * gapLat + gapLon * gapLon;
}

/**
 * Consider segments from..to (inclusive, clamped to the route) and keep the nearest point
 * to the fix in `best`.
 *
 * Distances use an equirectangular frame centred on the fix: y = Δlat, x = Δlon · cos(lat).
 * Over the few miles that matter it is accurate to a fraction of a percent, and it turns
 * "nearest point on a segment" into plain 2-D arithmetic. A chunk whose bounding box is
 * already further than the best candidate is skipped whole; the box distance is a true
 * lower bound in the same frame, so skipping never changes the answer.
 */
function scan(ix: RouteIndex, lat: number, lon: number, cosLat: number, from: number, to: number, best: Best): void {
  const first = Math.max(0, from);
  const last = Math.min(ix.n - 2, to);
  if (first > last) return;
  const { lat: la, lon: lo, boxes } = ix;
  for (let c = Math.floor(first / CHUNK); c * CHUNK <= last; c++) {
    if (boxGap2(boxes, c, lat, lon, cosLat) >= best.d2) continue;
    const s0 = Math.max(first, c * CHUNK);
    const s1 = Math.min(last, c * CHUNK + CHUNK - 1);
    let ax = (lo[s0] - lon) * cosLat;
    let ay = la[s0] - lat;
    for (let s = s0; s <= s1; s++) {
      const bx = (lo[s + 1] - lon) * cosLat;
      const by = la[s + 1] - lat;
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      // The fix is the origin of the frame, so the foot of the perpendicular is at
      // t = -(A · AB) / |AB|², clamped to the segment. A zero-length segment is its vertex.
      let t = len2 > 0 ? -(ax * dx + ay * dy) / len2 : 0;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const px = ax + t * dx;
      const py = ay + t * dy;
      const d2 = px * px + py * py;
      if (d2 < best.d2) {
        best.d2 = d2;
        best.seg = s;
        best.t = t;
      }
      ax = bx;
      ay = by;
    }
  }
}

/**
 * Consider every segment. Scanning from one end would find ever-nearer candidates and skip
 * nothing, so the chunk whose box is nearest goes first: its best point rules out almost
 * every other chunk without looking inside.
 */
function scanAll(ix: RouteIndex, lat: number, lon: number, cosLat: number, best: Best): void {
  let nearest = 0;
  let nearestGap2 = Infinity;
  for (let c = 0; c * 4 < ix.boxes.length; c++) {
    const gap2 = boxGap2(ix.boxes, c, lat, lon, cosLat);
    if (gap2 < nearestGap2) {
      nearestGap2 = gap2;
      nearest = c;
    }
  }
  scan(ix, lat, lon, cosLat, nearest * CHUNK, nearest * CHUNK + CHUNK - 1, best);
  scan(ix, lat, lon, cosLat, 0, ix.n - 2, best);
}

/** The hint as a segment index clamped to the route, or null when there is none. */
function hintSegment(hint: number | { readonly seg: number } | null | undefined, lastSeg: number): number | null {
  const h = typeof hint === "number" ? hint : hint?.seg;
  if (typeof h !== "number" || !Number.isFinite(h)) return null;
  return Math.min(lastSeg, Math.max(0, Math.floor(h)));
}

/**
 * Project a fix onto a route: the nearest point on any segment, its road mile and how far
 * off the route the fix is.
 *
 * `hint` is the segment the car was last on — the `seg` of the previous Projection (the
 * Projection itself is accepted too). With a hint the search is:
 *   1. segments hint-8 .. hint+60. If the nearest point is the very end of that window
 *      the car has outrun it (a dead zone on the densely drawn legs), so the window keeps
 *      stepping that way until the nearest point is inside it;
 *   2. if that answer is more than 2 miles off, segments hint±400;
 *   3. if that is more than 5 miles off — or there was no hint — every segment;
 *   4. otherwise, if it is more than 0.3 miles off, every segment as a second candidate,
 *      taken only when it lies within 0.1 mile of the fix: the car is on the line there,
 *      further on than the windows reached (after a long gap on the dense legs, where 400
 *      segments are 15 to 40 miles).
 * The staging is what keeps progress on the stretch being driven where the route passes
 * close to itself: a nearer point on some other stretch is ignored until the fix is
 * clearly not on this one, or is right on that other one.
 *
 * Non-finite coordinates match nothing: offMi comes back Infinity.
 */
export function project(
  index: RouteIndex,
  lat: number,
  lon: number,
  hint?: number | { readonly seg: number } | null
): Projection {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { mile: 0, offMi: Infinity, seg: 0, t: 0 };
  const lastSeg = index.n - 2;
  const cosLat = Math.cos(lat * DEG);
  const best: Best = { d2: Infinity, seg: 0, t: 0 };
  // Stage decisions use the flat-frame distance (good to a fraction of a percent at these
  // ranges); the returned offMi is a real great-circle distance.
  const offMi = () => Math.sqrt(best.d2) * MI_PER_DEG;

  const h = hintSegment(hint, lastSeg);
  if (h !== null) {
    let lo = Math.max(0, h - WINDOW_BACK);
    let hi = Math.min(lastSeg, h + WINDOW_AHEAD);
    scan(index, lat, lon, cosLat, lo, hi, best);
    while (hi < lastSeg && best.seg === hi && best.t >= 1 && offMi() <= WIDEN_OFF_MI) {
      scan(index, lat, lon, cosLat, hi + 1, hi + WINDOW_AHEAD, best);
      hi = Math.min(lastSeg, hi + WINDOW_AHEAD);
    }
    while (lo > 0 && best.seg === lo && best.t <= 0 && offMi() <= WIDEN_OFF_MI) {
      scan(index, lat, lon, cosLat, lo - WINDOW_AHEAD, lo - 1, best);
      lo = Math.max(0, lo - WINDOW_AHEAD);
    }
    let everywhere = false;
    if (offMi() > WIDEN_OFF_MI) {
      scan(index, lat, lon, cosLat, h - WIDE_WINDOW, h + WIDE_WINDOW, best);
      if (offMi() > GLOBAL_OFF_MI) {
        scanAll(index, lat, lon, cosLat, best);
        everywhere = true;
      }
    }
    if (!everywhere && offMi() > RECHECK_OFF_MI) {
      const alt: Best = { d2: Infinity, seg: 0, t: 0 };
      scanAll(index, lat, lon, cosLat, alt);
      if (Math.sqrt(alt.d2) * MI_PER_DEG <= RECHECK_ON_MI) {
        best.d2 = alt.d2;
        best.seg = alt.seg;
        best.t = alt.t;
      }
    }
  } else {
    scanAll(index, lat, lon, cosLat, best);
  }

  const { seg, t } = best;
  const pLat = index.lat[seg] + t * (index.lat[seg + 1] - index.lat[seg]);
  const pLon = index.lon[seg] + t * (index.lon[seg + 1] - index.lon[seg]);
  return {
    mile: index.mi[seg] + t * (index.mi[seg + 1] - index.mi[seg]),
    offMi: haversineMiles(lat, lon, pLat, pLon),
    seg,
    t,
  };
}

/**
 * The segment and position along it for a road mile, clamped to the route. Where several
 * vertices share a mile (very short segments round to the same hundredth) the last of them
 * is used, so the segment returned always has length. NaN clamps to the start.
 */
function locate(ix: RouteIndex, mile: number): { seg: number; t: number } {
  const { mi, n } = ix;
  if (!(mile > mi[0])) return { seg: 0, t: 0 };
  if (mile >= mi[n - 1]) return { seg: n - 2, t: 1 };
  // Invariant: mi[lo] <= mile < mi[hi].
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (mi[mid] <= mile) lo = mid;
    else hi = mid;
  }
  return { seg: lo, t: (mile - mi[lo]) / (mi[hi] - mi[lo]) };
}

/** [lon, lat] at a position along a segment; exactly the vertex at either end. */
function lonLatAt(ix: RouteIndex, seg: number, t: number): [number, number] {
  if (t <= 0) return [ix.lon[seg], ix.lat[seg]];
  if (t >= 1) return [ix.lon[seg + 1], ix.lat[seg + 1]];
  return [
    ix.lon[seg] + t * (ix.lon[seg + 1] - ix.lon[seg]),
    ix.lat[seg] + t * (ix.lat[seg + 1] - ix.lat[seg]),
  ];
}

/** The point at a road mile (clamped to the route), interpolated along its segment. */
export function pointAtMile(index: RouteIndex, mile: number): RoutePoint {
  const { seg, t } = locate(index, mile);
  const [lon, lat] = lonLatAt(index, seg, t);
  return { lat, lon, seg };
}

/**
 * The route's own shape between two road miles, as [lon, lat] pairs: the point at m0, every
 * vertex strictly between, the point at m1. Used to fill a gap in the driven path with the
 * road the car must have taken. m0 > m1 gives the same points in reverse; both ends are
 * always present, so the result has at least two points.
 */
export function sliceByMiles(index: RouteIndex, m0: number, m1: number): [number, number][] {
  if (m0 > m1) return sliceByMiles(index, m1, m0).reverse();
  const a = locate(index, m0);
  const b = locate(index, m1);
  const out: [number, number][] = [lonLatAt(index, a.seg, a.t)];
  for (let v = a.seg + 1; v <= b.seg; v++) {
    // The end point already stands on this vertex when it starts its segment.
    if (v === b.seg && b.t <= 0) continue;
    out.push([index.lon[v], index.lat[v]]);
  }
  out.push(lonLatAt(index, b.seg, b.t));
  return out;
}

/**
 * Piecewise-linear lookup through knots that increase in both columns: the `to` column at
 * `x` in the `from` column, held flat outside the knots.
 */
function interpolate(knots: readonly (readonly [number, number])[], x: number, from: 0 | 1, to: 0 | 1): number {
  const n = knots.length;
  if (n === 0) return 0;
  if (!(x > knots[0][from])) return knots[0][to];
  if (x >= knots[n - 1][from]) return knots[n - 1][to];
  // Invariant: knots[lo][from] <= x < knots[hi][from].
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (knots[mid][from] <= x) lo = mid;
    else hi = mid;
  }
  const f = (x - knots[lo][from]) / (knots[hi][from] - knots[lo][from]);
  return knots[lo][to] + f * (knots[hi][to] - knots[lo][to]);
}

/** Planned moving seconds (no stop time) to reach a road mile; clamped to the route. */
export function movingSecondsAt(route: Pick<PlanRoute, "moving">, mile: number): number {
  return interpolate(route.moving, mile, 0, 1);
}

/** The road mile the plan reaches after that many moving seconds; clamped to the route. */
export function mileAtMovingSeconds(route: Pick<PlanRoute, "moving">, seconds: number): number {
  return interpolate(route.moving, seconds, 1, 0);
}
