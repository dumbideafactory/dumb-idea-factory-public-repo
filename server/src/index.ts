/**
 * CannonballTracker proxy server.
 * Holds the paid-API keys, normalizes both providers, caches/rate-limits, and
 * exposes a small JSON API the Expo app calls over the LAN.
 */
import "dotenv/config";
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { fetchAircraft, adsbxRemaining, selfCheck } from "./providers/adsbx.js";
import { loadPlaneAlertDb } from "./classify.js";
import { SERVER_VERSION, SERVER_CHANGELOG } from "./changelog.js";
import { creditsFor } from "./credits.js";
import { networkInterfaces } from "node:os";
import { accessFrom, createOperatorGate, operatorKeyFrom, OPERATOR_KEY_MIN, trustProxyFrom } from "./access.js";
import { mountTrack } from "./liveHttp.js";
import { fetchFlightDetail, aeroapiRemaining } from "./providers/aeroapi.js";
import {
  fetchPhoto,
  planespottersRemaining,
} from "./providers/planespotters.js";
import {
  fetchRouteIncidents,
  bboxFromPolyline,
  filterToCorridor,
  tomtomConfigured,
  hereConfigured,
  tomtomRemaining,
  hereRemaining,
  tomtomFlowConfigured,
  flowRemaining,
  flowProbe,
  tomtomIncidentProbe,
  tomtomKeyDiag,
  incidentFeedHealth,
  wazeEnabled,
  wazeConfigured,
  wazeRemaining,
  WAZE_NOTICE,
  type FlowProbe,
  type RoadIncident,
  type TomTomProbe,
} from "./providers/traffic.js";
import {
  searchPlaces,
  fetchDirections,
  thinLine,
  appleConfigured,
  appleRemaining,
  applePemValid,
} from "./providers/applemaps.js";
import {
  fetchFuelAlongRoute,
  fuelConfigured,
  fuelRemaining,
} from "./providers/fuel.js";
import {
  recordAircraft,
  queryWazeHeat,
  queryPolicePresence,
  wazeRiskAt,
  heatStats,
} from "./heat.js";
import { feedTracks, trackStats } from "./tracks.js";
import {
  listRoutes,
  getRoute,
  upsertRoute,
  deleteRoute,
  MAX_ROUTES,
} from "./routes.js";
import {
  startMonitor,
  buildPolyline,
  invalidateUnion,
  monitorStatus,
  scoreAllSavedRoutes,
  externalEtaDiag,
  routeReadiness,
  warmWeatherForRoutes,
  warmExternalEtas,
  sampleWazeViewport,
} from "./monitor.js";
import { wazeBudgetStatus } from "./wazeBudget.js";
import {
  routeStatsSummary,
  detectionSummary,
  recordTripProxy,
  allTripProxies,
  observedTripProxies,
} from "./routeStats.js";
import { etaCalibrationStatus } from "./etaCalibrationState.js";
import { resolveWeights, resolveProfile } from "./routeRisk.js";
import { cannonballPriors } from "./cannonballPriors.js";
import { googleProbe, googleRoutesConfigured, type GoogleProbe } from "./providers/googleRoutes.js";
import {
  weatherConfigured,
  weatherRemaining,
  forecastHorizonDays,
  forecastStatus,
  rollUpForecast,
} from "./weatherForecast.js";
import { climatologySummary } from "./weatherClimatology.js";
import { vcConfigured, vcRemaining, vcProbe, type VcProbe } from "./providers/visualcrossing.js";
import { getTrend, trendsSummary, dropTrend } from "./routeTrends.js";
import { RateGuard, redactSecrets } from "./cache.js";
import { procStats } from "./procStats.js";
import {
  validLat,
  validLon,
  parseRadiusNm,
  cleanIdent,
  parseMode,
  parseWhole,
} from "./validate.js";

const app = express();

// Query values are only ever strings, or lists of strings. Express's default parser also
// builds objects (?lat[toString]=x), and turning such an object into a number or a string
// throws. Must come before the first app.use(), which is when Express reads this setting.
app.set("query parser", "simple");

// Clean shutdown: every persistent store registered a flush-only handler on
// SIGTERM/SIGINT at import time (they run first, in import order); we exit only after
// they've all flushed.
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => process.exit(0));
}

// Render runs exactly one instance of this server, and the public live map is on it. An
// unhandled rejection is one failed promise nobody waited for (a request, a background
// fetch): everything else is still sound, while a restart means seconds of 502 for every
// viewer, and a defect that a request can repeat would mean one restart after another. So
// log the cause (redacted), count it where the operator's status shows it, and go on
// serving.
process.on("unhandledRejection", (reason: unknown) => {
  // Anything thrown in here would be an uncaught exception, and a rejection's reason can be
  // any value at all, one that cannot be turned into text included.
  let text = "(a reason that cannot be shown)";
  try {
    text = redactSecrets(String((reason as any)?.stack ?? reason));
  } catch {
    // keep the placeholder
  }
  procStats.rejections += 1;
  procStats.lastRejection = text.slice(0, 300);
  procStats.lastRejectionAt = Date.now();
  console.error(`[unhandledRejection] #${procStats.rejections}: ${text}`);
});
// An uncaught exception is different: it stopped some code half way, so the state it was
// changing can no longer be trusted. Exit non-zero so the platform starts a clean worker.
process.on("uncaughtException", (err: Error) => {
  console.error(
    `[fatal] uncaughtException: ${redactSecrets(String(err?.stack ?? err))}`
  );
  process.exit(1);
});

// --- security middleware ---
// Who may use the API, read once: the same rule the tracker applies to uploads (access.ts).
const access = accessFrom(process.env);
// How many proxies stand between the internet and this server (TRUST_PROXY, default 1). The
// per-address rate limits tell callers apart by req.ip, and the tracker finds its hostname
// through X-Forwarded-Host, so this must match how the server is reached. A number, never the
// text of the setting: Express reads the text "1" as a list of addresses, which trusts nothing.
// false rather than 0 for none, because only then does the rate limiter say so in the log when a
// forwarded header arrives anyway.
const proxy = trustProxyFrom(process.env);
app.set("trust proxy", proxy.hops === 0 ? false : proxy.hops);
// Per-IP rate limit — the real backstop so one client can't drain the global
// upstream quotas (the provider RateGuards are global, not per-client).
const apiLimit = rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
});
// The health check answers on every hostname, so it comes before the tracker, which keeps
// everything else on its own hostname to itself: Render probes the health check path with
// one of the service's custom domains as Host, and acts on any answer but a good one. For
// the same reason the bare answer is not rate limited. A caller the API's gate lets through
// (the key; anyone in development mode with no key set) gets the long answer (health,
// below), which is. GET also answers HEAD.
app.get(
  "/api/health",
  helmet(),
  (req, res, next) => (access.api.allows(req.get("x-api-key") ?? "") ? next() : res.json({ ok: true })),
  apiLimit,
  health
);
// Live trip tracker (see liveHttp.ts): the public page under /track/ and on its own
// hostname, plus POST /api/track/ingest and /api/track/admin. Mounted here because the
// page is framed by another site and so needs its own headers, and because it brings its
// own body limit, load shedding and auth; every other request passes straight through.
const trackStatus = mountTrack(app);
// Standard hardening headers (HSTS, nosniff, no framing, …). No CORS middleware:
// the only client is the native app (RN fetch isn't subject to CORS), so we send
// no Access-Control-* headers — browsers can't cross-origin-read this API.
app.use(helmet());

// The provider checks (monitorDiag, below) are for whoever runs the server: they say which
// provider keys work, and each check spends paid look-ups. So the operator key
// (TRACK_ADMIN_KEY, as X-Track-Admin) opens them and nothing else does, the app's key included:
// it ships inside the app. Registered ahead of the app's key gate, so that the operator key
// alone is enough, on a server with no app key too. The answers are the admin route's (404
// while no operator key of real length is set, in development mode as well; 401; 429 after ten
// wrong keys in a minute), in the API's shape. This gate has a lock of its own.
const operator = createOperatorGate(operatorKeyFrom(process.env));
const operatorOnly: express.RequestHandler = (req, res, next) => {
  const verdict = operator.check(req.get("x-track-admin") ?? "");
  if (verdict.ok) return next();
  if (verdict.status === 429) res.setHeader("Retry-After", String(verdict.retryAfterS));
  res.setHeader("Cache-Control", "no-store");
  const error = verdict.status === 404 ? "not found" : verdict.status === 429 ? "too many attempts" : "unauthorized";
  res.status(verdict.status).json({ error });
};

/**
 * What the app's key gate (below) answers a request under /api: null to let it through, else
 * its refusal. GET /api/health was answered above; its other methods go on to the API's 404.
 * Asked twice for a request it turns away: before its body would be read, and to answer it.
 */
function apiRefusal(req: express.Request): { status: number; error: string } | null {
  if (req.path === "/health") return null;
  if (access.api.mode === "closed") return { status: 503, error: "not configured" };
  if (access.api.allows(req.get("x-api-key") ?? "")) return null;
  return { status: 401, error: "unauthorized" };
}

// A body is read only for a caller that the gate in front of its route lets in: the operator key
// for the provider checks, the app's key for the rest of the API (both below). Each gate's own
// test is asked here first, mounted as that gate is, so that it names the same requests; for the
// provider checks the first one decides. A caller a gate turns away never has a body of up to
// 256 KB read and parsed, and gets that gate's answer (401, 404, 429 or 503) even when its body
// is not JSON. Everyone else's body is parsed here, ahead of the rate limits, as it always was,
// so nothing they are answered changes.
app.get("/api/monitor/diag", (req, res, next) => {
  res.locals.readBody ??= operator.allows(req.get("x-track-admin") ?? "");
  next();
});
app.use("/api", (req, res, next) => {
  res.locals.readBody ??= apiRefusal(req) === null;
  next();
});
// Parse JSON bodies (POST /api/route-conditions sends the route polyline).
const jsonBody = express.json({ limit: "256kb" });
app.use((req, res, next) => (res.locals.readBody === false ? next() : jsonBody(req, res, next)));

const PORT = Number(process.env.PORT ?? 8787);

app.use("/api", apiLimit);

// Extra-strict per-IP limit on the one PAY-PER-CALL upstream (FlightAware AeroAPI).
// Tap-to-enrich is a deliberate, occasional user action, so a low ceiling here caps
// denial-of-wallet on the metered endpoint without throttling the cheap, cached
// aircraft feed. Mounted before the route handler so it runs first.
app.use(
  "/api/flight",
  rateLimit({
    windowMs: 60_000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
  })
);

// PUT /api/routes/:id builds a polyline by calling the metered Apple Maps API
// once per leg, so it's the other pay-per-call path. Give it the same strict
// per-IP ceiling as /api/flight (saving/listing routes is a rare user action, so
// 15/min is generous) to bound the worst-case Apple spend per client.
app.use(
  "/api/routes",
  rateLimit({
    windowMs: 60_000,
    max: 15,
    standardHeaders: true,
    legacyHeaders: false,
  })
);

// The provider checks, behind the operator key (operatorOnly, above).
app.get("/api/monitor/diag", operatorOnly, guarded(monitorDiag));

// The app's key (API_ACCESS_KEY), sent as X-API-Key: the app gets it from EXPO_PUBLIC_API_KEY
// when it is built. It ships inside the app, so anyone who has the app can read it: it keeps
// strangers off the paid look-ups, it is not real authentication, and the hourly caps are
// what bound the bill. Once it is set it is always required. With none set the API answers
// only in development mode; any other server answers 503 until it has a key, so that a
// server put on the internet without one does not pay for look-ups for anyone who finds it.
// GET /api/health always answers, for uptime checks. The key is compared in constant time
// (access.ts), so it cannot be worked out by timing the answers. What it answers is apiRefusal's.
app.use("/api", (req, res, next) => {
  const refusal = apiRefusal(req);
  if (refusal === null) return next();
  return res.status(refusal.status).json({ error: refusal.error });
});

// For async handlers that work on the request outside a try: Express 4 does not see a
// rejected promise, so without this the caller would never get an answer. The error handler
// at the end of this file answers instead.
function guarded(
  handler: (req: express.Request, res: express.Response) => Promise<unknown>
): express.RequestHandler {
  return (req, res, next) => {
    handler(req, res).catch(next);
  };
}

// A value from a JSON body may be an object, and Number() or String() of an object can throw
// ({"toString":1}). Anything that is not a plain value counts as not sent.
function plain(v: unknown): unknown {
  return typeof v === "object" ? undefined : v;
}

// The long answer of GET /api/health, which is registered ahead of everything that depends on
// the hostname. Uptime pings (Render, no key) get a bare liveness response there. The detailed
// per-provider remaining-quota + Waze budget numbers are only returned to an
// authenticated caller (the app sends the key) — leaking remaining quota to
// anyone lets them plan a denial-of-wallet against the metered upstreams.
function health(_req: express.Request, res: express.Response) {
  res.json({
    ok: true,
    providers: {
      adsbx: {
        configured: Boolean(process.env.RAPIDAPI_KEY),
        remainingThisHour: adsbxRemaining(),
      },
      aeroapi: {
        configured: Boolean(process.env.AEROAPI_KEY),
        remainingThisHour: aeroapiRemaining(),
      },
      applemaps: {
        configured: appleConfigured(),
        remainingThisHour: appleRemaining(),
      },
      planespotters: {
        configured: true,
        remainingThisHour: planespottersRemaining(),
      },
      routeConditions: {
        tomtom: {
          configured: tomtomConfigured(),
          remainingThisHour: tomtomRemaining(),
        },
        here: {
          configured: hereConfigured(),
          remainingThisHour: hereRemaining(),
        },
        waze: {
          enabled: wazeEnabled(),
          configured: wazeConfigured(),
          remainingThisHour: wazeRemaining(),
        },
      },
      traffic: {
        flow: {
          configured: tomtomFlowConfigured(),
          remainingThisHour: flowRemaining(),
        },
      },
      fuel: {
        configured: fuelConfigured(),
        remainingThisHour: fuelRemaining(),
      },
      weather: {
        configured: weatherConfigured(),
        remainingThisHour: weatherRemaining(),
        forecastHorizonDays: forecastHorizonDays(),
        climatologyCells: climatologySummary().cells,
        climatologyBins: climatologySummary().bins,
      },
      heat: { cells: heatStats().cells },
      wazeBudget: wazeBudgetStatus(),
      routeStats: { segments: routeStatsSummary().segments },
    },
  });
}

// Live aircraft within {radius} nm of {lat,lon} (the moving vehicle position).
app.get("/api/aircraft", async (req, res) => {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  const radius = parseRadiusNm(req.query.radius);
  if (!validLat(lat) || !validLon(lon)) {
    return res.status(400).json({
      error: "lat (-90..90) and lon (-180..180) query params are required",
    });
  }
  try {
    const { aircraft, cached, stale } = await fetchAircraft(lat, lon, radius);
    // One structured line per request so quota burn / cache effectiveness is
    // visible in Render logs (especially after the TTL change).
    console.log(
      `[aircraft] cached=${cached} stale=${stale} n=${aircraft.length} remaining=${adsbxRemaining()} r=${Math.round(
        radius
      )}`
    );
    // Passively feed the historical patrol-risk grid + police track detection — only
    // on fresh upstream data so the poll/cache cadence doesn't inflate counts.
    if (!cached) {
      recordAircraft(aircraft);
      feedTracks(aircraft);
    }
    // Trim the wire envelope: the app reads only `.aircraft` (and could use
    // `cached` for a "showing cached data" hint). center/radiusNm are values the
    // client supplied, `count` is derived from aircraft.length client-side, and
    // `stale` isn't modeled client-side — all were sent-and-ignored every poll.
    res.json({ cached, aircraft });
  } catch (e: any) {
    res.status(e.status ?? 500).json({ error: e.message ?? "upstream error" });
  }
});

// Aircraft photo (Planespotters, by ICAO hex) for the detail sheet.
app.get("/api/aircraft/:hex/photo", async (req, res) => {
  const hex = String(req.params.hex).trim();
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) {
    return res
      .status(400)
      .json({ error: "a 6-hex-digit ICAO address is required" });
  }
  try {
    const photo = await fetchPhoto(hex);
    if (!photo) return res.status(404).json({ error: "no photo" });
    res.json(photo);
  } catch (e: any) {
    res.status(e.status ?? 500).json({ error: e.message ?? "upstream error" });
  }
});

// On-demand enrichment for a single flight (called when the user taps a marker).
// Accepts the ident in the path or as ?ident= (query wins if both present).
app.get("/api/flight/:ident", async (req, res) => {
  const ident = cleanIdent(req.query.ident ?? req.params.ident);
  if (!ident) return res.status(400).json({ error: "valid ident required" });
  try {
    const detail = await fetchFlightDetail(ident);
    if (!detail)
      return res.status(404).json({ error: "no flight data found", ident });
    res.json(detail);
  } catch (e: any) {
    res.status(e.status ?? 500).json({ error: e.message ?? "upstream error" });
  }
});

// Apple Maps place search for the destination box (lat/lon bias optional).
app.get("/api/place/search", async (req, res) => {
  const q = String(req.query.q ?? "").trim();
  if (q.length < 2 || q.length > 256) {
    return res
      .status(400)
      .json({ error: "q must be between 2 and 256 characters" });
  }
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  const near = validLat(lat) && validLon(lon) ? { lat, lon } : undefined;
  try {
    const { results, cached } = await searchPlaces(q, near);
    res.json({ query: q, count: results.length, cached, results });
  } catch (e: any) {
    res.status(e.status ?? 500).json({ error: e.message ?? "upstream error" });
  }
});

// Apple Maps driving directions → polyline + distance/ETA for the route overlay.
// A coast-to-coast line has tens of thousands of points, megabytes of JSON. 4,000 leaves even
// that one about 0.7 mile between points on average, a few miles on long straights (Apple's
// own points are further apart there). The app's alerts measure to the points, and look 8 nm
// around each.
const MAX_LINE_POINTS = 4_000;
app.get("/api/directions", async (req, res) => {
  const olat = Number(req.query.olat);
  const olon = Number(req.query.olon);
  const dlat = Number(req.query.dlat);
  const dlon = Number(req.query.dlon);
  if (
    !validLat(olat) ||
    !validLon(olon) ||
    !validLat(dlat) ||
    !validLon(dlon)
  ) {
    return res.status(400).json({
      error:
        "olat/dlat (-90..90) and olon/dlon (-180..180) query params are required",
    });
  }
  const mode = parseMode(req.query.mode);
  try {
    const { route, cached } = await fetchDirections(
      { lat: olat, lon: olon },
      { lat: dlat, lon: dlon },
      mode
    );
    res.json({ cached, ...route, polyline: thinLine(route.polyline, MAX_LINE_POINTS) });
  } catch (e: any) {
    res.status(e.status ?? 500).json({ error: e.message ?? "upstream error" });
  }
});

// Optional alert-type filter shared by both route-conditions handlers. Returns
// the list unchanged when no valid kinds are given. Accepts a CSV string (GET
// query) or a string[]/CSV (POST body) of canonical IncidentKind values.
const VALID_KINDS = new Set([
  "accident",
  "jam",
  "closure",
  "roadworks",
  "hazard",
  "weather",
  "police",
  "event",
]);
function parseKinds(raw: unknown): Set<string> | null {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const set = new Set(
    list
      .map((s) => String(s).trim().toLowerCase())
      .filter((s) => VALID_KINDS.has(s))
  );
  return set.size ? set : null;
}
function filterByKinds(
  incidents: RoadIncident[],
  kinds: Set<string> | null
): RoadIncident[] {
  return kinds ? incidents.filter((i) => kinds.has(i.kind)) : incidents;
}
// Human-readable attribution for whatever providers actually contributed.
function attributionFor(sources: {
  tomtom: boolean;
  here: boolean;
  waze: boolean;
}): string[] {
  const a: string[] = [];
  if (sources.tomtom) a.push("TomTom");
  if (sources.here) a.push("HERE");
  // The same name as the Waze credit (credits.ts): the reports come through a reseller.
  if (sources.waze) a.push("Waze, through a third-party service");
  return a;
}

// Aggregated road incidents (TomTom + HERE + optional Waze) within a route's
// bounding box. Optional ?kinds=accident,police filters the normalized list.
app.get("/api/route-conditions", async (req, res) => {
  const minLat = Number(req.query.minLat);
  const minLon = Number(req.query.minLon);
  const maxLat = Number(req.query.maxLat);
  const maxLon = Number(req.query.maxLon);
  if (![minLat, minLon, maxLat, maxLon].every(Number.isFinite)) {
    return res.status(400).json({
      error: "minLat, minLon, maxLat, maxLon query params are required numbers",
    });
  }
  if (
    minLat < -90 ||
    maxLat > 90 ||
    minLon < -180 ||
    maxLon > 180 ||
    minLat > maxLat ||
    minLon > maxLon
  ) {
    return res.status(400).json({ error: "bounding box out of range" });
  }
  // Bound upstream cost — reject a pathologically large box (cross-country route).
  if (maxLat - minLat > 3 || maxLon - minLon > 3) {
    return res.status(400).json({ error: "bounding box too large" });
  }
  try {
    const kinds = parseKinds(req.query.kinds);
    const { incidents, sources, cached } = await fetchRouteIncidents({
      minLat,
      minLon,
      maxLat,
      maxLon,
    });
    const filtered = filterByKinds(incidents, kinds);
    console.log(
      `[route-conditions] inc=${filtered.length} cached=${cached} src=${
        sources.tomtom ? "t" : ""
      }${sources.here ? "h" : ""}${sources.waze ? "w" : ""}`
    );
    res.json({
      incidents: filtered,
      sources,
      attribution: attributionFor(sources),
    });
  } catch (e: any) {
    res.status(e.status ?? 500).json({ error: e.message ?? "upstream error" });
  }
});

// POST variant — send the route polyline; incidents are corridor-filtered to
// within ~1/4 mile of the actual route line server-side, so the app downloads
// only the relevant few. Body: { polyline: [{lat,lon}, ...] }.
app.post("/api/route-conditions", guarded(async (req, res) => {
  const poly = (req.body as any)?.polyline;
  if (!Array.isArray(poly) || poly.length < 2) {
    return res
      .status(400)
      .json({ error: "polyline (array of {lat,lon}) is required" });
  }
  const clean = poly
    .filter(
      (p: any) =>
        Number.isFinite(p?.lat) &&
        Number.isFinite(p?.lon) &&
        p.lat >= -90 &&
        p.lat <= 90 &&
        p.lon >= -180 &&
        p.lon <= 180
    )
    .map((p: any) => ({ lat: p.lat as number, lon: p.lon as number }));
  if (clean.length < 2) {
    return res.status(400).json({ error: "polyline has no valid points" });
  }
  // Cap point count: the corridor filter is O(incidents × points), so an
  // oversized polyline (the 256kb body allows thousands of points) is a CPU-DoS
  // vector on the single event loop. The app's downsampled routes are well under
  // this; 2000 is invisible to legitimate use.
  if (clean.length > 2000) {
    return res.status(400).json({ error: "polyline has too many points" });
  }
  // Bound upstream cost on the RAW route span (same 3° cap as the GET path) so a
  // garbage or cross-country polyline can't request an oversized upstream box and
  // burn TomTom/HERE quota on a guaranteed-useless call.
  let rMinLat = Infinity,
    rMinLon = Infinity,
    rMaxLat = -Infinity,
    rMaxLon = -Infinity;
  for (const p of clean) {
    if (p.lat < rMinLat) rMinLat = p.lat;
    if (p.lat > rMaxLat) rMaxLat = p.lat;
    if (p.lon < rMinLon) rMinLon = p.lon;
    if (p.lon > rMaxLon) rMaxLon = p.lon;
  }
  if (rMaxLat - rMinLat > 3 || rMaxLon - rMinLon > 3) {
    return res.status(400).json({ error: "route too large" });
  }
  const bbox = bboxFromPolyline(clean);
  try {
    const kinds = parseKinds((req.body as any)?.kinds);
    const { incidents, sources } = await fetchRouteIncidents(bbox);
    const onRoute = filterByKinds(filterToCorridor(incidents, clean), kinds);
    console.log(
      `[route-conditions] raw=${incidents.length} onRoute=${onRoute.length} src=${
        sources.tomtom ? "t" : ""
      }${sources.here ? "h" : ""}${sources.waze ? "w" : ""} pts=${clean.length}`
    );
    res.json({
      incidents: onRoute,
      sources,
      attribution: attributionFor(sources),
    });
  } catch (e: any) {
    res.status(e.status ?? 500).json({ error: e.message ?? "upstream error" });
  }
}));

// Gas stations along the active destination route (TomTom Search "Along Route").
// Body: { polyline: [{lat,lon}, ...], brands?: string[] | "csv" }. Same polyline
// validation + ≤3° span cap as /api/route-conditions. Optional brand filter keeps
// the marker count down server-side. Degrades to an empty list when Search isn't
// configured/enabled so the rest of the app is unaffected.
app.post("/api/route-fuel", guarded(async (req, res) => {
  const poly = (req.body as any)?.polyline;
  if (!Array.isArray(poly) || poly.length < 2) {
    return res
      .status(400)
      .json({ error: "polyline (array of {lat,lon}) is required" });
  }
  const clean = poly
    .filter(
      (p: any) =>
        Number.isFinite(p?.lat) &&
        Number.isFinite(p?.lon) &&
        p.lat >= -90 &&
        p.lat <= 90 &&
        p.lon >= -180 &&
        p.lon <= 180
    )
    .map((p: any) => ({ lat: p.lat as number, lon: p.lon as number }));
  if (clean.length < 2) {
    return res.status(400).json({ error: "polyline has no valid points" });
  }
  if (clean.length > 2000) {
    return res.status(400).json({ error: "polyline has too many points" });
  }
  let rMinLat = Infinity,
    rMinLon = Infinity,
    rMaxLat = -Infinity,
    rMaxLon = -Infinity;
  for (const p of clean) {
    if (p.lat < rMinLat) rMinLat = p.lat;
    if (p.lat > rMaxLat) rMaxLat = p.lat;
    if (p.lon < rMinLon) rMinLon = p.lon;
    if (p.lon > rMaxLon) rMaxLon = p.lon;
  }
  if (rMaxLat - rMinLat > 3 || rMaxLon - rMinLon > 3) {
    return res.status(400).json({ error: "route too large" });
  }
  const rawBrands = (req.body as any)?.brands;
  const brands: string[] = Array.isArray(rawBrands)
    ? rawBrands.filter((b: unknown) => typeof b === "string")
    : typeof rawBrands === "string"
      ? rawBrands.split(",")
      : [];
  try {
    const stations = await fetchFuelAlongRoute(clean, brands);
    console.log(
      `[route-fuel] stations=${stations.length} brands=${brands.length} pts=${clean.length} configured=${fuelConfigured()}`
    );
    res.json({ stations, configured: fuelConfigured() });
  } catch (e: any) {
    res.status(e.status ?? 500).json({ error: e.message ?? "upstream error" });
  }
}));

// Historical patrol-heat: a recent-rolling rate of Waze police sightings per cell, for
// a density overlay (colored by ABSOLUTE sightings/day) + a current-area risk readout.
// Read-only from the local in-memory grid (no upstream), so it's cheap and uncached.
// A zoomed-in request also kicks off a fire-and-forget viewport Waze sample so the area
// the user is looking at accumulates data (surfaces on the next refetch).
app.get("/api/aircraft-heat", (req, res) => {
  const minLat = Number(req.query.minLat);
  const minLon = Number(req.query.minLon);
  const maxLat = Number(req.query.maxLat);
  const maxLon = Number(req.query.maxLon);
  if (![minLat, minLon, maxLat, maxLon].every(Number.isFinite)) {
    return res.status(400).json({
      error: "minLat, minLon, maxLat, maxLon query params are required numbers",
    });
  }
  if (
    minLat < -90 ||
    maxLat > 90 ||
    minLon < -180 ||
    maxLon > 180 ||
    minLat > maxLat ||
    minLon > maxLon
  ) {
    return res.status(400).json({ error: "bounding box out of range" });
  }
  if (maxLat - minLat > 6 || maxLon - minLon > 6) {
    return res.status(400).json({ error: "bounding box too large" });
  }
  const bbox = { minLat, minLon, maxLat, maxLon };
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  const risk =
    Number.isFinite(lat) && Number.isFinite(lon)
      ? wazeRiskAt(lat, lon)
      : undefined;
  // Opportunistically sample Waze for the area being viewed (guarded: zoom + budget +
  // per-bbox cooldown inside the helper). Fire-and-forget so the response isn't blocked.
  void sampleWazeViewport(bbox);
  // riskOnly=1 → the caller only needs the current-cell risk readout (e.g. the very-
  // frequent-reports VOICE alert while the visual heat layer is OFF), so skip building the
  // whole cell grid and return an empty cells array. Avoids transferring the full
  // grid every ~2 min just to read one scalar. wazeRiskAt() above is a cheap lookup.
  if (String(req.query.riskOnly ?? "") === "1") {
    return res.json({ cells: [], max: 0, risk });
  }
  const { cells, max } = queryWazeHeat(bbox);
  res.json({ cells, max, risk });
});

// --- Saved monitored routes (≤3) + the police-presence overlay built from them ---

app.get("/api/routes", (_req, res) => {
  res.json({ routes: listRoutes(), max: MAX_ROUTES });
});

// Create/replace a route by waypoints; the server builds the polyline (per-leg Apple
// directions) and the monitor samples its corridor for police presence.
app.put("/api/routes/:id", guarded(async (req, res) => {
  const id = String(req.params.id).trim();
  if (!/^[\w-]{1,32}$/.test(id))
    return res.status(400).json({ error: "invalid route id" });
  const body = req.body as any;
  const name = (typeof body?.name === "string" ? body.name : id).slice(0, 80);
  const waypoints = Array.isArray(body?.waypoints)
    ? body.waypoints
        .filter(
          (w: any) =>
            Number.isFinite(w?.lat) &&
            Number.isFinite(w?.lon) &&
            w.lat >= -90 &&
            w.lat <= 90 &&
            w.lon >= -180 &&
            w.lon <= 180
        )
        .map((w: any) => ({ lat: w.lat as number, lon: w.lon as number }))
    : [];
  if (waypoints.length < 2)
    return res.status(400).json({ error: "at least 2 valid waypoints required" });
  // Cap the waypoint count BEFORE buildPolyline: it issues one metered Apple Maps
  // directions call per leg, so an uncapped list (a 256kb body holds thousands of
  // points) would fan a single request into thousands of paid calls and drain the
  // hourly Apple quota. A real saved route never needs more than a handful.
  if (waypoints.length > 25)
    return res.status(400).json({ error: "too many waypoints (max 25)" });
  if (!getRoute(id) && listRoutes().length >= MAX_ROUTES)
    return res.status(400).json({ error: `at most ${MAX_ROUTES} routes` });
  try {
    const { polyline, distanceMeters, durationSeconds } = await buildPolyline(
      waypoints
    );
    if (polyline.length < 2)
      return res.status(502).json({ error: "could not build a route polyline" });
    const r = upsertRoute({
      id,
      name,
      waypoints,
      polyline,
      distanceMeters,
      durationSeconds,
    });
    if (!r.ok) return res.status(400).json({ error: r.error });
    invalidateUnion();
    res.json({ route: r.route });
  } catch (e: any) {
    res.status(e.status ?? 500).json({ error: e.message ?? "route build failed" });
  }
}));

app.delete("/api/routes/:id", (req, res) => {
  const id = String(req.params.id).trim();
  const ok = deleteRoute(id);
  if (ok) {
    invalidateUnion();
    dropTrend(id);
  }
  res.json({ deleted: ok });
});

// Combined police-presence heat for a saved route's corridor + its detected events.
app.get("/api/route-police-presence", (req, res) => {
  const id = String(req.query.id ?? "").trim();
  const route = getRoute(id);
  if (!route) return res.status(404).json({ error: "route not found" });
  const bbox = bboxFromPolyline(route.polyline);
  // Waze reports count only while Waze is on and configured: the same test as the Waze
  // credit in GET /api/version, which the app reads to hide what is built from them.
  const { cells, max } = queryPolicePresence(bbox, undefined, wazeEnabled() && wazeConfigured());
  // Corridor-filter the heat cells to the route line (reuse the tested corridor math
  // by passing {lat,lon,intensity} as minimal incidents — it only reads lat/lon).
  const filtered = filterToCorridor(
    cells.map((c) => ({ lat: c.lat, lon: c.lon, intensity: c.intensity })) as any,
    route.polyline
  ) as unknown as { lat: number; lon: number; intensity: number }[];
  // The installed app draws the cells of all visible routes as one list and keys each circle by
  // its coordinates to three decimals. Routes share road, so one cell came from two of them
  // under one key, and the phone's map then kept circles it should have removed, thousands an
  // hour. So each route's cells are moved north by its place in the list: 0.002° (220 m, under
  // circles of 3.2 km) a place. The grid is 0.05° (heat.ts), 25 such steps, so the cells of the
  // first 25 routes never meet; a 26th starts again at 0 rather than move by a whole cell.
  const shift = (listRoutes().indexOf(route) % 25) * 0.002;
  res.json({
    cells: filtered.map((c) => ({ ...c, lat: c.lat + shift })),
    max,
    events: route.events,
  });
});

app.get("/api/monitor/status", (_req, res) => {
  res.json({
    monitor: monitorStatus(),
    waze: wazeBudgetStatus(),
    tracks: trackStats(),
    routes: listRoutes().length,
    routeStats: routeStatsSummary(),
    trends: trendsSummary(),
  });
});

// GET /api/monitor/diag: is each provider's data source working? Opened by the operator key
// alone (operatorOnly, above). It asks the providers live: TomTom Flow at a point on the first
// saved route and at the center of its 0.5° cell (a working key with a dead cell center proves
// the off-highway-coordinate bug; non-OK at both points means the key or the product), the
// same Flow with TOMTOM_KEY, TomTom incidents, a Visual Crossing history window and a Google
// route. Never a secret: about a key it says only whether it is set.
//
// Those look-ups go straight to the providers, past their caches and hourly caps, so the checks
// have a budget of their own: at most DIAG_CHECKS_PER_HOUR checks in a rolling hour really ask,
// a check being all of them together, so the bound on each provider is the same whatever else
// is configured. Past the budget the last check's results are shown again, with their time. A
// value that is not a whole number from 0 to 60 is taken as the default; 0 means never ask.
const DIAG_CHECKS_DEFAULT = 6;
const diagChecksSet = (process.env.DIAG_CHECKS_PER_HOUR ?? "").trim();
const DIAG_CHECKS = parseWhole(diagChecksSet, 0, 60) ?? DIAG_CHECKS_DEFAULT;
/** For the start-up log, when a value was set that could not be read. It never repeats the value. */
const diagChecksWarning =
  diagChecksSet !== "" && parseWhole(diagChecksSet, 0, 60) === null
    ? `DIAG_CHECKS_PER_HOUR is not a whole number from 0 to 60, so ${DIAG_CHECKS_DEFAULT} is used.`
    : null;
const diagBudget = new RateGuard(DIAG_CHECKS);

/** One check: what each look-up answered, where, and when. */
interface DiagRound {
  at: number;
  /** The requests it sent. */
  lookups: number;
  point: { lat: number; lon: number };
  center: { lat: number; lon: number };
  onRoute: FlowProbe;
  atCenter: FlowProbe;
  withPlainKey: FlowProbe;
  incident: TomTomProbe;
  /** null when Visual Crossing is not configured. */
  history: ({ start: string; end: string } & VcProbe) | null;
  google: GoogleProbe;
}

/** The last check that asked the providers: shown again while the budget is used up. */
let lastRound: DiagRound | null = null;

/** Every look-up of one check, at once, at `point` on a saved route whose line is `line`. */
async function diagRound(point: { lat: number; lon: number }, line: { lat: number; lon: number }[]): Promise<DiagRound> {
  const cell = Number(process.env.ROUTE_SAMPLE_CELL_DEG ?? 0.5);
  const centerOf = (v: number) => (Math.floor(v / cell) + 0.5) * cell;
  const center = { lat: centerOf(point.lat), lon: centerOf(point.lon) };
  // A 16-day historical window ~5 weeks back = one bin-year's worth of records, so the day
  // count tells how many records a single bin-year costs against the plan. A stuck-low
  // climatology coverage usually means Visual Crossing is over its daily record limit, and the
  // status here says so (429/401/200).
  const day = 86_400_000;
  const start = new Date(Date.now() - 40 * day).toISOString().slice(0, 10);
  const end = new Date(Date.now() - 25 * day).toISOString().slice(0, 10);
  const [onRoute, atCenter, withPlainKey, incident, history, google] = await Promise.all([
    flowProbe(point.lat, point.lon), // resolved key: TOMTOM_TRAFFIC_KEY || TOMTOM_KEY
    flowProbe(center.lat, center.lon),
    // Flow with TOMTOM_KEY explicitly. If this is 200 but the resolved probe above is 401, a
    // stale TOMTOM_TRAFFIC_KEY is the culprit: clear it.
    flowProbe(point.lat, point.lon, process.env.TOMTOM_KEY),
    // The same TOMTOM_KEY against the INCIDENT endpoint: is the key valid at all?
    tomtomIncidentProbe(point.lat, point.lon),
    vcConfigured() ? vcProbe(point.lat, point.lon, start, end).then((probe) => ({ start, end, ...probe })) : null,
    // Explains a null Google forward ETA directly: key not set, API not enabled, referrer
    // blocked, billing.
    googleProbe(line[0], line[line.length - 1]),
  ]);
  // A probe that is configured has sent its request; one that is not has sent nothing.
  const lookups = [onRoute, atCenter, withPlainKey, incident, history, google].filter((probe) => probe?.configured).length;
  return { at: Date.now(), lookups, point, center, onRoute, atCenter, withPlainKey, incident, history, google };
}

async function monitorDiag(req: express.Request, res: express.Response): Promise<void> {
  // HEAD gets the answer's headers and no body. A check spends paid look-ups and the hour's
  // budget, and nobody would see what it found, so none is run for it.
  if (req.method === "HEAD") {
    res.setHeader("Cache-Control", "no-store");
    res.type("json").end();
    return;
  }
  const r = listRoutes()[0];
  // The saved-routes file is read as it is, so a route in it may have no usable line. This
  // page is for finding out what is wrong, so it must answer all the same.
  const line = Array.isArray(r?.polyline) ? r.polyline : [];
  const usable = (p: any) => Number.isFinite(p?.lat) && Number.isFinite(p?.lon);
  const middle = line[Math.floor(line.length / 2)];
  const mid = usable(middle) ? { lat: middle.lat as number, lon: middle.lon as number } : undefined;
  const attempt = (part: () => unknown): unknown => {
    try {
      return part();
    } catch (e: any) {
      return { error: redactSecrets(String(e?.message ?? e)).slice(0, 200) };
    }
  };

  // The look-ups: asked now, shown from the last check, or not there at all. A check with no
  // provider configured asks nobody (each probe answers "not configured" by itself), so it
  // uses none of the budget and is not kept.
  const willSend =
    (tomtomFlowConfigured() ? 3 : 0) + (tomtomConfigured() ? 1 : 0) + (vcConfigured() ? 1 : 0) + (googleRoutesConfigured() ? 1 : 0);
  let round: DiagRound | null = null;
  let ran = false;
  let note: string | null = null;
  if (mid && (willSend === 0 || diagBudget.tryConsume())) {
    round = await diagRound(mid, line);
    if (willSend > 0) lastRound = round;
    ran = true;
  } else if (mid) {
    round = lastRound;
    note =
      DIAG_CHECKS === 0
        ? "Live checks are switched off (DIAG_CHECKS_PER_HOUR=0)."
        : "The hourly limit on live checks is used up. These are the results of the last check.";
  }

  const out: any = {
    traffic: {
      configured: tomtomFlowConfigured(),
      flowRemaining: flowRemaining(),
      onRoutePoint: round ? { ...round.point, ...round.onRoute } : null,
      cellCenterPoint: round ? { ...round.center, ...round.atCenter } : null,
    },
  };
  if (round) out.traffic.flowWithTomtomKey = round.withPlainKey; // forces TOMTOM_KEY for Flow
  if (!mid) {
    out.traffic.note = r
      ? "the first saved route has no line to sample a point from"
      : "no saved routes to sample a point from";
  }
  out.tomtomKeyConfig = tomtomKeyDiag(); // which keys are set (and nothing else about them): explains 401s
  if (round) out.tomtomIncidentKey = round.incident; // does TOMTOM_KEY work for incidents?

  // --- Weather (Visual Crossing) ---
  const climo = climatologySummary();
  out.weather = {
    configured: vcConfigured(),
    vcRemainingHour: vcRemaining(),
    climatologyCells: climo.cells,
    climatologyBins: climo.bins,
    horizonDays: forecastHorizonDays(),
    historyProbe: round?.history ?? null,
    // Live-forecast cache: how many route cells hold a forecast, what the warmer may still
    // fetch this hour, and how its fetches have gone since boot (`records` is Visual
    // Crossing's own queryCost total — the real spend against the plan). Read fresh every time.
    forecast: forecastStatus(),
  };

  // --- ETA calibration (learned inflation slopes vs the uncalibrated env defaults) ---
  // `usingDefaults:true` = still on the guesses (not enough real runs yet); the row counts
  // show how the ground-truth set is filling in (observed) vs the excluded self-predictions.
  const allProx = allTripProxies();
  out.etaCalibration = {
    ...etaCalibrationStatus(),
    observedRows: observedTripProxies().length,
    modelRows: allProx.filter((t) => t.source === "model").length,
    totalRows: allProx.length,
    // Run-feedback is a VALIDATION BACKSTOP, not the engine: the live ETA is driven by measured
    // speed (A1, etaDelayMeasured) + the forward external ETA. These inflations only affect the
    // transitional binary fallback for segments without measured TTI yet.
    role: "validation-backstop",
  };

  // --- External ETA baseline (Google primary / Apple cross-check): our factor vs a third
  // party, banded. "alert" = big disagreement → investigate the factor/baseline. ---
  out.etaExternal = attempt(externalEtaDiag);

  // --- Data readiness: how well the measured-speed model is filling in toward the run, per
  // route + per time-of-day bucket (watch ttiCoverage/ttiConfidence rise over the months). ---
  out.readiness = attempt(routeReadiness);

  // --- Google Routes key probe (see diagRound) ---
  out.googleProbe = round
    ? round.google
    : {
        configured: googleRoutesConfigured(),
        ok: false,
        status: null,
        note: note ?? (r ? "the first saved route has no line" : "no saved routes"),
      };

  // --- Incident DELAY provider. TomTom is the only incident feed that reports a delay
  // figure (HERE has none), so eta.incidentDelaySec is only as good as TomTom's incident
  // API. `probe` is the incident look-up of the check shown (diagRound); `feed` is what the
  // server's real calls have done since boot; `samples` sets every incident sample beside the
  // ones that carried a delay reading — a gap that keeps widening means the feed is missing
  // from the samples. ---
  const tomtomFeed = incidentFeedHealth().tomtom;
  const stats = routeStatsSummary();
  out.incidentDelay = {
    provider: "tomtom",
    configured: tomtomConfigured(),
    probe: out.tomtomIncidentKey ?? null,
    feed: tomtomFeed,
    samples: { incident: stats.incidentSamples, withDelay: stats.incidentDelaySamples },
  };

  // --- Accident / roadworks rates when a feed is missing. A sample only one of the two
  // feeds answered counts for that feed's detection share: the fraction of the pair's hits
  // that feed itself reports, learned from the samples where both answered (`twoFeedHits`
  // of them so far). A share of 1 beside few twoFeedHits is the starting assumption, not a
  // finding. ---
  out.incidentRates = { detection: detectionSummary() };

  // --- Named provider-health flags, so a Flow entitlement lapse or VC overage shows as a
  // specific cause (not just "still gathering"). Worked out from the results shown above. ---
  out.health = {
    trafficFlowDown:
      Boolean(out.traffic?.configured) && out.traffic?.onRoutePoint?.ok === false,
    weatherQuotaExceeded: out.weather?.historyProbe?.status === 429,
    // The delay feed is configured but not answering (the incident look-up shown failed; with
    // none to show, its most recent real call did). While true, incident samples still
    // feed the accident/construction rates but the mean delay is frozen, not updated.
    incidentDelayProviderDown:
      tomtomConfigured() &&
      (out.tomtomIncidentKey
        ? out.tomtomIncidentKey.ok === false
        : (tomtomFeed.lastFailAt ?? 0) > (tomtomFeed.lastOkAt ?? 0)),
  };

  // --- The live checks themselves: whether this request asked the providers, when the results
  // shown were obtained, and what is left of the hour's budget. ---
  out.probes = {
    ran,
    at: round?.at ?? null,
    lookups: round?.lookups ?? 0,
    checksPerHour: DIAG_CHECKS,
    checksLeft: diagBudget.remaining,
    note,
  };

  // --- Who the server takes the caller to be, for checking TRUST_PROXY: `address` must be the
  // operator's own public address. ---
  const forwarded = req.get("x-forwarded-for") ?? "";
  out.caller = {
    address: req.ip ?? null,
    forwardedFor: forwarded.split(",").filter((part) => part.trim() !== "").length,
    trustedHops: proxy.hops,
  };

  res.setHeader("Cache-Control", "no-store");
  res.json(out);
}

// Rank the saved routes by a RATE-based, confidence-weighted police-risk score — the
// "heat map informs a real-time route" payoff. Reads accumulated sample stats only.
app.get("/api/route-recommendation", (req, res) => {
  // Optional time-of-day weighting: ?departISO=<ISO time>. When present, each route's
  // scores reflect the activity bucket the traveler will be in passing each segment
  // (falling back to the flat rate where a bucket is still sparse).
  const departISO =
    typeof req.query.departISO === "string" ? req.query.departISO : undefined;
  // Optional weighting profile: ?profile=time|balanced|radar (default = env default).
  const profile =
    typeof req.query.profile === "string" ? req.query.profile : undefined;
  // Warm the weather climatology + forecast for this trip window (fire-and-forget so
  // the response stays fast; weather fills in over the next call or two like sampling).
  warmWeatherForRoutes(departISO).catch(() => {});
  // Warm the FORWARD external ETA (Google primary, Apple cross-check) for this exact departure
  // — the strongest signal for a fixed future date. Fire-and-forget + freshness-guarded, so it
  // populates the blend for the next request without slowing this one.
  warmExternalEtas(departISO).catch(() => {});
  const ranked = scoreAllSavedRoutes({ departISO, profile });
  const routes = ranked.map((r) => ({
    id: r.id,
    name: r.name,
    distanceMeters: r.distanceMeters,
    // --- unchanged POLICE fields (existing client keeps working) ---
    scoreIndex: r.scoreIndex, // 0–100, lower = safer
    expectedEncounters: r.expectedEncounters,
    score: r.expectedEncounters, // back-compat with the current client field
    confidence: r.confidence,
    confidenceLabel: r.confidenceLabel,
    coverage: r.coverage,
    samples: { air: r.airSamples, ground: r.groundSamples },
    hits: { air: r.airHits, ground: r.groundHits },
    rate: { air: r.rateAir, ground: r.rateGround },
    segCount: r.segCount,
    sampledSegCount: r.sampledSegCount,
    // --- additive: per-axis + aggregate (+ whether time-weighted) ---
    timed: r.timed,
    axes: r.axes,
    overall: r.overall,
    // Dimensionless ETA multiplier (≥ 1) for the app's time/fuel + live-run predictions.
    eta: r.eta,
  }));
  res.json({
    routes,
    recommended: routes[0]?.id ?? null, // now ranked by overall.scoreIndex
    timed: Boolean(departISO),
    profile: resolveProfile(profile),
    weights: resolveWeights(profile),
    // Is this answer built on the live forecast yet? The per-route detail is under
    // routes[].axes.weather.forecast; this is the least-settled route's status, so a client
    // can simply re-ask while it reads "loading".
    forecast: {
      ...rollUpForecast(
        ranked.map((r) => r.axes.weather.forecast),
        weatherConfigured()
      ),
      horizonDays: forecastHorizonDays(),
    },
    // Reference figures from public records of past runs on this route (pace, elapsed time,
    // fuel stops) and the band an estimate is checked against. Reference only: the planner
    // asks for the user's own pace and assumes none.
    cannonballPriors: cannonballPriors(),
  });
});

// Daily-trend time series for a route + an overall ↑/↓/flat verdict.
app.get("/api/route-trend", (req, res) => {
  const id = String(req.query.id ?? "").trim();
  if (!getRoute(id)) return res.status(404).json({ error: "route not found" });
  res.json(getTrend(id));
});

// Plausibility band for an ingested run's Travel-Time Index (observed ÷ free-flow): reject
// twice-as-fast-as-free-flow (GPS/clock garbage) and >5× (a paused/abandoned run logged as
// complete). Env-tunable.
const OBS_TTI_MIN = Number(process.env.ROUTE_OBS_TTI_MIN ?? 0.5);
const OBS_TTI_MAX = Number(process.env.ROUTE_OBS_TTI_MAX ?? 5);
const METERS_PER_MILE = 1609.344;

// Ingest a REAL measured run (the Cannonball tracker POSTs observed elapsed time + distance
// for the route it followed, at run end). This is the GROUND-TRUTH label the ETA calibrator
// trains on — kept distinct (source:"observed") from the monitor's own predicted "model"
// rows. The free-flow baseline is the SERVER's authority: derived from the route's stored
// Apple `durationSeconds` scaled by the driven fraction (so partial runs still yield a valid
// TTI), unless the client sends an explicit `freeFlowSec`. Pairs the model's traffic/weather
// contributions at ingest so the calibrator can regress observed TTI on them.
app.post("/api/route-observation", (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const routeId = String(plain(b.routeId) ?? "").trim();
  const route = routeId ? getRoute(routeId) : undefined;
  if (!route) return res.status(404).json({ error: "route not found" });
  const observedSec = Number(plain(b.observedSec));
  if (!Number.isFinite(observedSec) || !(observedSec > 0))
    return res
      .status(400)
      .json({ error: "observedSec must be a finite positive number" });
  const milesN = Number(plain(b.miles));
  const miles = Number.isFinite(milesN) && milesN >= 0 ? milesN : undefined;
  // Free-flow baseline: explicit value wins; else derive from the route's Apple duration ×
  // the fraction of its distance actually driven (needs `miles` and a stored duration).
  let freeFlowSec = Number(plain(b.freeFlowSec));
  if (!Number.isFinite(freeFlowSec) || !(freeFlowSec > 0)) {
    const dur = Number(route.durationSeconds);
    const dist = Number(route.distanceMeters);
    if (!(dur > 0) || !(dist > 0) || miles == null || !(miles > 0))
      return res.status(422).json({
        error:
          "cannot derive free-flow time: send freeFlowSec, or miles for a route with a stored duration",
      });
    freeFlowSec = dur * Math.min(1, (miles * METERS_PER_MILE) / dist);
  }
  if (!(freeFlowSec > 0))
    return res.status(422).json({ error: "derived free-flow time is not positive" });
  const tti = observedSec / freeFlowSec;
  if (tti < OBS_TTI_MIN || tti > OBS_TTI_MAX)
    return res
      .status(422)
      .json({ error: `implausible TTI ${tti.toFixed(2)} (expected ${OBS_TTI_MIN}–${OBS_TTI_MAX})` });
  const departISO = typeof b.departISO === "string" ? b.departISO : undefined;
  // Sanitize optional per-segment splits (drop malformed entries; cap the array).
  let splits: { key: string; observedSec: number; freeFlowSec: number }[] | undefined;
  if (Array.isArray(b.splits)) {
    splits = (b.splits as any[])
      .map((s) => ({
        key: String(plain(s?.key) ?? ""),
        observedSec: Number(plain(s?.observedSec)),
        freeFlowSec: Number(plain(s?.freeFlowSec)),
      }))
      .filter((s) => s.key && s.observedSec > 0 && s.freeFlowSec > 0)
      .slice(0, 500);
    if (!splits.length) splits = undefined;
  }
  // Pair the model's decomposition under the trip's own conditions (same departISO) so the
  // calibrator regresses observed TTI on the model's traffic/weather contributions.
  let tC: number | undefined;
  let wC: number | undefined;
  try {
    const row = scoreAllSavedRoutes({ departISO }).find((r) => r.id === routeId);
    if (row?.eta) {
      tC = row.eta.trafficContribution;
      wC = row.eta.weatherContribution;
    }
  } catch {
    /* best-effort: the calibrator can still use the observed TTI without the pairing */
  }
  recordTripProxy(routeId, freeFlowSec, observedSec, departISO, "observed", {
    miles,
    tC,
    wC,
    splits,
  });
  res.json({ ok: true, tti, source: "observed" });
});

// Server version + changelog. Behind the API-key gate (the app sends the key);
// the app diffs serverVersion against the version it last saw to decide whether to
// show a "What's New" card — so a backend-only deploy still surfaces its notes.
// `credits`: the providers this server is set up to use, for the app's "Data sources and
// licences" screen (credits.ts). Worked out on every call, as the settings are read.
app.get("/api/version", (_req, res) => {
  const credits = creditsFor({
    adsbx: Boolean(process.env.RAPIDAPI_KEY),
    aeroapi: Boolean(process.env.AEROAPI_KEY),
    appleMaps: appleConfigured(),
    tomtom: tomtomConfigured() || tomtomFlowConfigured() || fuelConfigured(),
    here: hereConfigured(),
    waze: wazeEnabled() && wazeConfigured(),
    weather: weatherConfigured(),
    googleRoutes: googleRoutesConfigured(),
  });
  res.json({ serverVersion: SERVER_VERSION, changelog: SERVER_CHANGELOG, credits });
});

// Unknown /api path → JSON 404 (Express's default is an HTML "Cannot GET …"
// page, inconsistent with this JSON API).
app.use("/api", (_req, res) => {
  res.status(404).json({ error: "not found" });
});

// Final error handler. Turns body-parser failures (malformed JSON, oversized
// body) into clean JSON and ensures no stack/internal detail ever reaches the
// client. Must be registered last and take 4 args to be treated as an error
// handler by Express.
app.use(
  (
    err: any,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    if (err?.type === "entity.parse.failed" || err instanceof SyntaxError) {
      return res.status(400).json({ error: "invalid JSON body" });
    }
    if (err?.type === "entity.too.large") {
      return res.status(413).json({ error: "request body too large" });
    }
    console.error(`[unhandled] ${redactSecrets(String(err?.message ?? err))}`);
    res.status(typeof err?.status === "number" ? err.status : 500).json({
      error: "internal error",
    });
  }
);

function lanAddress(): string {
  for (const iface of Object.values(networkInterfaces())) {
    for (const net of iface ?? []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return "localhost";
}

const planeAlert = loadPlaneAlertDb();

const server = app.listen(PORT, () => {
  const lan = lanAddress();
  console.log(`CannonballTracker proxy listening:`);
  console.log(`  local:  http://localhost:${PORT}`);
  console.log(`  phone:  http://${lan}:${PORT}   (must be on the same Wi-Fi)`);
  console.log(`  ✈ plane-alert DB: ${planeAlert.entries} aircraft tagged`);
  console.log(
    `  ADSBExchange key: ${process.env.RAPIDAPI_KEY ? "configured" : "MISSING — set RAPIDAPI_KEY in server/.env"}`
  );
  console.log(
    `  AeroAPI key:      ${process.env.AEROAPI_KEY ? "configured" : "(not set — tap-to-enrich route details disabled)"}`
  );
  console.log(
    `  Apple Maps:       ${
      !appleConfigured()
        ? "(not set — destination search / route overlay disabled)"
        : applePemValid()
          ? "configured"
          : "⚠ configured but PRIVATE KEY is malformed (escape newlines as \\n)"
    }`
  );
  // Who may use this server. Never a key, nor the length of one.
  console.log(
    `  Mode:             ${
      access.dev
        ? "development: with no key set, anyone who can reach this computer may use the API and upload"
        : "deployment (NODE_ENV is not development or test): nothing answers without a key"
    }`
  );
  console.log(
    `  API key:          ${
      access.api.mode === "key"
        ? "required (the app sends it as X-API-Key)"
        : access.api.mode === "open"
          ? "⚠ none: the API answers without a key (development mode)"
          : '⚠ NOT SET: every /api request gets 503 "not configured". Set API_ACCESS_KEY (on your own computer, "npm run dev" runs without one).'
    }`
  );
  console.log(
    `  Operator key:     ${
      operator.ready
        ? "set"
        : `not set: the admin commands and /api/monitor/diag answer 404. Set TRACK_ADMIN_KEY (${OPERATOR_KEY_MIN} characters or more).`
    }`
  );
  console.log(
    `  Proxies trusted:  ${proxy.hops} (TRUST_PROXY)${proxy.hops === 0 ? ": this server is reached directly" : ""}`
  );
  for (const warning of [proxy.warning, ...access.warnings, diagChecksWarning]) if (warning) console.log(`  ⚠ ${warning}`);
  console.log(`  Live tracker:     ${trackStatus}`);
  // The warning that goes with Waze reports, printed only when they are switched on and
  // configured: the same test as the Waze credit in GET /api/version.
  if (wazeEnabled() && wazeConfigured()) console.log(`  Waze reports:     on. ${WAZE_NOTICE}`);
  // Verify the upstream right away so problems surface here, not in the app.
  selfCheck().then((r) =>
    console.log(r.ok ? `  ✅ ADSBExchange: ${r.detail}` : `  ❌ ADSBExchange: ${r.detail}`)
  );
  startMonitor();
});

// Render's proxy keeps its connections to us open and reuses them. Node closes an idle one
// after 5 seconds; a request the proxy sends at that moment fails, and the visitor sees a
// 502. Render's advice is 120 s, with headersTimeout a little above it.
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;
