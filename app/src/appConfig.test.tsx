/**
 * The app's identity (app.config.ts): placeholders when nothing is set, a team's settings
 * and app.json when they are, one plain sentence for a value that cannot work, and no
 * Contacts permission unless the contacts package is installed.
 *
 * The file is called the way Expo calls it, with a made-up context, so these tests say the
 * same in a team's own copy of the code (which has its own app.json and settings).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import makeConfig from "../app.config";

const ROOT = path.resolve(__dirname, "..");
const SETTINGS = [
  "APP_NAME",
  "APP_SLUG",
  "APP_SCHEME",
  "APP_BUNDLE_ID",
  "APP_ANDROID_PACKAGE",
  "APP_EAS_PROJECT_ID",
  "APP_EAS_OWNER",
  "APP_UPDATES_URL",
  "APP_RUNTIME_VERSION_POLICY",
  "APP_ANDROID_MAPS_KEY",
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "app-config-test-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

type Contacts = "absent" | "installed" | "excluded";

/** A package.json without the contacts package, with it, or with it kept out of the build. */
function packageJson(contacts: Contacts): string {
  const file = path.join(tmp, `package-${contacts}.json`);
  const pkg = {
    name: "app",
    dependencies: contacts === "absent" ? {} : { "expo-contacts": "*" },
    ...(contacts === "excluded" ? { expo: { autolinking: { exclude: ["expo-contacts"] } } } : {}),
  };
  fs.writeFileSync(file, JSON.stringify(pkg));
  return file;
}

interface Options {
  env?: Record<string, string>;
  /** The "expo" object of an app.json, when there is one. */
  appJson?: Record<string, unknown>;
  contacts?: Contacts;
}

function resolve({ env = {}, appJson, contacts = "absent" }: Options = {}) {
  const saved: Record<string, string | undefined> = {};
  for (const name of SETTINGS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  Object.assign(process.env, env);
  try {
    return makeConfig({
      projectRoot: ROOT,
      packageJsonPath: packageJson(contacts),
      staticConfigPath: appJson ? path.join(ROOT, "app.json") : null,
      // With no app.json Expo still hands over these three, taken from package.json.
      config: (appJson ?? { name: "app", slug: "app", version: "1.0.1" }) as never,
    });
  } finally {
    for (const name of SETTINGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
}

const pluginNames = (c: ReturnType<typeof resolve>) =>
  (c.plugins ?? []).map((p) => (Array.isArray(p) ? p[0] : p));

describe("app.config.ts", () => {
  it("is nobody's app when nothing is set", () => {
    const c = resolve();
    expect(c.name).toBe("Route Manager");
    expect(c.slug).toBe("route-manager");
    expect(c.scheme).toBe("routemanager");
    expect(c.ios?.bundleIdentifier).toBe("com.example.routemanager");
    expect(c.android?.package).toBe("com.example.routemanager");
    expect(c.owner).toBeUndefined();
    expect(c.extra?.eas).toBeUndefined();
    // No project id: over-the-air updates are off and no address for them is present.
    expect(c.updates).toEqual({ enabled: false });
    expect(JSON.stringify(c)).not.toMatch(/https?:\/\//);
    expect(c.runtimeVersion).toEqual({ policy: "fingerprint" });
  });

  it("takes a team's settings", () => {
    const id = "00000000-0000-4000-8000-000000000000";
    const c = resolve({
      env: {
        APP_NAME: "Team Tracker",
        APP_SLUG: "team-tracker",
        APP_SCHEME: "teamtracker",
        APP_BUNDLE_ID: "com.my-team.tracker",
        APP_EAS_PROJECT_ID: id,
        APP_EAS_OWNER: "my-team",
      },
    });
    expect(c).toMatchObject({ name: "Team Tracker", slug: "team-tracker", scheme: "teamtracker", owner: "my-team" });
    expect(c.ios?.bundleIdentifier).toBe("com.my-team.tracker");
    expect(c.android?.package).toBe("com.my_team.tracker"); // Android allows no hyphens
    expect(c.updates).toEqual({ url: `https://u.expo.dev/${id}` });
    expect(c.extra?.eas).toEqual({ projectId: id });
  });

  it("takes the identity, and only the identity, from app.json; a setting wins over it", () => {
    const appJson = {
      name: "From File",
      slug: "from-file",
      version: "9.9.9",
      orientation: "landscape",
      owner: "file-team",
      ios: { bundleIdentifier: "com.file.app", infoPlist: { NSCameraUsageDescription: "x" } },
      android: { package: "com.file.droid" },
      extra: { eas: { projectId: "11111111-1111-4111-8111-111111111111" }, other: 1 },
      plugins: ["expo-contacts"],
    };
    const c = resolve({ appJson });
    expect(c).toMatchObject({ name: "From File", slug: "from-file", owner: "file-team", version: "1.3.5", orientation: "portrait" });
    expect(c.ios?.bundleIdentifier).toBe("com.file.app");
    expect(c.android?.package).toBe("com.file.droid");
    expect(c.updates).toEqual({ url: "https://u.expo.dev/11111111-1111-4111-8111-111111111111" });
    expect(c.extra).toEqual({ contactsLookup: false, eas: { projectId: "11111111-1111-4111-8111-111111111111" } });
    expect(c.ios?.infoPlist).not.toHaveProperty("NSCameraUsageDescription");
    expect(pluginNames(c)).not.toContain("expo-contacts");
    expect(resolve({ appJson, env: { APP_NAME: "From Setting" } }).name).toBe("From Setting");
  });

  it("uses an update server of the team's own, and the policy it is given", () => {
    const c = resolve({ env: { APP_UPDATES_URL: "https://updates.example.org/manifest", APP_RUNTIME_VERSION_POLICY: "appVersion" } });
    expect(c.updates).toEqual({ url: "https://updates.example.org/manifest" });
    expect(c.runtimeVersion).toEqual({ policy: "appVersion" });
  });

  it("stops on a value that cannot work, in one plain sentence", () => {
    expect(() => resolve({ env: { APP_BUNDLE_ID: "com example" } })).toThrow(/The iOS bundle id is "com example"\./);
    expect(() => resolve({ env: { APP_BUNDLE_ID: "com.1team.app" } })).toThrow(/The Android package is "com\.1team\.app"\./);
    expect(() => resolve({ env: { APP_EAS_PROJECT_ID: "abc" } })).toThrow(/The Expo project id is "abc"\./);
    expect(() => resolve({ env: { APP_SLUG: "my app" } })).toThrow(/slug/);
    expect(() => resolve({ env: { APP_SCHEME: "My-App" } })).toThrow(/scheme/);
    expect(() => resolve({ env: { APP_RUNTIME_VERSION_POLICY: "never" } })).toThrow(/fingerprint, appVersion/);
  });

  it("says what the app does with the position, under the app's own name", () => {
    const c = resolve({ env: { APP_NAME: "Team Tracker" } });
    const plist = c.ios?.infoPlist ?? {};
    for (const key of ["NSLocationWhenInUseUsageDescription", "NSLocationAlwaysAndWhenInUseUsageDescription", "NSLocationAlwaysUsageDescription"]) {
      expect(plist[key]).toMatch(/^Team Tracker /);
      expect(plist[key]).toMatch(/your team's server/);
      expect(plist[key]).toMatch(/public map/);
    }
    const location = (c.plugins ?? []).find((p) => Array.isArray(p) && p[0] === "expo-location") as [string, Record<string, unknown>];
    expect(location[1].locationWhenInUsePermission).toBe(plist.NSLocationWhenInUseUsageDescription);
    expect(location[1].locationAlwaysAndWhenInUsePermission).toBe(plist.NSLocationAlwaysAndWhenInUseUsageDescription);
    expect(location[1].locationAlwaysPermission).toBe(plist.NSLocationAlwaysUsageDescription);
    expect(c.android?.permissions).toEqual([
      "android.permission.ACCESS_COARSE_LOCATION",
      "android.permission.ACCESS_FINE_LOCATION",
      "android.permission.ACCESS_BACKGROUND_LOCATION",
      "android.permission.FOREGROUND_SERVICE",
      "android.permission.FOREGROUND_SERVICE_LOCATION",
    ]);
  });

  it("does not mention Contacts while the contacts package is not in the build", () => {
    for (const contacts of ["absent", "excluded"] as const) {
      const c = resolve({ contacts });
      expect(c.extra?.contactsLookup).toBe(false);
      expect(pluginNames(c)).not.toContain("expo-contacts");
      expect(c.ios?.infoPlist).not.toHaveProperty("NSContactsUsageDescription");
      expect(JSON.stringify(c)).not.toMatch(/CONTACTS/);
    }
  });

  it("asks to read Contacts, in plain words, once the package is installed", () => {
    const c = resolve({ contacts: "installed", env: { APP_NAME: "Team Tracker" } });
    expect(c.extra?.contactsLookup).toBe(true);
    expect(c.ios?.infoPlist?.NSContactsUsageDescription).toMatch(/^Team Tracker looks up a driver's name/);
    expect(c.plugins).toContainEqual(["expo-contacts", { contactsPermission: c.ios?.infoPlist?.NSContactsUsageDescription }]);
    expect(c.android?.blockedPermissions).toEqual(["android.permission.WRITE_CONTACTS"]);
  });
});
