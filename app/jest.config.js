// Jest setup for the app. Uses the SDK-matched jest-expo preset (handles the
// React Native + Expo module graph and transforms). Tests are co-located as
// *.test.tsx next to the components they cover, matching the server's
// co-located *.test.ts convention.
//
// Run with `npx jest` (NOT `npm test`): adding a "test" script to package.json
// would change the `packageJson:scripts` EAS fingerprint input and orphan OTA
// updates. CI invokes `npx jest` directly for the same reason.
module.exports = {
  preset: "jest-expo",
  testMatch: ["**/*.test.tsx"],
  // Jest's 5 s default is per-test wall-clock, not CPU, so it measures machine load as
  // much as the test: a full-panel render that takes ~200 ms alone blew the 5 s budget
  // when three suites ran in parallel here. Raise it so a busy machine reports real
  // failures instead of phantom timeouts. (Not an EAS fingerprint input — unlike a
  // package.json "test" script, see the note above.)
  testTimeout: 30000,
};
