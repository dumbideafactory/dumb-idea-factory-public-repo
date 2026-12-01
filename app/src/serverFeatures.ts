/**
 * What the team's server has switched on, where the app has to know.
 *
 * Waze reports, and everything built from them (the patrol heat, the very-frequent-reports
 * alert, the switches for them), show only while the server says Waze is on. It says so
 * in its GET /api/version answer: the `credits` list holds the id "waze" exactly when Waze is
 * switched on and configured there (server/src/credits.ts). With no server, no answer yet, or
 * an older server that sends no list, Waze counts as off.
 */
import { useQuery } from "@tanstack/react-query";
import { fetchVersion } from "./api";
import type { RoadIncident } from "./types";

/** How often the app asks again. The server reads its Waze switch on every request, so the
 *  switch can change without a new deploy. */
export const SERVER_FEATURES_REFETCH_MS = 10 * 60_000;

/** True only when a version answer lists a credit with the id "waze". */
export function wazeOnFrom(version: unknown): boolean {
  if (!version || typeof version !== "object") return false;
  const credits = (version as { credits?: unknown }).credits;
  return (
    Array.isArray(credits) &&
    credits.some((c) => !!c && typeof c === "object" && (c as { id?: unknown }).id === "waze")
  );
}

/**
 * Whether the server says Waze is on. False until the server has answered, so with no
 * server, or none reachable, Waze items stay hidden. Once it has answered, a check that
 * fails later keeps the last answer, so a weak signal does not make the items come and go.
 */
export function useWazeOn(serverConfigured: boolean): boolean {
  const { data } = useQuery({
    queryKey: ["server-features"],
    queryFn: fetchVersion,
    enabled: serverConfigured,
    refetchInterval: SERVER_FEATURES_REFETCH_MS,
    refetchIntervalInBackground: false,
    staleTime: SERVER_FEATURES_REFETCH_MS,
    retry: 1,
    retryDelay: 800,
  });
  return serverConfigured && wazeOnFrom(data);
}

/** True when Waze is the only source of an incident. */
export function onlyFromWaze(incident: Pick<RoadIncident, "sources">): boolean {
  const sources = incident.sources;
  return Array.isArray(sources) && sources.length > 0 && sources.every((s) => s === "waze");
}

/** The incidents to show: while Waze is off, those that only Waze reported are left out. */
export function visibleIncidents<T extends Pick<RoadIncident, "sources">>(
  incidents: T[],
  wazeOn: boolean
): T[] {
  return wazeOn ? incidents : incidents.filter((i) => !onlyFromWaze(i));
}
