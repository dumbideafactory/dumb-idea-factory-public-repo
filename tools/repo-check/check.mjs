#!/usr/bin/env node
/**
 * Repository checks: what must never reach this repository, and what must never come with a
 * pull request. Plain Node (22 or newer), no packages.
 *
 *   node tools/repo-check/check.mjs tree [--untracked] [--root <dir>]
 *   node tools/repo-check/check.mjs commits --range <base>..<head> [--text-env <NAME>]... [--root <dir>]
 *   node tools/repo-check/check.mjs licences [--root <dir>]
 *
 * tree      The files git tracks. With --untracked, also the new files git does not ignore, so
 *           that a change can be checked before it is committed. It fails on:
 *           - key files (.pem .p8 .p12 .pfx .key .mobileprovision .jks .keystore, private SSH
 *             keys) and settings files (.env and the like; .env.example is the one allowed);
 *           - raw logs and tracks (.ndjson .jsonl .gpx .kml .kmz .geojson .tcx .fit .nmea .har
 *             .log, *-timeline.txt, and any .csv but the aircraft lists in server/data/), and
 *             tracker data in any text file: the CSV of track-log.mjs, the server's stored
 *             batches and the lines of the app's own log;
 *           - a binary file that binaries.json does not list with its SHA-256;
 *           - metadata in a listed image (EXIF, XMP, IPTC, any PNG chunk that is not part of the
 *             picture, data after a PNG's end), in an SVG file, and in an image inside a
 *             data: URI of a text file;
 *           - key-shaped strings in text: private-key blocks, well-known provider key formats,
 *             a long random value given to a name that ends in key, token, secret or password,
 *             and any value but a placeholder for such a name in a .env.example. Only the place
 *             and the kind are reported, never the value. A made-up value that a test needs is
 *             listed in known-fakes.json by its SHA-256;
 *           - session links of coding assistants.
 * commits   The commits of a range, as git log lists them (for a pull request). It fails on:
 *           - a session link in a commit message;
 *           - an e-mail address in a commit (author, committer, or anywhere in the message) that
 *             is not a GitHub no-reply address or one of GitHub's own (support@github.com signs
 *             Dependabot's commits), and is not listed in authors.json. The address itself is
 *             not printed;
 *           - what each commit adds: the tree checks above run on every file that a commit adds
 *             or changes, so that a key added in one commit and deleted in the next is still
 *             found. A finding names the commit, the path and the kind only.
 *           --text-env NAME checks the text in that environment variable as well (a pull
 *           request's title or body, which CI hands over this way and never on a command line):
 *           session links and e-mail addresses.
 *           --range also takes a single revision (HEAD): then all of its history is checked.
 * licences  Every package in server/package-lock.json and app/package-lock.json has a licence
 *           on ALLOWED_LICENCES, or an entry in licence-exceptions.json with its reason.
 *
 * The lists it reads sit next to this file: binaries.json, known-fakes.json, authors.json and
 * licence-exceptions.json. Each says at its top what goes in it.
 *
 * Exit status: 0 when every check passes, 1 when one fails, 2 when the command is wrong or the
 * check cannot run (git cannot read the range, a list is not valid JSON).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, "..", "..");
/** Where the lists live, relative to the root of the repository. */
const LISTS_DIR = "tools/repo-check";

const USAGE = `Usage:
  node tools/repo-check/check.mjs tree [--untracked] [--root <dir>]
  node tools/repo-check/check.mjs commits --range <base>..<head> [--text-env <NAME>]... [--root <dir>]
  node tools/repo-check/check.mjs licences [--root <dir>]`;

// ───────────────────────────── what is looked for ─────────────────────────────

/** Files that hold keys or signing material, by extension. */
const KEY_FILE_EXTENSIONS = new Set([".pem", ".p8", ".p12", ".pfx", ".key", ".mobileprovision", ".jks", ".keystore"]);
/** Raw logs and tracks, by extension. */
const RAW_EXTENSIONS = new Set([".ndjson", ".jsonl", ".gpx", ".kml", ".kmz", ".geojson", ".tcx", ".fit", ".nmea", ".har", ".log"]);
/** The only CSV files allowed: the aircraft lists. server/scripts/track-log.mjs writes tracks as CSV. */
const ALLOWED_CSV = /^server\/data\/plane-alert-[a-z0-9-]+\.csv$/;

/** What a path says about a file, or null when the path is fine. */
export function pathProblem(path) {
  const name = basename(path).toLowerCase();
  const ext = extname(name);
  if (KEY_FILE_EXTENSIONS.has(ext)) return `key file (${ext})`;
  if (/^id_(rsa|dsa|ecdsa|ed25519)$/.test(name)) return "private SSH key";
  if (name === ".env" || (name.startsWith(".env.") && name !== ".env.example") || ext === ".env") {
    return "settings file (only .env.example may be committed)";
  }
  if (RAW_EXTENSIONS.has(ext)) return `raw log or track (${ext})`;
  if (name.endsWith("-timeline.txt")) return "a track's timeline (track-log.mjs writes *-timeline.txt)";
  if (ext === ".csv" && !ALLOWED_CSV.test(path)) return "CSV file outside server/data/plane-alert-*.csv (tracks are CSV)";
  return null;
}

/** The first line of the CSV that server/scripts/track-log.mjs writes (its CSV_COLUMNS). */
const TRACK_CSV_HEADER = /^phone,t_ms,time_utc,local_time,lat,lon\b/gm;

/** A line of the tracker's log: one stored batch (StoredBatch in server/src/liveTypes.ts). */
function isStoredBatch(v) {
  return typeof v.rx === "number" && typeof v.dev === "string" && typeof v.sentAt === "number" && typeof v.share === "boolean" && Array.isArray(v.pts) && Array.isArray(v.ev);
}

/** A line of the app's own log (app/src/cannonballLog.ts): t, at and ev come first. */
function isAppLogLine(v) {
  return typeof v.t === "number" && typeof v.at === "string" && typeof v.ev === "string";
}

/**
 * Tracker data in a text file, whatever the file is called: [{ kind, line }], with the first
 * line of each kind. A log renamed to .txt, or pasted into a document, is still a log.
 */
export function findRawData(text) {
  const found = [];
  const add = (kind, offset) => {
    if (!found.some((f) => f.kind === kind)) found.push({ kind, line: lineAt(text, offset) });
  };
  for (const m of text.matchAll(TRACK_CSV_HEADER)) add("track CSV (the columns of track-log.mjs)", m.index);
  for (const m of text.matchAll(/^\{"(?:rx|t)":[^\n]*/gm)) {
    let v;
    try {
      v = JSON.parse(m[0].replace(/\r$/, ""));
    } catch {
      continue;
    }
    if (v === null || typeof v !== "object" || Array.isArray(v)) continue;
    if (isStoredBatch(v)) add("the tracker's stored batches (its fixes.ndjson)", m.index);
    else if (isAppLogLine(v)) add("lines of the app's own log", m.index);
  }
  return found;
}

/**
 * Well-known key formats: [kind, pattern]. Each pattern matches the key itself, so that a
 * finding can be pinned by the SHA-256 of what matched. The patterns are written so that this
 * file does not match itself.
 */
export const KEY_FORMATS = [
  ["AWS access key id", /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}(?![0-9A-Za-z])/g],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,255}(?![A-Za-z0-9_])/g],
  ["GitHub fine-grained token", /\bgithub_pat_[A-Za-z0-9_]{80,}/g],
  ["GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}/g],
  ["Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ["Slack webhook", /\bhooks\.slack\.com\/services\/T[A-Za-z0-9_]+\/B[A-Za-z0-9_]+\/[A-Za-z0-9_]+/g],
  ["Stripe secret key", /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g],
  ["Google OAuth client secret", /\bGOCSPX-[A-Za-z0-9_-]{28}(?![A-Za-z0-9_-])/g],
  ["OpenAI key", /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}T3BlbkFJ[A-Za-z0-9_-]{16,}/g],
  ["Anthropic key", /\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{80,}/g],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g],
  ["PyPI token", /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}/g],
  ["SendGrid key", /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g],
  ["Twilio API key", /\bSK[0-9a-fA-F]{32}(?![0-9A-Za-z])/g],
  ["Mailgun key", /\bkey-[0-9a-f]{32}(?![0-9A-Za-z])/g],
  ["Mapbox secret token", /\bsk\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g],
  ["Shopify token", /\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}(?![0-9A-Za-z])/g],
  ["JSON Web Token", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/g],
  ["RapidAPI key", /\b[0-9a-z]{10}msh[0-9a-z]{15}p[0-9a-z]{6}jsn[0-9a-z]{12}(?![0-9A-Za-z])/g],
];

/**
 * A value given to a name that ends in key, token, secret, password or credentials, in any
 * text: NAME=value, "name": "value", name: 'value', X-Api-Key: value, ?key=value, and
 * Authorization: Bearer value. Most providers' keys have no format of their own (TomTom, HERE,
 * Visual Crossing, AeroAPI, Expo), so this is how they are found. Group 1 is the name, group 2
 * the value.
 */
const SECRET_ASSIGNMENT =
  /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]*?(?:key|token|secret|password|passwd|credentials?|authorization))["'`]?[ \t]*(?:=>|[:=])[ \t]*["'`]?(?:(?:bearer|basic|token)[ \t]+)?([A-Za-z0-9+/_~-]{24,}={0,2})(?![A-Za-z0-9+/_~=-])/gi;

const COUNTING = "0123456789abcdefghijklmnopqrstuvwxyz";

/** Whether a value counts up or down for 6 characters or more (0123456789abcdef): made up, not random. */
function isCounting(v) {
  const at = [...v.toLowerCase()].map((c) => COUNTING.indexOf(c));
  for (const step of [1, -1]) {
    let run = 1;
    for (let i = 1; i < at.length; i++) {
      run = at[i] !== -1 && at[i - 1] !== -1 && at[i] - at[i - 1] === step ? run + 1 : 1;
      if (run >= 6) return true;
    }
  }
  return false;
}

/**
 * Whether a value looks random enough to be a key: 24 characters or more, letters and digits
 * mixed, not words joined by - or _ (such as test-admin-key-only), not counting up
 * (0123456789abcdef, as made-up keys do), and varied enough (at least 3 bits of Shannon
 * entropy per character; hex keys have about 3.7).
 */
export function looksRandom(value) {
  const v = value.replace(/=+$/, "");
  if (v.length < 24 || !/[0-9]/.test(v) || !/[A-Za-z]/.test(v)) return false;
  if (/^(?:[A-Za-z]+|[0-9]+)(?:[-_.~/+]+(?:[A-Za-z]+|[0-9]+))+$/.test(v) || isCounting(v)) return false;
  const counts = new Map();
  for (const c of v) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / v.length) * Math.log2(n / v.length);
  return bits >= 3;
}

/** A setting of a .env.example that holds a secret: a name that ends in _KEY, _TOKEN, _SECRET or _PASSWORD. */
const SECRET_SETTING = /_(?:KEY|TOKEN|SECRET|PASSWORD)$/i;

/** Values a .env.example may give a secret: none, your_..._here, <a description>, or anything with ... in it (MIG...). */
export function isPlaceholder(value) {
  return value === "" || /^your_[A-Za-z0-9_]*$/i.test(value) || /^<[^<>]*>$/.test(value) || value.includes("...") || value.includes("…");
}

/**
 * The values a .env.example gives to secrets, commented-out lines included: [{ value, offset }],
 * leaving out placeholders. A quoted value may run over several lines.
 */
function templateSecrets(text) {
  const out = [];
  for (const m of text.matchAll(/^[ \t]*(?:#[ \t]*)?(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*/gm)) {
    if (!SECRET_SETTING.test(m[1])) continue;
    const start = m.index + m[0].length;
    const quote = text[start];
    let value;
    if (quote === '"' || quote === "'" || quote === "`") {
      const end = text.indexOf(quote, start + 1);
      value = text.slice(start + 1, end === -1 ? undefined : end);
    } else {
      const eol = text.indexOf("\n", start);
      value = text.slice(start, eol === -1 ? undefined : eol).replace(/(?:^|[ \t]+)#.*$/, "").trim();
    }
    if (!isPlaceholder(value)) out.push({ value, offset: m.index });
  }
  return out;
}

/** The opening line of a private-key block (PEM, OpenSSH, PGP). */
const PRIVATE_KEY_BEGIN = /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY( BLOCK)?-----/g;
/** A block counts as a key when this many base64 characters follow its opening line. */
const PRIVATE_KEY_MIN_BODY = 64;
/**
 * What a line of a key may start with besides the key: spaces, quotes, and the comment and
 * quote marks of scripts, YAML, code, Markdown and settings files (# // /* * > ; --).
 */
const LINE_MARKS = /^(?:\s+|["'`]+|#+|\/\/+|\/\*+|\*+(?!\/)|>+|;+|--(?=\s|$))+/;

/**
 * The base64 that follows a private-key block's opening line: the key, or "" when there is
 * none (a placeholder such as "MIG...", or code that only looks for the opening line). Line
 * breaks may be real or written as \n, as they are in a .env file or a JSON string, and the
 * lines may be commented out or quoted.
 */
function privateKeyBody(after) {
  const text = after.slice(0, 16_000).replace(/\\r|\\n/g, "\n");
  let body = "";
  let headers = true;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(LINE_MARKS, "").replace(/["'`,;+)\]]+$/, "").trim();
    // PGP blocks start with "Version: ..." lines, and a blank line before the body.
    if (headers && (line === "" || /^[A-Za-z][A-Za-z-]*:\s/.test(line))) continue;
    headers = false;
    if (line.startsWith("-----END")) break;
    const run = /^[A-Za-z0-9+/=]+/.exec(line);
    if (!run) break;
    body += run[0];
    if (run[0].length !== line.length || body.length >= 4096) break;
  }
  return body;
}

/** The line number (from 1) of an offset in a text. */
function lineAt(text, offset) {
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) line++;
  return line;
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

export const TEMPLATE_VALUE = "value of a secret in a .env.example";
export const RANDOM_SECRET = "random-looking value of a key, token or secret";

/**
 * Key-shaped strings in a text: [{ kind, line, sha256 }]. The value itself is never returned,
 * so that nothing can print it by mistake. `path` (as git names the file) turns on the check
 * of a .env.example's values. On a line where a known format is found, the two general checks
 * add nothing; where both of them find something, the .env.example check is kept.
 */
export function findKeys(text, path = "") {
  const found = [];
  for (const m of text.matchAll(PRIVATE_KEY_BEGIN)) {
    const body = privateKeyBody(text.slice(m.index + m[0].length));
    if (body.length >= PRIVATE_KEY_MIN_BODY) found.push({ kind: "private key block", line: lineAt(text, m.index), sha256: sha256(body) });
  }
  for (const [kind, pattern] of KEY_FORMATS) {
    for (const m of text.matchAll(pattern)) found.push({ kind, line: lineAt(text, m.index), sha256: sha256(m[0]) });
  }
  if (basename(path) === ".env.example") {
    for (const s of templateSecrets(text)) found.push({ kind: TEMPLATE_VALUE, line: lineAt(text, s.offset), sha256: sha256(s.value) });
  }
  for (const m of text.matchAll(SECRET_ASSIGNMENT)) {
    if (looksRandom(m[2])) found.push({ kind: RANDOM_SECRET, line: lineAt(text, m.index), sha256: sha256(m[2]) });
  }
  const rank = (kind) => (kind === RANDOM_SECRET ? 2 : kind === TEMPLATE_VALUE ? 1 : 0);
  const best = new Map();
  for (const f of found) best.set(f.line, Math.min(best.get(f.line) ?? 2, rank(f.kind)));
  return found.filter((f) => rank(f.kind) === best.get(f.line)).sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind));
}

/**
 * Links to the sessions, chats, tasks and shares of coding assistants: [kind, pattern]. They
 * lead into someone's account, and often to the whole conversation behind a change.
 */
export const SESSION_LINKS = [
  ["Claude session link", /\bclaude\.ai\/(?:code\/)?(?:session_|chat\/|share\/|artifact\/|public\/artifacts\/|project\/)[A-Za-z0-9_-]/gi],
  ["Claude session line", /^[ \t>*-]*Claude-Session:/gim],
  ["ChatGPT or Codex link", /\b(?:chatgpt\.com|chat\.openai\.com)\/(?:share|c|g|codex\/tasks)\/[A-Za-z0-9_-]/gi],
  ["Gemini link", /\b(?:gemini\.google\.com\/(?:share|app|gem)\/|g\.co\/gemini\/share\/)[A-Za-z0-9_-]/gi],
  ["GitHub Copilot link", /\bgithub\.com\/copilot\/(?:c|share|tasks)\/[A-Za-z0-9_-]/gi],
  ["Cursor agent link", /\bcursor\.com\/(?:agents|background-agent)\b/gi],
  ["Devin session link", /\bdevin\.ai\/sessions\/[A-Za-z0-9_-]/gi],
  ["Amp thread link", /\bampcode\.com\/threads\/[A-Za-z0-9_-]/gi],
  ["Jules task link", /\bjules\.google(?:\.com)?\/(?:task|session)\/[A-Za-z0-9_-]/gi],
  ["v0 chat link", /\bv0\.(?:dev|app)\/chat\/[A-Za-z0-9_-]/gi],
  ["Bolt project link", /\bbolt\.new\/~\/[A-Za-z0-9_-]/gi],
  ["Lovable project link", /\blovable\.dev\/projects\/[A-Za-z0-9_-]/gi],
];

/** Session links in a text: [{ kind, line }], one for each line that holds any. */
export function findSessionLinks(text) {
  const byLine = new Map();
  for (const [kind, pattern] of SESSION_LINKS) {
    for (const m of text.matchAll(pattern)) {
      const line = lineAt(text, m.index);
      const kinds = byLine.get(line) ?? [];
      if (!kinds.includes(kind)) kinds.push(kind);
      byLine.set(line, kinds);
    }
  }
  return [...byLine.entries()].sort((a, b) => a[0] - b[0]).map(([line, kinds]) => ({ kind: kinds.join(", "), line }));
}

/** True for content git would call binary: a NUL byte near the start, or text that is not UTF-8. */
export function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return false;
  } catch {
    return true;
  }
}

// ───────────────────────────── image metadata ─────────────────────────────

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/**
 * The PNG chunks that make up the picture. Any other chunk is reported: text, times (tIME),
 * colour profiles (iCCP) and private chunks can all carry something about the maker.
 */
const PNG_PICTURE_CHUNKS = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "sBIT", "bKGD", "pHYs"]);

function pngMetadata(buf) {
  const found = [];
  for (let at = 8; at + 8 <= buf.length; ) {
    const length = buf.readUInt32BE(at);
    const type = buf.toString("latin1", at + 4, at + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) {
      found.push("a PNG chunk that cannot be read");
      break;
    }
    const data = buf.subarray(at + 8, Math.min(buf.length, at + 8 + length));
    if (type === "eXIf") found.push("EXIF (PNG eXIf chunk)");
    else if (type === "iTXt" && data.toString("latin1", 0, 17) === "XML:com.adobe.xmp") found.push("XMP (PNG iTXt chunk)");
    else if (type === "tEXt" || type === "zTXt" || type === "iTXt") found.push(`PNG text chunk (${type})`);
    else if (!PNG_PICTURE_CHUNKS.has(type)) found.push(`PNG chunk that is not part of the picture (${type})`);
    at += 12 + length;
    if (type === "IEND") {
      if (at < buf.length) found.push("data after the end of the PNG");
      break;
    }
  }
  return found;
}

function jpegMetadata(buf) {
  const found = [];
  for (let at = 2; at + 4 <= buf.length; ) {
    if (buf[at] !== 0xff) break;
    const marker = buf[at + 1];
    if (marker === 0xff) {
      at++;
      continue;
    }
    // Start of scan or end of image: no more segments to read.
    if (marker === 0xda || marker === 0xd9) break;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      at += 2;
      continue;
    }
    const length = buf.readUInt16BE(at + 2);
    const data = buf.subarray(at + 4, Math.min(buf.length, at + 2 + length));
    const head = data.toString("latin1", 0, 40);
    if (marker === 0xe1 && head.startsWith("Exif\0")) found.push("EXIF (JPEG APP1)");
    else if (marker === 0xe1 && head.startsWith("http://ns.adobe.com/")) found.push("XMP (JPEG APP1)");
    else if (marker === 0xed && head.startsWith("Photoshop 3.0")) found.push("IPTC (JPEG APP13)");
    else if (marker === 0xfe) found.push("JPEG comment");
    at += 2 + length;
  }
  return found;
}

function webpMetadata(buf) {
  const found = [];
  for (let at = 12; at + 8 <= buf.length; ) {
    const type = buf.toString("latin1", at, at + 4);
    const length = buf.readUInt32LE(at + 4);
    if (type === "EXIF") found.push("EXIF (WebP chunk)");
    if (type === "XMP ") found.push("XMP (WebP chunk)");
    at += 8 + length + (length % 2);
  }
  return found;
}

/** Markers that give metadata away in any file, whatever its format. */
function anyMetadata(buf) {
  const found = [];
  const text = buf.toString("latin1");
  if (text.includes("<x:xmpmeta") || text.includes("<?xpacket")) found.push("XMP");
  if (text.includes("Exif\0\0")) found.push("EXIF");
  if (text.includes("Photoshop 3.0\0")) found.push("IPTC");
  return found;
}

/**
 * Metadata in an image, as a list of kinds; [] when there is none. null when the file is not
 * an image this check knows. An image whose metadata it cannot read (TIFF) is reported as such.
 */
export function imageMetadata(buf) {
  if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) return [...new Set([...pngMetadata(buf), ...anyMetadata(buf)])];
  if (buf[0] === 0xff && buf[1] === 0xd8) return [...new Set([...jpegMetadata(buf), ...anyMetadata(buf)])];
  const head = buf.toString("latin1", 0, 12);
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return [...new Set([...webpMetadata(buf), ...anyMetadata(buf)])];
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) {
    const found = anyMetadata(buf);
    if (buf.includes(Buffer.from("XMP DataXMP", "latin1"))) found.push("XMP (GIF extension)");
    return [...new Set(found)];
  }
  if (head.startsWith("II*\0") || head.startsWith("MM\0*")) return ["TIFF image: its metadata cannot be checked here (use PNG)"];
  if (head.slice(4, 8) === "ftyp") return anyMetadata(buf); // HEIC, HEIF, AVIF
  if (head.startsWith("\0\0\x01\0")) return anyMetadata(buf); // ICO
  return null;
}

/** Metadata in an SVG file: what a drawing program leaves behind, file paths included. */
export function svgMetadata(text) {
  const found = [];
  if (/<metadata[\s>]/i.test(text)) found.push("SVG <metadata> block");
  if (/<rdf:RDF[\s>]/i.test(text) || /<x:xmpmeta[\s>]/i.test(text)) found.push("RDF or XMP in SVG");
  if (/\bsodipodi:docname\s*=/.test(text) || /\binkscape:export-filename\s*=/.test(text)) found.push("drawing program's file name in SVG");
  if (/\bsodipodi:absref\s*=/.test(text)) found.push("a file path in SVG (sodipodi:absref)");
  if (/\bhref\s*=\s*["']\s*file:/i.test(text)) found.push("a link to a local file in SVG (href=\"file:...\")");
  return found;
}

/**
 * Metadata in the images that data: URIs (base64) carry inside a text file, such as an HTML,
 * CSS, Markdown or SVG file: [{ kind, line, sha256 }]. An SVG inside is read as an SVG file.
 */
export function dataUriMetadata(text, depth = 0) {
  const found = [];
  for (const m of text.matchAll(/data:image\/([A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})/g)) {
    const buf = Buffer.from(m[2], "base64");
    let kinds = imageMetadata(buf);
    if (kinds === null && /^svg/i.test(m[1])) {
      const svg = buf.toString("utf8");
      kinds = [...svgMetadata(svg), ...(depth < 2 ? dataUriMetadata(svg, depth + 1).map((d) => d.kind) : [])];
    }
    if (kinds?.length) {
      const line = lineAt(text, m.index);
      for (const kind of kinds) found.push({ kind, line, sha256: sha256(m[2]) });
    }
  }
  return found;
}

// ───────────────────────────── licences ─────────────────────────────

/**
 * Licences any package may have. The first five are the ones a new package of ours may have
 * (CONTRIBUTING.md). The others are just as permissive, and some of our packages' own
 * dependencies use them.
 */
export const ALLOWED_LICENCES = [
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "0BSD",
  "CC0-1.0",
  "BlueOak-1.0.0",
  "Unlicense",
  "Python-2.0",
];

/**
 * Whether an SPDX licence expression is allowed: true or false, or null when it cannot be
 * read. "A OR B" needs one of them, "A AND B" needs both, and "A WITH exception" needs A (an
 * exception only adds permissions).
 */
export function licenceAllowed(expression, allowed = ALLOWED_LICENCES) {
  if (typeof expression !== "string" || expression.trim() === "") return null;
  const ok = new Set(allowed);
  const tokens = expression.replace(/[()]/g, " $& ").trim().split(/\s+/);
  const keyword = (t) => (typeof t === "string" ? t.toUpperCase() : "");
  let i = 0;
  const primary = () => {
    const t = tokens[i++];
    if (t === "(") {
      const v = either();
      if (tokens[i++] !== ")") throw new Error("no closing bracket");
      return v;
    }
    if (t === undefined || t === ")" || ["AND", "OR", "WITH"].includes(keyword(t))) throw new Error("a licence was expected");
    if (keyword(tokens[i]) === "WITH") {
      i++;
      if (tokens[i++] === undefined) throw new Error("an exception was expected");
    }
    return ok.has(t.replace(/\+$/, ""));
  };
  const both = () => {
    let v = primary();
    while (keyword(tokens[i]) === "AND") {
      i++;
      const next = primary();
      v = v && next;
    }
    return v;
  };
  const either = () => {
    let v = both();
    while (keyword(tokens[i]) === "OR") {
      i++;
      const next = both();
      v = v || next;
    }
    return v;
  };
  try {
    const v = either();
    return i === tokens.length ? v : null;
  } catch {
    return null;
  }
}

/** "node_modules/a/node_modules/@s/b" -> "@s/b" */
function packageName(lockPath) {
  const at = lockPath.lastIndexOf("node_modules/");
  return at === -1 ? lockPath : lockPath.slice(at + "node_modules/".length);
}

/** An exception's package name, which may end in *, against a package's name. */
function nameMatches(pattern, name) {
  return pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : pattern === name;
}

/**
 * The packages of one lockfile whose licence is not allowed and has no exception:
 * { problems: [{ name, version, licence }], used: Set of exception indexes }.
 */
export function lockfileProblems(lockfile, lockfilePath, exceptions) {
  const problems = [];
  const used = new Set();
  for (const [path, entry] of Object.entries(lockfile.packages ?? {})) {
    if (path === "" || entry.link === true) continue;
    const name = entry.name ?? packageName(path);
    const licence = typeof entry.license === "string" ? entry.license : null;
    if (licence !== null && licenceAllowed(licence) === true) continue;
    const at = exceptions.findIndex(
      (e) =>
        (e.lockfile === undefined || e.lockfile === lockfilePath) &&
        nameMatches(e.package, name) &&
        (e.lockfileLicence ?? null) === licence
    );
    if (at !== -1) {
      used.add(at);
      continue;
    }
    problems.push({ name, version: entry.version ?? "?", licence });
  }
  return { problems, used };
}

// ───────────────────────────── e-mail addresses ─────────────────────────────

/**
 * A GitHub no-reply address (12345+name@users.noreply.github.com), or one of GitHub's own:
 * noreply@github.com (commits made on the website) and support@github.com (Dependabot's
 * sign-offs).
 */
export function isNoReply(address) {
  const a = String(address).trim().toLowerCase();
  return /^(?:\d+\+)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\[bot\])?@users\.noreply\.github\.com$/.test(a) || a === "noreply@github.com" || a === "support@github.com";
}

/**
 * Every e-mail address in a text, in any form: Name <a@b.org>, a bare a@b.org, mailto:.
 * A package and its version (react@19.1.0) is not an address: an address ends in letters.
 */
export function emailAddresses(text) {
  return [...String(text).matchAll(/[A-Za-z0-9._%+\-[\]]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}(?![A-Za-z0-9-])/g)].map((m) => m[0]);
}

/** The co-authors' addresses in a commit message, with or without angle brackets. */
export function coAuthorAddresses(message) {
  return [...message.matchAll(/^[ \t]*co-authored-by:([^\n]*)/gim)].flatMap((m) => emailAddresses(m[1]));
}

// ───────────────────────────── running ─────────────────────────────

class Report {
  constructor() {
    this.errors = [];
    this.warnings = [];
  }
  error(message, file, line) {
    this.errors.push({ message, file, line });
  }
  warn(message, file, line) {
    this.warnings.push({ message, file, line });
  }
  print(title, out = process.stdout, err = process.stderr) {
    // In GitHub Actions each finding also becomes an annotation on the pull request. Workflow
    // commands need %, CR and LF escaped, and in a property also : and ,.
    const actions = process.env.GITHUB_ACTIONS === "true";
    const where = (f) => (f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : "");
    const data = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    const prop = (s) => data(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
    const annotate = (level, f) => {
      const props = f.file ? ` file=${prop(f.file)}${f.line ? `,line=${f.line}` : ""}` : "";
      return `::${level}${props}::${data(f.message)}`;
    };
    for (const w of this.warnings) out.write(`${actions ? annotate("warning", w) : `warning: ${where(w)}${w.message}`}\n`);
    for (const e of this.errors) err.write(`${actions ? annotate("error", e) : `${where(e)}${e.message}`}\n`);
    const tail = this.errors.length === 0 ? "passed" : `failed: ${this.errors.length} problem${this.errors.length === 1 ? "" : "s"}`;
    out.write(`${title}: ${tail}\n`);
  }
}

function git(root, args) {
  return execFileSync("git", args, { cwd: root, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

/** A list file next to this tool, or the empty one when the file is not there. */
function readList(root, name, key) {
  const path = join(root, LISTS_DIR, name);
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(parsed[key])) throw new Error(`${LISTS_DIR}/${name} has no "${key}" list`);
  return parsed[key];
}

/** The files to look at: tracked, and with `untracked` the new ones git does not ignore. */
export function listFiles(root, untracked) {
  const args = ["ls-files", "-z", "--cached"];
  if (untracked) args.push("--others", "--exclude-standard");
  const names = git(root, args).toString("utf8").split("\0").filter(Boolean);
  return [...new Set(names)].sort();
}

/**
 * What a text file holds that must not be committed: [{ message, line, sig }]. A key listed in
 * known-fakes.json for this file is left out, and its index goes into `usedFakes`. `sig` tells
 * one finding from another without its line, so that a commit is held only to what it adds.
 */
function textProblems(path, text, fakes, usedFakes = new Set()) {
  const problems = [];
  if (extname(path).toLowerCase() === ".svg") {
    for (const kind of svgMetadata(text)) problems.push({ message: `image metadata: ${kind}`, sig: `svg ${kind}` });
  }
  for (const d of dataUriMetadata(text)) {
    problems.push({ message: `image metadata in a data: URI: ${d.kind}`, line: d.line, sig: `data ${d.kind} ${d.sha256}` });
  }
  for (const k of findKeys(text, path)) {
    const fake = fakes.findIndex((f) => f.path === path && f.kind === k.kind && f.sha256 === k.sha256);
    if (fake !== -1) {
      usedFakes.add(fake);
      continue;
    }
    problems.push({ message: `key-shaped string: ${k.kind} (value not shown)`, line: k.line, sig: `key ${k.kind} ${k.sha256}` });
  }
  const links = findSessionLinks(text);
  const lines = links.length ? text.split("\n") : [];
  for (const s of links) {
    problems.push({ message: `session link of a coding assistant: ${s.kind}`, line: s.line, sig: `link ${s.kind} ${sha256(lines[s.line - 1] ?? "")}` });
  }
  for (const r of findRawData(text)) problems.push({ message: `raw tracker data: ${r.kind}`, line: r.line, sig: `raw ${r.kind}` });
  return problems;
}

/**
 * The files that the commits of a range add or change: [{ commit, status, path, oldId, newId }].
 * A merge is compared with its first parent, so that what it adds of its own is seen too.
 */
function changedFiles(root, range) {
  const args = ["log", "--no-color", "--no-renames", "--diff-merges=first-parent", "--raw", "--no-abbrev", "-z", "--diff-filter=AMT", "--format=%x1e%H", range];
  const changes = [];
  for (const record of git(root, args).toString("utf8").split("\x1e").slice(1)) {
    const parts = record.split("\0");
    const commit = parts[0].trim();
    for (let i = 1; i + 1 < parts.length; i++) {
      const meta = parts[i].replace(/^\n/, "");
      if (!meta.startsWith(":")) continue;
      const [, newMode, oldId, newId, status] = meta.slice(1).split(" ");
      const path = parts[++i];
      if (newMode === "160000" || newMode === "120000") continue; // submodules and links
      changes.push({ commit, status, path, oldId: /^0+$/.test(oldId) ? null : oldId, newId });
    }
  }
  return changes;
}

/** The contents of git objects: Map of id to Buffer. */
function readBlobs(root, ids) {
  const blobs = new Map();
  const wanted = [...new Set(ids)];
  for (let i = 0; i < wanted.length; i += 100) {
    const input = `${wanted.slice(i, i + 100).join("\n")}\n`;
    const out = execFileSync("git", ["cat-file", "--batch"], { cwd: root, input, maxBuffer: 1024 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
    for (let at = 0; at < out.length; ) {
      const end = out.indexOf(10, at);
      if (end === -1) break;
      const [id, type, size] = out.toString("latin1", at, end).split(" ");
      if (type === "missing" || size === undefined) {
        at = end + 1;
        continue;
      }
      blobs.set(id, out.subarray(end + 1, end + 1 + Number(size)));
      at = end + 1 + Number(size) + 1;
    }
  }
  return blobs;
}

/**
 * The tree checks on what each commit of a range adds: every file it adds or changes. In a
 * changed text file, only what the file did not hold before counts.
 */
function checkAdditions(root, range, report) {
  const binaries = readList(root, "binaries.json", "files");
  const fakes = readList(root, "known-fakes.json", "fakes");
  const listed = new Set(binaries.map((b) => `${b.path}\0${b.sha256}`));
  const changes = changedFiles(root, range);
  const blobs = readBlobs(root, changes.map((c) => c.newId));
  const toCompare = [];
  for (const c of changes) {
    const where = `commit ${c.commit.slice(0, 10)}: ${c.path}`;
    if (c.status !== "M") {
      const named = pathProblem(c.path);
      if (named) report.error(`${where}: ${named} must not be committed`);
    }
    const buf = blobs.get(c.newId);
    if (!buf) continue;
    if (isBinary(buf)) {
      if (!listed.has(`${c.path}\0${sha256(buf)}`)) report.error(`${where}: binary file that ${LISTS_DIR}/binaries.json does not list with this SHA-256`);
      for (const kind of imageMetadata(buf) ?? []) report.error(`${where}: image metadata: ${kind}`);
      continue;
    }
    const problems = textProblems(c.path, buf.toString("utf8"), fakes);
    if (problems.length) toCompare.push({ c, where, problems });
  }
  const before = readBlobs(root, toCompare.filter((t) => t.c.oldId).map((t) => t.c.oldId));
  for (const { c, where, problems } of toCompare) {
    const old = c.oldId ? before.get(c.oldId) : undefined;
    const had = new Set(old && !isBinary(old) ? textProblems(c.path, old.toString("utf8"), fakes).map((p) => p.sig) : []);
    for (const p of problems) if (!had.has(p.sig)) report.error(`${where}: ${p.message}`);
  }
}

export function checkTree(root, { untracked = false } = {}) {
  const report = new Report();
  const binaries = readList(root, "binaries.json", "files");
  const fakes = readList(root, "known-fakes.json", "fakes");
  const listed = new Map(binaries.map((b) => [b.path, b]));
  const seenBinaries = new Set();
  const usedFakes = new Set();
  let files = 0;

  for (const path of listFiles(root, untracked)) {
    const full = join(root, path);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      continue; // deleted in the working tree
    }
    if (!stat.isFile()) continue; // links and folders
    files++;
    const named = pathProblem(path);
    if (named) report.error(`${named} must not be committed`, path);

    const buf = readFileSync(full);
    if (isBinary(buf)) {
      seenBinaries.add(path);
      const entry = listed.get(path);
      if (!entry) {
        report.error(`binary file that ${LISTS_DIR}/binaries.json does not list (add its path and SHA-256 after a review)`, path);
        continue;
      }
      if (entry.sha256 !== sha256(buf)) {
        report.error(`binary file differs from the SHA-256 in ${LISTS_DIR}/binaries.json (review it, then update the list)`, path);
      }
      const meta = imageMetadata(buf);
      for (const kind of meta ?? []) report.error(`image metadata: ${kind}`, path);
      continue;
    }

    for (const p of textProblems(path, buf.toString("utf8"), fakes, usedFakes)) report.error(p.message, path, p.line);
  }

  for (const b of binaries) {
    if (!seenBinaries.has(b.path)) report.warn(`listed in ${LISTS_DIR}/binaries.json but not a binary file in the tree`, b.path);
  }
  fakes.forEach((f, i) => {
    if (!usedFakes.has(i)) report.warn(`listed in ${LISTS_DIR}/known-fakes.json but not found (${f.kind})`, f.path);
  });
  return { report, files };
}

export function checkCommits(root, { range, texts = [] }) {
  const report = new Report();
  const authors = new Set(readList(root, "authors.json", "addresses").map((a) => String(a.email).trim().toLowerCase()));
  const allowed = (address) => isNoReply(address) || authors.has(String(address).trim().toLowerCase());
  const notAllowed = `is not a GitHub no-reply address and is not in ${LISTS_DIR}/authors.json`;
  const FS = "\x1f";
  const RS = "\x1e";
  const out = git(root, ["log", "--no-color", `--format=%H${FS}%ae${FS}%ce${FS}%B${RS}`, range]).toString("utf8");
  const commits = out.split(RS).map((r) => r.replace(/^\n/, "")).filter((r) => r.trim() !== "");
  for (const record of commits) {
    const [hash, author, committer, message = ""] = record.split(FS);
    const short = hash.slice(0, 10);
    for (const s of findSessionLinks(message)) report.error(`commit ${short}: its message holds a session link of a coding assistant (${s.kind}, line ${s.line})`);
    if (!allowed(author)) report.error(`commit ${short}: the author's e-mail address ${notAllowed}`);
    if (!allowed(committer)) report.error(`commit ${short}: the committer's e-mail address ${notAllowed}`);
    const seen = new Set();
    for (const address of coAuthorAddresses(message)) {
      seen.add(address.toLowerCase());
      if (!allowed(address)) report.error(`commit ${short}: a co-author's e-mail address ${notAllowed}`);
    }
    for (const address of emailAddresses(message)) {
      if (seen.has(address.toLowerCase())) continue;
      seen.add(address.toLowerCase());
      if (!allowed(address)) report.error(`commit ${short}: its message holds an e-mail address that ${notAllowed}`);
    }
  }
  checkAdditions(root, range, report);
  for (const { name, text } of texts) {
    for (const s of findSessionLinks(text)) report.error(`${name} holds a session link of a coding assistant (${s.kind}, line ${s.line})`);
    const addresses = new Set(emailAddresses(text).filter((a) => !allowed(a)).map((a) => a.toLowerCase()));
    if (addresses.size) report.error(`${name} holds ${addresses.size === 1 ? "an e-mail address that" : `${addresses.size} e-mail addresses that each`} ${notAllowed}`);
  }
  return { report, commits: commits.length };
}

export const LOCKFILES = ["server/package-lock.json", "app/package-lock.json"];

export function checkLicences(root) {
  const report = new Report();
  const exceptions = readList(root, "licence-exceptions.json", "exceptions");
  for (const [i, e] of exceptions.entries()) {
    const licenceSaid = typeof e.lockfileLicence === "string" || e.lockfileLicence === null;
    if (typeof e.package !== "string" || !licenceSaid || typeof e.reason !== "string" || e.reason.trim().length < 20) {
      report.error(
        `${LISTS_DIR}/licence-exceptions.json: entry ${i + 1} needs "package", "lockfileLicence" (what the lockfile says, or null) and a "reason"`
      );
    }
  }
  const used = new Set();
  let packages = 0;
  for (const lockfilePath of LOCKFILES) {
    const full = join(root, lockfilePath);
    if (!existsSync(full)) {
      report.error("lockfile not found", lockfilePath);
      continue;
    }
    const lockfile = JSON.parse(readFileSync(full, "utf8"));
    packages += Object.keys(lockfile.packages ?? {}).filter((p) => p !== "").length;
    const result = lockfileProblems(lockfile, lockfilePath, exceptions);
    for (const i of result.used) used.add(i);
    for (const p of result.problems) {
      const said = p.licence === null ? "the lockfile gives no licence" : `licence "${p.licence}" is not on the allow-list`;
      report.error(`${p.name}@${p.version}: ${said}, and ${LISTS_DIR}/licence-exceptions.json has no entry for it`, lockfilePath);
    }
  }
  exceptions.forEach((e, i) => {
    if (!used.has(i)) report.warn(`${LISTS_DIR}/licence-exceptions.json: "${e.package}" matches no package any more; remove it`);
  });
  return { report, packages };
}

/** Reads the command line: { mode, root, untracked, range, textEnv } or { error }. */
export function parseArgs(argv) {
  const out = { mode: argv[0], root: DEFAULT_ROOT, untracked: false, range: null, textEnv: [] };
  if (!["tree", "commits", "licences"].includes(out.mode)) return { error: "Name a mode: tree, commits or licences." };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--untracked" && out.mode === "tree") out.untracked = true;
    else if (a === "--root" || a === "--range" || a === "--text-env") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) return { error: `${a} needs a value.` };
      if (a === "--root") out.root = resolve(v);
      else if (a === "--range") out.range = v;
      else out.textEnv.push(v);
    } else return { error: `Not understood: ${a}` };
  }
  if (out.mode === "commits" && !out.range) return { error: "commits needs --range <base>..<head>." };
  if (out.mode !== "commits" && (out.range || out.textEnv.length)) return { error: "--range and --text-env go with commits only." };
  return out;
}

export function main(argv, env = process.env) {
  const args = parseArgs(argv);
  if (args.error) {
    process.stderr.write(`${args.error}\n\n${USAGE}\n`);
    return 2;
  }
  try {
    if (args.mode === "tree") {
      const { report, files } = checkTree(args.root, { untracked: args.untracked });
      report.print(`tree (${files} files)`);
      return report.errors.length ? 1 : 0;
    }
    if (args.mode === "commits") {
      const texts = args.textEnv.map((name) => ({ name, text: env[name] ?? "" }));
      const { report, commits } = checkCommits(args.root, { range: args.range, texts });
      report.print(`commits ${args.range} (${commits} commit${commits === 1 ? "" : "s"})`);
      return report.errors.length ? 1 : 0;
    }
    const { report, packages } = checkLicences(args.root);
    report.print(`licences (${packages} packages)`);
    return report.errors.length ? 1 : 0;
  } catch (e) {
    const detail = e && e.stderr && e.stderr.length ? String(e.stderr).trim() : e instanceof Error ? e.message : String(e);
    process.stderr.write(`The check could not run: ${detail}\n`);
    return 2;
  }
}

const isMain = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exitCode = main(process.argv.slice(2));
