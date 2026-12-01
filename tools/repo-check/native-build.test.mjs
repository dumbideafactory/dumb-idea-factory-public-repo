/**
 * Tests of native-build.mjs: which changes need a new store build of the app.
 * Run: node --test "tools/**\/*.test.mjs"
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configAssets, nativeReasons, notice, parseArgs } from "./native-build.mjs";

const TOOL = join(dirname(fileURLToPath(import.meta.url)), "native-build.mjs");

const pkg = (dependencies, extra = {}) => JSON.stringify({ name: "app", version: "1.0.0", dependencies, ...extra }, null, 2);

describe("what needs a new build", () => {
  test("the app's native files do", () => {
    const cases = [
      ["app/app.config.ts", "app/app.config.ts"],
      ["app/app.example.json", "the app's identity file (app.json)"],
      ["app/app.json", "the app's identity file (app.json)"],
      ["app/eas.json", "app/eas.json"],
      ["app/assets/icon.png", "the icons in app/assets/"],
      ["app/plugins/withSomething.js", "a native plugin in app/plugins/"],
      ["app/ios/Podfile", "a native folder (app/ios or app/android)"],
      ["app/.easignore", "app/.easignore"],
    ];
    for (const [path, reason] of cases) assert.deepEqual(nativeReasons([path]), [reason], path);
  });

  test("what else the build fingerprint reads does too", () => {
    const cases = [
      ["app/.gitignore", "app/.gitignore (the build fingerprint reads it)"],
      ["app/patches/react-native+0.81.5.patch", "a package patch (app/patches/ or app/cng-patches/)"],
      ["app/cng-patches/ios.patch", "a package patch (app/patches/ or app/cng-patches/)"],
      ["app/fingerprint.config.js", "the build fingerprint's settings"],
      ["app/.fingerprintignore", "the build fingerprint's settings"],
    ];
    for (const [path, reason] of cases) assert.deepEqual(nativeReasons([path]), [reason], path);
    assert.deepEqual(nativeReasons(["server/.gitignore", ".gitignore", "app/src/patches/x.ts"]), []);
  });

  test("app/package-lock.json: a change to what it installs for the app does, a change for development only does not", () => {
    const lock = (packages) => JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "app" }, ...packages } });
    const before = lock({
      "node_modules/expo-camera": { version: "17.0.1", resolved: "https://registry.npmjs.org/expo-camera/-/expo-camera-17.0.1.tgz" },
      "node_modules/jest": { version: "29.7.0", dev: true },
    });
    const reason = "the packages that app/package-lock.json installs for the app";
    const changed = ["app/package-lock.json"];
    const bumped = lock({
      "node_modules/expo-camera": { version: "17.0.2", resolved: "https://registry.npmjs.org/expo-camera/-/expo-camera-17.0.2.tgz" },
      "node_modules/jest": { version: "29.7.0", dev: true },
    });
    assert.deepEqual(nativeReasons(changed, null, null, { lockBefore: before, lockAfter: bumped }), [reason]);
    const devOnly = lock({
      "node_modules/jest": { version: "30.0.0", dev: true },
      "node_modules/expo-camera": { version: "17.0.1", resolved: "https://registry.npmjs.org/expo-camera/-/expo-camera-17.0.1.tgz" },
    });
    assert.deepEqual(nativeReasons(changed, null, null, { lockBefore: before, lockAfter: devOnly }), [], "a test tool and a new order");
    assert.deepEqual(nativeReasons(changed, null, null, { lockBefore: before, lockAfter: "{ not json" }), [reason]);
    assert.deepEqual(nativeReasons(changed, null, null, { lockBefore: null, lockAfter: before }), [reason], "a new lockfile");
  });

  test("app/assets/: only the files the app's config names (icons, splash screen), when the config is known", () => {
    const config = 'export default { icon: "./assets/icon.png", android: { adaptiveIcon: { foregroundImage: "./assets/android-icon-foreground.png" } } };';
    const assets = configAssets(config);
    assert.deepEqual([...assets], ["app/assets/icon.png", "app/assets/android-icon-foreground.png"]);
    assert.deepEqual(nativeReasons(["app/assets/icon.png"], null, null, { assets }), ["the icons in app/assets/"]);
    assert.deepEqual(nativeReasons(["app/assets/images/car.png"], null, null, { assets }), [], "an image the code shows");
    assert.deepEqual(nativeReasons(["app/assets/images/car.png"]), ["the icons in app/assets/"], "no config known: any file counts");
  });

  test("code, tests, docs and the server do not", () => {
    const paths = ["app/App.tsx", "app/src/components/Onboarding.tsx", "app/src/names.test.tsx", "app/jest.config.js", "server/src/index.ts", "README.md", "app/scripts/ota.js"];
    assert.deepEqual(nativeReasons(paths), []);
  });

  test("app/package.json: its dependencies, scripts and expo settings do, its other parts do not", () => {
    const before = pkg({ expo: "^54", react: "19.1.0" });
    assert.deepEqual(nativeReasons(["app/package.json"], before, pkg({ expo: "^54", react: "19.1.0" }, { scripts: { test: "jest" } })), [
      'the "scripts" in app/package.json',
    ]);
    assert.deepEqual(nativeReasons(["app/package.json"], before, pkg({ expo: "^54", react: "19.1.0", "expo-camera": "~17.0.0" })), [
      'the "dependencies" in app/package.json',
    ]);
    assert.deepEqual(nativeReasons(["app/package.json"], before, pkg({ expo: "^54", react: "19.2.0" })), ['the "dependencies" in app/package.json']);
    assert.deepEqual(nativeReasons(["app/package.json"], before, pkg({ react: "19.1.0", expo: "^54" })), [], "the same dependencies in another order");
    assert.deepEqual(nativeReasons(["app/package.json"], before, pkg({ expo: "^54", react: "19.1.0" }, { version: "1.0.1", devDependencies: { jest: "^29" } })), []);
    assert.deepEqual(
      nativeReasons(["app/package.json"], before, pkg({ expo: "^54", react: "19.1.0" }, { expo: { autolinking: { exclude: ["expo-contacts"] } } })),
      ['the "expo" in app/package.json']
    );
    assert.deepEqual(nativeReasons(["app/package.json"], null, before), ['the "dependencies" in app/package.json'], "a new file");
    assert.deepEqual(nativeReasons(["app/package.json"], before, "{ not json"), ['the "dependencies", "scripts" and "expo" in app/package.json']);
  });

  test("several reasons are told together, once each", () => {
    const reasons = nativeReasons(["app/assets/icon.png", "app/assets/android-icon-foreground.png", "app/eas.json"]);
    assert.deepEqual(reasons, ["app/eas.json", "the icons in app/assets/"]);
    assert.match(notice(reasons), /^This pull request changes app\/eas\.json, the icons in app\/assets\/\. Phones get that only from a new store build/);
  });

  test("the command line", () => {
    assert.ok(parseArgs([]).error);
    assert.ok(parseArgs(["--base", "a"]).error);
    assert.ok(parseArgs(["--base", "a", "--head"]).error);
    assert.ok(parseArgs(["--base", "a", "--head", "b", "--other", "c"]).error);
    assert.deepEqual({ ...parseArgs(["--base", "a", "--head", "b"]), root: null }, { base: "a", head: "b", root: null });
  });
});

describe("on a repository", () => {
  test("a pull request's commits are compared with where it left its base", () => {
    const dir = mkdtempSync(join(tmpdir(), "native-build-"));
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(dir, ".no-global-config"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_COMMITTER_NAME: "Test",
      GIT_AUTHOR_EMAIL: "1+test@users.noreply.github.com",
      GIT_COMMITTER_EMAIL: "1+test@users.noreply.github.com",
    };
    const git = (...args) => execFileSync("git", args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
    const write = (path, text) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    const run = (base, head, actions = "") =>
      spawnSync(process.execPath, [TOOL, "--base", base, "--head", head, "--root", dir], { encoding: "utf8", env: { ...env, GITHUB_ACTIONS: actions } });
    try {
      git("init", "-q");
      git("config", "commit.gpgsign", "false");
      write("app/package.json", pkg({ expo: "^54" }));
      write("app/App.tsx", "export default 1;\n");
      git("add", "-A");
      git("commit", "-q", "-m", "start");
      const start = git("rev-parse", "HEAD");
      git("checkout", "-q", "-b", "feature");
      write("app/App.tsx", "export default 2;\n");
      git("commit", "-q", "-am", "code only");
      const codeOnly = git("rev-parse", "HEAD");
      write("app/package.json", pkg({ expo: "^54", "expo-camera": "~17.0.0" }));
      git("commit", "-q", "-am", "a native package");
      const native = git("rev-parse", "HEAD");
      // The base moves on with a native change of its own, which is not the pull request's.
      git("checkout", "-q", "-");
      write("app/eas.json", "{}\n");
      git("add", "-A");
      git("commit", "-q", "-m", "base moves on");
      const base = git("rev-parse", "HEAD");

      let r = run(base, codeOnly);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /No change to the app's native setup/);
      r = run(base, native, "true");
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^::notice title=New app build needed::This pull request changes the "dependencies" in app\/package\.json\./m);
      assert.ok(!r.stdout.includes("eas.json"), "the base's own change is not the pull request's");
      assert.equal(run(start, "no-such-ref").status, 2);

      // The config names the icon: another image in app/assets/ is the code's, and a lockfile
      // change for development only needs no build. A new version of an app package does.
      const lock = (jest, maps) =>
        JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/jest": { version: jest, dev: true }, "node_modules/react-native-maps": { version: maps } } });
      write("app/app.config.ts", 'export default { icon: "./assets/icon.png" };\n');
      write("app/assets/icon.png", "icon 1\n");
      write("app/assets/car.png", "car 1\n");
      write("app/package-lock.json", lock("29.7.0", "1.20.1"));
      git("add", "-A");
      git("commit", "-q", "-m", "config, icon, image, lockfile");
      const before = git("rev-parse", "HEAD");
      write("app/assets/car.png", "car 2\n");
      write("app/package-lock.json", lock("30.0.0", "1.20.1"));
      git("commit", "-q", "-am", "the code's image and a test tool");
      r = run(before, git("rev-parse", "HEAD"));
      assert.match(r.stdout, /No change to the app's native setup/, r.stdout);
      write("app/assets/icon.png", "icon 2\n");
      write("app/package-lock.json", lock("30.0.0", "1.20.2"));
      git("commit", "-q", "-am", "the icon and the map package");
      r = run(before, git("rev-parse", "HEAD"));
      assert.match(r.stdout, /This pull request changes the packages that app\/package-lock\.json installs for the app, the icons in app\/assets\/\./, r.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
