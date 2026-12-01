/**
 * The app's changelog drives the "What's New" card: the newest entry's tag is NOTES_VERSION,
 * and the card shows that entry's notes under it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@testing-library/react-native";
import WhatsNew from "./components/WhatsNew";
import { APP_CHANGELOG, NOTES_VERSION } from "./changelog";

/** The version the stores show, as app.config.ts sets it (const VERSION = "x.y.z"). */
function storeVersion(): string {
  const text = readFileSync(join(__dirname, "..", "app.config.ts"), "utf8");
  const found = text.match(/^const VERSION = "(\d+\.\d+\.\d+)";$/m);
  if (!found) throw new Error("app.config.ts sets no VERSION");
  return found[1];
}

/** Negative, zero or positive as version a is older than, the same as, or newer than b. */
function compareVersions(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

test("the card keys off the newest entry, which is never behind the store version", () => {
  expect(NOTES_VERSION).toBe(APP_CHANGELOG[0].version);
  expect(compareVersions(NOTES_VERSION, storeVersion())).toBeGreaterThanOrEqual(0);
});

test("every entry has a version, a date and at least one note, newest first", () => {
  for (const entry of APP_CHANGELOG) {
    expect(entry.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(entry.notes.length).toBeGreaterThan(0);
    for (const note of entry.notes) expect(note.trim()).not.toBe("");
  }
  for (let i = 1; i < APP_CHANGELOG.length; i++)
    expect(compareVersions(APP_CHANGELOG[i - 1].version, APP_CHANGELOG[i].version)).toBeGreaterThan(0);
});

test("the card shows the newest entry's notes under its version", async () => {
  await render(
    <WhatsNew
      visible
      version={NOTES_VERSION}
      sections={[{ label: "App", notes: APP_CHANGELOG[0].notes }]}
      onDone={() => {}}
    />
  );
  expect(screen.getByText(`Version ${NOTES_VERSION}`)).toBeTruthy();
  for (const note of APP_CHANGELOG[0].notes) expect(screen.getByText(note)).toBeTruthy();
});
