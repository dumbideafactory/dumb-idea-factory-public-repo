#!/usr/bin/env node
/**
 * The tracker's pages in a real browser, with no server: every scenario of the page dev server
 * (track-page-dev.mjs, which answers from fixtures) loaded in a headless Chromium, and the
 * operator page with its mock. A page fails on any console error, page error, error the page
 * caught and reported itself (a warning that begins "[tracker]"), failed request to the dev
 * server, or Content-Security-Policy violation.
 *
 *   node scripts/page-check.mjs [--only live,stopped]
 *
 * Each scenario is loaded twice over: as a new deployment shows it (none of the TRACK_SHOW_*
 * settings, the sample plan), and with everything shown and a departure of the team's own. The
 * first at a desktop's size, the second at a desktop's and a phone's.
 *
 * The map's street style comes from another site. Nothing leaves this computer: that request is
 * answered here with a small style of the same kind (a line layer on an empty source), so the page
 * goes through the same steps as with the real one. Any other request to another site is refused,
 * and counts as a failure: the page should make none.
 *
 * Playwright is not one of the server's packages. This finds it as Node does (a node_modules
 * folder above this file, or NODE_PATH), and says how to get it when it is not there. CI installs
 * it for the one job that runs this (.github/workflows/ci.yml). Exit code 0 when every page
 * passes, 1 when one fails, 2 when the check cannot run.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEV = fileURLToPath(new URL("./track-page-dev.mjs", import.meta.url));
/** The Playwright version CI installs (.github/workflows/ci.yml). Another one works as well. */
export const PLAYWRIGHT_VERSION = "1.63.0";
/** The map's street style (public/track/track.js STYLE_URL). */
const STYLE_URL = "https://tiles.openfreemap.org/styles/dark";
/** A street style that needs nothing from the network: an empty source and a line on it. */
export const STAND_IN_STYLE = {
  version: 8,
  name: "Stand-in for the street map",
  sources: { streets: { type: "geojson", data: { type: "FeatureCollection", features: [] } } },
  layers: [
    { id: "streets-background", type: "background", paint: { "background-color": "#101010" } },
    { id: "streets-roads", type: "line", source: "streets", paint: { "line-color": "#303030" } },
  ],
};
/** How long a page may take to show its state, and how long it is then watched for errors. */
const READY_MS = 20_000;
const SETTLE_MS = 1500;
/** The admin mock's key (track-page-dev.mjs). */
const MOCK_ADMIN_KEY = "dev";

export const SIZES = { desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } };

/** The two ways the dev server is run: its environment, and the sizes each page is looked at. */
export const PASSES = [
  { name: "defaults", env: {}, sizes: ["desktop"] },
  {
    name: "everything shown",
    env: { TRACK_DEPART: "2030-05-01T01:30:00-04:00", TRACK_SHOW_DEPARTURE: "true", TRACK_SHOW_STOPS: "always", TRACK_STOP_DETAIL: "exact", TRACK_SHOW_SPEED: "true" },
    sizes: ["desktop", "phone"],
  },
];

/** How to get Playwright without adding it to the project. */
const INSTALL = `  npm i --no-save --prefix <folder> playwright@${PLAYWRIGHT_VERSION}
  <folder>/node_modules/.bin/playwright install chromium
  NODE_PATH=<folder>/node_modules node scripts/page-check.mjs`;

const USAGE = `The tracker's pages in a headless Chromium, from the page dev server's fixtures (no server).

  node scripts/page-check.mjs [--only <scenario>,<scenario>...]

A page fails on any console error, page error, error the page caught and reported itself (a
warning that begins "[tracker]"), failed request to the dev server, or Content-Security-Policy
violation. It needs Playwright (CI uses ${PLAYWRIGHT_VERSION}), which is not one of the server's
packages. To install it outside the project, in a folder of your own:

${INSTALL}`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const o = { only: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--only") {
      const v = argv[++i];
      if (!v) throw new UsageError("--only needs scenario names, such as live,stopped");
      o.only = v.split(",").map((s) => s.trim()).filter(Boolean);
    } else throw new UsageError(`unknown option ${a}`);
  }
  return o;
}

/** Playwright as Node finds it from here, or null. */
export function loadPlaywright(from = import.meta.url) {
  try {
    return createRequire(from)("playwright");
  } catch (e) {
    if (e?.code === "MODULE_NOT_FOUND") return null;
    throw e;
  }
}

/** The scenarios the dev server lists on its /dev page (each has a link "/track/?scenario=NAME"). */
export function scenariosIn(html) {
  const names = [...html.matchAll(/href="\/track\/\?scenario=([a-z0-9-]+)"/g)].map((m) => m[1]);
  return [...new Set(names)];
}

/** A request to the dev server itself. */
const isLocal = (url) => /^http:\/\/127\.0\.0\.1:\d+\//.test(url);

/** How the tracker page begins a warning of its own (public/track/track.js, warn()). */
export const PAGE_WARNING = "[tracker] ";

/**
 * What one console message counts as: a problem's text, or null. Every error counts. The page
 * catches its own errors, leaves out the part that failed (the map, say) and reports it as a
 * warning that begins PAGE_WARNING, so those count too. The browser's own warnings, such as a
 * WebGL driver's, do not.
 */
export function consoleProblem(type, text, url) {
  const where = url ? ` (${url})` : "";
  if (type === "error") return `console error: ${text}${where}`;
  if (type === "warning" && text.startsWith(PAGE_WARNING)) return `page warning: ${text}${where}`;
  return null;
}

/** Start the dev server on a free port: { base, stop }. */
async function startDev(env) {
  const child = spawn(process.execPath, [DEV, "--port", "0"], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  const base = await new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`the page dev server did not start:\n${out}`)), 30_000);
    const read = (d) => {
      out += String(d);
      const m = /tracker page: (http:\/\/127\.0\.0\.1:\d+)\/track\//.exec(out);
      if (m) {
        clearTimeout(timer);
        done(m[1]);
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", (code) => {
      clearTimeout(timer);
      fail(new Error(`the page dev server stopped (exit code ${code}):\n${out}`));
    });
  });
  return {
    base,
    stop: () =>
      new Promise((done) => {
        if (child.exitCode !== null || child.signalCode !== null) return done();
        child.once("exit", () => done());
        child.kill("SIGTERM");
      }),
  };
}

/**
 * Look at one page: [problems], none when it passes. `ready` is what shows that the page has
 * done its first work; `act` does something on it once it is there.
 */
async function lookAt(browser, url, size, { ready, act } = {}) {
  const problems = [];
  const context = await browser.newContext({ viewport: SIZES[size] });
  try {
    const page = await context.newPage();
    // Set before any script of the page runs, and read at the end: violations the page did not log.
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) => {
        window.__cspViolations.push(`${e.violatedDirective} blocked ${e.blockedURI || "an inline script or style"}`);
      });
    });
    await page.route(
      (u) => !isLocal(u.href),
      (route) => {
        const href = route.request().url();
        if (href === STYLE_URL) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(STAND_IN_STYLE) });
        problems.push(`a request to another site: ${href}`);
        return route.abort();
      }
    );
    page.on("console", (m) => {
      const problem = consoleProblem(m.type(), m.text(), m.location()?.url);
      if (problem) problems.push(problem);
    });
    page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
    page.on("crash", () => problems.push("the page crashed"));
    page.on("requestfailed", (r) => {
      if (isLocal(r.url())) problems.push(`request failed: ${r.method()} ${r.url()}: ${r.failure()?.errorText ?? "?"}`);
    });
    page.on("response", (r) => {
      if (isLocal(r.url()) && r.status() >= 400) problems.push(`HTTP ${r.status()}: ${r.request().method()} ${r.url()}`);
    });
    await page.goto(url, { waitUntil: "load", timeout: READY_MS });
    if (ready) await page.waitForSelector(ready, { timeout: READY_MS });
    if (act) await act(page);
    await page.waitForLoadState("networkidle", { timeout: READY_MS }).catch(() => problems.push("the page did not go quiet"));
    await page.waitForTimeout(SETTLE_MS);
    const csp = await page.evaluate(() => window.__cspViolations ?? []);
    for (const v of csp) problems.push(`Content-Security-Policy: ${v}`);
  } catch (e) {
    problems.push(String(e?.message ?? e).split("\n")[0]);
  }
  // Taken before the page is closed: closing it cuts off a request that is on its way.
  const found = [...new Set(problems)];
  await context.close();
  return found;
}

/** Type the admin mock's key in and wait for the status. */
async function signIn(page) {
  await page.fill("#key", MOCK_ADMIN_KEY);
  await page.press("#key", "Enter");
  // The status is shown once it has come back.
  await page.waitForSelector("#summary:not([hidden])", { timeout: READY_MS });
}

/** A made-up upload key for the maker; no request may carry it. */
const SETUP_KEY = "page-check-upload-key-0123456789abcdef";

/**
 * Make one phone's setup code on the operator page. Throws (a problem for lookAt) when the code
 * is not drawn, the link is not the app's, the page scrolls sideways, or the key leaves the page.
 */
async function setUpPhone(page, app, os) {
  const leaks = [];
  page.on("request", (r) => {
    if (r.url().includes(SETUP_KEY) || (r.postData() ?? "").includes(SETUP_KEY)) leaks.push(`${r.method()} ${r.url()}`);
  });
  await signIn(page);
  await page.click("#ps-summary");
  await page.check(`#ps-app-${app}`);
  await page.check(`#ps-os-${os}`);
  await page.fill("#ps-name", "van-rear");
  await page.fill("#ps-key", SETUP_KEY);
  await page.click("#ps-make");
  await page.waitForSelector("#ps-qr svg path", { timeout: READY_MS });
  const got = await page.evaluate(() => ({
    link: document.getElementById("ps-link").value,
    open: document.getElementById("ps-open").getAttribute("href"),
    steps: document.querySelectorAll("#ps-steps li").length,
    wide: document.documentElement.scrollWidth - window.innerWidth,
    origin: location.origin,
  }));
  const want = app === "traccar" ? `${got.origin}/api/track/traccar/${SETUP_KEY}?id=van-rear&` : "owntracks:///config?inline=";
  if (!got.link.startsWith(want)) throw new Error(`the setup link begins ${JSON.stringify(got.link.slice(0, 60))}, not ${JSON.stringify(want)}`);
  if (app === "traccar" && !got.open.startsWith("org.traccar.client://config?url=")) throw new Error(`the Open link is ${JSON.stringify(got.open.slice(0, 40))}`);
  if (got.steps < 4) throw new Error(`only ${got.steps} steps are shown`);
  if (got.wide > 0) throw new Error(`the page scrolls sideways by ${got.wide} px`);
  if (leaks.length > 0) throw new Error(`a request carried the upload key: ${leaks[0]}`);
}

/** Every page of one pass: [{ name, problems }]. */
async function checkPass(browser, pass, only, say) {
  const dev = await startDev(pass.env);
  const results = [];
  try {
    const listed = scenariosIn(await (await fetch(`${dev.base}/dev`)).text());
    if (listed.length < 8) throw new Error(`the dev server's /dev page lists ${listed.length} scenarios; the eight states at least were expected`);
    const unknown = (only ?? []).filter((s) => !listed.includes(s));
    if (unknown.length > 0) throw new UsageError(`no such scenario: ${unknown.join(", ")} (there are ${listed.join(", ")})`);
    const pages = [];
    for (const scenario of only ?? listed) {
      for (const size of pass.sizes) {
        pages.push({ name: `${scenario}, ${size}`, url: `${dev.base}/track/?scenario=${scenario}`, size, ready: '#app:not([data-state="init"])' });
      }
    }
    if (!only) {
      // Framed by a host page, as a team's website shows it.
      pages.push({ name: "live, framed", url: `${dev.base}/embed?scenario=live`, size: "desktop" });
      // The operator page, with its key typed in: the mock's status, phones and buttons; at both
      // sizes, as it is used from a phone in the car too.
      for (const size of ["desktop", "phone"]) {
        pages.push({ name: `operator page, ${size}`, url: `${dev.base}/track/admin.html`, size, ready: "#key", act: signIn });
      }
      // Its "Set up a phone" maker, for each app and phone, at both sizes.
      for (const [app, os, size] of [["traccar", "android", "phone"], ["owntracks", "android", "phone"], ["owntracks", "iphone", "desktop"], ["traccar", "iphone", "desktop"]]) {
        pages.push({ name: `operator page, set up a phone: ${app} on ${os}, ${size}`, url: `${dev.base}/track/admin.html`, size, ready: "#key", act: (page) => setUpPhone(page, app, os) });
      }
    }
    for (const p of pages) {
      const problems = await lookAt(browser, p.url, p.size, p);
      say(`${problems.length === 0 ? "ok  " : "FAIL"}  ${pass.name}: ${p.name}`);
      for (const problem of problems) say(`        ${problem}`);
      results.push({ name: `${pass.name}: ${p.name}`, problems });
    }
  } finally {
    await dev.stop();
  }
  return results;
}

/** The whole check. Resolves to the exit code. */
export async function main(argv = process.argv.slice(2), say = (line) => console.log(line), warn = (line) => console.error(line)) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    warn(`${e.message} (try --help)`);
    return 2;
  }
  if (o.help) {
    say(USAGE);
    return 0;
  }
  const playwright = loadPlaywright();
  if (!playwright) {
    warn(`Playwright is not installed where Node can find it (it is not one of the server's packages).\nTo install it outside the project, in a folder of your own:\n\n${INSTALL}`);
    return 2;
  }
  let browser;
  try {
    browser = await playwright.chromium.launch();
  } catch (e) {
    warn(`Chromium did not start (${String(e?.message ?? e).split("\n")[0]}). Install it with: npx playwright@${PLAYWRIGHT_VERSION} install --with-deps chromium`);
    return 2;
  }
  const results = [];
  try {
    for (const pass of PASSES) results.push(...(await checkPass(browser, pass, o.only, say)));
  } catch (e) {
    warn(e instanceof UsageError ? `${e.message} (try --help)` : `The check could not run: ${e?.message ?? e}`);
    return 2;
  } finally {
    await browser.close();
  }
  const failed = results.filter((r) => r.problems.length > 0);
  say(`${results.length} pages, ${failed.length === 0 ? "all passed" : `${failed.length} failed`}.`);
  return failed.length === 0 ? 0 : 1;
}

function isMain(url) {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(`page-check failed: ${e?.message ?? e}`);
      process.exitCode = 1;
    }
  );
}
