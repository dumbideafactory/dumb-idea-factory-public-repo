/**
 * Tests of the repository checks (check.mjs). Run: node --test "tools/**\/*.test.mjs"
 *
 * Every key, link and address below is put together while the test runs, so that this file
 * itself holds nothing the checks would find.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import {
  ALLOWED_LICENCES,
  KEY_FORMATS,
  RANDOM_SECRET,
  SESSION_LINKS,
  TEMPLATE_VALUE,
  coAuthorAddresses,
  dataUriMetadata,
  emailAddresses,
  findKeys,
  findRawData,
  findSessionLinks,
  imageMetadata,
  isBinary,
  isNoReply,
  isPlaceholder,
  licenceAllowed,
  lockfileProblems,
  looksRandom,
  parseArgs,
  pathProblem,
  svgMetadata,
} from "./check.mjs";

const CHECK = join(dirname(fileURLToPath(import.meta.url)), "check.mjs");
const j = (...parts) => parts.join("");

/** Letters and digits that look random, made fresh for each run. */
function noise(length, alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789") {
  const bytes = randomBytes(length);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
}
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const HEX = "0123456789abcdef";
/** A key of a provider with no format of its own: random, with at least one digit and one letter. */
const keyLike = (length, alphabet) => j(noise(length - 2, alphabet), String(randomBytes(1)[0] % 10), "K");

/** One sample of each well-known key format, put together at run time. */
function sampleKeys() {
  return {
    "AWS access key id": j("AK", "IA", noise(16, UPPER)),
    "GitHub token": j("gh", "p_", noise(36)),
    "GitHub fine-grained token": j("github", "_pat_", noise(82)),
    "GitLab token": j("gl", "pat-", noise(20)),
    "Slack token": j("xo", "xb-", noise(12, "0123456789"), "-", noise(24)),
    "Slack webhook": j("https://hooks.", "slack.com/services/T", noise(8, UPPER), "/B", noise(8, UPPER), "/", noise(24)),
    "Stripe secret key": j("sk", "_live_", noise(24)),
    "Google API key": j("AI", "za", noise(35)),
    "Google OAuth client secret": j("GOC", "SPX-", noise(28)),
    "OpenAI key": j("sk", "-proj-", noise(24), "T3Blbk", "FJ", noise(24)),
    "Anthropic key": j("sk", "-ant-api03-", noise(90)),
    "npm token": j("np", "m_", noise(36)),
    "PyPI token": j("pypi-", "AgEIcHlwaS5vcmc", noise(60)),
    "SendGrid key": j("S", "G.", noise(22), ".", noise(43)),
    "Twilio API key": j("S", "K", noise(32, HEX)),
    "Mailgun key": j("ke", "y-", noise(32, HEX)),
    "Mapbox secret token": j("sk", ".ey", "J", noise(30), ".", noise(22)),
    "Shopify token": j("shp", "at_", noise(32, HEX)),
    "JSON Web Token": j("ey", "J", noise(20), ".", "ey", "J", noise(20), ".", noise(30)),
    "RapidAPI key": j(noise(10, HEX), "ms", "h", noise(15, HEX), "p", noise(6, HEX), "js", "n", noise(12, HEX)),
  };
}

// ───────────────────────────── paths ─────────────────────────────

describe("file names", () => {
  test("key files, settings files, raw logs and tracks are refused", () => {
    const refused = [
      "server/cert.pem",
      "app/credentials/AuthKey_ABC.p8",
      "a/b.p12",
      "c.pfx",
      "private.key",
      "app/Store.mobileprovision",
      "release.jks",
      "upload.keystore",
      "home/id_rsa",
      "home/id_ed25519",
      ".env",
      "server/.env",
      "app/.env.local",
      "server/.env.production",
      "deploy/production.env",
      "track-export-1/fixes.ndjson",
      "drive.gpx",
      "drive.kml",
      "drive.kmz",
      "session.har",
      "npm-debug.log",
      "SERVER.LOG",
      "drive.jsonl",
      "drive.geojson",
      "drive.tcx",
      "drive.fit",
      "drive.nmea",
      "exports/fixes.csv",
      "server/data/fixes.csv",
      "server/data/plane-alert-mil.csv.bak/fixes.csv",
      "fixes-timeline.txt",
    ];
    for (const p of refused) assert.ok(pathProblem(p), p);
  });

  test("ordinary files pass, the settings templates included", () => {
    const fine = [
      "server/.env.example",
      "app/.env.example",
      "README.md",
      "server/data/plane-alert-mil.csv",
      "server/scripts/track-log.mjs",
      "app/src/changelog.ts",
      "keyboard.ts",
      "tools/app-icons/mark.svg",
      "id_rsa.pub",
      "server/data/plane-alert-gov.csv",
      "docs/timeline.txt",
      "notes.txt",
    ];
    for (const p of fine) assert.equal(pathProblem(p), null, p);
  });
});

describe("tracker data inside text files", () => {
  test("track-log.mjs's CSV, stored batches and the app's log lines are found, whatever the file", () => {
    const csv = "phone,t_ms,time_utc,local_time,lat,lon,speed_mps\nA1,1,2030-01-01T00:00:00Z,x,40.1,-74.1,30\n";
    const batch = JSON.stringify({ rx: 2, dev: "device-made-up", sentAt: 1, share: true, run: null, driver: null, ev: [], pts: [[1, 40.1, -74.1]] });
    const appLog = JSON.stringify({ t: 1, at: "2030-01-01T00:00:00-05:00", ev: "fix", lat: 40.1, lon: -74.1 });
    assert.deepEqual(findRawData(`notes\n${csv}`), [{ kind: "track CSV (the columns of track-log.mjs)", line: 2 }]);
    assert.deepEqual(findRawData(`${batch}\n${batch}\n`), [{ kind: "the tracker's stored batches (its fixes.ndjson)", line: 1 }]);
    assert.deepEqual(findRawData(`a\nb\n${appLog}\n`), [{ kind: "lines of the app's own log", line: 3 }]);
  });

  test("code that writes or reads such lines is not data", () => {
    const texts = [
      `appendFileSync(log, '${JSON.stringify({ rx: 5, dev: "short", sentAt: 1, share: true, pts: [], ev: [] })}');\n`,
      '{"rx":1795700012000,"dev":"device-A","sentAt":17957000\n',
      '{"t": 1, "note": "not a log line"}\n',
      "const header = CSV_COLUMNS.join(\",\");\n",
    ];
    for (const t of texts) assert.deepEqual(findRawData(t), [], t);
  });
});

// ───────────────────────────── keys ─────────────────────────────

describe("key-shaped strings", () => {
  test("every well-known format is found, with its kind and line, and never its value", () => {
    const samples = sampleKeys();
    assert.deepEqual(Object.keys(samples).sort(), KEY_FORMATS.map(([kind]) => kind).sort(), "a sample for every format");
    for (const [kind, value] of Object.entries(samples)) {
      const text = `first line\nconst x = "${value}";\nlast line\n`;
      const found = findKeys(text);
      assert.equal(found.length, 1, `${kind}: ${JSON.stringify(found)}`);
      assert.equal(found[0].kind, kind);
      assert.equal(found[0].line, 2);
      assert.ok(!JSON.stringify(found).includes(value), `${kind}: the value must not come back`);
      assert.match(found[0].sha256, /^[0-9a-f]{64}$/);
    }
  });

  test("a real private key is found as written, and as a .env or JSON line", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    const oneLine = pem.trim().replace(/\n/g, "\\n");
    for (const text of [pem, `KEY="${oneLine}"\n`, JSON.stringify({ key: pem }), `const k =\n  "${oneLine}";\n`]) {
      const found = findKeys(text);
      assert.equal(found.length, 1, text);
      assert.equal(found[0].kind, "private key block");
    }
    const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ type: "pkcs1", format: "pem" });
    assert.equal(findKeys(`x\n${rsa}`)[0].line, 2);
  });

  test("a private key is found when its lines are commented out or quoted", () => {
    const pem = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" });
    for (const mark of ["# ", "// ", "> ", " * ", "; ", "-- ", "#", "> > "]) {
      const text = pem
        .trim()
        .split("\n")
        .map((line) => `${mark}${line}`)
        .join("\n");
      const found = findKeys(`first line\n${text}\n`);
      assert.equal(found.length, 1, JSON.stringify(mark));
      assert.equal(found[0].kind, "private key block");
      assert.equal(found[0].line, 2);
    }
  });

  test("a PGP block with its headers is found", () => {
    const block = j("-----BEGIN PGP ", "PRIVATE KEY BLOCK-----\nVersion: 1\nComment: made up\n\n", noise(64), "\n", noise(64), "\n=abcd\n-----END PGP PRIVATE KEY BLOCK-----\n");
    assert.equal(findKeys(block)[0]?.kind, "private key block");
  });

  test("placeholders and code that only names the opening line are not keys", () => {
    const begin = j("-----BEGIN ", "PRIVATE KEY-----");
    const end = j("-----END ", "PRIVATE KEY-----");
    const texts = [
      `APPLE_MAPS_PRIVATE_KEY="${begin}\\nMIG...\\n${end}"\n`,
      `if (pem.includes("${begin}") &&\n    pem.includes("${end}")) ok();\n`,
      `${begin}\n<your key here>\n${end}\n`,
      "no keys here: sk_live_ and AKIA alone, a sha512 integrity and a 40-character hex 0123456789abcdef0123456789abcdef01234567",
    ];
    for (const t of texts) assert.deepEqual(findKeys(t), [], t);
  });

  test("a random value given to a key, token or secret is found, whoever made the key", () => {
    const k32 = keyLike(32);
    const cases = [
      // name = value, in a comment of code or a settings line
      `// TOMTOM_KEY=${k32}`,
      `const VISUAL_CROSSING_KEY = "${keyLike(25, UPPER)}";`,
      `EXPO_TOKEN=${keyLike(40)}`,
      `  "apiKey": "${keyLike(43, `${UPPER}abcdefghijklmnopqrstuvwxyz-_`)}",`,
      // headers and links, as a curl command or a pasted address holds them
      `curl -H 'x-apikey: ${k32}' https://example.org`,
      `curl -H "Authorization: Bearer ${keyLike(40)}" https://example.org`,
      `https://example.org/traffic?point=1,2&key=${k32}&unit=x`,
      `client_secret: ${keyLike(32, HEX)}`,
      `admin password = ${keyLike(28)}`,
    ];
    for (const c of cases) {
      const found = findKeys(`first line\n${c}\nlast line\n`);
      assert.deepEqual(
        found.map((f) => [f.kind, f.line]),
        [[RANDOM_SECRET, 2]],
        c
      );
      assert.ok(!JSON.stringify(found).includes(k32));
    }
  });

  test("made-up values, words and code are not random values", () => {
    const texts = [
      'const ADMIN_KEY = "unit-test-admin-key-0123456789abcdef";',
      'const KEY = "0123456789abcdef0123456789abcdef"; // 32 chars, like a real key',
      'const key = "x".repeat(40);',
      "const TOKEN = 'zyxwvutsrqponmlkjihgfedcba9876543210';",
      'storageKey: "trip-tracker-background-task",',
      "apiKey: process.env.HERE_API_KEY,",
      `key: ${j("make", "CacheKeyFromParams")}(route, departure),`,
      "token=abc123",
      'TRACK_ADMIN_KEY: "track-test-admin-key-for-the-tests",',
    ];
    for (const t of texts) assert.deepEqual(findKeys(t), [], t);
    assert.equal(looksRandom(keyLike(32, HEX)), true);
    assert.equal(looksRandom("ABCDEFGHIJKLMNOPQRSTUVWXYZ"), false, "no digit");
  });

  test("in a .env.example, any value of a secret but a placeholder is found", () => {
    const begin = j("-----BEGIN ", "PRIVATE KEY-----");
    const end = j("-----END ", "PRIVATE KEY-----");
    const values = [
      `AEROAPI_KEY=${keyLike(32)}`,
      "TRACK_ADMIN_KEY=changeme",
      `# HERE_ACCESS_KEY_SECRET=${noise(20)}`,
      `export SOME_TOKEN="${noise(12)}"`,
      `DB_PASSWORD='${noise(10)}' # a comment`,
    ];
    for (const v of values) {
      const found = findKeys(`# Settings\n${v}\n`, "server/.env.example");
      assert.deepEqual(
        found.map((f) => [f.kind, f.line]),
        [[TEMPLATE_VALUE, 2]],
        v
      );
      assert.deepEqual(findKeys(`# Settings\n${v}\n`, "docs/setup.md").filter((f) => f.kind === TEMPLATE_VALUE), [], "only in a .env.example");
    }
    const placeholders = [
      "RAPIDAPI_KEY=your_rapidapi_key_here",
      "TOMTOM_KEY=",
      "HERE_API_KEY=   # from the HERE platform",
      "# HERE_ACCESS_KEY_SECRET=",
      `APPLE_MAPS_PRIVATE_KEY="${begin}\\nMIG...\\n${end}"`,
      `APPLE_MAPS_PRIVATE_KEY="${begin}\nMIG...\n${end}"`,
      "APPLE_MAPS_KEY_ID=your_10_char_key_id",
      "WAZE_ENABLED=false",
      "TRACK_DEPART=2030-05-01T01:30:00-04:00",
    ];
    for (const p of placeholders) assert.deepEqual(findKeys(`${p}\n`, "server/.env.example"), [], p);
    assert.equal(isPlaceholder("your_aeroapi_key_here"), true);
    assert.equal(isPlaceholder("<a long random value: openssl rand -hex 32>"), true);
    assert.equal(isPlaceholder("x"), false);
  });

  test("a key of a known format is reported once, by its format", () => {
    const rapid = sampleKeys()["RapidAPI key"];
    assert.deepEqual(
      findKeys(`RAPIDAPI_KEY=${rapid}\n`, "server/.env.example").map((f) => f.kind),
      ["RapidAPI key"]
    );
  });
});

// ───────────────────────────── session links ─────────────────────────────

describe("session links", () => {
  const links = {
    claude: j("https://claude", ".ai/code/session_", noise(24)),
    claudeShare: j("https://claude", ".ai/share/", "1f2e3d4c-0000-4000-8000-", noise(12, HEX)),
    claudeArtifact: j("https://claude", ".ai/code/artifact/", noise(12, HEX)),
    claudePublic: j("https://claude", ".ai/public/artifacts/", noise(12, HEX)),
    claudeProject: j("https://claude", ".ai/project/", noise(12, HEX)),
    trailer: j("Claude", "-Session: ", "https://example.org/x"),
    chatgpt: j("https://chatgpt", ".com/share/", noise(20)),
    codex: j("https://chatgpt", ".com/codex/tasks/task_e_", noise(20)),
    gemini: j("https://gemini", ".google.com/share/", noise(12)),
    copilot: j("https://github", ".com/copilot/c/", noise(12)),
    cursor: j("https://cursor", ".com/agents?id=", noise(12)),
    devin: j("https://app.devin", ".ai/sessions/", noise(12)),
    amp: j("https://ampcode", ".com/threads/T-", noise(12)),
    jules: j("https://jules", ".google.com/task/", noise(12)),
    v0: j("https://v0", ".dev/chat/", noise(12)),
    bolt: j("https://bolt", ".new/~/", noise(12)),
    lovable: j("https://lovable", ".dev/projects/", noise(12)),
  };

  test("each kind of link is found, on its line", () => {
    for (const [name, link] of Object.entries(links)) {
      // A session line is a trailer: it counts at the start of a line (or of a quote or list item).
      const text = name === "trailer" ? `one\n> ${link}\n` : `one\ntwo ${link} three\n`;
      const found = findSessionLinks(text);
      assert.equal(found.length, 1, name);
      assert.equal(found[0].line, 2, name);
    }
    assert.deepEqual(findSessionLinks(`one\ntwo ${links.trailer}\n`), [], "a session line in the middle of a sentence is prose");
    assert.equal(SESSION_LINKS.length, 12);
  });

  test("a link and a session line on one line are one finding", () => {
    const found = findSessionLinks(j("Claude", "-Session: ", links.claude));
    assert.equal(found.length, 1);
    assert.match(found[0].kind, /,/);
  });

  test("plain mentions of the services are not links to a session", () => {
    const text = [
      "Made with help from Claude, ChatGPT, Gemini, Copilot or Cursor.",
      j("Home pages: https://claude", ".ai/ https://chatgpt", ".com/ https://cursor", ".com/pricing"),
      "Never put a session link in a commit message.",
    ].join("\n");
    assert.deepEqual(findSessionLinks(text), []);
  });
});

// ───────────────────────────── binaries and images ─────────────────────────────

function crc32(buf) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, crc]);
}

/** A one-pixel PNG, with extra chunks before its picture. */
function png(extra = []) {
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]);
  const idat = deflateSync(Buffer.from([0, 0]));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...extra.map(([type, data]) => chunk(type, Buffer.from(data, "latin1"))),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function jpegSegment(marker, data) {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([head, Buffer.from(data, "latin1")]);
}

function jpeg(segments = []) {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xe0, "JFIF\0\x01\x01\0\0\x01\0\x01\0\0"),
    ...segments.map(([marker, data]) => jpegSegment(marker, data)),
    Buffer.from([0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0xd9]),
  ]);
}

describe("binary files and image metadata", () => {
  test("binary means a NUL byte, or text that is not UTF-8", () => {
    assert.equal(isBinary(Buffer.from("plain text, and some UTF-8: é ✓ 🚗\n")), false);
    assert.equal(isBinary(Buffer.from([0x61, 0x00, 0x62])), true);
    assert.equal(isBinary(Buffer.from([0x61, 0xe9, 0x62])), true);
    assert.equal(isBinary(png()), true);
  });

  test("a clean PNG has none; text, XMP and EXIF chunks are each named", () => {
    assert.deepEqual(imageMetadata(png()), []);
    assert.deepEqual(imageMetadata(png([["tEXt", "Author\0Someone"]])), ["PNG text chunk (tEXt)"]);
    assert.deepEqual(imageMetadata(png([["zTXt", "Comment\0\0x"]])), ["PNG text chunk (zTXt)"]);
    assert.deepEqual(imageMetadata(png([["iTXt", "XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta/>"]])), ["XMP (PNG iTXt chunk)", "XMP"]);
    assert.deepEqual(imageMetadata(png([["eXIf", "MM\0*\0\0\0\x08"]])), ["EXIF (PNG eXIf chunk)"]);
    // A chunk the picture needs is not metadata.
    assert.deepEqual(imageMetadata(png([["sRGB", "\0"], ["gAMA", "\0\0\xb1\x8f"]])), []);
    assert.deepEqual(imageMetadata(png([["pHYs", "\0\0\x0b\x13\0\0\x0b\x13\x01"], ["bKGD", "\0\0"], ["tRNS", "\0\0"]])), []);
  });

  test("PNG: any other chunk, and anything after the end, is named", () => {
    assert.deepEqual(imageMetadata(png([["tIME", "\x07\xea\x0b\x1e\x0c\0\0"]])), ["PNG chunk that is not part of the picture (tIME)"]);
    assert.deepEqual(imageMetadata(png([["prVt", "40.7128,-74.0060"]])), ["PNG chunk that is not part of the picture (prVt)"]);
    assert.deepEqual(imageMetadata(png([["iCCP", "a profile\0\0x"]])), ["PNG chunk that is not part of the picture (iCCP)"]);
    assert.deepEqual(imageMetadata(Buffer.concat([png(), Buffer.from("taken at 40.7128,-74.0060", "latin1")])), ["data after the end of the PNG"]);
  });

  test("JPEG: EXIF, XMP, IPTC and comments are named, a plain one has none", () => {
    assert.deepEqual(imageMetadata(jpeg()), []);
    assert.ok(imageMetadata(jpeg([[0xe1, "Exif\0\0MM\0*"]])).includes("EXIF (JPEG APP1)"));
    assert.ok(imageMetadata(jpeg([[0xe1, "http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>"]])).includes("XMP (JPEG APP1)"));
    assert.ok(imageMetadata(jpeg([[0xed, "Photoshop 3.0\x008BIM\x04\x04"]])).includes("IPTC (JPEG APP13)"));
    assert.ok(imageMetadata(jpeg([[0xfe, "made with a camera"]])).includes("JPEG comment"));
  });

  test("other formats: WebP chunks, XMP anywhere, TIFF unread, and not an image at all", () => {
    const riff = (type, data) => {
      const head = Buffer.alloc(8);
      head.write(type, 0, "latin1");
      head.writeUInt32LE(data.length, 4);
      return Buffer.concat([head, Buffer.from(data, "latin1"), Buffer.alloc(data.length % 2)]);
    };
    const webp = (chunks) => {
      const body = Buffer.concat([Buffer.from("WEBP", "latin1"), ...chunks]);
      const head = Buffer.from("RIFF\0\0\0\0", "latin1");
      head.writeUInt32LE(body.length, 4);
      return Buffer.concat([head, body]);
    };
    assert.deepEqual(imageMetadata(webp([riff("VP8L", "abc")])), []);
    assert.ok(imageMetadata(webp([riff("EXIF", "MM\0*"), riff("VP8L", "abc")])).includes("EXIF (WebP chunk)"));
    assert.ok(imageMetadata(Buffer.from("GIF89a....XMP DataXMP<x:xmpmeta>", "latin1")).includes("XMP"));
    assert.equal(imageMetadata(Buffer.from("II*\0rest", "latin1")).length, 1);
    assert.equal(imageMetadata(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 0])), null);
  });

  test("SVG: what a drawing program leaves behind is named", () => {
    assert.deepEqual(svgMetadata('<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>'), []);
    assert.equal(svgMetadata('<svg sodipodi:docname="drawing.svg"><metadata><rdf:RDF></rdf:RDF></metadata></svg>').length, 3);
    assert.deepEqual(svgMetadata('<svg><image sodipodi:absref="/home/someone/photo.jpg" href="x.png"/></svg>'), ["a file path in SVG (sodipodi:absref)"]);
    assert.deepEqual(svgMetadata('<svg><image xlink:href="file:///home/someone/photo.jpg"/></svg>'), ['a link to a local file in SVG (href="file:...")']);
    assert.deepEqual(svgMetadata('<svg><a href="https://example.org/file:x"><image href="data:image/png;base64,AAAA"/></a></svg>'), []);
  });

  test("images inside data: URIs are read like files, an SVG inside one too", () => {
    const b64 = (buf) => Buffer.from(buf).toString("base64");
    const exif = jpeg([[0xe1, "Exif\0\0MM\0*"]]);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">\n<image href="data:image/jpeg;base64,${b64(exif)}"/>\n</svg>`;
    assert.deepEqual(
      dataUriMetadata(svg).map((d) => [d.kind, d.line]),
      [
        ["EXIF (JPEG APP1)", 2],
        ["EXIF", 2],
      ]
    );
    const html = `<p>map</p>\n<img src="data:image/png;base64,${b64(png([["tEXt", "Author\0Someone"]]))}" alt="">\n`;
    assert.deepEqual(dataUriMetadata(html).map((d) => [d.kind, d.line]), [["PNG text chunk (tEXt)", 2]]);
    const inner = b64('<svg sodipodi:docname="me.svg"></svg>');
    assert.deepEqual(dataUriMetadata(`a { background: url(data:image/svg+xml;base64,${inner}); }`).map((d) => d.kind), ["drawing program's file name in SVG"]);
    assert.deepEqual(dataUriMetadata(`<img src="data:image/png;base64,${b64(png())}">`), []);
    assert.deepEqual(dataUriMetadata('const blank = "data:image/png;base64,"; // filled in later'), []);
  });
});

// ───────────────────────────── licences ─────────────────────────────

describe("licences", () => {
  test("SPDX expressions: OR needs one, AND needs both, WITH needs the licence", () => {
    assert.equal(licenceAllowed("MIT"), true);
    assert.equal(licenceAllowed("(MIT OR CC0-1.0)"), true);
    assert.equal(licenceAllowed("(BSD-3-Clause OR GPL-2.0)"), true);
    assert.equal(licenceAllowed("(BSD-2-Clause OR MIT OR Apache-2.0)"), true);
    assert.equal(licenceAllowed("MIT AND ISC"), true);
    assert.equal(licenceAllowed("MIT AND GPL-3.0-only"), false);
    assert.equal(licenceAllowed("(MIT AND GPL-3.0-only) OR ISC"), true);
    assert.equal(licenceAllowed("Apache-2.0 WITH LLVM-exception"), true);
    assert.equal(licenceAllowed("GPL-2.0-only WITH Classpath-exception-2.0"), false);
    assert.equal(licenceAllowed("mit or gpl-3.0"), false, "identifiers are matched as written");
    assert.equal(licenceAllowed("MIT or GPL-3.0"), true, "operators in any case");
    assert.equal(licenceAllowed("GPL-3.0"), false);
    assert.equal(licenceAllowed("MPL-2.0"), false);
    assert.equal(licenceAllowed("UNLICENSED"), false);
    for (const bad of ["", "SEE LICENSE IN LICENSE.md", "(MIT", "MIT OR", "AND MIT", null]) assert.equal(licenceAllowed(bad), null, String(bad));
    for (const id of ALLOWED_LICENCES) assert.equal(licenceAllowed(id), true, id);
  });

  test("a lockfile: allowed licences pass, exceptions match by name, pattern and the licence the lockfile gives", () => {
    const lock = {
      packages: {
        "": { name: "app" },
        "node_modules/a": { version: "1.0.0", license: "MIT" },
        "node_modules/b": { version: "1.0.0", license: "MPL-2.0" },
        "node_modules/b-linux-x64": { version: "1.0.0", license: "MPL-2.0" },
        "node_modules/c": { version: "1.0.0" },
        "node_modules/d": { version: "2.0.0", license: "GPL-3.0" },
        "node_modules/x/node_modules/e": { version: "3.0.0", license: "SSPL-1.0" },
        "node_modules/f": { link: true, resolved: "../f" },
      },
    };
    const exceptions = [
      { lockfile: "app/package-lock.json", package: "b", lockfileLicence: "MPL-2.0", reason: "reviewed" },
      { lockfile: "app/package-lock.json", package: "b-*", lockfileLicence: "MPL-2.0", reason: "reviewed" },
      { lockfile: "app/package-lock.json", package: "c", lockfileLicence: null, reason: "reviewed" },
      { lockfile: "app/package-lock.json", package: "d", lockfileLicence: "MIT", reason: "reviewed when it was MIT" },
      { lockfile: "server/package-lock.json", package: "e", lockfileLicence: "SSPL-1.0", reason: "for the other lockfile" },
    ];
    const { problems, used } = lockfileProblems(lock, "app/package-lock.json", exceptions);
    assert.deepEqual(
      problems.map((p) => `${p.name}@${p.version} ${p.licence}`),
      ["d@2.0.0 GPL-3.0", "e@3.0.0 SSPL-1.0"]
    );
    assert.deepEqual([...used].sort(), [0, 1, 2]);
  });
});

// ───────────────────────────── addresses ─────────────────────────────

describe("e-mail addresses", () => {
  test("GitHub no-reply addresses and GitHub's own pass; anything else does not", () => {
    for (const a of [
      "12345+octo-cat@users.noreply.github.com",
      "octocat@users.noreply.github.com",
      "49699333+dependabot[bot]@users.noreply.github.com",
      "41898282+github-actions[bot]@users.noreply.github.com",
      "noreply@github.com",
      "support@github.com",
      " Octocat@Users.NoReply.GitHub.com ",
    ]) {
      assert.equal(isNoReply(a), true, a);
    }
    for (const a of ["someone@example.com", "x@users.noreply.github.com.example.com", "noreply@github.com.example.org", "-x@users.noreply.github.com", ""]) {
      assert.equal(isNoReply(a), false, a);
    }
  });

  test("co-authors are read from their trailer lines", () => {
    const message = "Subject\n\nBody\n\nCo-authored-by: A <a@example.com>\nco-authored-by: B B <b@example.org>\nNot-a-trailer: C <c@example.net>\n";
    assert.deepEqual(coAuthorAddresses(message), ["a@example.com", "b@example.org"]);
    assert.deepEqual(coAuthorAddresses("Subject\n\nCo-authored-by: b.person@example.net\n"), ["b.person@example.net"], "without angle brackets");
  });

  test("every address in a text is found; a package and its version is not an address", () => {
    const text = [
      "Bump react@19.1.0, @types/node@22.1.0 and maplibre-gl@5.24.1.",
      "Signed-off-by: Real Name <real.name@example.com>",
      "Write to someone@example.org or mailto:other@sub.example.net.",
      "Signed-off-by: dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>",
      "Version 5.5 of the tool <not an address>",
    ].join("\n");
    assert.deepEqual(emailAddresses(text), [
      "real.name@example.com",
      "someone@example.org",
      "other@sub.example.net",
      "49699333+dependabot[bot]@users.noreply.github.com",
    ]);
  });
});

// ───────────────────────────── the command line ─────────────────────────────

describe("the command line", () => {
  test("modes and options", () => {
    assert.ok(parseArgs([]).error);
    assert.ok(parseArgs(["everything"]).error);
    assert.ok(parseArgs(["commits"]).error, "commits needs a range");
    assert.ok(parseArgs(["tree", "--range", "a..b"]).error);
    assert.ok(parseArgs(["licences", "--untracked"]).error);
    assert.ok(parseArgs(["tree", "--root"]).error);
    assert.equal(parseArgs(["tree", "--untracked"]).untracked, true);
    const c = parseArgs(["commits", "--range", "a..b", "--text-env", "PR_TITLE", "--text-env", "PR_BODY"]);
    assert.equal(c.range, "a..b");
    assert.deepEqual(c.textEnv, ["PR_TITLE", "PR_BODY"]);
  });
});

/** A throw-away git repository, with a function to write files and make commits in it. */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "repo-check-"));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(dir, ".no-global-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_COMMITTER_NAME: "Test",
    GIT_AUTHOR_EMAIL: "1+test@users.noreply.github.com",
    GIT_COMMITTER_EMAIL: "1+test@users.noreply.github.com",
  };
  const git = (args, extra = {}) => execFileSync("git", args, { cwd: dir, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] }).toString();
  git(["init", "-q"]);
  git(["config", "commit.gpgsign", "false"]);
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  const commit = (message, extra = {}) => {
    git(["add", "-A"]);
    git(["commit", "-q", "--allow-empty", "-m", message], extra);
    return git(["rev-parse", "HEAD"]).trim();
  };
  const run = (args, extraEnv = {}) => {
    const r = spawnSync(process.execPath, [CHECK, ...args, "--root", dir], { encoding: "utf8", env: { ...env, GITHUB_ACTIONS: "", ...extraEnv } });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  return { dir, write, commit, git, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("tree", () => {
  test("a clean tree passes", () => {
    const r = repo();
    try {
      r.write("README.md", "Hello.\n");
      r.write("server/.env.example", "API_ACCESS_KEY=\n");
      r.commit("start");
      const res = r.run(["tree"]);
      assert.equal(res.code, 0, res.out);
      assert.match(res.out, /tree \(2 files\): passed/);
    } finally {
      r.done();
    }
  });

  test("every kind of problem is reported with its place, and no value is printed", () => {
    const r = repo();
    try {
      const key = sampleKeys()["GitHub token"];
      const link = j("https://claude", ".ai/code/session_", noise(20));
      r.write("server/.env", "X=1\n");
      r.write("logs/server.log", "a line\n");
      r.write("app/assets/new.png", png());
      r.write("src/config.ts", `// fine\nexport const token = "${key}";\n`);
      r.write("docs/notes.md", `See ${link} for how it was made.\n`);
      r.commit("start");
      const res = r.run(["tree"]);
      assert.equal(res.code, 1);
      assert.match(res.out, /server\/\.env: settings file/);
      assert.match(res.out, /logs\/server\.log: raw log or track/);
      assert.match(res.out, /app\/assets\/new\.png: binary file that tools\/repo-check\/binaries\.json does not list/);
      assert.match(res.out, /src\/config\.ts:2: key-shaped string: GitHub token \(value not shown\)/);
      assert.match(res.out, /docs\/notes\.md:1: session link of a coding assistant: Claude session link/);
      assert.ok(!res.out.includes(key), "the key must not be printed");
      assert.ok(!res.out.includes(link), "the link must not be printed");
      assert.match(res.out, /failed: 5 problems/);
    } finally {
      r.done();
    }
  });

  test("a listed binary passes only with its hash, and only without metadata", async () => {
    const { createHash } = await import("node:crypto");
    const r = repo();
    try {
      const clean = png();
      const tagged = png([["tEXt", "Software\0A drawing program"]]);
      const hash = (b) => createHash("sha256").update(b).digest("hex");
      r.write("a.png", clean);
      r.write("b.png", tagged);
      r.write(
        "tools/repo-check/binaries.json",
        JSON.stringify({ files: [{ path: "a.png", sha256: hash(clean) }, { path: "b.png", sha256: hash(tagged) }, { path: "gone.png", sha256: hash(clean) }] })
      );
      r.commit("start");
      let res = r.run(["tree"]);
      assert.equal(res.code, 1);
      assert.match(res.out, /b\.png: image metadata: PNG text chunk \(tEXt\)/);
      assert.match(res.out, /warning: gone\.png: listed in tools\/repo-check\/binaries\.json but not a binary file in the tree/);
      assert.match(res.out, /failed: 1 problem$/m);
      r.write("a.png", png([["sRGB", "\0"]]));
      res = r.run(["tree"]);
      assert.match(res.out, /a\.png: binary file differs from the SHA-256/);
    } finally {
      r.done();
    }
  });

  test("a made-up key passes only when its file, kind and hash are listed", async () => {
    const { createHash } = await import("node:crypto");
    const r = repo();
    try {
      const listedKey = sampleKeys()["JSON Web Token"];
      const otherKey = sampleKeys()["JSON Web Token"];
      r.write("test/a.test.ts", `const JWT = "${listedKey}";\n`);
      r.write("test/b.test.ts", `const JWT = "${listedKey}";\n`);
      r.write(
        "tools/repo-check/known-fakes.json",
        JSON.stringify({ fakes: [{ path: "test/a.test.ts", kind: "JSON Web Token", sha256: createHash("sha256").update(listedKey).digest("hex"), reason: "made up" }] })
      );
      r.commit("start");
      let res = r.run(["tree"]);
      assert.equal(res.code, 1);
      assert.match(res.out, /test\/b\.test\.ts:1: key-shaped string: JSON Web Token/);
      assert.ok(!/test\/a\.test\.ts/.test(res.out), res.out);
      r.write("test/a.test.ts", `const JWT = "${otherKey}";\n`);
      res = r.run(["tree"]);
      assert.match(res.out, /test\/a\.test\.ts:1: key-shaped string/);
      assert.match(res.out, /warning: test\/a\.test\.ts: listed in tools\/repo-check\/known-fakes\.json but not found/);
    } finally {
      r.done();
    }
  });

  test("--untracked also reads the new files git does not ignore", () => {
    const r = repo();
    try {
      r.write(".gitignore", "ignored/\n");
      r.commit("start");
      r.write("new/signing.p12", "x");
      r.write("ignored/secret.pem", "x");
      assert.equal(r.run(["tree"]).code, 0);
      const res = r.run(["tree", "--untracked"]);
      assert.equal(res.code, 1);
      assert.match(res.out, /new\/signing\.p12: key file/);
      assert.ok(!res.out.includes("ignored/secret.pem"));
    } finally {
      r.done();
    }
  });

  test("in GitHub Actions each problem is also an annotation", () => {
    const r = repo();
    try {
      r.write("drive.gpx", "<gpx/>\n");
      r.commit("start");
      const res = r.run(["tree"], { GITHUB_ACTIONS: "true" });
      assert.match(res.out, /^::error file=drive\.gpx::raw log or track \(\.gpx\) must not be committed$/m);
    } finally {
      r.done();
    }
  });

  test("settings values, tracks in other formats and images in data: URIs are reported", () => {
    const r = repo();
    try {
      const value = keyLike(32);
      const tagged = Buffer.from(png([["tEXt", "Author\0Someone"]])).toString("base64");
      r.write("server/.env.example", `# The app's key\nAPI_ACCESS_KEY=${value}\nTOMTOM_KEY=\n`);
      r.write("docs/drive.txt", "Notes\nphone,t_ms,time_utc,local_time,lat,lon,speed_mps\n");
      r.write("exports/drive-timeline.txt", "Start\n");
      r.write("page.html", `<p>x</p>\n<img src="data:image/png;base64,${tagged}">\n`);
      r.commit("start");
      const res = r.run(["tree"]);
      assert.equal(res.code, 1);
      assert.match(res.out, /server\/\.env\.example:2: key-shaped string: value of a secret in a \.env\.example \(value not shown\)/);
      assert.match(res.out, /docs\/drive\.txt:2: raw tracker data: track CSV/);
      assert.match(res.out, /exports\/drive-timeline\.txt: a track's timeline/);
      assert.match(res.out, /page\.html:2: image metadata in a data: URI: PNG text chunk \(tEXt\)/);
      assert.match(res.out, /failed: 4 problems/);
      assert.ok(!res.out.includes(value));
    } finally {
      r.done();
    }
  });

  test("a made-up random value that a test needs is silenced like any made-up key", async () => {
    const { createHash } = await import("node:crypto");
    const r = repo();
    try {
      const value = keyLike(32);
      r.write("test/c.test.ts", `const TOKEN = "${value}";\n`);
      r.commit("start");
      assert.match(r.run(["tree"]).out, /test\/c\.test\.ts:1: key-shaped string: random-looking value of a key, token or secret/);
      r.write(
        "tools/repo-check/known-fakes.json",
        JSON.stringify({ fakes: [{ path: "test/c.test.ts", kind: RANDOM_SECRET, sha256: createHash("sha256").update(value).digest("hex"), reason: "made up" }] })
      );
      const res = r.run(["tree"]);
      assert.equal(res.code, 0, res.out);
    } finally {
      r.done();
    }
  });
});

describe("commits", () => {
  test("no-reply and listed addresses pass; session links and other addresses fail, unprinted", () => {
    const r = repo();
    try {
      const base = r.commit("start");
      const personal = j("someone", "@", "example.com");
      const link = j("https://chatgpt", ".com/share/", noise(16));
      r.commit("A clean commit");
      r.commit(`A commit with a link\n\nSee ${link}\n`);
      r.commit("A personal author", { GIT_AUTHOR_EMAIL: personal });
      r.commit(`A co-author\n\nCo-authored-by: Someone <${personal}>\n`);
      r.commit(`A listed co-author\n\nCo-authored-by: Listed <${j("listed", "@", "example.org")}>\n`);
      r.write("tools/repo-check/authors.json", JSON.stringify({ addresses: [{ email: j("listed", "@", "example.org"), reason: "wants it public" }] }));
      const head = r.commit("The list of addresses");
      const res = r.run(["commits", "--range", `${base}..${head}`]);
      assert.equal(res.code, 1, res.out);
      assert.match(res.out, /its message holds a session link of a coding assistant \(ChatGPT or Codex link, line 3\)/);
      assert.match(res.out, /the author's e-mail address is not a GitHub no-reply address/);
      assert.match(res.out, /a co-author's e-mail address is not a GitHub no-reply address/);
      assert.match(res.out, /commits .* \(6 commits\): failed: 3 problems/);
      assert.ok(!res.out.includes(personal) && !res.out.includes(link), res.out);
    } finally {
      r.done();
    }
  });

  test("an empty range passes, a bad range is an error of its own, and texts from the environment are read", () => {
    const r = repo();
    try {
      const head = r.commit("start");
      assert.equal(r.run(["commits", "--range", `${head}..${head}`]).code, 0);
      assert.equal(r.run(["commits", "--range", "nothing..here"]).code, 2);
      const body = j("Made with https://claude", ".ai/code/session_", noise(12));
      const res = r.run(["commits", "--range", `${head}..${head}`, "--text-env", "PR_BODY", "--text-env", "PR_TITLE"], { PR_BODY: body, PR_TITLE: "A title" });
      assert.equal(res.code, 1);
      assert.match(res.out, /PR_BODY holds a session link of a coding assistant/);
      assert.ok(!res.out.includes(body));
    } finally {
      r.done();
    }
  });

  test("an address anywhere in a message or a pull request's text fails, unprinted; GitHub's own pass", () => {
    const r = repo();
    try {
      const base = r.commit("start");
      const signed = j("real.name", "@", "example.com");
      const bare = j("b.person", "@", "example.net");
      const inBody = j("someone", "@", "example.org");
      r.commit(`Signed off\n\nSigned-off-by: Real Name <${signed}>\n`);
      r.commit(`A co-author without brackets\n\nCo-authored-by: ${bare}\n`);
      r.commit(`Write to me\n\nQuestions to ${inBody} please.\n`);
      r.commit("Bump react@19.1.0 and maplibre-gl@5.24.1\n\nSigned-off-by: dependabot[bot] <support@github.com>\n");
      const head = r.commit(`Twice\n\nCo-authored-by: Real Name <${signed}>\nSigned-off-by: Real Name <${signed}>\n`);
      const body = `Made by ${inBody}.`;
      const res = r.run(["commits", "--range", `${base}..${head}`, "--text-env", "PR_BODY"], { PR_BODY: body });
      assert.equal(res.code, 1);
      assert.equal((res.out.match(/its message holds an e-mail address that is not a GitHub no-reply address/g) ?? []).length, 2, res.out);
      assert.equal((res.out.match(/a co-author's e-mail address is not a GitHub no-reply address/g) ?? []).length, 2, res.out);
      assert.match(res.out, /PR_BODY holds an e-mail address that is not a GitHub no-reply address/);
      assert.match(res.out, /\(5 commits\): failed: 5 problems/);
      for (const a of [signed, bare, inBody]) assert.ok(!res.out.includes(a), res.out);
    } finally {
      r.done();
    }
  });

  test("what a commit adds is checked, even when a later commit takes it away", () => {
    const r = repo();
    try {
      r.write("README.md", "Hello.\n");
      const base = r.commit("start");
      const pem = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" });
      r.write("deploy/key.txt", pem);
      r.write("drive.gpx", "<gpx/>\n");
      r.write("photo.png", png());
      const added = r.commit("Add some files");
      for (const p of ["deploy/key.txt", "drive.gpx", "photo.png"]) rmSync(join(r.dir, p));
      r.commit("Take them out again");
      r.write("README.md", "Hello again.\n");
      const head = r.commit("Change the readme");
      assert.equal(r.run(["tree"]).code, 0, "the tree at the end is clean");
      const res = r.run(["commits", "--range", `${base}..${head}`]);
      assert.equal(res.code, 1, res.out);
      const short = added.slice(0, 10);
      assert.match(res.out, new RegExp(`commit ${short}: deploy/key\\.txt: key-shaped string: private key block \\(value not shown\\)`));
      assert.match(res.out, new RegExp(`commit ${short}: drive\\.gpx: raw log or track \\(\\.gpx\\) must not be committed`));
      assert.match(res.out, new RegExp(`commit ${short}: photo\\.png: binary file that tools/repo-check/binaries\\.json does not list`));
      assert.match(res.out, /\(3 commits\): failed: 3 problems/);
      assert.ok(!res.out.includes(pem.split("\n")[1]), "no part of the key is printed");
    } finally {
      r.done();
    }
  });

  test("a commit is held only to what it adds to a file, and a single revision checks all history", () => {
    const r = repo();
    try {
      const key = sampleKeys()["GitHub token"];
      r.write("drive.kml", "<kml/>\n");
      r.write("README.md", "Hello.\n");
      const root = r.commit("start");
      r.write("src/config.ts", `export const token = "${key}";\n`);
      const first = r.commit("A key");
      r.write("src/config.ts", `// a comment\nexport const token = "${key}";\n`);
      const head = r.commit("A comment beside the key");
      let res = r.run(["commits", "--range", `${root}..${head}`]);
      assert.equal(res.code, 1);
      assert.equal((res.out.match(/key-shaped string: GitHub token/g) ?? []).length, 1, res.out);
      assert.match(res.out, new RegExp(`commit ${first.slice(0, 10)}: src/config\\.ts: key-shaped string: GitHub token`));
      assert.ok(!res.out.includes("drive.kml"), "the root commit is outside the range");
      res = r.run(["commits", "--range", "HEAD"]);
      assert.match(res.out, new RegExp(`commit ${root.slice(0, 10)}: drive\\.kml: raw log or track`));
      assert.match(res.out, /\(3 commits\): failed: 2 problems/);
    } finally {
      r.done();
    }
  });
});

describe("licences, on lockfiles", () => {
  test("problems fail, exceptions must give a reason, and unused ones are pointed out", () => {
    const r = repo();
    try {
      const lock = (packages) => JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...packages } });
      r.write("server/package-lock.json", lock({ "node_modules/a": { version: "1.0.0", license: "MIT" } }));
      r.write("app/package-lock.json", lock({ "node_modules/b": { version: "1.0.0", license: "MPL-2.0" } }));
      r.commit("start");
      let res = r.run(["licences"]);
      assert.equal(res.code, 1);
      assert.match(res.out, /app\/package-lock\.json: b@1\.0\.0: licence "MPL-2\.0" is not on the allow-list/);
      r.write(
        "tools/repo-check/licence-exceptions.json",
        JSON.stringify({
          exceptions: [
            { lockfile: "app/package-lock.json", package: "b", lockfileLicence: "MPL-2.0", reason: "Reviewed: a build tool, not shipped." },
            { lockfile: "app/package-lock.json", package: "old", lockfileLicence: "MPL-2.0", reason: "Reviewed: no longer used at all." },
          ],
        })
      );
      res = r.run(["licences"]);
      assert.equal(res.code, 0, res.out);
      assert.match(res.out, /warning: tools\/repo-check\/licence-exceptions\.json: "old" matches no package any more/);
      r.write("tools/repo-check/licence-exceptions.json", JSON.stringify({ exceptions: [{ package: "b", lockfileLicence: "MPL-2.0" }] }));
      res = r.run(["licences"]);
      assert.equal(res.code, 1);
      assert.match(res.out, /entry 1 needs "package", "lockfileLicence"/);
    } finally {
      r.done();
    }
  });
});
