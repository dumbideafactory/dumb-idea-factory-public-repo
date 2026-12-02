# Contributing

Thank you for helping. This file says how to set up, how to test, and the rules every change
keeps. [AGENTS.md](AGENTS.md) has the same rules, with a map of the code, for people and
coding agents alike.

The project lives at https://github.com/dumbideafactory/dumb-idea-factory-public-repo: issues, discussions and pull requests go there.

## Your contribution is under the MIT licence

When you send a pull request, you agree that your contribution is under the MIT licence in
[LICENSE](LICENSE), like the rest of the code. A change to a data file listed in
[NOTICE.md](NOTICE.md) stays under that file's own licence (for example the ODbL). Send only
work that you have the right to give under these terms.

## Set up and run the tests

You need Node 22 or newer for the tools. The server pins its Node version in
`server/package.json` (`engines`); CI runs the server on that version and on Node 24. CI runs
the app on Node 24.

The server:

```
cd server
npm ci
npx tsc --noEmit
npm test
```

The server tests start small servers on fixed local ports, so run one copy of the suite at a
time on a computer.

The app:

```
cd app
npm ci
npx tsc --noEmit
npx jest
```

Use `npx jest`, not `npm test`. A `test` script in `app/package.json` would change the app's
build fingerprint and strand over-the-air updates (see `app/jest.config.js`).

The repository checks (plain Node, no install needed):

```
node --test "tools/**/*.test.mjs"
node tools/repo-check/check.mjs tree --untracked
node tools/repo-check/check.mjs licences
node tools/repo-check/check.mjs commits --range origin/main..HEAD
```

`tree` looks at the files: no key files, no raw logs or tracks, no unlisted binaries, no image
metadata, no key-shaped strings and no session links. `licences` reads both
`package-lock.json` files. `commits` reads your commit messages and e-mail addresses, and runs
the `tree` checks on every file each commit adds, so something added and deleted again still
counts. CI runs all of them on every pull request.

CI also runs the demo twice, through the app's upload route and through the OwnTracks door
(`npm run demo -- --ci` and `npm run demo -- --ci --bridge` in `server/`), and opens every state
of the tracker page in a headless browser (`node scripts/page-check.mjs` in `server/`). The page
check needs Playwright, installed in a folder outside the checkout so that no lockfile changes. It
says how when it cannot find it.

## Rules nobody may break

1. **The phone-to-server format is frozen.** It is section 1 of `server/src/liveTypes.ts`.
   Phones in a moving car cannot be updated, so the server must keep accepting exactly that
   shape. A change may only add something optional. The app keeps its own copy in
   `app/src/cannonballUplink.ts`; change both together.
2. **Never answer 400 to data that should survive.** The phone throws a batch away on a 400,
   and on nothing else. Answer 400 only to a message the server can never accept, such as a
   broken envelope. A bad point, event or name inside a good message is dropped and counted,
   and the rest is kept (`server/src/liveSanitize.ts`). To say "not now", answer 503 or 429:
   the phone keeps the batch and sends it again later.
3. **The tracker's privacy rules stay, and so do their tests.** The public sees a car only
   from an approved phone, inside the public window, from the start to the finish. The page is
   blank while the operator hides it, and while Share live is off on an approved phone (a
   finished page may stay up). Nothing after the finish is published. Device ids are never
   shown in public. Driver names are cut to a first name, on the phone and again on the
   server. After the finish only the order of the drivers' top speeds is published, never the
   top speeds themselves. Every published field is copied one by one in
   `server/src/livePublic.ts` and listed in `PUBLIC_FIELDS`. The tests that hold these rules
   (`livePublic.test.ts`, `liveEngine.test.ts`, `liveStore.test.ts`, `liveGuard.test.ts`,
   `liveSanitize.test.ts`, `liveResult.test.ts` and `api.integration.test.ts` in
   `server/src/`) are never weakened or skipped to make a change pass. A change to a rule is a
   pull request of its own, and it says so in its title.
4. **The plan's lines come only from OpenStreetMap data.** Draw them with
   `server/scripts/route-geometry.mjs` or `server/scripts/team-route.mjs`. Never use a commercial directions service: its terms
   do not allow the lines to be published.

## The data rule

Nothing in this repository may come from a real person's run or account:

- No personal run data: no logs, fixes, exports, GPX or CSV tracks, device ids, preview links,
  status output, or the real names, places and times of a run.
- No provider data: no saved answers from a data provider. Tests use made-up answers.
- No lines from a commercial directions service.
- No photos of people.
- Sample data comes only from the simulator: `server/src/liveEngineSim.ts` for tests, and the
  drive mode of `server/scripts/replay-track.mjs` for a tracker on your own computer. Use
  made-up names and the `example.com`, `example.org` and `.test` addresses.

If something like this reaches a pull request by mistake, say so in the pull request. Do not
just push a fix on top: the old commit still holds it.

## New packages

Add a package only when you must. A new package must be under MIT, ISC, BSD (2- or 3-clause)
or Apache-2.0. The licence check also accepts a few other permissive licences that some of our
packages' own dependencies use. Anything else needs an entry in
`tools/repo-check/licence-exceptions.json`, with its reason, and a reviewer who agrees.
The tools in `tools/` use Node's built-in modules only.

## Pull requests

- Keep them small, with one subject each. Say what changed and how you tested it.
- Never paste status output, logs, preview links or keys into an issue, a pull request or a
  commit.
- Commit messages and pull request texts carry no session links of coding assistants and no
  personal details.
- Commit with your GitHub no-reply e-mail address (GitHub, Settings, Emails, "Keep my email
  addresses private"). If you want a public address in the history instead, add it to
  `tools/repo-check/authors.json` in your pull request.
- A change to the app's native setup, or to what its build fingerprint reads, needs a new
  store build, not an over-the-air update. That is a change to the `dependencies`, `scripts`
  or `expo` settings in `app/package.json`, to the app's packages in `app/package-lock.json`,
  to `app/app.config.ts`, `app/app.example.json`, `app/eas.json`, `app/.easignore` or
  `app/.gitignore`, to the icons in `app/assets/`, a native plugin, a package patch
  (`app/patches/`, `app/cng-patches/`), or the fingerprint's own settings
  (`app/fingerprint.config.js`, `app/.fingerprintignore`). CI adds a notice to such a pull
  request.

## Security problems and conduct

Report a security problem privately, as [SECURITY.md](SECURITY.md) says, never in a public
issue. Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
