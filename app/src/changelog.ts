import Constants from "expo-constants";
import type { ChangelogEntry } from "./api";

/**
 * App changelog (bundled, works offline). Prepend a matching entry here (newest first)
 * for EVERY release — OTA or native build. The "What's New" card shows any entry newer
 * than the release the user last saw (keyed off NOTES_VERSION below, not app.json's
 * `version`).
 *
 * APP_VERSION is read at runtime from app.json's `expo.version` — the native binary
 * version. Bump it ONLY when cutting a native build (it's an EAS fingerprint input, so
 * bumping it on an OTA would orphan the update). See AGENTS.md, section "The app".
 */
export const APP_VERSION: string =
  (Constants.expoConfig?.version as string | undefined) ?? "0.0.0";

export const APP_CHANGELOG: ChangelogEntry[] = [
  {
    version: "1.3.5",
    date: "2026-11-30",
    notes: ["This is the first public release of the app."],
  },
];

/**
 * Release tag the in-app "What's New" card keys off — the newest changelog entry. This
 * ships in the JS bundle, so an OTA carries it; comparing against it (instead of app.json's
 * `version`) lets a JS-only OTA show release notes WITHOUT a version bump that would change
 * the EAS fingerprint and orphan the update. Bump app.json `version` (re-syncing it up to
 * this tag) only when cutting a native build.
 */
export const NOTES_VERSION: string = APP_CHANGELOG[0]?.version ?? APP_VERSION;
