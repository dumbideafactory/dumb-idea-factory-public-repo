/**
 * The rules of the two operator tools, track-preflight.mjs and track-watch.mjs.
 *
 * Pure functions only: no network, no files, no clock of their own. The tools collect the
 * facts and hand them in; what comes back is a list of findings
 *
 *   { level, text, fix }
 *
 * where `fix` is the command (or the step) that puts it right, or null. Preflight findings
 * are "NO-GO", "WARN" or "OK"; a NO-GO marked `unknown` means "could not be checked" and is
 * kept apart from one that is known to be wrong. Watch findings are "ALERT" or "WARN" and
 * also carry a `key` (what it is about, so that it is announced once) and, for something
 * that happened rather than something that is so, `once: true`.
 *
 * Tested in server/src/trackTools.test.ts.
 */

const S = 1000;
const MIN = 60 * S;
const H = 60 * MIN;

// No run is built in here. What the run is comes from the server itself (its operator status,
// its plan.json) and from what the operator expects (the --expect file), so these tools serve
// any team's run.

/** The public window around the planned departure, as the server has it (ENGINE_TUNING; a test holds the two together). */
export const WINDOW_BEFORE_MS = 3 * H;
export const WINDOW_AFTER_MS = 72 * H;
/** The phones' cadence a server starts with (DEFAULT_CADENCE in liveStore.ts; a test holds the two together). */
export const DEFAULT_CADENCE = { sampleS: 5, flushS: 10, hbS: 30 };

/**
 * When preflight is run, in order. By the server's clock and the server's own departure:
 *   deployed   any time after a deploy or a change of settings
 *   rehearsal  a test drive on the public page, before the real run's window opens
 *   clean      the last day: nothing stored, everything at its default
 *   window     from 3 hours before the departure: the phones report
 *   start      the last 15 minutes
 */
export const PHASES = ["deployed", "rehearsal", "clean", "window", "start"];

/** The phase for a moment, by the time left to the departure, when none is named. A rehearsal is never chosen. */
export function phaseFor(depart, at) {
  const left = depart - at;
  if (left > 24 * H) return "deployed";
  if (left > WINDOW_BEFORE_MS) return "clean";
  if (left > 15 * MIN) return "window";
  return "start";
}

const TEST_BANNER = "Test in progress. This is not the real run.";

/**
 * A departure as TRACK_DEPART is written (src/livePlan.ts): the clock time, then Z or the zone's
 * offset from UTC, a day that exists, years 2001 to 2099. Epoch ms, or null.
 */
export function departFrom(text) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/.exec(String(text));
  if (!m) return null;
  const [, y, mo, d, h, mi, s, , zone] = m;
  const asUtc = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0)));
  // Feb 30 and 24:00 would roll over to another day instead of failing.
  if (asUtc.toISOString().slice(0, 19) !== `${y}-${mo}-${d}T${h}:${mi}:${s ?? "00"}`) return null;
  if (zone !== "Z" && (Number(zone.slice(1, 3)) > 14 || Number(zone.slice(4)) > 59)) return null;
  if (Number(y) < 2001 || Number(y) > 2099) return null;
  const t = Date.parse(text);
  return Number.isFinite(t) ? t : null;
}

/** A plan time as the --expect file may write it (36.5, or "36:30") → seconds, or null. */
function planSeconds(v) {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? Math.round(v * 3600) : null;
  const m = /^(\d{1,3}):([0-5]\d)$/.exec(String(v));
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 : null;
}

/** "planHours": one plan time, or [shortest, longest] → [from, to] in seconds, or null. */
function planRange(v) {
  if (Array.isArray(v)) {
    const [a, b] = v.length === 2 ? v.map(planSeconds) : [null, null];
    return a !== null && b !== null && a <= b ? [a, b] : null;
  }
  const one = planSeconds(v);
  return one === null ? null : [one, one];
}

/** As ROUTE_ID in src/livePlan.ts: the plan that ships has central, northern and southern; a team's own plan names its own. */
const ROUTE_ID = /^[a-z][a-z0-9-]{0,23}$/;
const positive = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

/** The keys an --expect file may have. Every one is optional. */
const EXPECT_KEYS = {
  devices: (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && x !== ""),
  primary: (v) => typeof v === "string" && v !== "",
  serverVersion: (v) => typeof v === "string",
  /** The plan as the server runs it (track-admin.mjs plan prints it): route, departure, time and stops in one value. */
  planRev: (v) => typeof v === "string",
  /** As TRACK_DEPART is written. */
  depart: (v) => typeof v === "string" && departFrom(v) !== null,
  planRoute: (v) => typeof v === "string" && ROUTE_ID.test(v),
  /** 36.5, "36:30", or [34, 40]: from and to. */
  planHours: (v) => planRange(v) !== null,
  /** The plan route's stops. */
  stops: (v) => Number.isInteger(v) && v >= 0,
  /** The app's version on every phone. */
  app: (v) => typeof v === "string" && v !== "",
  cadence: (v) => isRec(v) && Object.entries(v).every(([k, x]) => Object.hasOwn(DEFAULT_CADENCE, k) && positive(x)),
  /** What the page shows, as the server's TRACK_SHOW_DEPARTURE, TRACK_SHOW_STOPS and TRACK_STOP_DETAIL say. */
  showDeparture: (v) => typeof v === "boolean",
  showStops: (v) => v === "after-start" || v === "always" || v === "never",
  stopDetail: (v) => v === "name" || v === "exact",
  showSpeed: (v) => typeof v === "boolean",
  delayS: (v) => typeof v === "number",
  etaMode: (v) => v === "plan" || v === "paced",
  node: (v) => typeof v === "string",
  memLimitMb: positive,
  /** Hours one driver may be at the wheel before the watcher asks (not watched without it). */
  shiftH: positive,
  /** The longest planned stop, in minutes: a stop is told after it and 5 more, alerted after 25 more (20 without it). */
  longestStopMin: positive,
};

/** Problems of an --expect file. A misspelt key would quietly check nothing, so it is one. */
export function expectProblems(expect) {
  if (!isRec(expect)) return ["it must be a JSON object"];
  const out = [];
  for (const [k, v] of Object.entries(expect)) {
    if (!Object.hasOwn(EXPECT_KEYS, k)) out.push(`unknown key "${k}" (known: ${Object.keys(EXPECT_KEYS).join(", ")})`);
    else if (!EXPECT_KEYS[k](v)) out.push(`"${k}" has the wrong kind of value`);
  }
  return out;
}

// ───────────────────────────── small helpers ─────────────────────────────

const isRec = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const list = (v) => (Array.isArray(v) ? v : []);

/**
 * The free GPS apps a phone may report with instead of the project's app. The server names the
 * app in such a phone's `app` (src/liveBridge.ts). Such a phone is a plain client: it sends
 * positions and nothing else, so no health report, no Start or Stop press, no driver of its own
 * and no Share live switch. It is judged by what it sends. The operator page and track-admin.mjs
 * keep copies of their own, as the app keeps its copy of the upload format.
 */
const PLAIN_APPS = { owntracks: "OwnTracks", traccar: "Traccar Client" };

/** The app's name for a phone that reports with OwnTracks or Traccar Client, else null. */
function plainApp(d) {
  return isRec(d) && typeof d.app === "string" && Object.hasOwn(PLAIN_APPS, d.app) ? PLAIN_APPS[d.app] : null;
}

/** The plain apps these phones report with, as words ("OwnTracks and Traccar Client"), or null for none. */
function plainAppsOf(devices) {
  const names = [...new Set(devices.map(plainApp).filter((name) => name !== null))];
  return names.length === 0 ? null : names.join(" and ");
}

/** The approved primary phone in an operator status, or null. */
function primaryOf(s) {
  return list(s?.devices).find((d) => isRec(d) && d.approved && d.primary) ?? null;
}

function clockText(t, timeZone) {
  if (!isNum(t)) return "none";
  const text = new Date(t).toLocaleString("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  });
  return text.replace(/\s/g, " "); // some versions of Node put a narrow space before AM / PM
}

/** "Thu, Nov 26, 1:30:00 AM EST": always Eastern, whatever this computer is set to. */
export function when(t) {
  return clockText(t, "America/New_York");
}

/** The same by the clocks at the hotel, which is what the crew goes by: "Fri, Nov 27, 10:43:08 AM PST". */
function whenThere(t) {
  return clockText(t, "America/Los_Angeles");
}

let pacificNames = null;

/**
 * Minutes to add to UTC for the clocks at the hotel at `t`: -480 in winter and -420 in summer,
 * from the platform's time-zone data, so the change of clocks falls on the right night.
 */
function offsetThere(t) {
  pacificNames ??= new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", timeZoneName: "longOffset" });
  const name = pacificNames.formatToParts(t).find((p) => p.type === "timeZoneName")?.value ?? "";
  const m = /^GMT([+-])(\d\d):(\d\d)$/.exec(name);
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : -480;
}

/** A minute at the hotel in a form the admin command takes: "2026-11-27T10:43:00-08:00" ("-07:00" in summer). */
function minuteThere(t) {
  const minute = Math.floor(t / MIN) * MIN;
  const off = offsetThere(minute);
  const hhmm = `${String(Math.floor(Math.abs(off) / 60)).padStart(2, "0")}:${String(Math.abs(off) % 60).padStart(2, "0")}`;
  return `${new Date(minute + off * MIN).toISOString().slice(0, 19)}${off < 0 ? "-" : "+"}${hhmm}`;
}

/** "45 s", "12 min", "3 h 5 min". */
export function span(ms) {
  const s = Math.round(Math.abs(ms) / S);
  if (s < 90) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

function miles(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const q = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 3958.8 * Math.asin(Math.min(1, Math.sqrt(q)));
}

/** A device by its display code (as the phone shows it) or its full id. */
function isDevice(d, want) {
  return d.id === want || String(d.code).toUpperCase() === want.toUpperCase();
}

/** "24" and "v24.16" both accept v24.16.0. */
function nodeMatches(actual, want) {
  const a = String(actual).replace(/^v/, "").split(".");
  const w = want.replace(/^v/, "").split(".");
  return w.every((part, i) => a[i] === part);
}

function label(d) {
  return `${d.code} (${d.primary ? "primary" : "spare"})`;
}

/**
 * The admin command that puts something right, for the server being looked at. In a fix two
 * spaces or more part it from what follows, so that it can be copied as it is.
 */
function adminCommand(words, flags) {
  return `node server/scripts/track-admin.mjs ${words}${flags ? ` ${flags}` : ""}`;
}

/** With the second word that the command wants while there is a run on the public page, or the window is open. */
const RESET = "reset force=true confirm=ARCHIVE";
/** The default public window, and no banner. */
const DEFAULT_WINDOW = "set liveFrom=null liveUntil=null note=null";

// ───────────────────────────── preflight ─────────────────────────────

/** Advice that is the same wherever the server runs. */
const LOG = "the server's log, at your host";
const RESTART = "restart the server at your host";
const DISK = "your host's dashboard: disk";

/**
 * Every preflight check. `input`:
 *   phase, now, expect ({} without a file), flags ("", "--local" or "--base URL", for the fixes),
 *   reach   [{ path, status, ms, body, error }]   the health probes
 *   feed, servedPlan, status                      parsed, or null (the feed and plan.json read again
 *                                                 once when their tags differed)
 *   feedError, servedPlanError, statusError       why one of them is null
 *   localPlan       what this computer's settings make (planFromEnv in src/livePlan.ts: { ok, plan }
 *                   or { ok: false, problems }), or null when it could not be worked out at all
 *   servedPlanSame  whether plan.json is, byte for byte, a body those settings make (the one before a
 *                   run or the one during it), null when not known
 *   files   { pageId, list: [{ name, same, error }] } or null
 *   git     { head, originMain, dirty: [line], error }
 *   confirm whether the manual list was read
 */
export function preflightRules(input) {
  const out = [];
  const expect = input.expect ?? {};
  const ctx = {
    ...input,
    expect,
    /** The last day: from here on nothing may be left over. */
    late: PHASES.indexOf(input.phase) >= PHASES.indexOf("clean"),
    /** The server's clock when it is known: the phones and the window are judged by it. */
    at: input.status?.now ?? input.feed?.now ?? input.now,
    /** The planned departure: the server's own, else the page's when it shows it, else the expected one. null: not known. */
    depart: departureOf(input.status, input.feed, expect),
    /** The server runs the sample plan: no departure of the team's own, so no run of theirs has begun. */
    sample: input.status?.plan?.sample === true,
    /**
     * The app of the primary phone when it is OwnTracks or Traccar Client, else null. Such a
     * phone has no Start button and names no driver: the operator sets both.
     */
    plainPrimary: plainApp(primaryOf(input.status)),
    ok: (text) => out.push({ level: "OK", text, fix: null }),
    warn: (text, fix = null) => out.push({ level: "WARN", text, fix }),
    no: (text, fix = null) => out.push({ level: "NO-GO", text, fix }),
    unknown: (text, fix = null) => out.push({ level: "NO-GO", text, fix, unknown: true }),
    admin: (words) => adminCommand(words, input.flags),
  };
  /** Before the run: before the planned departure, or on the sample plan, whatever the clock says. */
  ctx.before = ctx.sample || (ctx.depart !== null && ctx.at < ctx.depart);
  checkReach(ctx);
  checkBuild(ctx);
  checkPlan(ctx);
  checkFeed(ctx);
  checkPhase(ctx);
  if (!isRec(ctx.status) || !isRec(ctx.status.overrides) || !Array.isArray(ctx.status.devices)) {
    ctx.unknown(`the operator status could not be read: ${ctx.statusError ?? "it is not in the expected shape"}`, ctx.admin("status"));
  } else {
    checkSettings(ctx);
    checkState(ctx);
    checkPhones(ctx);
    checkStore(ctx);
    checkProcess(ctx);
  }
  if (input.confirm) ctx.ok("the manual list was read (--confirm)");
  else ctx.warn("the manual list is not confirmed", "go through the list below, then run this again with --confirm");
  return out;
}

/** The planned departure: the server's (its status always has it), else the page's when shown, else the --expect file's. null when none says. */
export function departureOf(status, feed, expect = {}) {
  if (isNum(status?.plan?.depart)) return status.plan.depart;
  if (isNum(feed?.plan?.depart)) return feed.plan.depart;
  const expected = typeof expect.depart === "string" ? departFrom(expect.depart) : null;
  return expected;
}

/** "GO" (0), "NO-GO" (1), or "COULD NOT TELL" (2). Something known to be wrong outweighs something unknown. */
export function preflightVerdict(findings) {
  const bad = findings.filter((f) => f.level === "NO-GO");
  if (bad.some((f) => !f.unknown)) return { word: "NO-GO", code: 1 };
  if (bad.length > 0) return { word: "COULD NOT TELL", code: 2 };
  return { word: "GO", code: 0 };
}

function checkReach(c) {
  const probes = list(c.reach);
  if (probes.length === 0) return c.unknown("the server was not probed");
  for (const path of new Set(probes.map((p) => p.path))) {
    const mine = probes.filter((p) => p.path === path);
    const answered = mine.filter((p) => isNum(p.status));
    const good = mine.filter((p) => p.status === 200);
    const problems = mine.flatMap((p) => list(p.body?.problems));
    if (answered.length === 0) {
      // Nothing came back at all: that is this computer's network as often as the server.
      c.unknown(`${path} cannot be reached: ${mine[0].error ?? "no answer"} (the server, or this computer's internet)`, `check this computer's internet, then ${LOG}`);
    } else if (good.length < mine.length) {
      const got = mine.map((p) => p.status ?? p.error ?? "no answer").join(", ");
      c.no(`${path} answered ${got}${problems.length ? ` (${[...new Set(problems)].join(", ")})` : ""}, wanted 200 every time`, LOG);
    } else if (mine.some((p) => p.ms >= 3000)) {
      c.no(`${path} took ${Math.round(Math.max(...mine.map((p) => p.ms)))} ms, wanted under 3 s`, "run it again; if it stays slow, your host's dashboard: memory and load");
    } else c.ok(`${path} answered 200 ${mine.length} times, slowest ${Math.round(Math.max(...mine.map((p) => p.ms)))} ms`);
    if (mine.some((p) => p.body?.enabled === false)) c.no("the tracker is switched off (health says enabled: false)", c.admin("enable"));
  }
}

function checkBuild(c) {
  const g = c.git;
  if (!g || g.error || !g.head || !g.originMain) c.unknown(`git could not be read: ${g?.error ?? "no answer"}`, "run this from the repository checkout");
  else {
    if (g.head !== g.originMain) {
      c.no(`this checkout (${g.head.slice(0, 7)}) is not origin/main (${g.originMain.slice(0, 7)})`, "git fetch origin && git checkout --detach origin/main");
    } else c.ok(`this checkout is origin/main ${g.head.slice(0, 7)} (as of the last git fetch)`);
    if (list(g.dirty).length > 0) c.no(`server/ has uncommitted changes: ${g.dirty.slice(0, 4).join(", ")}`, "git status -- server");
    else c.ok("server/ is clean");
  }
  const want = c.expect.serverVersion;
  const have = c.status?.serverVersion;
  if (want === undefined) c.warn(`server version not checked (it says ${have ?? "nothing"})`, 'put "serverVersion" in the --expect file');
  else if (have === undefined) c.unknown("the server version is not known");
  else if (have !== want) c.no(`the server runs ${have}, wanted ${want}`, "deploy the expected commit at your host");
  else c.ok(`server ${have}`);

  if (!c.files) return c.unknown("the page files were not compared");
  const differ = c.files.list.filter((f) => f.same === false);
  const unread = c.files.list.filter((f) => f.same === null);
  if (differ.length > 0) c.no(`served page files differ from this checkout: ${differ.map((f) => f.name).join(", ")}`, "deploy this commit, or check out the deployed one");
  if (unread.length > 0) c.unknown(`page files could not be fetched: ${unread.map((f) => `${f.name} (${f.error})`).join(", ")}`);
  if (c.files.list.length === 0) c.unknown("no page files were found in this checkout");
  else if (differ.length + unread.length === 0) c.ok(`${c.files.list.length} page files are served byte for byte`);
  if (c.feed) {
    if (c.feed.page !== c.files.pageId) c.no(`the feed names page ${c.feed.page}, this checkout makes ${c.files.pageId}`, "deploy this commit, or check out the deployed one");
    else c.ok(`page id ${c.feed.page}`);
  }
}

/** What puts a plan right: the settings on the server, tried out here first. */
const SETTINGS_FIX = "check the plan settings on the server (node server/scripts/track-plan.mjs tries them out), then restart it";
const SAMPLE_FIX = "set TRACK_DEPART on the server, then restart it (try it first: node server/scripts/track-plan.mjs TRACK_DEPART=...)";
/**
 * The server's TRACK_ settings usually live only at the host: without them here, the plan this
 * computer makes is another one. The revision is on the first line of the admin command "plan".
 */
const localFix = (c) => `put the server's TRACK_ settings in server/.env on this computer, or its plan revision in the --expect file as "planRev"; it is on the first line of  ${c.admin("plan")}`;
/** The page's settings, as the status names them, and the --expect keys they are held to. */
const REVEAL_KEYS = [
  ["showDeparture", "departure", "TRACK_SHOW_DEPARTURE"],
  ["showStops", "stops", "TRACK_SHOW_STOPS"],
  ["stopDetail", "stopDetail", "TRACK_STOP_DETAIL"],
];

/** "36 h 30 min", "33 h 59 min 59 s": to the second, so that an edge is not rounded away. */
function planTime(seconds) {
  const t = Math.round(seconds);
  const [h, m, sec] = [Math.floor(t / 3600), Math.floor((t % 3600) / 60), t % 60];
  return [`${h} h`, m || sec ? `${m} min` : "", sec ? `${sec} s` : ""].filter(Boolean).join(" ");
}

function checkPlan(c) {
  const st = isRec(c.status?.plan) ? c.status.plan : null;
  const e = c.expect;
  if (st) {
    if (st.sample === true) {
      // Its departure is not the team's: nothing on the page can be a run.
      const text = "the server runs the sample plan: no departure is set (TRACK_DEPART)";
      if (c.late) c.no(text, SAMPLE_FIX);
      else c.warn(text, SAMPLE_FIX);
    }
    if (e.planRev === undefined) c.warn("plan revision not checked against an expected one", `put "planRev" in the --expect file; it is on the first line of  ${c.admin("plan")}`);
    else if (st.rev !== e.planRev) c.no(`the server's plan is ${st.rev}, expected ${e.planRev}`, SETTINGS_FIX);
    else c.ok(`plan ${st.rev}, as expected`);
    checkLocalPlan(c, st);
    if (e.depart !== undefined && st.depart !== departFrom(e.depart)) c.no(`the plan departs ${when(st.depart)}, expected ${when(departFrom(e.depart))}`, SETTINGS_FIX);
    if (e.planRoute !== undefined && st.route !== e.planRoute) c.no(`the plan route is ${st.route}, expected ${e.planRoute}`, SETTINGS_FIX);
    const range = e.planHours === undefined ? null : planRange(e.planHours);
    if (range && !(st.totalS >= range[0] && st.totalS <= range[1])) {
      const wanted = range[0] === range[1] ? planTime(range[0]) : `${planTime(range[0])} to ${planTime(range[1])}`;
      c.no(`the plan time is ${planTime(st.totalS)}, expected ${wanted}`, SETTINGS_FIX);
    }
    if (e.stops !== undefined && st.stops !== e.stops) c.no(`the plan route has ${st.stops ?? "an unknown number of"} stops, expected ${e.stops}`, SETTINGS_FIX);
    for (const [key, field, setting] of REVEAL_KEYS) {
      if (e[key] === undefined) continue;
      const have = c.status.reveal?.[field];
      if (have !== e[key]) c.no(`${setting} is ${have ?? "not reported"} on the server, expected ${e[key]}`, `set ${setting}=${e[key]} on the server, then restart it`);
    }
  }

  const p = c.servedPlan;
  if (!p) return c.unknown(`the served plan could not be read: ${c.servedPlanError ?? "no answer"}`);
  if (p.hidden) return c.no("the served plan is blank: the page is hidden or switched off", c.admin("status"));
  // One plan file, one body: what the status, plan.json and the feed say must agree.
  if (st && typeof st.file === "string" && p.rev !== st.file) c.no(`plan.json names the plan file ${p.rev}, the server runs ${st.file}`, `${RESTART}; if it stays, ${LOG}`);
  const feedTag = c.feed?.plan?.tag;
  if (typeof feedTag === "string" && p.tag !== feedTag) c.no(`plan.json is the body ${p.tag}, the feed names ${feedTag} (read twice)`, `${RESTART}; if it stays, ${LOG}`);

  const routes = list(p.routes);
  const found = lineProblems(routes, p.start, p.finish);
  if (routes.length === 0) c.no("the served plan has no routes", SETTINGS_FIX);
  else if (!routes.some((r) => r.id === p.planRoute)) c.no(`the plan route, ${p.planRoute}, is not among the served routes (${routes.map((r) => r.id).join(", ")})`, SETTINGS_FIX);
  for (const text of found) c.no(text, SETTINGS_FIX);
  if (routes.length > 0 && routes.some((r) => r.id === p.planRoute) && found.length === 0) {
    c.ok(`${routes.length} route${routes.length === 1 ? "" : "s"} from the start to the finish, the plan route (${p.planRoute}) among them`);
  }
}

/** The server's plan against the one this computer's settings make, and plan.json against what they make of it. */
function checkLocalPlan(c, st) {
  const local = c.localPlan;
  const expected = c.expect.planRev !== undefined;
  if (!local || !local.ok) {
    const why = local?.problems?.[0] ?? "they could not be worked out";
    if (expected) c.ok(`this computer's settings cannot be used (${why}); compared with the expected revision only`);
    else c.unknown(`this computer's settings cannot be used (${why}), and no plan revision is expected`, localFix(c));
    return;
  }
  if (local.plan.rev !== st.rev) {
    if (expected) c.ok("this computer's settings give another plan; compared with the expected revision only");
    else c.no(`the server's plan is ${st.rev}, this computer's settings give ${local.plan.rev}`, localFix(c));
    return;
  }
  if (c.servedPlanSame === true) c.ok(`plan ${st.rev}: this computer's settings make it too, and plan.json is what they make`);
  else if (c.servedPlanSame === false) {
    c.no("plan.json is not what this computer's settings make of the same plan: are the page's TRACK_SHOW_ settings the same here?", localFix(c));
  } else c.unknown("plan.json could not be compared with what this computer's settings make");
}

/** Routes whose line does not run from the plan's start to its finish (0.3 mi at either end). */
function lineProblems(routes, start, finish) {
  const place = (p) => (isRec(p) && isNum(p.lat) && isNum(p.lon) ? p : null);
  if (routes.length > 0 && (place(start) === null || place(finish) === null)) return ["plan.json names no start or no finish to hold the lines to"];
  const out = [];
  for (const r of routes) {
    const line = list(r.line);
    const ends = [
      [line[0], start, "start", "the start"],
      [line[line.length - 1], finish, "end", "the finish"],
    ];
    for (const [pt, at, which, name] of ends) {
      const off = Array.isArray(pt) ? miles({ lon: pt[0], lat: pt[1] }, at) : Infinity;
      if (!(off <= 0.3)) out.push(`the ${r.id} line's ${which} is ${isNum(off) ? `${off.toFixed(1)} mi from` : "not at"} ${name}`);
    }
  }
  return out;
}

function checkFeed(c) {
  const f = c.feed;
  if (!f) return c.unknown(`the public feed could not be read: ${c.feedError ?? "no answer"}`);
  if (f.state === "paused" || f.state === "off") return c.no(`the public page is "${f.state}"`, c.admin("status"));
  if (c.depart === null && !c.sample) {
    // Neither the status nor the page says when the run leaves.
    if (f.state === "pre" && f.start === null) c.ok('the public page waits for the start ("pre")');
    else c.unknown(`the public page says "${f.state}", and when the run leaves is not known here`, c.admin("status"));
    return;
  }
  if (c.before) {
    if (f.state === "pre") c.ok('the public page waits for the start ("pre")');
    else c.no(`the public page says "${f.state}" before the departure`, c.admin("status"));
  } else if (f.state === "pre" || f.state === "overdue") {
    // A primary phone with OwnTracks or Traccar Client has no Start button of its own.
    c.warn("the departure time has passed and no run has started", c.plainPrimary ? "press Start in the app, or Start now on the operator page" : "press Start in the app");
  } else c.warn(`it is past the departure and the public page says "${f.state}": this check is for before the start`, "use track-watch.mjs from here on");
  if (f.start !== null && c.before) c.no(`the public page has a start, ${when(f.start)}`, startFix(c));
  if (f.finish !== null && c.before) c.no(`the public page has a finish, ${when(f.finish)}`, startFix(c));
}

/** Whether the phase fits the time left to the departure. */
function checkPhase(c) {
  if (c.depart === null) return;
  const left = c.depart - c.at;
  if (c.phase === "clean" && left > 24 * H) c.warn(`more than a day to go (${span(left)}): run it again on the day`);
  if (c.phase === "rehearsal" && !c.sample && left <= WINDOW_BEFORE_MS) {
    // The real run's window: a made-up drive there would be the run.
    c.no("the public window of the real run is open: this is no rehearsal", "check with --phase window or --phase start instead, and put up no test banner");
  }
}

/**
 * Only ever offered before the departure: a reset of the real run is never a fix. Once the public
 * window may be open it may be just that (a start a few minutes early), so then the word that
 * archives it is not printed: the command line asks for it, after it has said what would be lost.
 */
function startFix(c) {
  if (c.depart === null || c.at >= c.depart - WINDOW_BEFORE_MS) {
    return `has the car just started? Then leave it. Only if this is a left-over test drive: ${c.admin("reset force=true")}`;
  }
  return `${c.admin(RESET)}   (only if this is a left-over test drive)`;
}

function checkSettings(c) {
  const s = c.status;
  const o = s.overrides;
  const rehearsal = c.phase === "rehearsal";
  // A primary phone with OwnTracks or Traccar Client has no Start button and names no driver, so
  // the operator sets both: then a start or a driver set by hand is what is wanted.
  const plain = c.plainPrimary;
  const byHand = [];
  let clean = true;
  const bad = (text, fix) => {
    clean = false;
    c.no(text, fix);
  };
  if (s.enabled !== true) bad("the tracker is switched off", c.admin("enable"));
  if (s.hidden || o.hidden) bad("the page is hidden by the operator", c.admin("show"));
  for (const id of list(s.carHiddenBy)) {
    const d = s.devices.find((x) => x.id === id);
    bad(`"Share live" is off on ${d ? label(d) : id}, which hides the car`, `switch it on in the app, or, if it is not riding along: ${c.admin(`unapprove ${id}`)}`);
  }
  // With a run on the public page the server holds these back (they change it), and the reset
  // that takes that run away drops them as well.
  const onPage = c.before && isNum(s.start);
  if (isNum(o.start) && plain) {
    // The run begins at the start set, or when the window opens if that is later. One set after
    // the window closes is never shown: a rehearsal's own window, say, with the real departure set.
    if (o.start > s.liveUntil) bad(`the start is set by hand for ${when(o.start)}, after the public window closes at ${when(s.liveUntil)}: the page would not show the run`, c.admin("set start=null"));
    // Before the departure, one set before the window, or one already past with no run on the
    // page, is left over (a test's, or a day typed wrong): the run would begin as soon as the
    // window is open, hours early.
    else if (c.before && !c.sample && (o.start < s.liveFrom || (o.start <= c.at && !onPage))) earlyStart(c, onPage, bad);
    else byHand.push(`the start (${when(o.start)})`);
  } else if (isNum(o.start)) bad(`a start is forced: ${when(o.start)}`, onPage ? startFix(c) : c.admin("set start=null"));
  // (Past the departure, with a run on the page, there is nothing left to go live early.)
  else if (plain && !c.sample && (c.before || !isNum(s.start))) noStartByHand(c, plain, bad);
  if (isNum(o.finish)) bad(`a finish is forced: ${when(o.finish)}`, onPage ? startFix(c) : c.admin("set finish=null"));
  // There is no command that takes an unfinish back on its own; a reset does.
  if (isNum(o.noAutoFinishBefore)) bad(`an unfinish is in force: ${when(o.noAutoFinishBefore)}`, startFix(c));
  if (o.driver !== null && plain) byHand.push(`the driver (${o.driver})`);
  else if (o.driver !== null) bad(`the driver is forced: ${o.driver}`, c.admin("set driver=null"));

  if (rehearsal) {
    // A window opened by hand, open now, and a banner that says it is a test.
    const open = c.admin(`set liveFrom=now liveUntil=+6h note="${TEST_BANNER}"`);
    const byHand = o.liveFrom !== null || o.liveUntil !== null;
    if (!byHand || !(s.liveFrom <= c.at && c.at < s.liveUntil)) bad("the public window is not open for the test", open);
    if (!o.note) bad("there is no test banner", open);
    else if (!/test/i.test(o.note)) bad(`the banner does not say it is a test: "${o.note}"`, open);
    c.warn("after the rehearsal, always:", `${c.admin(RESET)}   then   ${c.admin(DEFAULT_WINDOW)}`);
  } else {
    const back = c.admin(DEFAULT_WINDOW);
    if (o.liveFrom !== null || o.liveUntil !== null) bad("the public window is set by hand", back);
    if (o.note !== null) bad(`a banner is left over: "${o.note}"`, back);
    if (c.depart !== null && (s.liveFrom !== c.depart - WINDOW_BEFORE_MS || s.liveUntil !== c.depart + WINDOW_AFTER_MS)) {
      bad(`the public window is ${when(s.liveFrom)} to ${when(s.liveUntil)}`, back);
    } else if ((c.phase === "window" || c.phase === "start") && c.at < s.liveFrom) {
      c.warn(`the public window is not open yet: it opens in ${span(s.liveFrom - c.at)}`);
    }
  }

  for (const key of ["showSpeed", "delayS", "etaMode"]) {
    if (c.expect[key] === undefined) c.warn(`${key} not checked (it is ${o[key]})`, `put "${key}" in the --expect file`);
    else if (o[key] !== c.expect[key]) bad(`${key} is ${o[key]}, wanted ${c.expect[key]}`, c.admin(`set ${key}=${c.expect[key]}`));
  }
  const cadence = { ...DEFAULT_CADENCE, ...(isRec(c.expect.cadence) ? c.expect.cadence : {}) };
  for (const [key, want] of Object.entries(cadence)) {
    if (s.cfg?.[key] !== want) bad(`phone cadence ${key} is ${s.cfg?.[key]}, wanted ${want}`, c.admin(`set sampleS=${cadence.sampleS} flushS=${cadence.flushS} hbS=${cadence.hbS}`));
  }
  const fine = rehearsal ? "settings are right for a rehearsal" : "settings are all at their defaults";
  if (clean) c.ok(byHand.length === 0 ? fine : `${fine}, but for ${byHand.join(" and ")}, set by hand: the primary phone runs ${plain}`);
}

/**
 * A primary phone with OwnTracks or Traccar Client and no start set by hand. With no Start press
 * and no start set, the engine begins the public run the moment the deciding phone is seen at the
 * start once the window is open: such a phone reports from the start all evening, so the car
 * would be on the page hours early. From the window phase on that is a NO-GO, before it a warning.
 */
function noStartByHand(c, app, bad) {
  const text = `the primary phone is ${app}, which has no Start button, and no start is set by hand: the page would go live as soon as that phone is seen at the start`;
  // A test drive is started as it leaves: the real departure set now would hide it.
  if (c.phase === "rehearsal") return c.warn(text, "as the test car leaves, press Start now on the operator page");
  // Past the departure, the departure set now would put the car on the page at once, wherever it is.
  const fix =
    c.depart === null ? c.admin("set start=<time>") : c.before ? c.admin(`set start=${new Date(c.depart).toISOString()}`) : "as the car leaves, press Start now on the operator page";
  if (c.phase === "window" || c.phase === "start") bad(text, fix);
  else c.warn(text, fix);
}

/**
 * A start set by hand while a phone with OwnTracks or Traccar Client is the primary, before the
 * departure, that is before the public window or already past with no run on the page. The engine
 * begins the public run at that start as soon as the window is open, so the car would be on the
 * page hours before the departure. Such a start is left over from a test, or has a wrong day.
 */
function earlyStart(c, onPage, bad) {
  const s = c.status;
  const start = s.overrides.start;
  const why = start < s.liveFrom ? "before the public window" : "already past";
  const what = onPage
    ? "the page shows the run with that start"
    : c.at < s.liveFrom
      ? `the page would go live when the window opens, at ${when(s.liveFrom)}, with that start`
      : "the page would go live with that start";
  // A test drive is started as it leaves, inside the window opened for it.
  const fix =
    c.phase === "rehearsal" ? `${c.admin("set start=null")}   then, as the test car leaves, press Start now on the operator page` : c.admin(`set start=${new Date(c.depart).toISOString()}`);
  bad(`the start is set by hand for ${when(start)}, ${why}: ${what}`, fix);
}

function checkState(c) {
  const s = c.status;
  if (!c.before) return;
  if (s.start !== null) c.no(`the server has a public start, ${when(s.start)}`, startFix(c));
  if (s.finish !== null) c.no(`the server has a finish, ${when(s.finish)}`, startFix(c));
  const points = s.store?.points;
  const say = c.late ? c.no : c.warn;
  const later = c.late ? "" : " (to be reset before the last day)";
  // OwnTracks and Traccar Client report all the time, wherever the phone is. What such a phone
  // sent before the start is stored and never shown: the run begins at the start. So only the
  // rest can be a drive left over from a test. (A reset would not help: it drops a start set by
  // hand, and the positions come again.)
  const plainPhones = list(s.devices).filter((d) => plainApp(d) !== null);
  const apps = plainAppsOf(plainPhones);
  const plainPoints = plainPhones.reduce((n, d) => n + (isNum(d.points) ? d.points : 0), 0);
  const reports = `${apps} ${apps?.includes(" and ") ? "report" : "reports"} all the time`;
  const rest = isNum(points) ? Math.max(0, points - plainPoints) : null;
  if (rest === null) c.unknown("the number of stored fixes is not known");
  else {
    if (rest > 0) say(`${rest} fixes are stored${later}`, startFix(c));
    if (plainPoints > 0) c.warn(`${plainPoints} positions are stored: ${reports}; none is shown before the start`);
  }
  if (s.run && rest === 0 && plainPoints > 0) c.warn(`a drive is on record, started ${when(s.run.start)}, from what ${apps} sent; none of it is shown before the start`);
  else if (s.run) say(`a drive is on record, started ${when(s.run.start)}${later}`, startFix(c));
  if (points === 0 && !s.run) c.ok("nothing is stored and no drive is on record");
}

function checkPhones(c) {
  const devices = c.status.devices;
  const approved = devices.filter((d) => d.approved);
  const pending = devices.filter((d) => !d.approved);
  const want = c.expect.devices;
  if (want === undefined) {
    c.warn(`which phones are approved is not checked (${approved.map((d) => d.code).join(", ") || "none"})`, 'put "devices" in the --expect file');
    if (approved.length === 0) c.no("0 phones are approved, wanted at least 1", c.admin("approve <full id>"));
  } else {
    for (const w of want) {
      if (approved.some((d) => isDevice(d, w))) continue;
      const seen = pending.find((d) => isDevice(d, w));
      c.no(`expected phone ${w} is not approved`, seen ? c.admin(`approve ${seen.id}`) : 'open the app on that phone, switch "Share live" on, then approve it');
    }
    for (const d of approved) {
      if (!want.some((w) => isDevice(d, w))) c.no(`phone ${d.code} is approved but not expected`, c.admin(`unapprove ${d.id}`));
    }
  }
  const primaries = approved.filter((d) => d.primary);
  if (approved.length > 0 && primaries.length !== 1) c.no(`${primaries.length} phones are primary, wanted 1`, c.admin("primary <full id>"));
  else if (primaries.length === 1 && c.expect.primary !== undefined && !isDevice(primaries[0], c.expect.primary)) {
    const right = approved.find((d) => isDevice(d, c.expect.primary));
    c.no(`the primary is ${primaries[0].code}, wanted ${c.expect.primary}`, c.admin(`primary ${right?.id ?? "<full id>"}`));
  }
  // The app: the expected version on every phone, or without one at least the same on all. A
  // phone with OwnTracks or Traccar Client has no version of the project's app to compare.
  const withApp = approved.filter((d) => plainApp(d) === null);
  const update = "close the app fully and open it twice, so that it takes the update";
  if (c.expect.app === undefined && (withApp.length > 0 || approved.length === 0)) {
    const versions = [...new Set(withApp.map((d) => d.app ?? "not reported"))];
    c.warn(`app version not checked (${versions.join(", ") || "no phone"})`, 'put "app" in the --expect file');
    if (versions.length > 1) {
      c.no(`the phones run different versions of the app: ${withApp.map((d) => `${d.code} ${d.app ?? "not reported"}`).join(", ")}`, `${update}, on every phone`);
    }
  }
  const due = c.phase === "window" || c.phase === "start";
  for (const d of approved) {
    const app = plainApp(d);
    let fine = true;
    const bad = (text, fix) => {
      fine = false;
      c.no(`phone ${label(d)}: ${text}`, fix);
    };
    if (d.share !== true) bad('"Share live" is off', "switch it on in the app");
    const silent = c.at - d.lastSeen;
    if (app === null) {
      if (c.expect.app !== undefined && d.app !== c.expect.app) bad(`app ${d.app ?? "not reported"}, wanted ${c.expect.app}`, update);
      if (d.st?.bg !== "always") bad(`location permission is "${d.st?.bg ?? "not reported"}", wanted "always"`, "the phone's settings for the app: location Always, precise location on");
      if (c.before && d.run?.active === true) bad("a run is already started on it", "press Stop in the app, and reset the run there");
      if (due && !(silent < 90 * S)) bad(`last heard ${span(silent)} ago, wanted under 90 s`, "open the app on that phone and check its signal");
      if (c.phase === "rehearsal" && !(silent < 90 * S)) c.warn(`phone ${label(d)}: last heard ${span(silent)} ago`, "open the app on that phone");
      if (fine) c.ok(`phone ${label(d)}: app ${d.app}, location always, heard ${span(silent)} ago`);
      continue;
    }
    // Such a phone says nothing of itself, so it is judged by how recent its last position is.
    // Being heard is not enough: a ping, an encrypted message or the wrong mode is heard and
    // puts nothing on the map.
    const fix = `open ${app} on that phone: is it reporting?`;
    const sincePos = isNum(d.lastFixT) ? c.at - d.lastFixT : null;
    const noPosition = sincePos === null ? "no position yet" : `no position for ${span(sincePos)}`;
    if (!(silent < 90 * S)) {
      if (due) bad(`last heard ${span(silent)} ago, wanted under 90 s`, fix);
      if (c.phase === "rehearsal") c.warn(`phone ${label(d)}: last heard ${span(silent)} ago`, fix);
    } else if (!(sincePos !== null && sincePos < 90 * S)) {
      if (due) bad(`heard ${span(silent)} ago, but ${noPosition}, wanted one within 90 s`, fix);
      if (c.phase === "rehearsal") c.warn(`phone ${label(d)}: heard ${span(silent)} ago, but ${noPosition}`, fix);
    }
    if (fine) c.ok(`phone ${label(d)}: ${app}, heard ${span(silent)} ago, last position ${sincePos === null ? "none yet" : `${span(sincePos)} ago`}`);
  }
  for (const d of pending) {
    const app = plainApp(d);
    c.warn(`phone ${d.code}${app ? ` (${app})` : ""} is waiting for approval`, `${c.admin(`approve ${d.id}`)}  or  ${c.admin(`forget ${d.id}`)}`);
  }
  const primary = primaries[0];
  if (primary && plainApp(primary)) {
    // Such a phone cannot name a driver: the one the operator sets is all there is.
    if (c.status.overrides.driver === null) c.warn("no driver is set, and the primary phone cannot name one", "the operator page: Set driver");
  } else if (primary && !primary.driver) c.warn(`no driver is picked on the primary phone ${primary.code}`, "pick the first driver in the app");
}

function checkStore(c) {
  const s = c.status;
  const h = s.health ?? {};
  let fine = true;
  const bad = (text, fix) => {
    fine = false;
    c.no(text, fix);
  };
  const again = "a restart of the server sets the count back";
  if (h.ok !== true) bad("the server says its own health is not ok", c.admin("status"));
  if (h.bootFailed) bad("the stored fixes could not be read at the last start", c.admin("enable"));
  if (h.badLines !== 0) bad(`${h.badLines ?? "an unknown number of"} stored lines were unreadable at the last start`, c.admin("status"));
  if (h.engineError) bad(`engine error: ${h.engineError}`, `${LOG}; a restart of the server clears it`);
  if (s.store?.lastError) bad(`store error: ${s.store.lastError}`, `${LOG}, and ${DISK}; a restart of the server clears it`);
  const why = {
    storeFailed: `${LOG}, and ${DISK}; ${again}`,
    rejected: `${LOG}; ${again}`,
    futurePoints: `the phone's settings: date and time set automatically; ${again}`,
    badFields: `${LOG} ("ignored fields"); ${again}`,
  };
  for (const [key, fix] of Object.entries(why)) {
    if (s.sinceBoot?.[key] !== 0) bad(`${key} is ${s.sinceBoot?.[key] ?? "not reported"}, wanted 0`, fix);
  }
  if (fine) c.ok("the store is healthy, nothing was refused");
}

function checkProcess(c) {
  const p = c.status.proc;
  if (!isRec(p)) return c.warn("memory, disk, uptime and Node version not checked: this server does not report them");
  if (c.expect.node === undefined) c.warn(`Node version not checked (it is ${p.node ?? "not reported"})`, 'put "node" in the --expect file');
  else if (!p.node) c.unknown("the server does not report its Node version");
  else if (!nodeMatches(p.node, c.expect.node)) c.no(`the server runs Node ${p.node}, wanted ${c.expect.node}`, '"engines" in server/package.json (your host\'s deploy log says which Node it took)');
  else c.ok(`Node ${p.node}`);

  const limit = c.expect.memLimitMb;
  if (!isNum(limit) || !isNum(p.rssMb)) c.warn(`memory not checked (${p.rssMb ?? "?"} MB in use)`, 'put "memLimitMb" (the memory your host gives the server) in the --expect file');
  else if (p.rssMb >= 0.6 * limit) c.no(`memory ${p.rssMb} of ${limit} MB, wanted under 60%`, `${RESTART}, or give it more memory`);
  else c.ok(`memory ${p.rssMb} of ${limit} MB`);

  if (!isNum(p.diskFreeMb)) c.warn("disk space not checked: the server does not report it");
  else if (p.diskFreeMb <= 500) c.no(`${p.diskFreeMb} MB of disk free, wanted over 500`, `${DISK}, make it larger`);
  else c.ok(`${p.diskFreeMb} MB of disk free`);

  if (!isNum(p.uptimeS)) c.warn("uptime not checked: the server does not report it");
  else if (p.uptimeS <= 600) c.no(`the server started ${span(p.uptimeS * S)} ago, wanted over 10 min`, `wait, then run this again; if it restarts by itself, ${LOG}`);
  else c.ok(`up ${span(p.uptimeS * S)}`);

  if (p.rejections !== 0) c.no(`${p.rejections ?? "unknown"} unhandled rejections since the server started`, `${LOG}; a restart of the server sets the count back`);
}

/** What no program can check. */
export const MANUAL_LIST = [
  "The host: one instance, its data folder on a disk that outlives a restart; the last deploy is the commit you expect",
  "Automatic deploys are off for the run, and somebody who can reach the host is on call",
  "The page where your site shows the tracker, opened on a phone and on a computer, once on mobile data: the map, the status line, no cut-off edges",
  "Every phone: location Always (on Android, Allow all the time) and precise, date and time automatic, mobile data allowed for the app",
  "Every iPhone: Low Power Mode off, Background App Refresh on for the app",
  "Every Android phone: the app's battery use Unrestricted, the app on no list of sleeping apps, Data Saver off",
  "Every phone: on a charger in the car, the app in front on the tracker phone, the panel says Share live is on",
  "A phone with OwnTracks or Traccar Client: on a charger, the app's tracking on, battery saving off for the app",
  "Whoever rides along has the page's address, the operator page (/track/admin.html) and the admin key, and has opened it once",
];

// ───────────────────────────── watch ─────────────────────────────

/** Everything the watcher remembers between polls. Plain data. */
export function newWatchMemory(expect = {}) {
  const facts = {};
  if (expect.serverVersion !== undefined) facts["server version"] = expect.serverVersion;
  if (expect.planRev !== undefined) facts["plan rev"] = expect.planRev;
  for (const k of ["showSpeed", "delayS", "etaMode"]) if (expect[k] !== undefined) facts[k] = expect[k];
  return {
    lastTick: null,
    facts,
    downSince: null,
    netSince: null,
    blankSince: null,
    statusDownSince: null,
    lastStart: null,
    vanished: 0,
    vanishedSince: null,
    badHealth: 0,
    engineSick: false,
    etas: [],
    /**
     * The end of the drive, by the server's clock: when the car was last seen near the hotel (or
     * its run finished), since when it has had 5 and 1.5 miles to go, its last position before
     * a finish, the finish that was told.
     */
    endSeen: null,
    closeSince: null,
    doorSince: null,
    lastPos: null,
    finishTold: null,
    /** Where the plan ends (plan.json's finish), and the feed's plan tag it was read for. */
    finish: null,
    planTag: null,
    phones: {},
    queues: {},
    counters: null,
    rose: {},
    shed: [],
    bootAt: null,
    restarts: [],
    engineError: null,
    fileShas: {},
    fileFails: {},
    feed: null,
    status: null,
    /** The standing findings of each group; a group not polled this time keeps what it had. */
    groups: { net: [], feed: [], statusDown: [], status: [], health: [], files: [] },
  };
}

/**
 * One poll. `input`:
 *   now                     this computer's clock
 *   feed    { ok, ms, status, error, body }            always
 *   control true / false / null / "none"               null when it was not asked (the feed was fine),
 *                                                      "none" when there is no address to ask
 *   plan    plan.json as read, or undefined            at the first poll and when the feed's plan tag changes
 *   health  { status, body, error } or undefined       only when polled this time
 *   status  the parsed status, or undefined
 *   statusError  text, when it was asked for and could not be read (not when there is no key
 *                here: then the status is never asked for, and only the public page is watched)
 *   files   [{ name, sha, error }] or undefined
 *   expect  the --expect values
 *   flags   "", "--local" or "--base URL", for the fixes
 * Returns { mem, findings }: every standing finding, plus what happened just now (`once`).
 */
export function watchStep(memory, input) {
  const mem = structuredClone(memory);
  const once = [];
  const c = { mem, input, now: input.now, expect: input.expect ?? {}, once, admin: (words) => adminCommand(words, input.flags) };
  notePlan(c, input.plan);

  // Slept through (a closed lid): what was being timed was not being watched.
  if (mem.lastTick !== null && input.now - mem.lastTick > 150 * S) {
    once.push({ ...warn("gap", `this watcher itself was asleep for ${span(input.now - mem.lastTick)}`, "keep this computer awake while it watches"), once: true });
    mem.downSince = mem.netSince = mem.blankSince = mem.statusDownSince = mem.lastPos = null;
    mem.vanished = 0;
    mem.vanishedSince = null;
    // A phone's flat stretch is timed by this watcher too.
    for (const p of Object.values(mem.phones)) p.at = input.now;
  }
  mem.lastTick = input.now;
  noteEnd(c);

  // The status before the feed: what the feed shows is explained by it ("hidden by phone
  // ..."). The health before the status: it says whether the engine is still failing.
  if (input.health !== undefined) mem.groups.health = healthFindings(c, input.health);
  if (isRec(input.status)) {
    mem.status = input.status;
    mem.groups.status = statusFindings(c, input.status);
  }
  if (input.feed.ok) {
    mem.feed = input.feed.body;
    mem.groups.feed = feedFindings(c, input.feed.body);
    noteFeedFacts(c, input.feed.body);
  }
  if (isRec(input.status)) noteStatusFacts(c, input.status);
  mem.groups.net = netFindings(c);
  if (isRec(input.status) || input.statusError !== undefined) mem.groups.statusDown = statusDownFindings(c);
  if (input.files !== undefined) mem.groups.files = fileFindings(c, input.files);
  return { mem, findings: [...Object.values(mem.groups).flat(), ...once] };
}

/**
 * plan.json as it was read: where the plan ends. A hidden body has no finish and leaves the one
 * known before; whatever it is, the tag it was read for is noted, so it is read again only when
 * the feed names another.
 */
function notePlan(c, plan) {
  if (!isRec(plan)) return;
  if (typeof plan.tag === "string") c.mem.planTag = plan.tag;
  const f = plan.finish;
  if (isRec(f) && isNum(f.lat) && isNum(f.lon)) c.mem.finish = { lat: f.lat, lon: f.lon };
}

/** The feed's plan tag when plan.json should be read (again): at the first poll, and when it changes. */
export function planDue(mem, feedBody) {
  const tag = feedBody?.plan?.tag;
  return typeof tag !== "string" ? mem.planTag === null : tag !== mem.planTag;
}

function warn(key, text, fix = null) {
  return { key, level: "WARN", text, fix };
}

function alert(key, text, fix = null) {
  return { key, level: "ALERT", text, fix };
}

/** The finding for something that has lasted `ms`: nothing, a warning, or an alert. */
function lasting(key, ms, warnAt, alertAt, text, fix = null) {
  if (ms >= alertAt) return [alert(key, text, fix)];
  if (ms >= warnAt) return [warn(key, text, fix)];
  return [];
}

/** Reachability, with this computer's own connection told apart from the server. */
function netFindings(c) {
  const { mem, input, now } = c;
  const out = [];
  if (input.feed.ok) {
    mem.downSince = mem.netSince = null;
    if (input.feed.ms > 5000) out.push(warn("slow", `the feed took ${(input.feed.ms / 1000).toFixed(1)} s`));
  } else if (input.control === true || input.control === "none") {
    mem.netSince = null;
    // From when the request was sent that was not answered.
    mem.downSince ??= now - input.feed.ms;
    const ms = now - mem.downSince;
    const why = input.feed.error ?? `HTTP ${input.feed.status}`;
    if (input.control === true) {
      out.push(...lasting("down", ms, 60 * S, 120 * S, `the server is not answering: ${why}, for ${span(ms)}. The internet here works`, `${LOG}; ${RESTART}`));
    } else {
      // No address of the operator's to ask: told as the server, though it may be this computer's connection.
      const text = `the feed cannot be read: ${why}, for ${span(ms)}. Whether the server or this computer's connection is the cause cannot be told here (no control address)`;
      out.push(...lasting("down", ms, 60 * S, 120 * S, text, `check this computer's internet; then ${LOG}`));
    }
  } else {
    // No word from anywhere: nothing can be said about the server. A server that was already
    // known to be down stays so (it must not read as recovered).
    const down = mem.groups.net.filter((f) => f.key === "down");
    if (down.length === 0) mem.downSince = null;
    out.push(...down);
    mem.netSince ??= now;
    const ms = now - mem.netSince;
    out.push(...lasting("net", ms, 60 * S, Infinity, `this computer has no internet, for ${span(ms)}: nothing is being watched`, "check the Wi-Fi here"));
  }
  return out;
}

/** The operator status cannot be read although the feed can. Called only when it was asked for. */
function statusDownFindings(c) {
  const { mem, input, now } = c;
  if (input.statusError === undefined) {
    mem.statusDownSince = null;
    return [];
  }
  if (!input.feed.ok) return mem.groups.statusDown;
  mem.statusDownSince ??= now;
  return lasting("status", now - mem.statusDownSince, 3 * MIN, Infinity, `the operator status cannot be read (${input.statusError}): only the public page is being watched`, c.admin("status"));
}

/** Why the page is blank, as far as the last status tells. */
function whoHides(s) {
  if (!isRec(s)) return "the operator status is not known";
  const why = [];
  for (const id of list(s.carHiddenBy)) {
    const d = list(s.devices).find((x) => x.id === id);
    why.push(`Share live is off on phone ${d ? label(d) : id}`);
  }
  if (s.hidden) why.push("hidden by the operator");
  if (s.enabled === false) why.push("the tracker is switched off");
  return why.join("; ") || "the operator status does not say why";
}

function feedFindings(c, f) {
  const { mem, now } = c;
  const out = [];
  const at = isNum(f.asOf) ? f.asOf : f.now;
  const blank = f.state === "paused" || f.state === "off";
  const moving = f.state === "live" || f.state === "stopped" || f.state === "lost";

  mem.blankSince = blank ? (mem.blankSince ?? now) : null;
  if (blank) {
    const shareOn = "switch Share live on in the app, or unapprove a phone that is not riding along";
    const fix =
      f.state === "off"
        ? mem.status?.enabled === true
          ? `${LOG}; ${c.admin("status")}`
          : c.admin("enable")
        : mem.status?.hidden
          ? c.admin("show")
          : finishMissing(c, mem.status)
            ? `first the finish, if the car has arrived: ${finishFix(c, at)}   then ${shareOn}`
            : shareOn;
    out.push(...lasting("blank", now - mem.blankSince, Infinity, 40 * S, `the public page is ${f.state}: ${whoHides(mem.status)}`, fix));
  }

  if (isNum(f.start)) {
    if (mem.lastStart !== null && mem.lastStart !== f.start) {
      c.once.push({ ...warn("start-moved", `the start changed from ${when(mem.lastStart)} to ${when(f.start)}`, `was Start pressed again at the garage? If not: ${c.admin("status")}`), once: true });
    }
    mem.lastStart = f.start;
    mem.vanished = 0;
    mem.vanishedSince = null;
  } else if (mem.lastStart !== null && !blank) {
    mem.vanished++;
    // From the first look that misses it: an outage or a pause before that does not count.
    mem.vanishedSince ??= now;
    // A reset on purpose (after a rehearsal) looks the same; it is let go after a while.
    if (now - mem.vanishedSince > 30 * MIN) mem.lastStart = null;
    else if (mem.vanished >= 2) {
      // Stop pressed at the garage looks the same as well, and a start set by hand would then
      // make the server ignore the real Start press. So the car is asked first.
      const fix = `call the car: was Stop pressed, or is this a reset? Then leave it, the next Start press counts. ONLY if the car is already on the road: ${c.admin(`set start=${new Date(mem.lastStart).toISOString()}`)}`;
      out.push(alert("vanished", `the run has vanished: the page is back to "${f.state}", the start was ${when(mem.lastStart)}`, fix));
    }
  }

  if (f.state === "lost") {
    const ms = at - (isNum(f.stateSince) ? f.stateSince : at);
    const fresh = isNum(f.heard) && at - f.heard <= 2 * MIN;
    // A warning already given stands: one report is no all clear while the car is still lost.
    const warned = mem.groups.feed.some((x) => x.key === "lost");
    if (fresh) out.push(...lasting("lost", ms, (warned ? 8 : 10) * MIN, 25 * MIN, `no new position for ${span(ms)}, but the phones still report`, "call the car: is it parked, is the app in front, location Always?"));
    else out.push(...lasting("lost", ms, 8 * MIN, 15 * MIN, `nothing heard from the car, no position for ${span(ms)}`, "call the car: are the phones on, with signal?"));
  }
  if (f.state === "stopped" && isNum(f.stateSince)) {
    // Past the longest planned stop (20 minutes unless the --expect file says), and well past it.
    const longest = (isNum(c.expect.longestStopMin) ? c.expect.longestStopMin : 20) * MIN;
    out.push(...lasting("stopped", at - f.stateSince, longest + 5 * MIN, longest + 25 * MIN, `the car has been stopped for ${span(at - f.stateSince)}${f.near ? `, ${f.near}` : ""}`, "call the car"));
  }
  // A primary phone with OwnTracks or Traccar Client has no Start button and names no driver: the
  // operator page does both.
  const plain = plainApp(primaryOf(mem.status)) !== null;
  // The page no longer says "overdue" while it keeps the departure to itself: the status knows it.
  const depart = departOf(c, f);
  if (depart !== null && mem.status?.plan?.sample !== true && f.start === null && (f.state === "pre" || f.state === "overdue") && f.now >= depart) {
    const ms = f.now - depart;
    const asked = plain ? "has Start been pressed, or set on the operator page?" : "has Start been pressed?";
    out.push(...lasting("overdue", ms, 10 * MIN, 30 * MIN, `no start ${span(ms)} after the planned departure`, `call the car: ${asked} Else: ${c.admin("set start=<time>")}`));
  }
  // A run of the plan's own time ends after most of it: under 80% of it is far too early.
  if (f.state === "finished" && isNum(f.start) && isNum(f.finish) && isNum(f.plan?.totalS) && f.finish - f.start < 0.8 * f.plan.totalS * S) {
    out.push(alert("early-finish", `the run shows finished after only ${span(f.finish - f.start)}`, `call the car: is it still on the road? Then: ${c.admin("set unfinish=true force=true")}`));
  }
  if (moving && !isNum(f.finish)) out.push(...arrivalFindings(c, f, at));
  if (f.route?.offRoute === true && moving) out.push(warn("off-route", `the car is off route${f.near ? `, ${f.near}` : ""}`));
  if (moving && isNum(c.expect.shiftH) && isNum(f.driver?.since) && at - f.driver.since > c.expect.shiftH * H) {
    out.push(warn("driver", `${f.driver.name} has been the driver for ${span(at - f.driver.since)}`, plain ? "was the driver change pressed in the app, or set on the operator page?" : "was the driver change pressed in the app?"));
  }
  if (typeof f.note === "string" && f.note !== "") out.push(warn("banner", `a banner is on the page: "${f.note}"`, c.admin("set note=null")));

  if (moving && isNum(f.time?.eta)) {
    // Against the estimate of five minutes ago, or the last one there was before a gap.
    while (mem.etas.length > 1 && now - mem.etas[0].t > 5 * MIN) mem.etas.shift();
    const ref = mem.etas[0];
    if (ref && Math.abs(f.time.eta - ref.eta) > 30 * MIN) {
      out.push(warn("eta", `the finish estimate jumped ${span(f.time.eta - ref.eta)} ${f.time.eta > ref.eta ? "later" : "earlier"}, to ${when(f.time.eta)}`));
    }
    mem.etas.push({ t: now, eta: f.time.eta });
  } else if (f.state === "finished") mem.etas = [];
  return out;
}

/** The facts that are times: said as such, so that a wrong one (PM, another day) is heard. */
const TIME_FACTS = new Set(["plan departure", "start", "finish", "noAutoFinishBefore", "window from", "window until"]);

/** Tell of a value that is not what it was. Named once: the new value is what counts from then on. */
function fact(c, name, value) {
  if (value === undefined) return;
  const text = JSON.stringify(value);
  const known = c.mem.facts[name];
  const said = (v) => (!TIME_FACTS.has(name) ? JSON.stringify(v) : isNum(v) ? when(v) : "automatic");
  if (known !== undefined && JSON.stringify(known) !== text) {
    c.once.push({ ...alert(`fact:${name}`, `${name} changed from ${said(known)} to ${said(value)}`, `was that you? If not: ${c.admin("status")}`), once: true });
  }
  c.mem.facts[name] = value;
}

function noteFeedFacts(c, f) {
  fact(c, "page id", f.page);
  // The feed names the plan file. The revision of what the settings make of it is the
  // operator's (noteStatusFacts): once a setting changes the plan the two differ, so they are
  // kept as two facts, or each poll would tell a change.
  fact(c, "plan file", f.plan?.rev);
  // A departure the page does not show comes as null, which says nothing about the plan.
  if (isNum(f.plan?.depart)) fact(c, "plan departure", f.plan.depart);
  fact(c, "plan total", f.plan?.totalS);
  fact(c, "plan route", f.plan?.route);
  fact(c, "note", f.note);
  fact(c, "showSpeed", f.speed?.show);
}

function noteStatusFacts(c, s) {
  fact(c, "server version", s.serverVersion);
  fact(c, "plan rev", s.plan?.rev);
  fact(c, "plan file", s.plan?.file);
  fact(c, "plan departure", s.plan?.depart);
  fact(c, "plan loaded", s.planLoaded);
  fact(c, "enabled", s.enabled);
  const o = isRec(s.overrides) ? s.overrides : {};
  // Left out of the status until it is first used, so that its absence has to count as null.
  fact(c, "noAutoFinishBefore", o.noAutoFinishBefore ?? null);
  for (const [k, v] of Object.entries(o)) {
    // The window is told by its two ends, below; who set the speed switch, by the switch itself.
    if (k !== "noAutoFinishBefore" && k !== "liveFrom" && k !== "liveUntil" && k !== "speedSet") fact(c, k, v ?? null);
  }
  fact(c, "window from", s.liveFrom);
  fact(c, "window until", s.liveUntil);
  for (const [k, v] of Object.entries(isRec(s.cfg) ? s.cfg : {})) fact(c, `cadence ${k}`, v);
  const approved = list(s.devices).filter((d) => d.approved);
  fact(c, "approved phones", approved.map((d) => d.code).sort());
  fact(c, "primary phone", approved.find((d) => d.primary)?.code ?? null);
  fact(c, "preview links", s.previewEpoch);
}

/** How much a counter rose since the last look; after a restart it counts from nothing. */
function rise(before, after) {
  if (!isNum(after)) return 0;
  if (!isNum(before)) return 0;
  return after >= before ? after - before : after;
}

function statusFindings(c, s) {
  const { mem, now } = c;
  const out = [];
  const at = isNum(s.now) ? s.now : now;
  const devices = list(s.devices);
  const approved = devices.filter((d) => d.approved);

  // ── the phones ──
  for (const d of approved) {
    if (d.st && d.st.bg !== "always") {
      out.push(alert(`bg:${d.code}`, `phone ${label(d)}: location permission is "${d.st.bg}", not "always"`, "call the car: the phone's settings for the app, location Always"));
    }
  }
  const quiet = approved.find((d) => at - d.lastSeen >= 3 * MIN);
  const strangers = devices.filter((d) => !d.approved && at - d.lastSeen < 3 * MIN);
  if (quiet) {
    for (const d of strangers) {
      const app = plainApp(d);
      // OwnTracks and Traccar Client show no code. Such a phone becomes a new one when its name
      // in the app, or the upload key, is changed; its id begins with that name.
      out.push(
        app === null
          ? alert(`stranger:${d.code}`, `unknown phone ${d.code} is reporting while ${label(quiet)} is silent: the app may have been reinstalled`, `if the car confirms the code: ${c.admin(`approve ${d.id}`)}`)
          : alert(`stranger:${d.code}`, `unknown ${app} phone ${d.code} is reporting while ${label(quiet)} is silent: its name in ${app}, or the upload key, may have been changed`, `if the car confirms the name in its id: ${c.admin(`approve ${d.id}`)}`)
      );
    }
  }
  const running = isNum(s.start) && !isNum(s.finish);
  // Before the window a phone may well be switched off; after the finish it may too.
  const expected = !isNum(s.finish) && (running || (at >= s.liveFrom && at <= s.liveUntil));
  // A parked phone records nothing new, so only a moving car's points can be called flat.
  const live = mem.feed?.state === "live";
  for (const d of approved) {
    const p = mem.phones[d.id];
    if (!p || p.points !== d.points || !live) mem.phones[d.id] = { points: d.points, at: now };
  }
  if (expected) {
    for (const d of approved) {
      const app = plainApp(d);
      const others = approved.filter((o) => o !== d);
      if (others.some((o) => at - o.lastSeen < 2 * MIN)) {
        out.push(...lasting(`silent:${d.code}`, at - d.lastSeen, 10 * MIN, 20 * MIN, `phone ${label(d)} has been silent for ${span(at - d.lastSeen)}; the other one works`, `call the car: open ${app ?? "the app"} on that phone, check power and signal`));
      }
      if (live && others.some((o) => now - mem.phones[o.id].at < 3 * MIN)) {
        const flat = now - mem.phones[d.id].at;
        // Without a run of its own a phone with the app records nothing, whatever its location
        // setting is. OwnTracks and Traccar Client know no run and report no health: such a
        // phone is judged by its positions alone, and these have stopped.
        const [why, fix] =
          app !== null
            ? ["it has stopped reporting positions", `call the car: is ${app} still tracking, and the phone on power?`]
            : d.run?.active === true
              ? ["the other one works", "call the car: open the app on that phone, location Always"]
              : ["no run is going on it, so it records nothing", "call the car: press Start on that phone"];
        out.push(...lasting(`flat:${d.code}`, flat, 10 * MIN, 20 * MIN, `phone ${label(d)} has sent no new position for ${span(flat)}; ${why}`, fix));
      }
    }
  }
  for (const d of approved) {
    const q = d.st?.q;
    if (!isNum(q)) continue;
    const past = (mem.queues[d.id] ??= []);
    // The newest look that is at least ten minutes old stays at the front.
    while (past.length > 1 && now - past[1].t >= 10 * MIN) past.shift();
    const then = past[0];
    if (q > 1500) out.push(alert(`queue:${d.code}`, `phone ${label(d)} holds ${q} unsent positions`, "call the car: is there signal on that phone?"));
    else if (q > 300 && then && now - then.t >= 10 * MIN && q > then.q) {
      out.push(warn(`queue:${d.code}`, `phone ${label(d)} holds ${q} unsent positions, and more than ten minutes ago`));
    }
    past.push({ t: now, q });
  }

  // ── the server ──
  const n = s.sinceBoot ?? {};
  const before = mem.counters;
  // By when it started, not by whether the uptime is smaller than at the last look: a server
  // that had only just started may be up longer by now although it restarted in between.
  const bootAt = isNum(s.proc?.uptimeS) ? at - s.proc.uptimeS * S : null;
  const restarted =
    bootAt !== null && mem.bootAt !== null ? bootAt - mem.bootAt > 10 * S : bootAt === null && before !== null && n.ingest < before.ingest;
  if (restarted) {
    mem.restarts.push(now);
    c.once.push({ ...warn("restart", "the server restarted"), once: true });
  }
  mem.restarts = mem.restarts.filter((t) => now - t <= 30 * MIN);
  if (mem.restarts.length >= 2) out.push(alert("restarts", `the server restarted ${mem.restarts.length} times in 30 min`, LOG));
  mem.bootAt = bootAt;

  const texts = {
    storeFailed: [alert, "uploads could not be stored", `${LOG}, and ${DISK}`],
    rejected: [alert, "uploads were refused (400): the phone throws those away", LOG],
    futurePoints: [warn, "positions stamped in the future were set aside: a phone's clock is ahead", "the phone's settings: date and time set automatically"],
  };
  for (const [key, [make, text, fix]] of Object.entries(texts)) {
    const up = before ? rise(before[key], n[key]) : 0;
    if (up > 0) mem.rose[key] = now;
    if (isNum(mem.rose[key]) && now - mem.rose[key] < 5 * MIN) out.push(make(key, `${text} (${key} is ${n[key]})`, fix));
  }
  // A new engine error, or one that was already there when this watcher started. The text stays
  // in the status after the engine has recovered, so the health check says when it is over.
  const error = s.health?.engineError ?? null;
  if (error !== null && error !== mem.engineError) mem.rose.engine = now;
  mem.engineError = error;
  if (isNum(mem.rose.engine) && (now - mem.rose.engine < 5 * MIN || mem.engineSick)) out.push(alert("engine", `engine error: ${error ?? "gone again"}`, `${LOG}; ${RESTART}`));

  if (before) mem.shed.push({ t: now, n: rise(before.publicShed, n.publicShed) });
  mem.shed = mem.shed.filter((x) => now - x.t <= 5 * MIN);
  const shed = mem.shed.reduce((sum, x) => sum + x.n, 0);
  if (shed > 100) out.push(warn("shed", `${shed} page requests were turned away in 5 min`, "your host's dashboard: memory and load; give the server more of both"));
  mem.counters = n;

  const p = s.proc;
  if (isRec(p)) {
    const errors = rise(mem.rejections, p.rejections);
    mem.rejections = p.rejections;
    if (errors > 0) c.once.push({ ...warn("rejections", `${errors} unhandled error${errors === 1 ? "" : "s"} in the server: ${p.lastRejection ?? "no text"}`, LOG), once: true });
    const limit = c.expect.memLimitMb;
    if (isNum(limit) && isNum(p.rssMb)) out.push(...lasting("rss", p.rssMb / limit, 0.75, 0.9, `memory ${p.rssMb} of ${limit} MB`, RESTART));
    if (isNum(p.heapLimitMb) && p.heapLimitMb > 0 && isNum(p.heapMb)) {
      out.push(...lasting("heap", p.heapMb / p.heapLimitMb, 0.8, 0.9, `JavaScript memory ${p.heapMb} of ${p.heapLimitMb} MB`, RESTART));
    }
    if (isNum(p.diskFreeMb) && p.diskFreeMb < 500) {
      out.push((p.diskFreeMb < 200 ? alert : warn)("disk", `${p.diskFreeMb} MB of disk free`, `${DISK}, make it larger`));
    }
  }

  // ── the run ──
  if (running) {
    const fix = `ask the car. If that is right: ${c.admin("lock-start")}   If not: ${c.admin("set start=<time> force=true")}`;
    if (s.startEstimated === true) out.push(warn("start-kind", `the start ${when(s.start)} is an estimate`, fix));
    else if (s.startKind === "provisional" && at - s.start >= 45 * MIN) {
      out.push(warn("start-kind", `the start ${when(s.start)} is still not locked ${span(at - s.start)} after it`, fix));
    }
  }
  out.push(...windowFindings(c, s, at));
  noteFinish(c, s);
  return out;
}

// ── the end of the drive ──

/**
 * What this poll says of the end of the drive. Remembered, because once the crew drives off
 * again the car looks like one on the road. It counts for the run that was on at the time, and
 * for no later one (finishMissing).
 */
function noteEnd(c) {
  const { mem, input } = c;
  const f = input.feed.ok ? input.feed.body : null;
  // A hidden page says nothing of the car: what is being timed goes on.
  if (f !== null && f.state !== "paused" && f.state !== "off") {
    const at = isNum(f.asOf) ? f.asOf : f.now;
    const left = isNum(f.start) && isNum(f.mi?.left) ? f.mi.left : Infinity;
    // Within 10 km of the plan's finish, where plan.json has told it (not while it is hidden).
    const there = mem.finish !== null && isNum(f.start) && isNum(f.pos?.lat) && isNum(f.pos?.lon) && miles(f.pos, mem.finish) <= 10 / 1.609344;
    if (left <= 5 || there || isNum(f.finish)) mem.endSeen = at;
    // Timed from the last position, so that a parked car's counts from before this watcher was started.
    const since = isNum(f.pos?.t) ? Math.min(f.pos.t, at) : at;
    const open = isNum(f.start) && !isNum(f.finish);
    mem.closeSince = open && left <= 5 ? Math.min(mem.closeSince ?? since, since) : null;
    mem.doorSince = open && left <= 1.5 ? Math.min(mem.doorSince ?? since, since) : null;
    // (As if the page did not run late on purpose: the status does not.)
    if (open && isNum(f.pos?.t)) mem.lastPos = f.pos.t + f.now - at;
  }
  const s = input.status;
  // `run` is the drive as a preview shows it: it goes on when the public window has closed.
  if (isRec(s) && isNum(s.start) && (isNum(s.finish) || (isNum(s.run?.finish) && s.run.finish > s.start))) mem.endSeen = s.now;
}

/** The planned departure: the operator status's, else the feed's while the page shows it; null when neither says. */
function departOf(c, f = null) {
  const s = c.mem.status;
  if (isNum(s?.plan?.depart)) return s.plan.depart;
  const feed = f ?? c.mem.feed;
  return isNum(feed?.plan?.depart) ? feed.plan.depart : null;
}

/** The car has been near the hotel (or the run was finished once), and the server has no finish now. */
function finishMissing(c, s) {
  if (!isRec(s) || isNum(s.finish) || c.mem.endSeen === null) return false;
  const from = isNum(s.start) ? s.start : departOf(c);
  return from === null || c.mem.endSeen >= from;
}

/** Plainly still on the road: too far out at its last position to have come near the hotel since, even at 100 mph. */
function onTheRoad(f, at) {
  if (!isRec(f) || !isNum(f.mi?.left) || !isNum(f.pos?.t)) return false;
  return f.mi.left - (100 * Math.max(0, at - f.pos.t)) / H > 30;
}

/** How a time is written for the admin command, shown on one that may be about right. */
function writtenLike(t) {
  return `(written like ${minuteThere(t)}, which is Pacific time)`;
}

/** The finish by hand, at the minute only the crew knows. */
function finishFix(c, guess) {
  const t = c.mem.doorSince ?? c.mem.closeSince ?? guess;
  return `ask the crew when the car stopped at the hotel, then: ${c.admin("set finish=<the time the car stopped at the hotel> force=true")}   ${writtenLike(t)}`;
}

/**
 * The car looks arrived and there is no finish: until there is one, the page goes on showing
 * where the crew is. Called only while there is an unfinished run on the page.
 */
function arrivalFindings(c, f, at) {
  const { mem } = c;
  // The page runs late on purpose: the finish is recorded, and not shown yet.
  if (isNum(mem.status?.finish) && f.now - mem.status.now < 3 * MIN) return [];

  let why = null;
  if (mem.doorSince !== null && at - mem.doorSince >= 10 * MIN) why = `${f.mi.left} mi to go for ${span(at - mem.doorSince)}`;
  else if (mem.closeSince !== null && at - mem.closeSince >= 30 * MIN) why = `${f.mi.left} mi to go for ${span(at - mem.closeSince)}`;
  else if (isNum(f.time?.eta) && at - f.time.eta >= 20 * MIN) {
    const silent = !isNum(f.heard) || at - f.heard >= 5 * MIN;
    // Once told, a report alone is no all clear: a new position is, or a finish.
    const told = mem.groups.feed.some((x) => x.key === "arrival");
    if (silent || f.mi?.left <= 30 || told) why = `its projected finish was ${span(at - f.time.eta)} ago`;
  }
  if (why === null) return [];
  return [alert("arrival", `the car looks arrived but no finish is recorded (${why}): ask the crew`, finishFix(c, f.time?.eta ?? at))];
}

/** The public window closes, or has closed, on a run without a finish. */
function windowFindings(c, s, at) {
  if (isNum(s.finish) || !isNum(s.liveUntil) || !(at >= s.liveFrom) || s.liveUntil - at > 4 * H || at - s.liveUntil >= 12 * H) return [];
  const f = c.input.feed.ok ? c.input.feed.body : c.mem.feed;
  const depart = isNum(s.plan?.depart) ? s.plan.depart : departOf(c, f);
  if (depart === null) return [];
  const tell = (text, fix) => [alert("window", `the public window ${at > s.liveUntil ? "has closed" : `closes in ${span(s.liveUntil - at)}`} and ${text}`, fix)];

  // The window of a rehearsal: left as it is, or made longer by a day, it would hide the real run.
  const standard = `back to the default window: ${c.admin(DEFAULT_WINDOW)}`;
  if (at < depart) {
    const test = at < depart - WINDOW_BEFORE_MS;
    return tell("the real run is still to come", test ? `after the rehearsal, always: ${c.admin(RESET)}   then   ${c.admin(DEFAULT_WINDOW)}` : standard);
  }
  if (!isNum(s.start) && (f?.state === "pre" || f?.state === "overdue")) {
    return tell("no run is on the page", s.liveUntil < depart + WINDOW_AFTER_MS ? standard : "nothing to do, unless the run is still to come or the car is on the road: call it");
  }
  // The finish was missed. A longer window would publish whatever was driven afterwards, the
  // crew's way home included; the finish does not need one.
  if (finishMissing(c, s)) {
    return tell("the run is not finished, but the car has been near the hotel: do NOT extend it", `do NOT extend the window, that publishes the way home: ${finishFix(c, at)}`);
  }
  if (onTheRoad(f, at)) return tell("the run is not finished", c.admin("set liveUntil=+24h"));
  return tell("the run is not finished", `call the car. If it has been at the hotel, do NOT extend the window: ${finishFix(c, at)}   Only if it is still on the road may the window be made longer`);
}

/** What set an automatic finish (status.finishBy), when that was no fix at the door: then the minute may be off. */
const LOOSE_FINISH = { stop: "Stop pressed by the hotel", still: "parked by the hotel", left: "came to the hotel and drove off again" };

/** Such a finish is told once, to be compared with the minute the crew noted. */
function noteFinish(c, s) {
  if (!isNum(s.finish)) return;
  // A fix at the door as well, when there had been none for a while. Say the phones are
  // switched off as the car stops and on again in the hotel an hour later: that first fix
  // may record the finish an hour late.
  const gap = s.finishBy === "near" && c.mem.lastPos !== null ? s.finish - c.mem.lastPos : 0;
  const how = gap > 5 * MIN ? `a fix at the hotel, the first in ${span(gap)}` : LOOSE_FINISH[s.finishBy];
  if (how === undefined) return;
  const told = c.mem.finishTold;
  // (Fixes that come in late can move it by seconds. By more, and it is another one.)
  if (told !== null && told.by === s.finishBy && Math.abs(told.at - s.finish) <= MIN) return;
  c.mem.finishTold = { by: s.finishBy, at: s.finish };
  const text = `finish recorded by "${s.finishBy}" (${how}) at ${whenThere(s.finish)}: compare with the minute the crew noted; correct with set finish=<time>`;
  const fix = `if it is off, and while Share live is on on every phone (else the page is paused until it is): ${c.admin("set finish=<time> force=true")}   ${writtenLike(s.finish)}`;
  c.once.push({ ...warn("finish-by", text, fix), once: true });
}

function healthFindings(c, h) {
  // "plan": the tracker is not configured (its plan or page settings cannot be used).
  const problems = list(h.body?.problems).filter((p) => p === "store" || p === "engine" || p === "plan");
  if (h.status === 200 || h.status === 503) c.mem.engineSick = problems.includes("engine");
  c.mem.badHealth = h.status === 503 && problems.length > 0 ? c.mem.badHealth + 1 : 0;
  if (c.mem.badHealth < 2) return [];
  return [alert("health", `the server's health check says: ${problems.join(" and ")}`, `${LOG}; ${c.admin("status")}`)];
}

/** One line for all files: a deploy changes many of them, and each alert is read out in full. */
function fileFindings(c, files) {
  const gone = [];
  const changed = [];
  for (const f of files) {
    const known = c.mem.fileShas[f.name];
    if (f.sha === null) {
      c.mem.fileFails[f.name] = (c.mem.fileFails[f.name] ?? 0) + 1;
      if (c.mem.fileFails[f.name] >= 2) gone.push(f);
      continue;
    }
    c.mem.fileFails[f.name] = 0;
    if (known !== undefined && known !== f.sha) changed.push(f.name);
    c.mem.fileShas[f.name] = f.sha;
  }
  if (changed.length > 0) c.once.push({ ...alert("files-changed", `page files have changed: ${changed.join(", ")}`, "was there a deploy? Your host's list of deploys says"), once: true });
  if (gone.length === 0) return [];
  return [alert("files", `page files cannot be fetched (${gone[0].error}): ${gone.map((f) => f.name).join(", ")}`, LOG)];
}

// ───────────────────────────── what is said aloud ─────────────────────────────

/** How often a standing alert is said again: one that was slept through must not stay silent. */
const REPEAT_MS = 15 * MIN;

/**
 * From the findings of one poll to what is announced: each thing once, again when it gets
 * worse, an alert every 15 minutes while it lasts, and "all clear" when it has gone.
 * `said` is { key: { level, text, at } }. Returns { said, messages }; a message is
 * { level: "ALERT" | "WARN" | "CLEAR", text, fix, repeat, was }.
 */
export function announce(said, findings, now) {
  const next = {};
  const messages = [];
  for (const f of findings) {
    const { level, text, fix } = f;
    if (f.once) {
      messages.push({ level, text, fix, repeat: false });
      continue;
    }
    const before = said[f.key];
    // Once only: a level that goes up and down is not said at every turn.
    const worse = before?.worst === "WARN" && level === "ALERT";
    const again = before !== undefined && level === "ALERT" && now - before.at >= REPEAT_MS;
    if (before === undefined || worse || again) {
      messages.push({ level, text, fix, repeat: again && !worse });
      next[f.key] = { level, text, at: now, worst: level === "ALERT" || before?.worst === "ALERT" ? "ALERT" : "WARN" };
    } else next[f.key] = { ...before, level };
  }
  for (const [key, before] of Object.entries(said)) {
    if (next[key] === undefined) messages.push({ level: "CLEAR", text: `all clear, this is over: ${before.text}`, fix: null, repeat: false, was: before.worst });
  }
  return { said: next, messages };
}

/** One line on where things stand, for the hourly report. */
export function stateLine(mem, findings) {
  const f = mem.feed;
  const s = mem.status;
  const bits = [];
  if (!f) bits.push("the feed has not been read yet");
  else {
    bits.push(`page "${f.state}"`);
    if (f.mi) bits.push(`${Math.round(f.mi.done)} mi done, ${Math.round(f.mi.left)} to go`);
    if (f.near) bits.push(f.near);
    if (f.driver) bits.push(`${f.driver.name} driving`);
    if (f.time) bits.push(`finish ${when(f.time.eta)}`);
    if (isNum(f.heard)) bits.push(`heard ${span(f.now - f.heard)} ago`);
  }
  if (s) {
    for (const d of list(s.devices).filter((x) => x.approved)) {
      // A phone with no health report (OwnTracks, Traccar Client) has no queue to tell of.
      bits.push(`${d.code} ${span(s.now - d.lastSeen)} ago, ${d.points} pts${d.st ? `, ${d.st.q ?? "?"} queued` : ""}`);
    }
    bits.push(`server ${s.serverVersion}`);
    if (s.proc) bits.push(`${s.proc.rssMb} MB, up ${span(s.proc.uptimeS * S)}`);
  } else bits.push("public only");
  const open = findings.filter((x) => !x.once);
  bits.push(open.length === 0 ? "nothing open" : `OPEN: ${open.map((x) => x.text).join(" | ")}`);
  return bits.join("; ");
}

// ───────────────────────────── a rehearsal against a deployed server ─────────────────────────────

/** How long before the planned departure a made-up drive must be over: the clean-up comes before the window opens. */
const REHEARSAL_GAP_MS = 6 * H;

/**
 * May replay-track.mjs send a made-up drive to `base`? Pure. In order: this computer is always
 * allowed; anything else only over https, never a stored log, only with the operator status read
 * (`status`, or why not in `statusError`), with no run on the public page but the drive's own (it
 * is read again during a drive) and no other phone on a run (`dev` is the made-up one), not close
 * to the real run unless the plan is the sample, on the plan the server runs (`plan`: the
 * revision the drive follows), and with the public window either closed for the whole drive or
 * opened by hand, from before the drive's Start, under a test banner. `span`: { from, until,
 * start }, epoch ms: the drive's first fix less a minute, its end (or now, if later) plus a
 * minute, and its Start (its first fix). Last, `confirm` must be the host name of `base`.
 *
 * Returns { ok: true, mode, after } with mode "local", "closed" (no public page shows it) or "test"
 * (the public page shows it, under the banner), and `after`: the commands that clean up. Or
 * { ok: false, why, mode, after, type }, where `type` is there when the word of confirmation is all
 * that is missing: the exact command line to type.
 */
export function replayRule({ base, status, statusError = null, span: drive, plan, confirm = null, log = false, dev, args = [] }) {
  const url = new URL(base);
  if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return { ok: true, mode: "local", after: [] };
  const refuse = (why) => ({ ok: false, why });
  // The app's key travels in a header.
  if (url.protocol !== "https:") return refuse("a server that is not this computer takes a made-up drive over https only: the key travels in a header");
  // A stored log carries real phones' ids and old send times, and a phone's messages count in the order it sent them.
  if (log) return refuse("a stored log is never sent to a deployed server: it holds real phones' ids and old send times, and would be taken for them");
  if (!isRec(status) || !isRec(status.plan) || !isRec(status.overrides) || !isNum(status.liveFrom) || !isNum(status.liveUntil)) {
    return refuse(`cannot check that this is safe: ${statusError ?? "the operator status is not in the expected shape"}`);
  }
  // Read again during the drive, the run on the page can be the drive's own: it began at the
  // drive's Start, which is also the made-up phone's run. Any other run is not the drive's.
  const own = status.start === drive.start && list(status.devices).some((d) => d.id === dev && d.run?.id === drive.start);
  if (isNum(status.start) && !own) return refuse(`a run is on the public page there (started ${when(status.start)}): a made-up drive would be taken for it`);
  const busy = list(status.devices).find((d) => d.approved && d.id !== dev && d.run?.active === true);
  if (busy) return refuse(`phone ${busy.code} has a run going there: nothing is sent while a real phone may be on the road`);
  const depart = status.plan.depart;
  if (status.plan.sample !== true && drive.until > depart - REHEARSAL_GAP_MS && drive.from < depart + WINDOW_AFTER_MS) {
    return refuse(`too close to the real run (it leaves ${when(depart)}): the clean-up has to be done before its public window opens`);
  }
  if (plan !== status.plan.rev) return refuse(`this computer's settings give plan ${plan}, the server runs ${status.plan.rev}`);

  const o = status.overrides;
  const flags = `--base ${base}`;
  const after = [adminCommand(RESET, flags), adminCommand(`unapprove ${dev}`, flags)];
  let mode = "closed";
  if (drive.from <= status.liveUntil && drive.until >= status.liveFrom) {
    if (o.liveFrom === null && o.liveUntil === null) return refuse("the public window of the real run is open: a made-up drive would be the run");
    if (!(typeof o.note === "string" && /test/i.test(o.note))) {
      return refuse(`the public window is open, and no banner says this is a test. Put one up first:  ${adminCommand(`set note="${TEST_BANNER}"`, flags)}`);
    }
    // The page shows a run only from a Start inside its window. A drive sent at once lies in the
    // past, so a window opened just now misses its Start, and the page would show nothing.
    if (!(drive.start >= status.liveFrom && drive.start <= status.liveUntil)) {
      const realtime = args.includes("--realtime") ? "" : "   or send the drive as it happens, with --realtime";
      return refuse(
        `the drive's Start (${when(drive.start)}) falls outside the public window opened by hand (${when(status.liveFrom)} to ${when(status.liveUntil)}), ` +
          `so the page would not show the drive. Open the window from the Start:  ${adminCommand(`set liveFrom=${minuteThere(drive.start)} liveUntil=+6h`, flags)}${realtime}`
      );
    }
    mode = "test";
    after.push(adminCommand(DEFAULT_WINDOW, flags));
  }
  if (confirm !== url.hostname) {
    const words = args.filter((a, i) => a !== "--confirm" && args[i - 1] !== "--confirm");
    const type = ["node server/scripts/replay-track.mjs", ...words, "--confirm", url.hostname].join(" ");
    const why = confirm === null ? `this sends a made-up drive to ${url.hostname}: say so with --confirm ${url.hostname}` : `--confirm ${confirm} is not ${url.hostname}, the server it would go to`;
    return { ok: false, why, mode, after, type };
  }
  return { ok: true, mode, after };
}
