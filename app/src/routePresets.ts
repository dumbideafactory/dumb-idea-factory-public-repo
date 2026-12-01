// The three predefined NYC→LA routes, as ordered waypoint cities. The server builds
// each polyline by routing between consecutive waypoints (so Apple fills in the actual
// interstates), then samples police presence along the corridor. Each route has a color
// used for its map line + its toggle.

export interface RoutePreset {
  id: string;
  name: string;
  color: string;
  waypoints: { lat: number; lon: number; name: string }[];
}

export const ROUTE_PRESETS: RoutePreset[] = [
  {
    id: "central",
    name: "Central (I-70 / I-40)",
    color: "#1E5BB8", // blue
    waypoints: [
      { lat: 40.76, lon: -74.0, name: "New York, NY" },
      { lat: 40.2732, lon: -76.8867, name: "Harrisburg, PA" },
      { lat: 39.9612, lon: -82.9988, name: "Columbus, OH" },
      { lat: 39.7684, lon: -86.1581, name: "Indianapolis, IN" },
      { lat: 38.627, lon: -90.1994, name: "St. Louis, MO" },
      { lat: 37.209, lon: -93.2923, name: "Springfield, MO" },
      { lat: 36.154, lon: -95.9928, name: "Tulsa, OK" },
      { lat: 35.4676, lon: -97.5164, name: "Oklahoma City, OK" },
      { lat: 35.222, lon: -101.8313, name: "Amarillo, TX" },
      { lat: 35.0844, lon: -106.6504, name: "Albuquerque, NM" },
      { lat: 35.1983, lon: -111.6513, name: "Flagstaff, AZ" },
      { lat: 34.8958, lon: -117.0173, name: "Barstow, CA" },
      { lat: 34.0522, lon: -118.2437, name: "Los Angeles, CA" },
    ],
  },
  {
    id: "northern",
    name: "Northern (I-80)",
    color: "#2E8B57", // green
    waypoints: [
      { lat: 40.76, lon: -74.0, name: "New York, NY" },
      { lat: 40.9868, lon: -75.1949, name: "Stroudsburg, PA" },
      { lat: 41.4993, lon: -81.6944, name: "Cleveland, OH" },
      { lat: 41.6528, lon: -83.5379, name: "Toledo, OH" },
      { lat: 41.525, lon: -88.0817, name: "Joliet, IL" },
      { lat: 41.5868, lon: -93.625, name: "Des Moines, IA" },
      { lat: 41.2565, lon: -95.9345, name: "Omaha, NE" },
      { lat: 41.1239, lon: -100.7654, name: "North Platte, NE" },
      { lat: 39.7392, lon: -104.9903, name: "Denver, CO" },
      { lat: 39.0639, lon: -108.5506, name: "Grand Junction, CO" },
      { lat: 36.1699, lon: -115.1398, name: "Las Vegas, NV" },
      { lat: 34.0522, lon: -118.2437, name: "Los Angeles, CA" },
    ],
  },
  {
    id: "southern",
    name: "Southern (I-81 / I-40 / I-10)",
    color: "#E67E22", // orange
    waypoints: [
      { lat: 40.76, lon: -74.0, name: "New York, NY" },
      { lat: 40.2732, lon: -76.8867, name: "Harrisburg, PA" },
      { lat: 37.271, lon: -79.9414, name: "Roanoke, VA" },
      { lat: 35.9606, lon: -83.9207, name: "Knoxville, TN" },
      { lat: 36.1627, lon: -86.7816, name: "Nashville, TN" },
      { lat: 35.1495, lon: -90.049, name: "Memphis, TN" },
      { lat: 34.7465, lon: -92.2896, name: "Little Rock, AR" },
      { lat: 32.7767, lon: -96.797, name: "Dallas, TX" },
      { lat: 31.7619, lon: -106.485, name: "El Paso, TX" },
      { lat: 32.2226, lon: -110.9747, name: "Tucson, AZ" },
      { lat: 33.4484, lon: -112.074, name: "Phoenix, AZ" },
      { lat: 34.0522, lon: -118.2437, name: "Los Angeles, CA" },
    ],
  },
];

export const ROUTE_COLOR: Record<string, string> = Object.fromEntries(
  ROUTE_PRESETS.map((p) => [p.id, p.color])
);
const DEFAULT_ROUTE_COLOR = "#1E5BB8";
export function routeColor(id: string): string {
  return ROUTE_COLOR[id] ?? DEFAULT_ROUTE_COLOR;
}
