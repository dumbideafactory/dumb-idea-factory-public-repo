/**
 * Server changelog. On each backend deploy, bump SERVER_VERSION and prepend a new
 * entry (newest first). The app fetches this via GET /api/version and shows a
 * "What's New" card for any entry newer than the version it last saw — so backend
 * improvements surface to users even when there's no new app build.
 *
 * Keep SERVER_VERSION in sync with server/package.json's "version".
 */
export interface ChangelogEntry {
  version: string;
  date: string; // ISO yyyy-mm-dd
  notes: string[];
}

export const SERVER_VERSION = "1.0.19";

export const SERVER_CHANGELOG: ChangelogEntry[] = [
  {
    version: "1.0.19",
    date: "2026-12-01",
    notes: [
      "The operator page makes the QR code and the link that set up OwnTracks or Traccar Client on a phone, Android or iPhone.",
    ],
  },
  {
    version: "1.0.18",
    date: "2026-11-30",
    notes: ["This is the first public release of the server."],
  },
];
