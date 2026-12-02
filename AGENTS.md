# AGENTS.md

How to work in this repository. It is written for coding agents and for people alike.
[CONTRIBUTING.md](CONTRIBUTING.md) has the same rules, with a little more on each.

## What this is

The Cannonball Real Time Tracker Project is a live trip tracker for a drive from New York to Los Angeles, made so
that any team can run its own and help build it. Its phone app is called Route Manager. In code
the project is `CannonballTracker` (`cannonballtracker`, `cannonball-tracker`).

- `app/` is an Expo SDK 54 React Native app in TypeScript. It shows live aircraft around the
  phone, driving aids such as routes and road reports, and a trip panel. With **Share live**
  on, it sends the car's position to the team's server.
- `server/` is Express and TypeScript, run with tsx. It is a proxy for paid data services: it
  holds the keys, caches answers and keeps to hourly caps. It is also the live tracker: the
  phones' upload endpoint, the operator's endpoint and the public page.

## Helping a team set up its tracker

Most people who set up a tracker are not programmers. When someone asks for help with the setup,
follow [docs/start-here.md](docs/start-here.md), in its order, one step at a time, in plain words.
[docs/setup-with-ai.md](docs/setup-with-ai.md) is the message they may paste into a chat assistant.

- Never ask for a key, and never print one. Keys go in Render's dashboard or in `server/.env`.
  The tools read `server/.env` themselves.
- Never make a key yourself: a key is made with `openssl rand -hex 32` (or step 1 of the guide)
  on the person's own computer.
- With no `--base`, `--local` or `TRACK_BASE`, the operator's tools act on no server. Check which
  server a command acts on before you run it, and ask before anything the server would refuse
  without `force=true`.
- `render.yaml` at the root is the Blueprint of the Deploy to Render button. Every team that
  pressed it runs it, so change it rarely. `tools/deploy-button.test.mjs` holds its rules.

## Where things are

- `app/App.tsx`: the top level of the app. `app/src/`: the code, with each test beside its
  file as `*.test.tsx`. `app/src/components/`: the screens and panels.
- `app/src/cannonballUplink.ts`: Share live, the upload queue, and the app's copy of the
  frozen upload format. `app/src/cannonballLog.ts`: the phone's own log.
- `app/app.config.ts`: who the app is and its native setup. `app/scripts/ota.js`:
  over-the-air updates. `app/scripts/licences.js`: the package list for the licences screen.
- `server/src/index.ts`: start-up, routes and the key gate. `server/src/providers/`: one file
  for each data service.
- `server/src/live*.ts`: the tracker. `liveTypes.ts` holds the wire and file formats,
  `liveSanitize.ts` cleans what comes in, `liveStore.ts` stores it, `liveEngine.ts` works out
  the numbers, `livePublic.ts` decides what the public sees, `liveHttp.ts` holds the
  endpoints and `livePlan.ts` reads the plan from the settings.
- `server/public/track/`: the public page and the operator's page. Plain JavaScript, no build
  step. `vendor/` holds MapLibre GL JS, and the QR code library of the operator page.
- `server/scripts/`: the operator's tools (`track-admin.mjs`, `track-preflight.mjs`,
  `track-watch.mjs`), `replay-track.mjs` (sends a sample drive to a tracker on your own
  computer), `route-geometry.mjs` (draws the route lines from OpenStreetMap data) and
  `team-route.mjs` (a whole plan from a team's own start, finish and towns).
- `server/data/`: the aircraft lists, the plan file and the route via points. See
  [NOTICE.md](NOTICE.md) for their licences.
- `server/.env.example`: the server's main settings, explained. `app/.env.example`: the
  app's settings for your own computer.
- `tools/repo-check/`: the repository checks. `tools/app-icons/`: draws the app icons.
- `render.yaml`: the Blueprint of the Deploy to Render button. `deploy/render.example.yaml`: the
  full example host setup, to copy.
- `.github/`: CI, and the issue and pull request templates.

## How to test

```
(cd server && npm ci && npx tsc --noEmit && npm test)
(cd app && npm ci && npx tsc --noEmit && npx jest)
node --test "tools/**/*.test.mjs"
node tools/repo-check/check.mjs tree --untracked
node tools/repo-check/check.mjs licences
node tools/repo-check/check.mjs commits --range origin/main..HEAD
```

- In `app/`, run `npx jest`, never `npm test`, and never add a `test` script to
  `app/package.json`: it would change the build fingerprint and strand over-the-air updates.
- The server tests start servers on fixed local ports. Run one copy of the suite at a time.
- CI also runs `npm run demo -- --ci` (with and without `--bridge`) and
  `node scripts/page-check.mjs` in `server/`. The page check needs Playwright, installed outside
  the checkout; it says how when it cannot find it.
- Never skip or weaken a test to make a change pass.

## Rules nobody may break

1. **The phone-to-server format is frozen**: section 1 of `server/src/liveTypes.ts`. Phones in
   a moving car cannot be updated. A change may only add something optional, and the app's
   copy in `app/src/cannonballUplink.ts` changes with it.
2. **Never answer 400 to data that should survive.** The phone throws a batch away on a 400,
   and on nothing else. A bad piece inside a good message is dropped and counted, and the rest
   is kept (`server/src/liveSanitize.ts`). For "not now", answer 503 or 429.
3. **The tracker's privacy rules stay, and so do their tests.** The public sees a car only from
   an approved phone, inside the public window, from the start to the finish, and not while
   the page is hidden or Share live is off. Device ids are never shown in public, driver names
   are cut to a first name, and only the order of the top speeds is published. Every
   published field goes through `server/src/livePublic.ts` and is listed in `PUBLIC_FIELDS`.
   The rules are held by `livePublic.test.ts`, `liveEngine.test.ts`, `liveStore.test.ts`,
   `liveGuard.test.ts`, `liveSanitize.test.ts`, `liveResult.test.ts` and
   `api.integration.test.ts`. A change to a rule is a pull request of its own.
4. **The plan's lines come only from OpenStreetMap data**, drawn with
   `server/scripts/route-geometry.mjs` or `server/scripts/team-route.mjs`. Never from a
   commercial directions service.

## Data

- No personal run data: no logs, fixes, exports, tracks, device ids, preview links, status
  output, or real names, places and times of a run.
- No provider data: no saved answers from a data service. Tests use made-up answers.
- No lines from a commercial directions service, and no photos of people.
- Examples and fixtures use only the sample data: drives from the simulator
  (`server/src/liveEngineSim.ts`, or the drive mode of `server/scripts/replay-track.mjs`),
  made-up names, and the `example.com`, `example.org` and `.test` addresses.
- Fake keys in tests must not have the shape of a real provider's key. If one has to, list it
  in `tools/repo-check/known-fakes.json` with its reason.
- Keys and settings live in `server/.env` or in the host's settings, never in the code. Both
  `.env` files are ignored by git. Whatever starts with `EXPO_PUBLIC_` is built into the app,
  so it is never a secret.

## Packages

Add a package only when you must. A new package is under MIT, ISC, BSD or Apache-2.0
(`node tools/repo-check/check.mjs licences`). The tools in `tools/` use Node's built-in modules
only.

## The app

- **The Expo SDK stays at 54 until Expo Go moves.** Expo Go runs one SDK at a time. A project on
  a newer SDK stops with "Project is incompatible with this version of Expo Go". Read the
  versioned docs at <https://docs.expo.dev/versions/v54.0.0/> before you write app code. After
  a deliberate move to SDK N: `npx expo install expo@^N`, then `npx expo install --fix`.
- `newArchEnabled` is false in `app/app.config.ts`. Changing it is a native change.
- A change to the native setup, or to what the build fingerprint reads, needs a new store
  build, not an over-the-air update: the `dependencies`, `scripts` or `expo` settings in
  `app/package.json`, the app's packages in `app/package-lock.json`, `app/app.config.ts`,
  `app/app.example.json`, `app/eas.json`, `app/.easignore`, `app/.gitignore`, the icons in
  `app/assets/`, a native plugin, a package patch (`app/patches/`, `app/cng-patches/`), or
  the fingerprint's settings (`app/fingerprint.config.js`, `app/.fingerprintignore`). CI adds
  a notice to such a pull request.
- Installed phones keep some names: the storage prefix `flightradius:` and the background
  tasks `flightradius-bg-aircraft` and `flightradius-bg-cannonball` (`app/src/names.test.tsx`
  pins them), and the log folder `cannonball-log` (`app/src/cannonballLog.ts`). They come from
  the project's first name and stay as they are. Never rename them.

## Commits and pull requests

- Keep each pull request small, with one subject.
- Commit messages and pull request texts never carry session links of coding assistants, or
  personal details such as names, e-mail addresses or places.
- Commit with a GitHub no-reply address, or one listed in `tools/repo-check/authors.json`.
- Never paste status output, logs, preview links or keys anywhere in the repository, an issue
  or a pull request.

## Writing

Comments and docs are in plain English, in short sentences. Say what a thing does and why.
