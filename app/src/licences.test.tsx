/**
 * src/licences.json (written by scripts/licences.js) still describes the packages that are
 * installed. It fails when a package was added or updated and the list was not written again:
 * run "node scripts/licences.js" and commit the file.
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const read = (file: string) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));

const list = read("src/licences.json") as {
  basis: "bundle" | "installed";
  packages: { name: string; version: string; licence: string; url: string | null }[];
};
const lock = read("package-lock.json") as { packages: Record<string, { version: string; license?: string; dev?: boolean }> };
const app = read("package.json") as { dependencies: Record<string, string> };

/** name@version -> the lock file's entry, for everything that is not a development tool. */
const installed = new Map<string, { license?: string }>();
for (const [where, entry] of Object.entries(lock.packages)) {
  if (!where || entry.dev) continue;
  const name = where.slice(where.lastIndexOf("node_modules/") + "node_modules/".length);
  installed.set(`${name}@${entry.version}`, entry);
}

test("every listed package is installed in that version, under that licence", () => {
  expect(list.packages.length).toBeGreaterThan(0);
  for (const p of list.packages) {
    const entry = installed.get(`${p.name}@${p.version}`);
    expect({ package: `${p.name}@${p.version}`, installed: entry != null }).toEqual({ package: `${p.name}@${p.version}`, installed: true });
    if (entry?.license) expect({ package: p.name, licence: p.licence }).toEqual({ package: p.name, licence: entry.license });
    expect(p.url === null || /^https:\/\//.test(p.url)).toBe(true);
  }
});

test("every package the app depends on directly is listed", () => {
  const names = new Set(list.packages.map((p) => p.name));
  expect(Object.keys(app.dependencies).filter((d) => !names.has(d))).toEqual([]);
});

test("the list is in order and names each package and version once", () => {
  const keys = list.packages.map((p) => `${p.name}@${p.version}`);
  expect(new Set(keys).size).toBe(keys.length);
  expect([...list.packages.map((p) => p.name)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(list.packages.map((p) => p.name));
});
