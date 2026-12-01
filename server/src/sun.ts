/**
 * Pure solar-position helper — just enough to tell day from night along a route. Drive speed
 * (and police visibility) differ after dark, and a cross-country cannonball can pass through
 * sunset/sunrise mid-route, so we surface the fraction of a traversal driven in darkness as an
 * advisory variable. ~0.5° accurate (a low-order approximation) — plenty for a night flag.
 * No I/O. atMs = epoch ms, lat/lon = degrees.
 */
const RAD = Math.PI / 180;
const DAY_MS = 86_400_000;

/** Solar elevation angle (degrees above the horizon) at a place + instant. >0 = sun up. */
export function solarElevationDeg(lat: number, lon: number, atMs: number): number {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(atMs)) return 0;
  const d = new Date(atMs);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 0);
  const doy = Math.floor((atMs - yearStart) / DAY_MS);
  const utcHours =
    d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
  // Solar declination (deg): low-order seasonal approximation (+23.44° at the June solstice).
  const decl = -23.44 * Math.cos(RAD * (360 / 365) * (doy + 10));
  // Local solar time ≈ UTC shifted by lon/15 h; hour angle is 15°/h from solar noon.
  const localSolarHour = utcHours + lon / 15;
  const hourAngle = (localSolarHour - 12) * 15;
  const sinEl =
    Math.sin(lat * RAD) * Math.sin(decl * RAD) +
    Math.cos(lat * RAD) * Math.cos(decl * RAD) * Math.cos(hourAngle * RAD);
  return Math.asin(Math.max(-1, Math.min(1, sinEl))) / RAD;
}

/** True when the sun is below the horizon (driving in darkness) at a place + instant. */
export function isNight(lat: number, lon: number, atMs: number): boolean {
  return solarElevationDeg(lat, lon, atMs) < 0;
}
