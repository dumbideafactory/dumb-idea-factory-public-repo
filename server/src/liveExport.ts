/**
 * Live tracker — the operator's copy of the stored log (the admin action "export", 1.0.10).
 *
 * The phones' uploads are kept in DATA_DIR/track/fixes.ndjson (liveStore.ts), one accepted
 * batch per line: every fix, every trip event and the phone's own health report, as received.
 * The public page draws a thinned line of it; this hands the operator the file itself, byte
 * for byte, and the logs a reset set aside (fixes-<time>.ndjson), so the whole run can be kept
 * and looked at afterwards (scripts/track-admin.mjs export, then scripts/track-log.mjs).
 *
 * Read only, and out of ingest's way:
 *   - A log is opened for reading and nothing else. No function of the store is called, so
 *     nothing it keeps (its indexes, state.json, its own descriptor of the log) is touched.
 *   - The length is taken once, when the file is opened, and exactly that many bytes are sent.
 *     Ingest writes a line and fsyncs it within one synchronous call on this same thread, so
 *     that length always ends where an append ended: the copy is the log as it stood at that
 *     moment, and a batch stored while the copy is on its way is in the next copy.
 *   - It is streamed in CHUNK-sized reads with backpressure, so a slow connection holds one
 *     buffer, not the file: the log can be tens of MB, and the server shares its memory with
 *     ingest. The reads run in libuv's thread pool, which ingest does not use (it writes with
 *     synchronous calls), and the caller allows only a few copies at a time.
 *   - A reset while a copy is on its way renames the log. The open descriptor still reads the
 *     same file, so that copy is unaffected. A copy that comes up short (only a forced reset
 *     whose rename failed truncates the log) is cut off, never ended as if it were complete.
 *
 * Nothing in here throws into a request handler, and nothing it starts can raise an error that
 * nobody listens for: the process exits on an uncaught exception (index.ts).
 */
import { closeSync, constants as fsConstants, createReadStream, fstatSync, openSync, readdirSync, statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline, Transform, type TransformCallback } from "node:stream";
import { ARCHIVED_LOG, LOG_NAME } from "./liveStore.js";

/** Bytes per read. */
const CHUNK = 64 * 1024;
/**
 * Opened without waiting: a log is a regular file, which this flag does not affect, but a
 * FIFO put in its place would otherwise hold the whole server at the open. (Not on Windows.)
 */
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);

/** One log in the data directory, as the export's "list" shows it. */
export interface LogInfo {
  /** File name in the data directory, as a request for it must spell it. */
  name: string;
  bytes: number;
  /** Last modified, epoch ms. */
  modified: number;
  /** The log being written to (fixes.ndjson), as opposed to one a reset set aside. */
  current: boolean;
}

/** A log opened for a copy: the descriptor, and the length that will be sent. */
export interface OpenedLog {
  name: string;
  fd: number;
  bytes: number;
}

export type OpenResult = { ok: true; log: OpenedLog } | { ok: false; status: number; error: string };

function errorCode(e: unknown): string {
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : "error";
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // nothing useful to do: the descriptor is gone either way
  }
}

/**
 * The logs in a data directory: the current one first (when there is one), then those a reset
 * set aside, oldest first (their names carry the time). Anything else there is left out.
 */
export function listLogs(dir: string): LogInfo[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: LogInfo[] = [];
  for (const name of [LOG_NAME, ...names.filter((n) => ARCHIVED_LOG.test(n)).sort()]) {
    try {
      const st = statSync(join(dir, name));
      if (st.isFile()) out.push({ name, bytes: st.size, modified: Math.floor(st.mtimeMs), current: name === LOG_NAME });
    } catch {
      // not there (the current log before the first fix), or gone since the listing
    }
  }
  return out;
}

/**
 * Open the log a request names: absent or null for the current one, otherwise one that a reset
 * set aside, by its exact name. Never a path: a name is accepted only in the two forms the store
 * itself gives its logs, so nothing outside them can be asked for.
 */
export function openLog(dir: string, file: unknown): OpenResult {
  const name = file === undefined || file === null ? LOG_NAME : file;
  if (typeof name !== "string" || (name !== LOG_NAME && !ARCHIVED_LOG.test(name))) {
    return {
      ok: false,
      status: 400,
      error: `file must be ${LOG_NAME} or the name of a log a reset set aside (fixes-<time>.ndjson), as "list" gives it`,
    };
  }
  let fd: number;
  try {
    fd = openSync(join(dir, name), OPEN_FLAGS);
  } catch (e) {
    if (errorCode(e) === "ENOENT") {
      return {
        ok: false,
        status: 404,
        error: name === LOG_NAME ? "no log: nothing has been stored since the last reset" : `no log named ${name}`,
      };
    }
    return { ok: false, status: 503, error: `could not open ${name} (${errorCode(e)})` };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      closeQuietly(fd);
      return { ok: false, status: 503, error: `${name} is not a regular file` };
    }
    return { ok: true, log: { name, fd, bytes: st.size } };
  } catch (e) {
    closeQuietly(fd);
    return { ok: false, status: 503, error: `could not read ${name} (${errorCode(e)})` };
  }
}

/**
 * Send an opened log as the reply: its first `bytes` bytes, unchanged. `done` is called once,
 * when the copy has been handed over or has failed (with what cut it off: the client hung up, a
 * read failed, the file came up short). Never throws; the descriptor is closed either way.
 */
export function sendLog(res: ServerResponse, log: OpenedLog, done: (err: Error | null) => void): void {
  let called = false;
  const finish = (err: Error | null): void => {
    if (called) return;
    called = true;
    try {
      done(err);
    } catch {
      // the caller's bookkeeping must not escape from here
    }
  };
  /** Once it exists, the read stream owns the descriptor and closes it. */
  let source: ReturnType<typeof createReadStream> | null = null;
  try {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Content-Length", String(log.bytes));
    res.setHeader("Content-Disposition", `attachment; filename="${log.name}"`);
    // no-transform: a proxy on the way must not compress or rewrite the copy.
    res.setHeader("Cache-Control", "no-store, no-transform");
    // Proxies leave headers of their own alone, so the length can be checked whatever they do.
    res.setHeader("X-Track-Log", log.name);
    res.setHeader("X-Track-Log-Bytes", String(log.bytes));
    if (log.bytes === 0) {
      closeQuietly(log.fd);
      res.end();
      finish(null);
      return;
    }
    source = createReadStream("", { fd: log.fd, start: 0, end: log.bytes - 1, highWaterMark: CHUNK, autoClose: true });
    let sent = 0;
    const counted = new Transform({
      transform(chunk: Buffer, _encoding: BufferEncoding, cb: TransformCallback) {
        sent += chunk.length;
        cb(null, chunk);
      },
      // Ending the reply here would hand over a short file as if it were whole.
      flush(cb: TransformCallback) {
        cb(sent === log.bytes ? null : new Error(`the log came up short: ${sent} of ${log.bytes} bytes`));
      },
    });
    pipeline(source, counted, res, (err) => finish(err ?? null));
  } catch (e) {
    // Only a defect gets here (the name and the length were checked before).
    if (source) source.destroy();
    else closeQuietly(log.fd);
    try {
      res.destroy();
    } catch {
      // the connection is beyond saving
    }
    finish(e instanceof Error ? e : new Error(String(e)));
  }
}
