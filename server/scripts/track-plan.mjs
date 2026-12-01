#!/usr/bin/env node
/**
 * The plan your settings make, in words, before the tracker runs it.
 *
 *   node server/scripts/track-plan.mjs [NAME=value ...] [--json]
 *
 * Reads the run's settings as the server does (TRACK_DEPART, TRACK_PLAN_HOURS, TRACK_STOPS,
 * TRACK_PLAN_ROUTE, TRACK_PLAN_FILE, and what the page shows: TRACK_SHOW_DEPARTURE,
 * TRACK_SHOW_STOPS, TRACK_STOP_DETAIL, TRACK_SHOW_SPEED): each from the environment, else from
 * server/.env, then the NAME=value words on top, so that a setting can be tried before it is
 * saved. Prints the plan (route, departure, plan time, every stop with its time, the finish,
 * what the page shows), or every problem: a setting the tracker cannot use stops it.
 *
 * It writes nothing and sends nothing. Ends with 0 = usable, 1 = problems, 2 = usage.
 * Plain Node from 22.18 on: the plan is worked out by the server's own code (src/livePlan.ts,
 * src/livePublic.ts), which Node loads as it is.
 */
import { fileURLToPath } from "node:url";
import { serverModule } from "./lib/server-code.mjs";
import { RUN_SETTINGS, runSettingsHere } from "./lib/track-server.mjs";

const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));

const USAGE = `The plan your settings make, in words (writes nothing, sends nothing)

  node server/scripts/track-plan.mjs [NAME=value ...] [--json]

Reads the settings from the environment, else from server/.env; NAME=value words go on top,
so a setting can be tried before it is saved, for example:

  node server/scripts/track-plan.mjs TRACK_DEPART=2030-05-01T01:30:00-04:00 TRACK_PLAN_HOURS=36:30 "TRACK_STOPS=466:12, 942:12"

The settings: ${RUN_SETTINGS.join(", ")}.
--json prints the answer as JSON.

Ends with 0 = the settings can be used, 1 = they cannot (each problem is said), 2 = usage.
`;

class UsageError extends Error {}

function parseArgs(argv) {
  const out = { json: false, help: false, set: {} };
  for (const a of argv) {
    if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a.startsWith("-")) throw new UsageError(`unknown option ${a}`);
    else {
      const eq = a.indexOf("=");
      if (eq <= 0) throw new UsageError(`"${a}" is not NAME=value`);
      const name = a.slice(0, eq);
      if (!RUN_SETTINGS.includes(name)) throw new UsageError(`${name} is not one of the run's settings (${RUN_SETTINGS.join(", ")})`);
      out.set[name] = a.slice(eq + 1);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const lp = await serverModule("livePlan.ts");
  const pub = await serverModule("livePublic.ts");
  const settings = { ...runSettingsHere(), ...args.set };
  const loaded = lp.planFromEnv(settings, { serverDir: SERVER_DIR });
  const revealed = pub.revealFromEnv(settings);
  const problems = [...(loaded.ok ? [] : loaded.problems), ...(revealed.ok ? [] : revealed.problems)];
  if (problems.length > 0) {
    if (args.json) console.log(JSON.stringify({ ok: false, problems }, null, 2));
    else console.log(["These settings cannot be used. The tracker would not start:", ...problems.map((p) => `  ${p}`)].join("\n"));
    return 1;
  }
  const words = lp.describePlan(loaded, revealed.reveal);
  if (args.json) {
    const { plan, fileRev, sample, from, settings: set, notes } = loaded;
    console.log(JSON.stringify({ ok: true, rev: plan.rev, file: fileRev, sample, from, settings: set, notes, reveal: revealed.reveal, words }, null, 2));
  } else console.log(words.join("\n"));
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    if (e instanceof UsageError) {
      console.error(`${e.message} (try --help)`);
      process.exitCode = 2;
    } else {
      console.error(`track-plan failed: ${e?.message ?? e}`);
      process.exitCode = 1;
    }
  }
);
