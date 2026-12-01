#!/usr/bin/env node
// Publish an over-the-air update, after checking that a build exists that can receive it.
//
//   node scripts/ota.js --message "what changed"            (channel "production")
//   node scripts/ota.js preview --message "what changed"    (another channel)
//   node scripts/ota.js --check                             (only check; publish nothing)
//
// An update reaches a phone only when the app on that phone has the same "runtime version".
// Under the default policy (fingerprint) it is worked out from the app's native setup: a
// change to app.config.ts, app.json, eas.json, an icon or a native package changes it, and
// an update published after such a change reaches nobody. This script compares the two
// first and stops when they differ. Under any other policy (APP_RUNTIME_VERSION_POLICY) it
// is made of version numbers only: a native change leaves it as it was, so this check
// cannot see one. After such a change, make a new build.
//
// It needs the EAS command (npm install -g eas-cli) and a signed-in account (eas login).
"use strict";
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const APP_DIR = path.resolve(__dirname, "..");

const USAGE = `Usage: node scripts/ota.js [channel] --message "<what changed>" [options]

  channel               the channel to publish to (default: production). The update goes to
                        the branch of the same name.
  --message <text>      what changed; shown in the list of updates
  --platform <p>        ios (default), android or all
  --environment <name>  the EAS environment whose variables are built into the update
                        (default: the channel's name)
  --check               compare with the builds and stop; publish nothing
  --force               publish even when no build can receive the update
`;

/** Read the command line. Returns { error } for anything it does not understand. */
function parseArgs(argv) {
  const out = { channel: "production", platform: "ios", environment: "", message: "", check: false, force: false, help: false };
  let channelSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--check") out.check = true;
    else if (a === "--force") out.force = true;
    else if (a === "--message" || a === "--platform" || a === "--environment") {
      const value = argv[++i];
      if (value == null || value.startsWith("--")) return { error: `${a} needs a value.` };
      out[a.slice(2)] = value;
    } else if (!a.startsWith("-") && !channelSeen) {
      out.channel = a;
      channelSeen = true;
    } else return { error: `Not understood: ${a}` };
  }
  if (!/^[A-Za-z0-9._-]+$/.test(out.channel)) return { error: `"${out.channel}" is not a channel name.` };
  if (!["ios", "android", "all"].includes(out.platform)) return { error: "--platform is ios, android or all." };
  if (!out.environment) out.environment = out.channel;
  if (!/^[A-Za-z0-9._-]+$/.test(out.environment)) return { error: `"${out.environment}" is not an environment name.` };
  if (!out.help && !out.check && !out.message.trim()) return { error: '--message "<what changed>" is needed.' };
  return out;
}

/**
 * Can a build on this channel receive an update made from this code?
 * `builds` is the answer of "eas build:list --json": the newest first.
 */
function judge(localRuntime, builds, channel) {
  const finished = (Array.isArray(builds) ? builds : []).filter(
    (b) => b && b.channel === channel && b.status === "FINISHED" && typeof b.runtimeVersion === "string"
  );
  if (!finished.length) return { ok: false, why: "no-build" };
  const newest = finished[0];
  if (newest.runtimeVersion === localRuntime) return { ok: true, build: newest };
  const older = finished.find((b) => b.runtimeVersion === localRuntime);
  return older ? { ok: false, why: "older-build", build: older, newest } : { ok: false, why: "no-match", newest };
}

/** A build in a few words: version, build number and date, where the list gives them. */
function aboutBuild(build) {
  const parts = [
    build.appVersion && `version ${build.appVersion}`,
    build.appBuildVersion && `build ${build.appBuildVersion}`,
    build.createdAt && `made ${String(build.createdAt).slice(0, 10)}`,
  ];
  return parts.filter(Boolean).join(", ") || "no details";
}

/** The sentences for a verdict. */
function explain(verdict, platform, channel, localRuntime) {
  if (verdict.ok) return [`${platform}: the newest build on "${channel}" (${aboutBuild(verdict.build)}) can receive this update.`];
  const rebuild = `eas build --platform ${platform} --profile ${channel}`;
  if (verdict.why === "no-build") {
    return [`${platform}: there is no finished build on the channel "${channel}", so nothing could receive this update.`, `Make a build first:  ${rebuild}`];
  }
  const lines = [
    `${platform}: this code does not match the newest build on "${channel}" (${aboutBuild(verdict.newest)}).`,
    `  this code:  ${localRuntime}`,
    `  that build: ${verdict.newest.runtimeVersion}`,
  ];
  if (verdict.why === "older-build") {
    lines.push(`It matches an older build (${aboutBuild(verdict.build)}): phones on the newest one would not get the update.`);
  } else {
    lines.push(
      "Something that is part of the app itself has changed (app.config.ts, app.json, eas.json, an icon, a native package).",
      `An update cannot carry that. Make a new build:  ${rebuild}`
    );
  }
  return lines;
}

function run(command, args, extraEnv, show) {
  return spawnSync(command, args, {
    cwd: APP_DIR,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
    stdio: show ? "inherit" : ["ignore", "pipe", "pipe"],
    // Windows starts npx and eas through its shell; quote what has spaces in it.
    shell: process.platform === "win32",
  });
}

function json(result) {
  if (result.error || result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.error) {
    console.error(`${args.error}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  // Files named .env on this computer are for "expo start". They are left out here, so a
  // value meant for your own computer can never end up in a published update.
  const env = { EXPO_NO_DOTENV: "1" };
  const eas = process.env.EAS_BIN || "eas";

  const config = json(run("npx", ["expo", "config", "--json"], env));
  if (!config) {
    console.error('The app\'s settings could not be read. Run "npx expo config" to see why.');
    return 1;
  }
  const bundleId = (config.ios && config.ios.bundleIdentifier) || "";
  if (!config.updates || !config.updates.url) {
    console.error("Over-the-air updates are switched off in this app: it has no Expo project id yet.");
    return 1;
  }
  if (/^com\.example\./.test(bundleId)) {
    console.error("This app still has the placeholder id (com.example...). Give it your own before you publish.");
    return 1;
  }
  console.log(`${config.name} (${bundleId}), channel "${args.channel}", environment "${args.environment}"`);

  const platforms = args.platform === "all" ? ["ios", "android"] : [args.platform];
  let blocked = false;
  for (const platform of platforms) {
    const local = json(run("npx", ["expo-updates", "runtimeversion:resolve", "--platform", platform], env));
    if (!local || typeof local.runtimeVersion !== "string") {
      console.error(`${platform}: the runtime version of this code could not be worked out.`);
      blocked = true;
      continue;
    }
    const builds = json(run(eas, ["build:list", "--platform", platform, "--limit", "50", "--json", "--non-interactive"], env));
    if (!builds) {
      console.error(`${platform}: the list of builds could not be read. Is the EAS command installed, and are you signed in (eas login)?`);
      blocked = true;
      continue;
    }
    const verdict = judge(local.runtimeVersion, builds, args.channel);
    for (const line of explain(verdict, platform, args.channel, local.runtimeVersion)) {
      (verdict.ok ? console.log : console.error)(line);
    }
    if (!verdict.ok) blocked = true;
  }
  if (args.check) return blocked ? 1 : 0;
  if (blocked && !args.force) {
    console.error("\nNothing was published. (--force publishes anyway.)");
    return 1;
  }
  if (blocked) console.error("\n--force: publishing anyway.");
  const quote = (s) => (process.platform === "win32" ? `"${String(s).replace(/"/g, '\\"')}"` : s);
  const published = run(
    eas,
    ["update", "--branch", args.channel, "--platform", args.platform, "--environment", args.environment, "--clear-cache", "--message", quote(args.message)],
    { ...env, CI: "1" },
    true
  );
  return published.status == null ? 1 : published.status;
}

module.exports = { parseArgs, judge, explain };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
