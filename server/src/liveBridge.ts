/**
 * Live tracker — doors for two free GPS apps: OwnTracks (in HTTP mode) and Traccar Client.
 *
 * The project's own app speaks the frozen upload format (liveTypes.ts, section 1). These two apps
 * do not. This module reads what each of them sends and turns it into that same format, so that
 * liveHttp.ts can put it through the very steps an upload from the app goes through
 * (validateIngest, the store, approval, the engines).
 *
 * Pure functions only: no I/O, no clock, nothing of Express. What is read here is only what looks
 * usable; liveSanitize.ts has the last word on every point, as it has for the app.
 *
 * Units, as the apps' own code and documents give them:
 *   OwnTracks                 tst seconds, vel km/h (whole), cog degrees, acc metres
 *   Traccar Client            timestamp seconds, speed knots, bearing degrees, accuracy metres
 *   Traccar Client 9 (JSON)   timestamp an ISO text, speed m/s, heading degrees, accuracy metres
 *
 * ───────────────────────────── settings for each app ─────────────────────────────
 *
 * What a deployer gives each phone. YOUR-SERVER is the server's address. THE-UPLOAD-KEY is
 * TRACK_INGEST_KEY: 32 or more letters and digits (openssl rand -hex 32). These doors take that
 * key and no other. Without it they answer 503, and the phones keep what they have.
 *
 * OwnTracks (iPhone and Android), its connection settings:
 *   Mode             HTTP
 *   URL              https://YOUR-SERVER/api/track/owntracks
 *   Authentication   on, on an iPhone (Android signs in whenever a user name and password are set)
 *   User name        a name of your own, different on every phone (van-front). Required: without
 *                    one the server answers 401.
 *   Password         THE-UPLOAD-KEY
 *   Device ID        anything (phone). Keep it once the phone is approved: a new name is a new phone.
 *   Tracker ID       any two letters
 *   Encryption key   empty. An encrypted message cannot be read here.
 *   Monitoring       Move. The other modes go quiet while the car stands.
 *   On an iPhone     locatorInterval 10 and locatorDisplacement 500 (the iPhone's Settings, under
 *                    OwnTracks): a position every 10 seconds. Android in Move mode asks for a fix
 *                    every 10 seconds by itself.
 * Put the user name and the password in the app's own fields, not in the URL. Or set all of it
 * with one link, which the operator page's "Set up a phone" makes (public/track/phone-setup.js):
 * the configuration below in Base64, its "+", "/" and "=" percent-encoded, since OwnTracks for
 * Android reads a "+" in the link as a space:
 *   {"_type":"configuration","mode":3,"url":"https://YOUR-SERVER/api/track/owntracks","auth":true,
 *    "username":"van-front","password":"THE-UPLOAD-KEY","deviceId":"phone","tid":"VF",
 *    "monitoring":2,"moveModeLocatorInterval":10,"locatorInterval":10,"locatorDisplacement":500,
 *    "pegLocatorFastestIntervalToInterval":true}
 *   owntracks:///config?inline=<that Base64, percent-encoded>
 * OwnTracks for Android 2.6.0 and later loads such a link only once "Settings, Advanced" allows
 * it. The link holds the key: send it to the crew only.
 *
 * Traccar Client (iPhone and Android), its settings:
 *   Server URL                           https://YOUR-SERVER/api/track/traccar/THE-UPLOAD-KEY
 *   Device identifier                    the number the app made, or a name of your own
 *                                        (van-rear). Keep it once the phone is approved: a new
 *                                        one is a new phone.
 *   Location accuracy                    Highest
 *   Interval (seconds)                   10
 *   Distance (meters)                    0
 *   Advanced settings: Stop detection    off. With it on, the app goes quiet while the car stands.
 *   Advanced settings: Offline buffering on (as it comes)
 *   Continuous tracking                  on (on the main screen)
 * Or scan one QR code made of this address with the app's own scanner (Settings, the QR symbol);
 * the operator page draws it. The scanner keeps the address up to the key as the server URL and
 * takes the query as settings, so the name in it becomes the device identifier:
 *   https://YOUR-SERVER/api/track/traccar/THE-UPLOAD-KEY?id=van-rear&accuracy=highest&interval=10&distance=0&angle=0&heartbeat=0&stop_detection=false&buffer=true&wakelock=true
 * This app can carry the key only in its address. So the key is in the hosting company's request
 * log and on the app's main screen. It opens uploads and nothing else; change it if it gets out
 * (every such phone is then a new phone, to be approved again).
 *
 * Both apps: location "Always" ("Allow all the time") and precise; battery saving off for the
 * app; the phone on a charger. Once it reports, the phone is on the operator page under "Phones",
 * with its name at the front of a long id: approve it. Nothing a phone sends before it is
 * approved is kept, except while the public window is open: then it holds its positions until
 * it is approved. These apps have no Start button and do not know who drives: set the start
 * before the public window opens, press "Start now" as the car leaves, and "Set driver" at every
 * change.
 *
 * Try a door without a phone (X-Track-Result says what became of the message):
 *   curl -i -u van-front:THE-UPLOAD-KEY -H 'X-Limit-D: phone' \
 *     -d '{"_type":"location","lat":40.7128,"lon":-74.006,"tst":'$(date +%s)',"acc":8,"tid":"VF"}' \
 *     https://YOUR-SERVER/api/track/owntracks
 *   curl -i -d "id=van-rear&lat=40.7128&lon=-74.006&timestamp=$(date +%s)&accuracy=8" \
 *     https://YOUR-SERVER/api/track/traccar/THE-UPLOAD-KEY
 */
import crypto from "node:crypto";
import { MAX_POINTS } from "./liveSanitize.js";
import type { IngestBody, WirePoint } from "./liveTypes.js";

export type BridgeApp = "owntracks" | "traccar";

/** How the operator's tools name such a phone, and how they tell one from the project's app. */
export const BRIDGE_APPS: Readonly<Record<BridgeApp, string>> = { owntracks: "OwnTracks", traccar: "Traccar Client" };

/** The first letters of a bridged phone's device id: the operator reads the app off the id. */
const PREFIX: Readonly<Record<BridgeApp, string>> = { owntracks: "ot", traccar: "tc" };

/** A name a phone gives itself is cut to this many characters before it is used. */
const NAME_MAX = 64;

const KMH_TO_MPS = 1 / 3.6;
/** One knot is 1852 m an hour. */
const KNOT_TO_MPS = 1852 / 3600;

/** What one request from such an app comes to. */
export interface BridgeRead {
  /** The name the phone gives itself in the message (Traccar Client's id); null when it gives none. */
  id: string | null;
  /** OwnTracks: the device part of the message's topic, and its tracker id, when it has them. */
  topicDevice: string | null;
  tid: string | null;
  /** Positions that look usable, as wire points. */
  pts: WirePoint[];
  /** Messages that show the phone is alive but hold no position to keep. */
  beats: number;
  /** Messages nothing could be made of. */
  ignored: number;
  /** OwnTracks messages whose payload is encrypted: alive, but unreadable here. */
  encrypted: number;
}

function emptyRead(): BridgeRead {
  return { id: null, topicDevice: null, tid: null, pts: [], beats: 0, ignored: 0, encrypted: 0 };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** A name as a phone gives it: one line, no control characters, at most NAME_MAX characters; null when nothing is left. */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const name = Array.from(String(raw).replace(/\p{C}/gu, "").trim()).slice(0, NAME_MAX).join("");
  return name === "" ? null : name;
}

/** JSON text as these apps send it. A byte-order mark in front would make JSON.parse fail. */
function parseJson(body: Buffer): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(body.toString("utf8").replace(/^\uFEFF/, "")) };
  } catch {
    return { ok: false };
  }
}

// ───────────────────────────── who is asking ─────────────────────────────

/** The user and password of an "Authorization: Basic ..." header; null when it is not one. */
export function basicAuth(header: string | undefined): { user: string; password: string } | null {
  const m = /^\s*basic\s+([A-Za-z0-9+/=_-]+)\s*$/i.exec(header ?? "");
  if (!m) return null;
  // Byte for byte (latin1): what Android's HTTP library writes. Any key of ASCII reads the same either way.
  const text = Buffer.from(m[1], "base64").toString("latin1");
  const colon = text.indexOf(":");
  if (colon === -1) return null;
  return { user: text.slice(0, colon), password: text.slice(colon + 1) };
}

/** The token of an "Authorization: Bearer ..." header; null when it is not one. */
export function bearerToken(header: string | undefined): string | null {
  const m = /^\s*bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return m ? m[1] : null;
}

/**
 * The key Traccar Client carries as the last part of its address (/api/track/traccar/<key>).
 * null when the address carries none. "" when it carries one that cannot be read (a broken
 * percent sign): that is no key at all, so the caller answers it as a wrong one, never 400.
 */
export function traccarPathKey(path: string): string | null {
  const m = /^\/api\/track\/traccar\/([^/]+)\/?$/i.exec(path);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return "";
  }
}

/** A key that can be written into a web address as it is: letters, digits and . _ ~ - only. */
export function keyFitsAddress(key: string): boolean {
  return /^[A-Za-z0-9._~-]+$/.test(key);
}

/**
 * The device id of a bridged phone. Stable for one phone: the same key, app and names always
 * give the same id, and nothing is stored for it. Different for every other phone. Within the
 * server's id rule (16..64 of [A-Za-z0-9_-]). And not to be worked out from anything public: the
 * tail is an HMAC under the upload key, so someone who holds only the app's key cannot upload as
 * an approved bridged phone through the app's route. The head is the phone's own name cut down,
 * so that the operator can tell the entries apart; it is not what makes the id unique.
 */
export function bridgeDeviceId(key: string, app: BridgeApp, identity: string): string {
  const mac = crypto.createHmac("sha256", key).update(`bridge-device-v1\n${app}\n${identity}`).digest("hex").slice(0, 32);
  const slug = identity
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 16)
    .replace(/-+$/, "");
  return `${PREFIX[app]}-${slug === "" ? "" : `${slug}-`}${mac}`;
}

/**
 * The upload as the app's own would be: one message, sharing, no run, no driver, no health. The
 * send time is the server's clock, as these apps give none; so each message is the newest news
 * about its phone, which is right, as it says nothing of the phone's own state.
 */
export function bridgeBody(dev: string, app: BridgeApp, at: number, pts: WirePoint[]): IngestBody {
  return { v: 1, dev, app, sentAt: at, share: true, run: null, driver: null, pts, head: null };
}

// ───────────────────────────── OwnTracks ─────────────────────────────

/** OwnTracks message types that say "this phone is alive" and nothing the tracker keeps. */
const OWNTRACKS_BEATS: ReadonlySet<string> = new Set([
  "transition",
  "waypoint",
  "waypoints",
  "card",
  "status",
  "steps",
  "beacon",
  "request",
  "configuration",
  "cmd",
]);

/** One OwnTracks `_type: "location"` as a wire point, or null when it has no usable time and place. */
export function owntracksPoint(m: Record<string, unknown>): WirePoint | null {
  if (!isNum(m.tst) || m.tst <= 0 || !isNum(m.lat) || !isNum(m.lon)) return null;
  // The apps leave vel, cog and acc out when they are zero: absent means "not said".
  const speed = isNum(m.vel) && m.vel >= 0 ? m.vel * KMH_TO_MPS : null;
  const accuracy = isNum(m.acc) && m.acc !== 0 ? m.acc : null;
  const heading = isNum(m.cog) ? m.cog : null;
  return [Math.round(m.tst * 1000), m.lat, m.lon, speed, accuracy, heading, 0];
}

/** Read the body of one OwnTracks HTTP request: one message, or (not seen from the apps) an array of them. */
export function readOwnTracks(body: Buffer): BridgeRead {
  const out = emptyRead();
  // "It is best to ignore zero-length payloads" (the OwnTracks documents): not even counted.
  if (body.length === 0) return out;
  const parsed = parseJson(body);
  if (!parsed.ok) {
    out.ignored++;
    return out;
  }
  const messages = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
  for (const m of messages.slice(0, MAX_POINTS)) {
    if (!isObject(m) || typeof m._type !== "string") {
      out.ignored++;
      continue;
    }
    if (out.tid === null) out.tid = cleanName(m.tid);
    if (out.topicDevice === null && typeof m.topic === "string") {
      // owntracks/<user>/<device>
      const parts = m.topic.split("/");
      if (parts.length >= 3) out.topicDevice = cleanName(parts[2]);
    }
    if (m._type === "location") {
      // A ping repeats the last known place under the current time: alive, but not a new fix.
      const point = m.t === "p" ? null : owntracksPoint(m);
      if (point) out.pts.push(point);
      else if (m.t === "p") out.beats++;
      else out.ignored++;
    } else if (m._type === "encrypted") {
      out.encrypted++;
    } else if (OWNTRACKS_BEATS.has(m._type)) {
      out.beats++;
    } else {
      out.ignored++;
    }
  }
  out.ignored += Math.max(0, messages.length - MAX_POINTS);
  return out;
}

/**
 * Who an OwnTracks request is from: the user name it signed in with, and the device name it gives
 * (the X-Limit-D header, else ?d=, else the topic's last part, else the tracker id). null without
 * a user name: two phones that both gave none would be taken for one.
 */
export function owntracksIdentity(user: string, device: { header?: string; query?: unknown; topic: string | null; tid: string | null }): string | null {
  const u = cleanName(user);
  if (u === null) return null;
  const d = cleanName(device.header) ?? cleanName(device.query) ?? device.topic ?? device.tid ?? "";
  return `${u}\n${d}`;
}

// ───────────────────────────── Traccar Client ─────────────────────────────

/** A number written as text ("40.7", "1.0E-5"); null for anything else, an empty text included. */
function numberOf(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** An ISO 8601 date and time that names its zone (Z or an offset). Without one it could be read in any zone. */
const ISO_WITH_ZONE = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)$/i;

/**
 * A time as these clients write it, in epoch ms: seconds (what Traccar Client sends) or
 * milliseconds as a number, or an ISO 8601 text with its zone. null for anything else.
 */
export function traccarTime(raw: unknown): number | null {
  if (typeof raw === "number" || (typeof raw === "string" && /^\s*\d+(\.\d+)?\s*$/.test(raw))) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    // Seconds until the year 5138, milliseconds from 1973 on: the two cannot be confused.
    return Math.round(n < 1e11 ? n * 1000 : n);
  }
  if (typeof raw === "string" && ISO_WITH_ZONE.test(raw.trim())) {
    // "+0100" as "+01:00", the form every JavaScript engine reads.
    const t = Date.parse(raw.trim().replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
    return Number.isFinite(t) && t > 0 ? t : null;
  }
  return null;
}

/** The fields of one Traccar Client request, from its form body and its query string. */
function readTraccarForm(params: URLSearchParams): BridgeRead {
  const out = emptyRead();
  out.id = cleanName(params.get("id") ?? params.get("deviceid"));
  let lat = numberOf(params.get("lat"));
  let lon = numberOf(params.get("lon"));
  const place = params.get("location");
  if ((lat === null || lon === null) && place !== null) {
    const [a, b] = place.split(",");
    lat = numberOf(a ?? null);
    lon = numberOf(b ?? null);
  }
  if (lat === null || lon === null) {
    // A heartbeat with no fix, or the app handing over its notification token: alive, no position.
    if (out.id !== null) out.beats++;
    else out.ignored++;
    return out;
  }
  const t = traccarTime(params.get("timestamp"));
  if (t === null) {
    out.ignored++;
    return out;
  }
  const knots = numberOf(params.get("speed"));
  const accuracy = numberOf(params.get("accuracy"));
  const bearing = numberOf(params.get("bearing") ?? params.get("heading"));
  out.pts.push([t, lat, lon, knots !== null && knots >= 0 ? knots * KNOT_TO_MPS : null, accuracy !== null && accuracy !== 0 ? accuracy : null, bearing, 0]);
  return out;
}

/** The JSON body that Traccar Client 9 sent (the Traccar server's own decoder is the reference): speed in m/s. */
function readTraccarJson(body: Buffer): BridgeRead {
  const out = emptyRead();
  const parsed = parseJson(body);
  if (!parsed.ok || !isObject(parsed.value)) {
    out.ignored++;
    return out;
  }
  const root = parsed.value;
  out.id = cleanName(root.device_id);
  const locations = Array.isArray(root.location) ? root.location : [root.location];
  for (const loc of locations.slice(0, MAX_POINTS)) {
    if (!isObject(loc)) {
      out.ignored++;
      continue;
    }
    const c = loc.coords;
    // A location without coordinates: the server keeps the last place, so the phone is alive.
    if (!isObject(c)) {
      out.beats++;
      continue;
    }
    const t = traccarTime(loc.timestamp);
    if (t === null || !isNum(c.latitude) || !isNum(c.longitude)) {
      out.ignored++;
      continue;
    }
    out.pts.push([
      t,
      c.latitude,
      c.longitude,
      isNum(c.speed) && c.speed >= 0 ? c.speed : null,
      isNum(c.accuracy) && c.accuracy !== 0 ? c.accuracy : null,
      isNum(c.heading) && c.heading >= 0 ? c.heading : null,
      0,
    ]);
  }
  out.ignored += Math.max(0, locations.length - MAX_POINTS);
  return out;
}

/**
 * Read one Traccar Client request. `query` is the request's query string without the "?".
 * A JSON body when the content type says so (version 9). Otherwise the form fields: the form
 * body (how the app sends them now) and the query string (how the older Android app sent them,
 * with an empty body). Where a name is in both, the body's wins. The body is this fix. A query
 * on the address is the same on every request, and the likeliest one is the QR address above
 * typed into the Server URL field: its accuracy=highest and its id share names with the fix's
 * own fields. The Traccar server reads only the query string when it has one; reading both
 * keeps the position of a phone whose server address was typed with a "?..." on its end.
 */
export function readTraccar(contentType: string | undefined, body: Buffer, query: string): BridgeRead {
  if (/^\s*application\/json/i.test(contentType ?? "")) return readTraccarJson(body);
  const params = new URLSearchParams(body.toString("utf8"));
  for (const [name, value] of new URLSearchParams(query)) {
    if (!params.has(name)) params.append(name, value);
  }
  return readTraccarForm(params);
}
