/**
 * Tiny in-memory helpers shared by both providers:
 *  - TTLCache: short-lived response cache so GPS jitter / re-polls don't hit the
 *    upstream API every time (protects free-tier quota).
 *  - RateGuard: rolling-hour request counter that refuses to exceed a cap.
 */

type Entry<T> = { value: T; expires: number };

export class TTLCache<T> {
  private store = new Map<string, Entry<T>>();
  constructor(private ttlMs: number, private maxSize = 500) {}

  get(key: string): T | undefined {
    const e = this.store.get(key);
    if (!e) return undefined;
    // Expired entries are kept (not deleted) so getStale() can still serve them
    // as a last-known-good fallback; memory is bounded in set() instead.
    if (Date.now() > e.expires) return undefined;
    return e.value;
  }

  /**
   * Last-known-good fallback: return a value that has expired but is still within
   * `graceMs` of its expiry (for serve-stale-on-upstream-error). Evicts and
   * returns undefined once it's older than the grace window.
   */
  getStale(key: string, graceMs: number): T | undefined {
    const e = this.store.get(key);
    if (!e) return undefined;
    if (Date.now() > e.expires + graceMs) {
      this.store.delete(key);
      return undefined;
    }
    return e.value;
  }

  set(key: string, value: T): void {
    // Bound memory: Map preserves insertion order, so evict the oldest entry when
    // full (rough FIFO). Without this, write-once per-coordinate / per-query keys
    // would accumulate indefinitely on a long-lived dyno.
    if (this.store.size >= this.maxSize && !this.store.has(key)) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, { value, expires: Date.now() + this.ttlMs });
  }
}

/**
 * Coalesce concurrent calls that share a key onto one in-flight promise, so a
 * burst of identical cache-miss requests triggers a single upstream call (and
 * consumes a single quota unit) instead of N.
 */
export class SingleFlight<T> {
  private inflight = new Map<string, Promise<T>>();
  run(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = fn().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
}

export class RateGuard {
  private hits: number[] = [];
  // `now` is injectable so a caller that already runs on its own clock (the forecast
  // warmer, and its tests) can drive the rolling hour; everyone else gets the wall clock.
  constructor(
    private maxPerHour: number,
    private now: () => number = Date.now
  ) {}

  private prune(): void {
    const cutoff = this.now() - 3_600_000;
    this.hits = this.hits.filter((t) => t > cutoff);
  }

  /** Returns true and records a hit if under the cap; false if the cap is reached. */
  tryConsume(): boolean {
    this.prune();
    if (this.hits.length >= this.maxPerHour) return false;
    this.hits.push(this.now());
    return true;
  }

  get remaining(): number {
    this.prune();
    return Math.max(0, this.maxPerHour - this.hits.length);
  }
}

/**
 * fetch() with a hard timeout. Node's global fetch never times out on its own,
 * so a stuck upstream would hang the request indefinitely; this aborts after
 * `timeoutMs` and surfaces a clean 504 instead.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 12_000
): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e: any) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") {
      throw Object.assign(new Error("upstream request timed out"), { status: 504 });
    }
    throw e;
  }
}

/**
 * Best-effort redaction of credential-looking substrings before a value is logged.
 * Upstream error bodies (and any URL inside them) can echo API keys, JWTs, or auth
 * headers; this strips the obvious shapes so secrets don't land in plaintext logs.
 * Defense-in-depth, NOT a security boundary — apply it, then slice for length.
 *
 * The text can be anybody's: a request without a key gets its Content-Type charset copied
 * into an error message, and an upstream error page can be any size. So only the first
 * REDACT_MAX characters are looked at and returned (callers keep 500 at most, apart from
 * logged stacks), and every expression below must take time in proportion to the length:
 * one that did not stopped the whole server for half a second per request.
 */
const REDACT_MAX = 4_000;
export function redactSecrets(s: string): string {
  if (!s) return s;
  if (s.length > REDACT_MAX) {
    // Half a token might be too short to look like one, so a token the limit falls in is
    // left out as a whole.
    let end = REDACT_MAX;
    while (end > 0 && /[\w.-]/.test(s[end - 1])) end--;
    s = `${s.slice(0, end)} [cut]`;
  }
  return s
    // key=… / apiKey=… / "token":"…" / signature=… in a query string, form, or JSON body
    .replace(
      /\b(api[_-]?key|key|token|access[_-]?token|signature|sig|secret|password)\b["'\s]*[:=]\s*["']?([^&\s"',}]+)/gi,
      "$1=[redacted]"
    )
    // header / bearer style — also swallows an optional "Bearer " before the token so
    // "Authorization: Bearer xyz" fully scrubs, plus "x-apikey: abc", "X-RapidAPI-Key: …"
    .replace(
      /\b(authorization|bearer|x-?api-?key|x-?rapidapi-key|apikey)\b[\s:="']*(?:bearer\s+)?[A-Za-z0-9._\-]{6,}/gi,
      "$1 [redacted]"
    )
    // bare JWTs (three dot-separated base64url segments). Looked for only at the start of a
    // run of those characters: with \b every hyphen inside a run was one more start, each
    // reading the run to its end.
    .replace(
      /(?<![A-Za-z0-9_\-])-*\b[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\b/g,
      "[redacted-jwt]"
    )
    // long standalone hex/base64-ish tokens (e.g. the 64-hex access key)
    .replace(/\b[A-Za-z0-9]{32,}\b/g, "[redacted]");
}

/** Great-circle distance in nautical miles between two lat/lon points. */
export function haversineNm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 3440.065; // Earth radius in nautical miles
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
