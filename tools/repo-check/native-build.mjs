#!/usr/bin/env node
/**
 * Says when a pull request changes what the installed app is built from. Such a change reaches
 * phones only through a new store build: an over-the-air update cannot carry it (see
 * app/scripts/ota.js). Plain Node (22 or newer), no packages.
 *
 *   node tools/repo-check/native-build.mjs --base <ref> --head <ref> [--root <dir>]
 *
 * It compares <head> with the commit where it left <base> (git merge-base), and looks for:
 *   - a change to the "dependencies", the "scripts" or the "expo" settings in app/package.json;
 *   - a change to the packages that app/package-lock.json installs for the app (packages for
 *     development only left out): they decide the native modules;
 *   - app/app.config.ts, app/app.example.json or app/app.json, app/eas.json, app/.easignore;
 *   - the files in app/assets/ that the app's config names (its icons and splash screen);
 *   - a native plugin (app/plugins/), or the native folders app/ios/ and app/android/;
 *   - what else the build fingerprint (@expo/fingerprint) reads: app/.gitignore, package
 *     patches (app/patches/, app/cng-patches/) and the fingerprint's own settings
 *     (app/fingerprint.config.js, app/.fingerprintignore).
 * Under the default runtime policy (fingerprint), a change to what the fingerprint reads also
 * gives the app a new runtime version: an over-the-air update made after it reaches only phones
 * with a new store build.
 * In GitHub Actions it prints a notice for the pull request. It only informs: it exits 0
 * whatever it finds, and 2 when it cannot run.
 */
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const ICONS = "the icons in app/assets/";

/** Paths whose change needs a new build: [pattern, what to call it]. */
export const NATIVE_PATHS = [
  [/^app\/app\.config\.ts$/, "app/app.config.ts"],
  [/^app\/app(\.example)?\.json$/, "the app's identity file (app.json)"],
  [/^app\/eas\.json$/, "app/eas.json"],
  [/^app\/\.easignore$/, "app/.easignore"],
  [/^app\/assets\//, ICONS],
  [/^app\/plugins\//, "a native plugin in app/plugins/"],
  [/^app\/(ios|android)\//, "a native folder (app/ios or app/android)"],
  [/^app\/\.gitignore$/, "app/.gitignore (the build fingerprint reads it)"],
  [/^app\/(patches|cng-patches)\//, "a package patch (app/patches/ or app/cng-patches/)"],
  [/^app\/(fingerprint\.config\.c?js|\.fingerprintignore)$/, "the build fingerprint's settings"],
];

/** The parts of app/package.json that are part of a build ("scripts" is read by the build fingerprint). */
const PACKAGE_PARTS = ["dependencies", "scripts", "expo"];

/** The files in app/assets/ that the app's config names ("./assets/icon.png"): its icons and splash screen. */
export function configAssets(configText) {
  return new Set([...String(configText).matchAll(/["'`]\.\/(assets\/[^"'`\s]+)["'`]/g)].map((m) => `app/${m[1]}`));
}

/**
 * The packages a lockfile installs for the app, packages for development only left out: one
 * line per package, with its version and where it came from. null when there is no lockfile,
 * undefined when it cannot be read.
 */
function installed(text) {
  if (text === null) return null;
  const lock = parsed(text);
  if (!lock || typeof lock.packages !== "object" || lock.packages === null) return undefined;
  return Object.entries(lock.packages)
    .filter(([path, entry]) => path !== "" && !entry?.dev)
    .map(([path, entry]) => `${path} ${entry?.version ?? ""} ${entry?.resolved ?? ""}`)
    .sort()
    .join("\n");
}

/** A JSON value with its object keys sorted, so that a reordering is not a change. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
  }
  return value;
}

function parsed(text) {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return undefined; // not JSON: counted as a change
  }
}

/**
 * Why a change needs a new build: a list of reasons, [] when it does not.
 * `changed`: the paths the change touches. `packageBefore` and `packageAfter`: the text of
 * app/package.json before and after (null when the file is not there). `more.lockBefore` and
 * `more.lockAfter`: the same for app/package-lock.json. `more.assets`: the files in
 * app/assets/ that the config names (configAssets); without it, any file there counts.
 */
export function nativeReasons(changed, packageBefore = null, packageAfter = null, more = {}) {
  const { lockBefore = null, lockAfter = null, assets = null } = more;
  const reasons = [];
  for (const [pattern, what] of NATIVE_PATHS) {
    const hit = changed.some((p) => pattern.test(p) && (what !== ICONS || assets === null || assets.has(p)));
    if (hit && !reasons.includes(what)) reasons.push(what);
  }
  if (changed.includes("app/package-lock.json")) {
    const before = installed(lockBefore);
    const after = installed(lockAfter);
    if (before === undefined || after === undefined || before !== after) reasons.unshift("the packages that app/package-lock.json installs for the app");
  }
  if (changed.includes("app/package.json")) {
    const before = parsed(packageBefore);
    const after = parsed(packageAfter);
    const parts = PACKAGE_PARTS.filter(
      (part) => before === undefined || after === undefined || JSON.stringify(canonical(before?.[part] ?? null)) !== JSON.stringify(canonical(after?.[part] ?? null))
    );
    if (parts.length) reasons.unshift(`the ${parts.map((p) => `"${p}"`).join(", ").replace(/, ([^,]*)$/, " and $1")} in app/package.json`);
  }
  return reasons;
}

/** The notice for a list of reasons. */
export function notice(reasons) {
  return (
    `This pull request changes ${reasons.join(", ")}. ` +
    "Phones get that only from a new store build, not from an over-the-air update. Make a new build before you publish updates made from it."
  );
}

function git(root, args) {
  return execFileSync("git", args, { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
}

function fileAt(root, ref, path) {
  try {
    return git(root, ["show", `${ref}:${path}`]);
  } catch {
    return null;
  }
}

export function parseArgs(argv) {
  const out = { base: null, head: null, root: DEFAULT_ROOT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a !== "--base" && a !== "--head" && a !== "--root") return { error: `Not understood: ${a}` };
    if (v === undefined || v.startsWith("--")) return { error: `${a} needs a value.` };
    out[a.slice(2)] = a === "--root" ? resolve(v) : v;
    i++;
  }
  if (!out.base || !out.head) return { error: "Give both --base <ref> and --head <ref>." };
  return out;
}

export function main(argv, env = process.env) {
  const args = parseArgs(argv);
  if (args.error) {
    process.stderr.write(`${args.error}\n\nUsage: node tools/repo-check/native-build.mjs --base <ref> --head <ref> [--root <dir>]\n`);
    return 2;
  }
  try {
    const from = git(args.root, ["merge-base", args.base, args.head]).trim();
    const changed = git(args.root, ["diff", "--name-only", "-z", from, args.head]).split("\0").filter(Boolean);
    const lockfile = changed.includes("app/package-lock.json");
    const configs = ["app/app.config.ts", "app/app.example.json", "app/app.json"].map((p) => fileAt(args.root, args.head, p)).filter((t) => t !== null);
    const reasons = nativeReasons(changed, fileAt(args.root, from, "app/package.json"), fileAt(args.root, args.head, "app/package.json"), {
      lockBefore: lockfile ? fileAt(args.root, from, "app/package-lock.json") : null,
      lockAfter: lockfile ? fileAt(args.root, args.head, "app/package-lock.json") : null,
      assets: configs.length ? configAssets(configs.join("\n")) : null,
    });
    if (reasons.length === 0) {
      process.stdout.write("No change to the app's native setup: an over-the-air update can carry this.\n");
    } else if (env.GITHUB_ACTIONS === "true") {
      process.stdout.write(`::notice title=New app build needed::${notice(reasons).replace(/%/g, "%25")}\n`);
    } else {
      process.stdout.write(`New app build needed. ${notice(reasons)}\n`);
    }
    return 0;
  } catch (e) {
    const detail = e && e.stderr && e.stderr.length ? String(e.stderr).trim() : e instanceof Error ? e.message : String(e);
    process.stderr.write(`The check could not run: ${detail}\n`);
    return 2;
  }
}

const isMain = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exitCode = main(process.argv.slice(2));
