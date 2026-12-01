// Babel config for Jest (babel-jest). This mirrors Expo's default preset, so it
// changes nothing about how Metro bundles the app at runtime — it just gives
// jest-expo an explicit preset to transform JSX/TS in test files. It is a
// JS-bundling input only (not a native build input), so it does not affect the
// EAS fingerprint / OTA runtimeVersion.
module.exports = function (api) {
  api.cache(true);
  return {
    presets: ["babel-preset-expo"],
  };
};
