> **This page is public. Never paste status output, logs, preview links or keys here, and
> nothing that shows where someone is or was.** This text and the commit messages carry no
> session links of coding assistants and no personal details.

## What this changes

<!-- One subject only. What changed, and why. -->

## How you tested it

- [ ] `npx tsc --noEmit` and `npm test` in `server/`
- [ ] `npx tsc --noEmit` and `npx jest` in `app/`
- [ ] `node --test "tools/**/*.test.mjs"` and the repository checks (`tools/repo-check/check.mjs`)

## Rules (CONTRIBUTING.md)

- [ ] The phone-to-server format in `server/src/liveTypes.ts` (section 1) only gains optional parts, if it changes at all.
- [ ] Nothing answers 400 to data that should survive.
- [ ] The tracker's privacy rules and their tests are unchanged, or this pull request is about a rule and says so in its title.
- [ ] Route lines come only from OpenStreetMap data.
- [ ] No personal run data, no provider data, no photos of people. Sample data comes from the simulator only.
- [ ] Any new package is under MIT, ISC, BSD or Apache-2.0.
