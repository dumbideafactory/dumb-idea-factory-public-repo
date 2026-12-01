/**
 * An in-memory stand-in for expo-file-system's File / Directory / Paths API (SDK 54), for
 * jest only: jest-expo's own mock of the native module has no File or Directory classes,
 * so the real package cannot load under jest. It copies the behaviour of the iOS module
 * that the activity log depends on (ios/FileSystemFile.swift, FileSystemFileHandle.swift):
 *  - File.size reads null for a file that is not there (not 0, as the docs say);
 *  - File.create() replaces an existing file with an empty one;
 *  - open() throws for a missing file; a handle starts at offset 0, and its `size` seeks
 *    to the end and back;
 *  - writeBytes() writes at the handle's offset, over whatever is there.
 *
 * The "disk" lives on globalThis so it survives jest.resetModules(), which is how the
 * tests restart the app. Use it as:
 *   jest.mock("expo-file-system", () => require("./testing/fakeFileSystem").fakeModule());
 */

interface FakeFileData {
  /** Content as a string of byte values 0..255 (the log only writes ASCII). */
  data: string;
  /** Bytes in front of `data` that a test declared without writing them (a big old day). */
  prefill: number;
}

export interface FakeDisk {
  files: Map<string, FakeFileData>;
  dirs: Set<string>;
  /** What Paths.availableDiskSpace reads. */
  free: number | null;
  /** The next this-many writeBytes() calls throw. */
  failWrites: number;
  /** A failing write still puts its first half on disk (as a full disk can). */
  partialWrites: boolean;
  failDeletes: boolean;
  /** Every writeBytes() call, by file URI. */
  writes: string[];
}

const DOC = "file:///fake/Documents/";
const CACHE = "file:///fake/Caches/";

export function disk(): FakeDisk {
  const g = globalThis as unknown as { __fakeFileSystemDisk?: FakeDisk };
  if (!g.__fakeFileSystemDisk) resetDisk();
  return g.__fakeFileSystemDisk!;
}

export function resetDisk(): FakeDisk {
  const fresh: FakeDisk = {
    files: new Map(),
    dirs: new Set([DOC, CACHE]),
    free: 64 * 1024 ** 3,
    failWrites: 0,
    partialWrites: false,
    failDeletes: false,
    writes: [],
  };
  (globalThis as unknown as { __fakeFileSystemDisk?: FakeDisk }).__fakeFileSystemDisk = fresh;
  return fresh;
}

export const LOG_DIR_URI = `${DOC}cannonball-log/`;
export const SHARE_DIR_URI = `${CACHE}cannonball-log-share/`;

/** The text of a file in the log folder ("" for the declared-only part). */
export function logFile(name: string): string | undefined {
  return disk().files.get(LOG_DIR_URI + name)?.data;
}

/** The day files in the log folder, sorted. */
export function logFileNames(): string[] {
  return [...disk().files.keys()]
    .filter((uri) => uri.startsWith(LOG_DIR_URI) && !uri.slice(LOG_DIR_URI.length).includes("/"))
    .map((uri) => uri.slice(LOG_DIR_URI.length))
    .sort();
}

/** Put a file in the log folder, optionally with `prefill` bytes declared in front. */
export function seedLogFile(name: string, data = "", prefill = 0): void {
  disk().dirs.add(LOG_DIR_URI);
  disk().files.set(LOG_DIR_URI + name, { data, prefill });
}

type Part = string | FakeFile | FakeDirectory;

function joinUri(parts: Part[], directory: boolean): string {
  let uri = "";
  for (const part of parts) {
    const piece = typeof part === "string" ? part : part.uri;
    if (!uri) uri = piece;
    else uri = uri.replace(/\/+$/, "") + "/" + piece.replace(/^\/+/, "");
  }
  uri = uri.replace(/\/+$/, "");
  return directory ? uri + "/" : uri;
}

function parentOf(uri: string): string {
  const trimmed = uri.replace(/\/+$/, "");
  return trimmed.slice(0, trimmed.lastIndexOf("/") + 1);
}

function basename(uri: string): string {
  const trimmed = uri.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

export class FakeDirectory {
  readonly uri: string;
  constructor(...parts: Part[]) {
    this.uri = joinUri(parts, true);
  }
  get name(): string {
    return basename(this.uri);
  }
  get exists(): boolean {
    return disk().dirs.has(this.uri);
  }
  create(options?: { intermediates?: boolean; idempotent?: boolean }): void {
    if (this.exists) {
      if (options?.idempotent) return;
      throw new Error(`directory exists: ${this.uri}`);
    }
    if (!options?.intermediates && !disk().dirs.has(parentOf(this.uri))) {
      throw new Error(`no parent: ${this.uri}`);
    }
    disk().dirs.add(this.uri);
  }
  delete(): void {
    if (!this.exists) throw new Error(`no directory: ${this.uri}`);
    for (const uri of [...disk().files.keys()]) if (uri.startsWith(this.uri)) disk().files.delete(uri);
    for (const uri of [...disk().dirs]) if (uri.startsWith(this.uri)) disk().dirs.delete(uri);
  }
  list(): (FakeFile | FakeDirectory)[] {
    if (!this.exists) throw new Error(`no directory: ${this.uri}`);
    const out: (FakeFile | FakeDirectory)[] = [];
    for (const uri of disk().files.keys()) if (parentOf(uri) === this.uri) out.push(new FakeFile(uri));
    for (const uri of disk().dirs) if (uri !== this.uri && parentOf(uri) === this.uri) out.push(new FakeDirectory(uri));
    return out;
  }
}

export class FakeFileHandle {
  offset: number | null = 0;
  private open = true;
  constructor(private readonly uri: string) {}
  private file(): FakeFileData {
    const f = disk().files.get(this.uri);
    if (!f || !this.open) throw new Error(`handle closed or file gone: ${this.uri}`);
    return f;
  }
  get size(): number | null {
    try {
      const f = this.file();
      return f.prefill + f.data.length;
    } catch {
      return null;
    }
  }
  writeBytes(bytes: Uint8Array): void {
    const f = this.file();
    const at = this.offset ?? 0;
    let text = "";
    for (let i = 0; i < bytes.length; i += 8192) {
      text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    disk().writes.push(this.uri);
    if (disk().failWrites > 0) {
      disk().failWrites -= 1;
      if (disk().partialWrites) this.put(f, at, text.slice(0, Math.floor(text.length / 2)));
      throw new Error("No space left on device");
    }
    this.put(f, at, text);
    this.offset = at + text.length;
  }
  private put(f: FakeFileData, at: number, text: string): void {
    if (at < f.prefill) throw new Error(`write at ${at} would overwrite the declared bytes`);
    const local = at - f.prefill;
    if (local === f.data.length) {
      f.data += text; // the usual case, an append: no copy of what is there
      return;
    }
    f.data = f.data.slice(0, local).padEnd(local, "\0") + text + f.data.slice(local + text.length);
  }
  readBytes(length: number): Uint8Array {
    const f = this.file();
    const at = this.offset ?? 0;
    const whole = "x".repeat(Math.max(0, f.prefill - at)) + f.data.slice(Math.max(0, at - f.prefill));
    const chunk = whole.slice(0, length);
    this.offset = at + chunk.length;
    return Uint8Array.from(chunk, (c) => c.charCodeAt(0));
  }
  close(): void {
    this.open = false;
  }
}

export class FakeFile {
  readonly uri: string;
  constructor(...parts: Part[]) {
    this.uri = joinUri(parts, false);
  }
  get name(): string {
    return basename(this.uri);
  }
  get exists(): boolean {
    return disk().files.has(this.uri);
  }
  get size(): number | null {
    const f = disk().files.get(this.uri);
    return f ? f.prefill + f.data.length : null;
  }
  create(options?: { intermediates?: boolean }): void {
    const parent = parentOf(this.uri);
    if (!disk().dirs.has(parent)) {
      if (!options?.intermediates) throw new Error(`no parent: ${this.uri}`);
      disk().dirs.add(parent);
    }
    disk().files.set(this.uri, { data: "", prefill: 0 }); // replaces, as on iOS
  }
  open(): FakeFileHandle {
    if (!this.exists) throw new Error(`no file: ${this.uri}`);
    return new FakeFileHandle(this.uri);
  }
  delete(): void {
    if (!this.exists) throw new Error(`no file: ${this.uri}`);
    if (disk().failDeletes) throw new Error("delete refused");
    disk().files.delete(this.uri);
  }
  textSync(): string {
    const f = disk().files.get(this.uri);
    if (!f) throw new Error(`no file: ${this.uri}`);
    return "x".repeat(f.prefill) + f.data;
  }
}

/** The module object jest.mock("expo-file-system") should return. */
export function fakeModule() {
  return {
    File: FakeFile,
    Directory: FakeDirectory,
    Paths: {
      get document() {
        return new FakeDirectory(DOC);
      },
      get cache() {
        return new FakeDirectory(CACHE);
      },
      get availableDiskSpace() {
        return disk().free;
      },
    },
  };
}
