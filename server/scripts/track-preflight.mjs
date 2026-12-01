#!/usr/bin/env node
/**
 * Is everything ready? One command, one answer: GO or NO-GO, with a line and a command for
 * every reason.
 *
 *   node server/scripts/track-preflight.mjs [--phase deployed|rehearsal|clean|window|start]
 *        [--expect file.json] [--confirm] [--all] [--base <url> | --local]
 *
 * Read-only: it sends GET requests and the admin command "status", and reads git. The
 * status comes from track-admin.mjs, so that the admin key is read in one place only.
 * The server is chosen as track-admin.mjs chooses it (lib/track-server.mjs): there is no
 * default. The rules are in lib/track-rules.mjs. Plain Node, no dependencies: what the server
 * publishes of the plan, and its page id, come from the server's own code (src/livePublic.ts),
 * which Node loads as it is from version 22.18 on.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serverModule } from "./lib/server-code.mjs";
import { MANUAL_LIST, PHASES, departureOf, expectProblems, phaseFor, preflightRules, preflightVerdict, when } from "./lib/track-rules.mjs";
import { LOCAL_BASE, NO_SERVER, SERVER_LINE_START, UsageError, chooseServer, runSettingsHere, serverLine } from "./lib/track-server.mjs";

const ADMIN_CLI = fileURLToPath(new URL("./track-admin.mjs", import.meta.url));
const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));
const PAGE_DIR = fileURLToPath(new URL("../public/track/", import.meta.url));

const USAGE = `Live tracker preflight (read-only)

  node server/scripts/track-preflight.mjs [--phase <phase>] [--expect file.json] [--confirm] [--all] [--base <url> | --local]

Phases, by the server's clock and the departure it has
  deployed   any time after a deploy or a change of settings
  rehearsal  a test drive on the public page: the window opened by hand for it, the test banner
             up, and only before the real run's window opens
  clean      the last day: nothing stored, everything at its default
  window     from 3 hours before the departure: the phones report
  start      the last 15 minutes
  Without --phase the time to the departure picks one (never rehearsal), and the first line says which.

Options
  --expect <file>  what to expect, as JSON; every key optional, what is missing is "not checked":
                   {"devices": ["A1B2C3", "D4E5F6"], "primary": "A1B2C3", "serverVersion": "1.0.8",
                    "planRev": "...", "depart": "2030-05-01T01:30:00-04:00", "planRoute": "central",
                    "planHours": [34, 40], "stops": 3, "app": "1.3.4",
                    "cadence": {"sampleS": 5, "flushS": 10, "hbS": 30},
                    "showDeparture": false, "showStops": "after-start", "stopDetail": "name",
                    "showSpeed": true, "delayS": 0, "etaMode": "paced", "node": "26.13.1",
                    "memLimitMb": 2048, "shiftH": 7, "longestStopMin": 20}
                   (devices: the codes the phones show, or full ids; for OwnTracks and
                   Traccar Client, the code on the operator page. planRev: what
                   "track-admin.mjs plan" prints. Keep the file out of git.)
  --confirm        the manual list has been gone through
  --all            print what is right as well
  --base, --local  as in track-admin.mjs: the server to check. Without them TRACK_BASE (in the
                   environment, else in server/.env) names it; there is no default

The run is what the server runs and what the --expect file says: nothing of it is built in.
Ends with 0 = GO, 1 = NO-GO, 2 = could not tell.
`;

export { UsageError };

// ───────────────────────────── shared with track-watch.mjs ─────────────────────────────

/**
 * The options both tools have in common. `own` names the tool's other ones:
 * { "--phase": "value", "--all": "flag" }. Returns { expect, opts }; serverOf(opts) names
 * the server, once the tool knows it needs one (--help and --test-alert do not).
 */
export function parseCommon(argv, own) {
  const known = { "--base": "value", "--expect": "value", "--local": "flag", "--help": "flag", ...own };
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const eq = argv[i].startsWith("--") ? argv[i].indexOf("=") : -1;
    const name = eq === -1 ? argv[i] : argv[i].slice(0, eq);
    if (!Object.hasOwn(known, name)) throw new UsageError(`unknown option ${name}`);
    if (known[name] === "flag") opts[name] = true;
    else {
      const value = eq === -1 ? argv[++i] : argv[i].slice(eq + 1);
      if (value === undefined || value === "") throw new UsageError(`${name} needs a value`);
      opts[name] = value;
    }
  }
  let expect = {};
  if (opts["--expect"]) {
    try {
      expect = JSON.parse(readFileSync(opts["--expect"], "utf8"));
    } catch (e) {
      throw new UsageError(`--expect ${opts["--expect"]}: ${e.message}`);
    }
    const problems = expectProblems(expect);
    if (problems.length > 0) throw new UsageError(`--expect ${opts["--expect"]}: ${problems.join("; ")}`);
  }
  return { expect, opts };
}

/**
 * The server to act on, from --base or --local, else TRACK_BASE (lib/track-server.mjs):
 * { base, from, flags }. `flags` name it again in the commands the rules print, so that a
 * fix goes to the server that was checked. A UsageError when nothing names a server, or when
 * --base and --local name two.
 */
export function serverOf(opts) {
  const chosen = chooseServer({ base: opts["--base"] ?? null, local: opts["--local"] === true });
  if (!chosen) throw new UsageError(NO_SERVER);
  try {
    new URL(chosen.base);
  } catch {
    throw new UsageError(`${chosen.from} must be a URL such as https://example.com`);
  }
  return { ...chosen, flags: chosen.base === LOCAL_BASE ? "--local" : `--base ${chosen.base}` };
}

/** One GET. Never throws: { ok, status, ms, bytes, error }. */
export async function get(url, timeoutMs = 15_000) {
  const t0 = performance.now();
  const took = () => Math.round(performance.now() - t0);
  try {
    const res = await fetch(url, {
      redirect: "manual",
      headers: { "cache-control": "no-cache" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    return { ok: res.status === 200, status: res.status, ms: took(), bytes, error: res.status === 200 ? null : `HTTP ${res.status}` };
  } catch (e) {
    const error = e?.name === "TimeoutError" ? `no answer in ${timeoutMs / 1000} s` : (e?.cause?.code ?? e?.cause?.message ?? e?.message ?? "request failed");
    return { ok: false, status: null, ms: took(), bytes: null, error: String(error) };
  }
}

/** One GET of JSON: { ok, status, ms, body, error }. Something else than an object is an error. */
export async function getJson(url, timeoutMs) {
  const { bytes, ...r } = await get(url, timeoutMs);
  let body = null;
  try {
    body = bytes ? JSON.parse(bytes.toString("utf8")) : null;
  } catch {
    body = null;
  }
  if (typeof body !== "object" || body === null) return { ...r, ok: false, body: null, error: r.error ?? "not JSON" };
  return { ...r, body };
}

/** Run a program. Never throws: { code, out, err, killed (it took too long), missing (there is no such program here) }. */
export function run(cmd, args, timeoutMs = 30_000) {
  return new Promise((done) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (e, out, err) => {
      done({
        code: e ? (typeof e.code === "number" ? e.code : 1) : 0,
        out: String(out),
        err: String(err) || (e && typeof e.code !== "number" ? e.message : ""),
        killed: e?.killed === true,
        missing: e?.code === "ENOENT",
      });
    });
  });
}

/** The operator status through track-admin.mjs: { status, error, noKey }. */
export async function readStatus(base, timeoutMs = 80_000) {
  const r = await run(process.execPath, [ADMIN_CLI, "status", "--json", "--base", base], timeoutMs);
  // track-admin names the server it asks before anything else; that line is no part of an error.
  const lines = r.err.trim().split("\n").filter((line) => !line.startsWith(SERVER_LINE_START));
  const said = r.killed ? `no answer in ${timeoutMs / 1000} s` : lines.join(" ");
  if (r.code !== 0) return { status: null, error: said || `track-admin ended with ${r.code}`, noKey: /TRACK_ADMIN_KEY is not set/.test(said) };
  try {
    return { status: JSON.parse(r.out), error: null, noKey: false };
  } catch {
    return { status: null, error: "track-admin printed no JSON", noKey: false };
  }
}

/** The page's files in this checkout: [{ name, bytes }]. Dot files are never served, so they are left out. */
export function localPageFiles(dir = PAGE_DIR) {
  const out = [];
  const walk = (rel) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith(".")) continue;
      const name = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(name);
      else if (e.isFile()) out.push({ name, bytes: readFileSync(join(dir, name)) });
    }
  };
  walk("");
  return out;
}

/** Where a page file is served. */
export function pageUrl(base, name) {
  return `${base}/track/${name === "index.html" ? "" : name}`;
}

export function sha(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** True when this file is the program that was started (and not imported by another). */
export function isMain(url) {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

// ───────────────────────────── collecting ─────────────────────────────

/** Each health address three times, a second apart. */
async function probe(base) {
  const out = [];
  for (let i = 0; i < 3; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 1000));
    for (const path of ["/api/health", "/track/health"]) out.push({ path, ...(await getJson(base + path)) });
  }
  return out;
}

async function readGit() {
  const git = (...args) => run("git", ["-C", SERVER_DIR, "--no-optional-locks", ...args]);
  const [head, origin, dirty] = [await git("rev-parse", "HEAD"), await git("rev-parse", "origin/main"), await git("status", "--porcelain", "--", ".")];
  for (const r of [head, origin, dirty]) if (r.code !== 0) return { error: r.err.trim().split("\n")[0] || "git failed" };
  return { head: head.out.trim(), originMain: origin.out.trim(), dirty: dirty.out.split("\n").filter((l) => l !== ""), error: null };
}

/**
 * The page's files as served, against this checkout, and the page id the server makes of these
 * files (pageIdOf in src/livePublic.ts, the server's own code).
 */
async function compareFiles(base) {
  const pub = await serverModule("livePublic.ts");
  let local;
  try {
    local = localPageFiles();
  } catch {
    return null;
  }
  const files = [];
  for (const f of local) {
    const r = await get(pageUrl(base, f.name), 30_000);
    // A 404 is an answer (the file is not there); no answer at all is not known.
    if (r.ok) files.push({ name: f.name, same: r.bytes.equals(f.bytes), error: null });
    else files.push({ name: f.name, same: r.status === 404 ? false : null, error: r.error });
  }
  return { pageId: pub.pageIdOf(local), list: files };
}

/**
 * What this computer's settings make (planFromEnv in src/livePlan.ts, on the run's settings in
 * the environment, else in server/.env): { ok, plan } or { ok: false, problems }, and the bodies
 * of plan.json the server should make of that plan: the one before a run is on the page and the
 * one during it (the same text unless the stops wait for the start), by the server's own code
 * (planBodies in src/livePublic.ts). `texts` is null when the page's settings cannot be used.
 */
async function readLocalPlan() {
  const [lp, pub] = [await serverModule("livePlan.ts"), await serverModule("livePublic.ts")];
  try {
    const settings = runSettingsHere();
    const loaded = lp.planFromEnv(settings, { serverDir: SERVER_DIR });
    const revealed = pub.revealFromEnv(settings);
    if (!loaded.ok) return { result: loaded, texts: null };
    if (!revealed.ok) return { result: { ok: false, problems: revealed.problems }, texts: null };
    const bodies = pub.planBodies(loaded.plan, revealed.reveal, { fileRev: loaded.fileRev, sample: loaded.sample });
    return { result: loaded, texts: [bodies.quiet.text, bodies.open.text] };
  } catch (e) {
    return { result: { ok: false, problems: [`they could not be worked out: ${e?.message ?? e}`] }, texts: null };
  }
}

/** The served plan.json: { body, error, same (null when it or the local one cannot be read) }. */
async function readServedPlan(base, localTexts) {
  const r = await get(`${base}/track/plan.json`);
  if (!r.ok) return { body: null, error: r.error, same: null };
  const text = r.bytes.toString("utf8");
  try {
    return { body: JSON.parse(text), error: null, same: localTexts === null ? null : localTexts.includes(text) };
  } catch {
    return { body: null, error: "not JSON", same: null };
  }
}

async function collect(base) {
  const reach = await probe(base);
  const local = await readLocalPlan();
  let feed = await getJson(`${base}/track/feed.json`);
  let plan = await readServedPlan(base, local.texts);
  // The feed names the body plan.json is; a run that comes onto the page between the two
  // requests changes it. So once more, before a difference counts.
  if (feed.ok && plan.body && feed.body?.plan?.tag !== plan.body.tag) {
    feed = await getJson(`${base}/track/feed.json`);
    plan = await readServedPlan(base, local.texts);
  }
  const status = await readStatus(base);
  return {
    reach,
    feed: feed.ok ? feed.body : null,
    feedError: feed.error,
    servedPlan: plan.body,
    servedPlanError: plan.error,
    servedPlanSame: plan.same,
    localPlan: local.result,
    status: status.status,
    statusError: status.error,
    files: await compareFiles(base),
    git: await readGit(),
  };
}

// ───────────────────────────── main ─────────────────────────────

async function main() {
  const { expect, opts } = parseCommon(process.argv.slice(2), { "--phase": "value", "--confirm": "flag", "--all": "flag" });
  if (opts["--help"]) {
    console.log(USAGE);
    return 0;
  }
  const named = opts["--phase"];
  if (named !== undefined && !PHASES.includes(named)) throw new UsageError(`--phase must be one of ${PHASES.join(", ")}`);
  const confirm = opts["--confirm"] === true;
  const server = serverOf(opts);
  const { base, flags } = server;
  console.error(serverLine(server));

  const facts = await collect(base);
  const now = Date.now();
  // Without --phase, the time to the server's own departure picks one. A sample plan's departure
  // is not the team's: then it is the phase after a deploy.
  const depart = departureOf(facts.status, facts.feed, expect);
  const sample = facts.status?.plan?.sample === true;
  if (named === undefined && depart === null && !sample) {
    throw new UsageError('name the phase with --phase: when the run leaves is not known here (the operator status cannot be read, and the page does not show the departure; "depart" in the --expect file would do)');
  }
  const phase = named ?? (sample ? "deployed" : phaseFor(depart, facts.status?.now ?? facts.feed?.now ?? now));
  const findings = preflightRules({ phase, now, expect, flags, confirm, ...facts });
  const { word, code } = preflightVerdict(findings);

  const chosen = named !== undefined ? "" : sample ? ", chosen: the server runs the sample plan" : `, chosen by the time to the departure, ${when(depart)}`;
  const lines = [`${word}   (${phase}${chosen}, ${base})`];
  if (code === 2) lines.push("Something could not be checked. Treat it as NO-GO.");
  const show = (level) => {
    for (const f of findings.filter((x) => x.level === level)) {
      const tag = f.unknown ? "UNKNOWN" : level;
      lines.push(`  ${tag.padEnd(8)}${f.text}${f.fix ? `\n          -> ${f.fix}` : ""}`);
    }
  };
  show("NO-GO");
  show("WARN");
  if (opts["--all"]) show("OK");
  else lines.push(`  ${findings.filter((f) => f.level === "OK").length} checks are OK (--all lists them)`);
  lines.push("", confirm ? "Manual list (confirmed)" : "Manual list");
  for (const item of MANUAL_LIST) lines.push(`  [${confirm ? "x" : " "}] ${item}`);
  console.log(lines.join("\n"));
  return code;
}

if (isMain(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(e instanceof UsageError ? `${e.message} (try --help)` : `track-preflight failed: ${e?.message ?? e}`);
      process.exitCode = 2;
    }
  );
}
