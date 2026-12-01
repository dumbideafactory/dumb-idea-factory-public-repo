import type { ConfigContext, ExpoConfig } from "expo/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Who this app is: its name, its ids in the two stores, its Expo project, and what it tells
 * iOS and Android it needs. Expo reads this file every time it starts, builds or publishes.
 *
 * Nothing here belongs to anyone yet. A copy that has set nothing gets the placeholders below
 * (a com.example id, which is nobody's) and an app with over-the-air updates switched off.
 *
 * A team gives the app its own identity in one of two ways:
 *   1. A small app.json next to this file (copy app.example.json), kept in the team's own
 *      copy of the code. It is also the file that "eas init" writes the project id into.
 *   2. Settings in the environment (the APP_... names below). A setting wins over app.json.
 * Only the identity is read from app.json; anything else written there is ignored.
 *
 * Every value in this file is part of what a build is. Change one and the next release has
 * to be a new build from the store, not an over-the-air update (see scripts/ota.js).
 * Keep this file on its own: Expo reads it by itself, so it cannot import other project files.
 */

/** The version the stores show. Raise it only when you make a new store build. */
const VERSION = "1.3.5";

/** What a copy that has set nothing is called. */
const PLACEHOLDER = {
  name: "Route Manager",
  slug: "route-manager",
  scheme: "routemanager",
  bundleId: "com.example.routemanager",
} as const;

const RUNTIME_POLICIES = ["fingerprint", "appVersion", "nativeVersion", "sdkVersion"] as const;
type RuntimePolicy = (typeof RUNTIME_POLICIES)[number];

/** A setting from the environment: trimmed, and "not set" when empty. */
function setting(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/** A value from app.json, when it is a text with something in it. */
function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Stop with one plain sentence when a value cannot work. */
function mustMatch(what: string, value: string, rule: RegExp, how: string): string {
  if (!rule.test(value)) throw new Error(`${what} is "${value}". ${how}`);
  return value;
}

/** True when package.json installs this package and does not keep it out of the build. */
function isBuiltIn(packageJsonPath: string, name: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    const installed = typeof pkg?.dependencies?.[name] === "string";
    const excluded: unknown = pkg?.expo?.autolinking?.exclude;
    return installed && !(Array.isArray(excluded) && excluded.includes(name));
  } catch {
    // Naming a plugin that is not installed would stop every Expo command, so when in
    // doubt the package counts as absent.
    return false;
  }
}

export default ({ config, staticConfigPath, packageJsonPath, projectRoot }: ConfigContext): ExpoConfig => {
  // With no app.json Expo still hands over a name, slug and version (from package.json), so
  // what it hands over counts only when the file is really there.
  const own: Partial<ExpoConfig> = staticConfigPath ? config : {};

  const name = setting("APP_NAME") ?? text(own.name) ?? PLACEHOLDER.name;
  const slug = mustMatch(
    "The app's slug",
    setting("APP_SLUG") ?? text(own.slug) ?? PLACEHOLDER.slug,
    /^[a-zA-Z0-9_-]+$/,
    'Use letters, digits, hyphens and underscores only (APP_SLUG, or "slug" in app.json).'
  );
  const scheme = mustMatch(
    "The app's link scheme",
    setting("APP_SCHEME") ?? text(Array.isArray(own.scheme) ? own.scheme[0] : own.scheme) ?? PLACEHOLDER.scheme,
    /^[a-z][a-z0-9+.-]*$/,
    'Use lower-case letters and digits, starting with a letter (APP_SCHEME, or "scheme" in app.json).'
  );
  const bundleId = mustMatch(
    "The iOS bundle id",
    setting("APP_BUNDLE_ID") ?? text(own.ios?.bundleIdentifier) ?? PLACEHOLDER.bundleId,
    /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/,
    'Use letters, digits and hyphens in parts joined by dots, like com.yourteam.tracker (APP_BUNDLE_ID, or "ios.bundleIdentifier" in app.json).'
  );
  // Android allows no hyphens: a bundle id that has them becomes the package with underscores.
  const androidPackage = mustMatch(
    "The Android package",
    setting("APP_ANDROID_PACKAGE") ?? text(own.android?.package) ?? bundleId.replace(/-/g, "_"),
    /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/,
    'Use letters, digits and underscores in parts joined by dots, each part starting with a letter (APP_ANDROID_PACKAGE, or "android.package" in app.json).'
  );
  const projectId = setting("APP_EAS_PROJECT_ID") ?? text(own.extra?.eas?.projectId);
  if (projectId) {
    mustMatch(
      "The Expo project id",
      projectId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      'It is the id that "eas init" prints: five groups of letters and digits (APP_EAS_PROJECT_ID, or "extra.eas.projectId" in app.json).'
    );
  }
  const owner = setting("APP_EAS_OWNER") ?? text(own.owner);
  const policy = mustMatch(
    "The runtime version policy",
    setting("APP_RUNTIME_VERSION_POLICY") ?? "fingerprint",
    new RegExp(`^(${RUNTIME_POLICIES.join("|")})$`),
    `Use one of: ${RUNTIME_POLICIES.join(", ")} (APP_RUNTIME_VERSION_POLICY).`
  ) as RuntimePolicy;
  // Over-the-air updates need somewhere to come from: Expo's update service (it needs the
  // project id) or an update server of your own. With neither they are off.
  const updatesUrl = setting("APP_UPDATES_URL") ?? (projectId ? `https://u.expo.dev/${projectId}` : undefined);
  // Android draws its map with Google Maps, which wants a key. iOS needs none.
  const androidMapsKey = setting("APP_ANDROID_MAPS_KEY");

  // Looking drivers up in the phone's contacts is off unless a team installs the contacts
  // package (see src/contacts.ts). A build with it needs the text the phone shows when it asks.
  const contactsLookup = isBuiltIn(packageJsonPath ?? join(projectRoot, "package.json"), "expo-contacts");

  // What the phone shows when it asks. Say what really happens with the position.
  const whenInUse =
    `${name} uses your location to show aircraft and road conditions near you and to measure your trip. ` +
    "It sends your position to your team's server to look these up. With Share live on, that server can show your trip on a public map.";
  const always =
    `${name} keeps using your location with the screen off or the app closed, so a trip keeps counting ` +
    "and, with Share live on, your position keeps going to your team's server for its public map. Background alerts send it to the same server to check for aircraft near you.";
  const contacts = `${name} looks up a driver's name in your contacts when you add a driver by phone number. Your contacts stay on this phone.`;

  const plugins: NonNullable<ExpoConfig["plugins"]> = [
    [
      "expo-location",
      {
        locationWhenInUsePermission: whenInUse,
        locationAlwaysAndWhenInUsePermission: always,
        locationAlwaysPermission: always,
        isIosBackgroundLocationEnabled: true,
        isAndroidBackgroundLocationEnabled: true,
        isAndroidForegroundServiceEnabled: true,
      },
    ],
    "expo-notifications",
    "@react-native-community/datetimepicker",
  ];
  if (contactsLookup) plugins.push(["expo-contacts", { contactsPermission: contacts }]);

  const result: ExpoConfig = {
    name,
    slug,
    scheme,
    version: VERSION,
    ...(owner ? { owner } : {}),
    orientation: "portrait",
    icon: "./assets/icon.png",
    userInterfaceStyle: "light",
    newArchEnabled: false,
    runtimeVersion: { policy },
    updates: updatesUrl ? { url: updatesUrl } : { enabled: false },
    ios: {
      supportsTablet: true,
      bundleIdentifier: bundleId,
      infoPlist: {
        // Each text is given here and to the plugin above, so that no default text can
        // come back (prebuild applies the location plugin by itself too).
        NSLocationWhenInUseUsageDescription: whenInUse,
        NSLocationAlwaysAndWhenInUseUsageDescription: always,
        NSLocationAlwaysUsageDescription: always,
        ...(contactsLookup ? { NSContactsUsageDescription: contacts } : {}),
        UIBackgroundModes: ["location"],
        ITSAppUsesNonExemptEncryption: false,
      },
    },
    android: {
      package: androidPackage,
      permissions: [
        "android.permission.ACCESS_COARSE_LOCATION",
        "android.permission.ACCESS_FINE_LOCATION",
        "android.permission.ACCESS_BACKGROUND_LOCATION",
        "android.permission.FOREGROUND_SERVICE",
        "android.permission.FOREGROUND_SERVICE_LOCATION",
      ],
      // The contacts package also asks to change contacts; this app only reads them.
      ...(contactsLookup ? { blockedPermissions: ["android.permission.WRITE_CONTACTS"] } : {}),
      adaptiveIcon: {
        backgroundColor: "#000000",
        foregroundImage: "./assets/android-icon-foreground.png",
        monochromeImage: "./assets/android-icon-monochrome.png",
      },
      predictiveBackGestureEnabled: false,
      ...(androidMapsKey ? { config: { googleMaps: { apiKey: androidMapsKey } } } : {}),
    },
    plugins,
    extra: {
      contactsLookup,
      ...(projectId ? { eas: { projectId } } : {}),
    },
  };

  // Expo marks what it read from app.json. Passing the mark on tells its tools that the file
  // was used (its identity was), so they do not warn that app.json is being ignored.
  const from = own as unknown as Record<symbol, unknown>;
  const to = result as unknown as Record<symbol, unknown>;
  for (const mark of Object.getOwnPropertySymbols(own)) to[mark] = from[mark];
  return result;
};
