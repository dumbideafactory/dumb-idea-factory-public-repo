/**
 * Planespotters.net public photo API — keyless aircraft photos by ICAO hex.
 * Free for app use; the attribution + link-back this returns is shown in the app
 * (required). Cached 24h since a given aircraft's photo rarely changes.
 */
import { TTLCache, RateGuard, fetchWithTimeout, redactSecrets } from "../cache.js";

export interface AircraftPhoto {
  url: string;
  photographer: string;
  link: string;
}

const cache = new TTLCache<AircraftPhoto | null>(24 * 60 * 60_000); // 24h
const guard = new RateGuard(Number(process.env.PLANESPOTTERS_HOURLY_CAP ?? 1000));

/** The product token that names this server to the provider. It names no deployment. */
const PRODUCT = "CannonballTracker/1.0";

/**
 * The User-Agent of photo requests. Planespotters' public API requires a descriptive one
 * (Node's global fetch sends none → 403). A deployer may add a contact, a URL or an e-mail
 * address in PROVIDER_CONTACT, so that the provider can reach them about their traffic:
 * "CannonballTracker/1.0 (+https://example.org/contact)". Only printable ASCII is kept: a header
 * value cannot carry control characters, and fetch throws on anything outside Latin-1, which
 * would fail every photo request. Give an international domain in its xn-- form.
 */
export function providerUserAgent(contact: string | undefined = process.env.PROVIDER_CONTACT): string {
  const clean = (contact ?? "").replace(/[^\x20-\x7e]/g, "").trim();
  return clean === "" ? PRODUCT : `${PRODUCT} (+${clean})`;
}

export async function fetchPhoto(hex: string): Promise<AircraftPhoto | null> {
  const key = hex.toLowerCase();
  const hit = cache.get(key);
  if (hit !== undefined) return hit; // null is a valid cached "no photo"

  if (!guard.tryConsume()) {
    throw Object.assign(new Error("Planespotters hourly request cap reached"), {
      status: 429,
    });
  }

  const res = await fetchWithTimeout(
    `https://api.planespotters.net/pub/photos/hex/${encodeURIComponent(key)}`,
    {
      headers: { "User-Agent": providerUserAgent() },
    }
  );
  if (!res.ok) {
    const body = await res.text();
    console.error(`[planespotters] ${res.status}: ${redactSecrets(body).slice(0, 300)}`);
    throw Object.assign(new Error("Planespotters request failed"), {
      status: 502,
    });
  }

  const data: any = await res.json();
  const p = (data.photos ?? [])[0];
  const url = p ? p.thumbnail_large?.src ?? p.thumbnail?.src ?? null : null;
  if (!url) {
    cache.set(key, null);
    return null;
  }
  const photo: AircraftPhoto = {
    url: String(url),
    photographer: p.photographer ? String(p.photographer) : "",
    link: p.link ? String(p.link) : "",
  };
  cache.set(key, photo);
  return photo;
}

export function planespottersRemaining(): number {
  return guard.remaining;
}
