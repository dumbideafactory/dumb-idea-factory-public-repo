/**
 * A made-up OSRM router for the tests of scripts/team-route.mjs. It answers the two services
 * the script asks for, the way an OSRM server does, with roads it makes up:
 *
 *   /nearest/v1/driving/{lon},{lat}   the point itself, `nearM` metres away (0 by default),
 *                                     on "Example Road"; or no road for a point at sea
 *                                     (longitude east of -60, in these tests).
 *   /route/v1/driving/{a};{b}         a road from a to b: the straight line with a gentle
 *                                     wave across it, a point every 400 m or so, and the
 *                                     metres of every piece.
 *
 * It answers nothing from a real router and needs no network. Every request is counted.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const M_PER_DEG = 111_195;

export interface FakeOsrm {
  url: string;
  /** Requests by service: { nearest, route }. */
  asked: { nearest: number; route: number };
  /** Metres from the nearest road for every point, from now on. */
  setNearM(m: number): void;
  close(): Promise<void>;
}

function metres(a: [number, number], b: [number, number]): number {
  const r = Math.PI / 180;
  const dLat = (b[1] - a[1]) * r;
  const dLon = (b[0] - a[0]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The made-up road from a to b. */
function road(a: [number, number], b: [number, number]): { coords: [number, number][]; steps: number[] } {
  const straight = metres(a, b);
  const n = Math.max(2, Math.ceil(straight / 400));
  // The wave: a few hundred metres either side of the straight line, so the road is a little longer.
  const amp = Math.min(600, straight / 40) / M_PER_DEG;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const [nx, ny] = [-(b[1] - a[1]) / len, (b[0] - a[0]) / len];
  const coords: [number, number][] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const w = amp * Math.sin(t * Math.PI * Math.max(1, Math.round(straight / 20_000)));
    coords.push([Number((a[0] + t * (b[0] - a[0]) + w * nx).toFixed(6)), Number((a[1] + t * (b[1] - a[1]) + w * ny).toFixed(6))]);
  }
  const steps = coords.slice(1).map((p, i) => Number(metres(coords[i], p).toFixed(1)));
  return { coords, steps };
}

const pair = (s: string): [number, number] | null => {
  const [lon, lat] = s.split(",").map(Number);
  return Number.isFinite(lon) && Number.isFinite(lat) ? [lon, lat] : null;
};

export async function startFakeOsrm(): Promise<FakeOsrm> {
  const asked = { nearest: 0, route: 0 };
  let nearM = 0;
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const near = /^\/nearest\/v1\/driving\/([^/]+)$/.exec(url.pathname);
    if (near) {
      asked.nearest++;
      const p = pair(decodeURIComponent(near[1]));
      if (!p) return send(400, { code: "InvalidQuery" });
      if (p[0] > -60) return send(200, { code: "Ok", waypoints: [{ location: p, distance: 250_000, name: "" }] });
      return send(200, { code: "Ok", waypoints: [{ location: p, distance: nearM, name: "Example Road" }] });
    }
    const route = /^\/route\/v1\/driving\/([^/]+)$/.exec(url.pathname);
    if (route) {
      asked.route++;
      const ps = decodeURIComponent(route[1]).split(";").map(pair);
      if (ps.length !== 2 || !ps[0] || !ps[1]) return send(400, { code: "InvalidQuery" });
      const { coords, steps } = road(ps[0], ps[1]);
      const distance = steps.reduce((s, x) => s + x, 0);
      return send(200, {
        code: "Ok",
        routes: [{ distance, geometry: { type: "LineString", coordinates: coords }, legs: [{ distance, annotation: { distance: steps } }] }],
        waypoints: [
          { location: ps[0], distance: 0 },
          { location: ps[1], distance: 0 },
        ],
      });
    }
    return send(404, { code: "NotFound" });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    asked,
    setNearM: (m) => void (nearM = m),
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
