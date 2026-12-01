#!/usr/bin/env node
// Draws the app's icons from mark.svg (next to this file) into app/assets/.
//
//   node tools/app-icons/make-app-icons.mjs [output folder]
//
// It needs a Chromium that Playwright can start; nothing else. It is not part of the app
// and the app does not depend on it: run it only when mark.svg changes, and commit the
// PNG files it writes. Without Playwright, any drawing program can export the same three
// files from mark.svg: the sizes and what each one shows are in OUTPUTS below.
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(process.argv[2] ?? join(here, "..", "..", "app", "assets"));
const mark = readFileSync(join(here, "mark.svg"), "utf8");

// What each file shows. `ground: false` leaves only the dot, on a clear background.
const OUTPUTS = [
  // iOS (and the fallback everywhere): the whole square, corner to corner, nothing clear.
  // iOS rounds the corners itself and refuses an icon with see-through parts.
  { file: "icon.png", size: 1024, ground: { rx: 0 }, dot: { r: 256 }, opaque: true },
  // Android: the dot alone. Android puts it on the colour in app.config.ts and cuts the
  // shape itself, so the dot stays inside the middle 61 % that every shape keeps.
  { file: "android-icon-foreground.png", size: 1024, ground: false, dot: { r: 190 } },
  // Android "themed icons": one flat shape that the phone colours.
  { file: "android-icon-monochrome.png", size: 432, ground: false, dot: { r: 190, fill: "#000000" } },
];

// The chunks that say how to draw the image. Anything else a PNG can carry (text, a date,
// camera data, the software that made it) is left out, so the files hold the picture only.
const IMAGE_CHUNKS = new Set(["IHDR", "PLTE", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "IDAT", "IEND"]);

/** The same PNG with only IMAGE_CHUNKS. Chunks are copied whole, checksums included. */
function pictureOnly(png) {
  const keep = [png.subarray(0, 8)];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    const end = at + 12 + length;
    if (IMAGE_CHUNKS.has(type)) keep.push(png.subarray(at, end));
    at = end;
    if (type === "IEND") break;
  }
  return Buffer.concat(keep);
}

const require = createRequire(import.meta.url);
function findPlaywright() {
  for (const name of ["playwright", "playwright-core"]) {
    try {
      return require(name);
    } catch {
      // try the next name
    }
  }
  return null;
}

const playwright = findPlaywright();
if (!playwright) {
  console.error("Playwright is not installed here, so the icons cannot be drawn.");
  console.error("Install it anywhere outside app/ (npm install -g playwright, then: npx playwright install chromium),");
  console.error("or export the files listed in this script from mark.svg with a drawing program.");
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
const browser = await playwright.chromium.launch();
try {
  for (const out of OUTPUTS) {
    const page = await browser.newPage({ viewport: { width: out.size, height: out.size }, deviceScaleFactor: 1 });
    await page.setContent(
      `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block;width:${out.size}px;height:${out.size}px}</style>${mark}`
    );
    await page.evaluate(({ ground, dot }) => {
      const set = (el, attrs) => Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, String(v)));
      const g = document.getElementById("ground");
      if (ground === false) g.remove();
      else set(g, ground);
      set(document.getElementById("dot"), dot);
    }, out);
    const shot = await page.screenshot({
      omitBackground: !out.opaque,
      clip: { x: 0, y: 0, width: out.size, height: out.size },
    });
    const png = pictureOnly(shot);
    writeFileSync(join(outDir, out.file), png);
    await page.close();
    console.log(`${out.file}  ${out.size} x ${out.size}  ${png.length} bytes`);
  }
} finally {
  await browser.close();
}
