#!/usr/bin/env node
// Writes src/licences.json: the open-source packages inside the app, with their licences,
// for the "Data sources and licences" screen. Run it after a package is added, removed or
// updated, and commit the file it writes:
//
//   node scripts/licences.js              the packages that really end up in the app
//   node scripts/licences.js --installed  every package the app is installed with (no bundling)
//
// The first form bundles the app once for each platform (about half a minute, no network)
// to see which packages its JavaScript uses, and adds the native modules Expo builds in.
// Licences come from package-lock.json, or from the package's own package.json where the
// lock file has none.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const APP_DIR = path.resolve(__dirname, "..");

/** "node_modules/a/node_modules/@s/b" -> "@s/b" */
function nameOf(lockPath) {
  return lockPath.slice(lockPath.lastIndexOf("node_modules/") + "node_modules/".length);
}

/** The licence as one short text, or null. Old packages write {type} or a "licenses" list. */
function licenceOf(pkg) {
  const one = (v) => (typeof v === "string" ? v : v && typeof v.type === "string" ? v.type : null);
  if (pkg.license != null) return one(pkg.license);
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map(one).filter(Boolean).join(" OR ") || null;
  return null;
}

/** A web address for the package: its repository, else its home page. https only, or null. */
function linkOf(pkg) {
  const repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository && pkg.repository.url;
  const candidates = [];
  if (typeof repo === "string") {
    const github = /github\.com[:/]([^/]+\/[^/#]+?)(\.git)?(#.*)?$/.exec(repo) || /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(repo);
    candidates.push(github ? `https://github.com/${github[1]}` : repo);
  }
  if (typeof pkg.homepage === "string") candidates.push(pkg.homepage);
  return candidates.find((c) => /^https:\/\/[^\s]+$/.test(c)) || null;
}

/** Package names whose files are named in a Metro source map. */
function namesInMap(mapFile) {
  const names = new Set();
  for (const source of JSON.parse(fs.readFileSync(mapFile, "utf8")).sources || []) {
    const at = String(source).lastIndexOf("node_modules/");
    if (at < 0) continue;
    const parts = String(source).slice(at + "node_modules/".length).split("/");
    names.add(parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0]);
  }
  return names;
}

/** Bundle the app for both platforms into a throw-away folder and read the maps. */
function namesInBundles(appDir) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "app-licences-"));
  try {
    const r = spawnSync(
      "npx",
      ["expo", "export", "--platform", "ios", "--platform", "android", "--dump-sourcemap", "--no-bytecode", "--output-dir", out],
      { cwd: appDir, stdio: ["ignore", "ignore", "inherit"], shell: process.platform === "win32" }
    );
    if (r.status !== 0) return null;
    const names = new Set();
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".map")) for (const n of namesInMap(full)) names.add(n);
      }
    };
    walk(out);
    return names.size ? names : null;
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

/** Native modules Expo builds into the app; some have no JavaScript in the bundle. */
function nativeModuleNames(appDir) {
  const names = new Set();
  const cli = path.join(appDir, "node_modules", "expo-modules-autolinking", "bin", "expo-modules-autolinking.js");
  for (const platform of ["apple", "android"]) {
    const r = spawnSync(process.execPath, [cli, "resolve", "-p", platform, "--json"], { cwd: appDir, encoding: "utf8" });
    try {
      for (const m of JSON.parse(r.stdout).modules || []) names.add(m.packageName);
    } catch {
      // leave this platform out
    }
  }
  return names;
}

/** The list. `wanted` is a set of package names, or null for everything installed. */
function listPackages(appDir, wanted) {
  const lock = JSON.parse(fs.readFileSync(path.join(appDir, "package-lock.json"), "utf8"));
  const rows = new Map();
  for (const [lockPath, entry] of Object.entries(lock.packages || {})) {
    if (!lockPath || entry.dev || entry.link) continue; // the app itself, and tools used only to develop it
    const name = nameOf(lockPath);
    if (wanted && !wanted.has(name)) continue;
    let pkg = {};
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(appDir, lockPath, "package.json"), "utf8"));
    } catch {
      // not installed here: the lock file's own fields have to do
    }
    const key = `${name}@${entry.version}`;
    if (!rows.has(key)) {
      rows.set(key, { name, version: entry.version, licence: entry.license || licenceOf(pkg) || "not stated", url: linkOf(pkg) });
    }
  }
  return [...rows.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1));
}

function main(argv) {
  let wanted = null;
  if (!argv.includes("--installed")) {
    const bundled = namesInBundles(APP_DIR);
    if (!bundled) {
      console.error("The app could not be bundled, so the list was not written. Fix that, or run with --installed.");
      return 1;
    }
    wanted = new Set([...bundled, ...nativeModuleNames(APP_DIR)]);
  }
  const result = { basis: wanted ? "bundle" : "installed", packages: listPackages(APP_DIR, wanted) };
  const out = path.join(APP_DIR, "src", "licences.json");
  fs.writeFileSync(out, JSON.stringify(result, null, 1) + "\n");
  const count = {};
  for (const p of result.packages) count[p.licence] = (count[p.licence] || 0) + 1;
  console.log(`${result.packages.length} packages -> ${path.relative(APP_DIR, out)}`);
  console.log(Object.entries(count).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join(", "));
  return 0;
}

module.exports = { nameOf, licenceOf, linkOf, namesInMap, listPackages };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
