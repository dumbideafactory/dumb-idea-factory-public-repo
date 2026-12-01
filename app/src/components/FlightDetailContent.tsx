import React from "react";
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  ActivityIndicator,
  ScrollView,
  Linking,
} from "react-native";
import { Image } from "expo-image";
import { useQuery } from "@tanstack/react-query";
import { Aircraft } from "../types";
import { fetchAircraftPhoto, fetchFlightDetail } from "../api";
import {
  altColor,
  displayName,
  fmtAlt,
  fmtDist,
  fmtSpeed,
  fmtTime,
} from "../format";
import { color } from "../theme";

interface Props {
  aircraft: Aircraft;
  onBack: () => void;
  following?: boolean;
  onToggleFollow?: () => void;
}

/**
 * The photo credit link comes from the proxy (which gets it from Planespotters).
 * Before handing it to the OS via Linking.openURL, confirm it's an https URL on
 * planespotters.net — so a tampered/unexpected upstream response can't open an
 * arbitrary (e.g. phishing) destination. Host extraction strips any userinfo
 * ("…@evil.com") and port so the allowlist can't be spoofed.
 */
function isPlanespottersUrl(link: string): boolean {
  const m = /^https:\/\/([^/?#]+)/i.exec(link);
  if (!m) return false;
  let authority = m[1];
  const at = authority.lastIndexOf("@");
  if (at >= 0) authority = authority.slice(at + 1);
  const host = authority.split(":")[0].toLowerCase();
  return host === "planespotters.net" || host.endsWith(".planespotters.net");
}

function openPhotoCredit(link: string | undefined) {
  if (link && isPlanespottersUrl(link)) Linking.openURL(link).catch(() => {});
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <Text style={styles.fieldValue}>{value}</Text>
    </View>
  );
}

/**
 * Aircraft detail body — the former FlightDetailSheet content, minus the Modal +
 * backdrop. Rendered INSIDE the bottom sheet (so selecting an aircraft swaps the
 * list for this in place, instead of stacking a separate modal). A "‹ Back" header
 * returns to the list.
 */
export default function FlightDetailContent({
  aircraft,
  onBack,
  following,
  onToggleFollow,
}: Props) {
  const ident = aircraft.callsign?.trim() ?? "";
  const detail = useQuery({
    queryKey: ["flight", ident],
    queryFn: () => fetchFlightDetail(ident),
    enabled: ident.length > 0,
    staleTime: 60_000,
    retry: false,
  });
  const photo = useQuery({
    queryKey: ["photo", aircraft.id],
    queryFn: () => fetchAircraftPhoto(aircraft.id),
    staleTime: 24 * 60 * 60_000,
    retry: false,
  });
  const pd = photo.data;

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.headerRow}>
        <Pressable
          onPress={onBack}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel="Back to aircraft list"
          style={styles.backBtn}
        >
          <Text style={styles.backText}>‹ List</Text>
        </Pressable>
        <View
          style={[
            styles.dot,
            { backgroundColor: altColor(aircraft.altFt, aircraft.onGround) },
          ]}
        />
        <Text style={styles.title} numberOfLines={1}>
          {displayName(aircraft.callsign, aircraft.registration)}
        </Text>
        {onToggleFollow && (
          <Pressable
            onPress={onToggleFollow}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={
              following ? "Stop following this aircraft" : "Follow this aircraft"
            }
            style={[styles.followBtn, following && styles.followBtnActive]}
          >
            <Text
              style={[styles.followText, following && styles.followTextActive]}
            >
              {following ? "Following" : "Follow"}
            </Text>
          </Pressable>
        )}
      </View>

      {pd && pd.url && (
        <View style={styles.photoWrap}>
          <Image
            source={{ uri: pd.url }}
            style={styles.photo}
            contentFit="cover"
            transition={150}
            accessibilityLabel="Aircraft photo"
          />
          {!!pd.link && (
            <Pressable
              onPress={() => openPhotoCredit(pd.link)}
              accessibilityRole="link"
              accessibilityLabel={`Photo by ${
                pd.photographer || "unknown"
              } on Planespotters`}
            >
              <Text style={styles.photoCredit}>
                © {pd.photographer || "Planespotters"} — planespotters.net
              </Text>
            </Pressable>
          )}
        </View>
      )}

      {/* Live ADS-B (always available) */}
      <Text style={styles.section}>Live position</Text>
      <View style={styles.grid}>
        <Field label="Altitude" value={fmtAlt(aircraft.altFt, aircraft.onGround)} />
        <Field label="Ground speed" value={fmtSpeed(aircraft.groundSpeedKt)} />
        <Field label="Distance" value={fmtDist(aircraft.distanceNm)} />
        <Field
          label="Heading"
          value={aircraft.trackDeg != null ? `${Math.round(aircraft.trackDeg)}°` : "—"}
        />
        <Field label="Type" value={aircraft.type ?? "—"} />
        <Field label="Squawk" value={aircraft.squawk ?? "—"} />
        <Field label="Registration" value={aircraft.registration ?? "—"} />
        <Field label="ICAO hex" value={aircraft.id.toUpperCase()} />
        {aircraft.operator && <Field label="Operator" value={aircraft.operator} />}
        {aircraft.classes.length > 0 && (
          <Field label="Category" value={aircraft.classes.join(", ")} />
        )}
      </View>

      {/* Enrichment (FlightAware AeroAPI, on demand) */}
      <Text style={styles.section}>Flight details</Text>
      {ident.length === 0 ? (
        <Text style={styles.note}>
          No callsign broadcast — route lookup needs a callsign.
        </Text>
      ) : detail.isLoading ? (
        <View style={styles.loadingRow}>
          <ActivityIndicator />
          <Text style={styles.note}>Looking up route…</Text>
        </View>
      ) : detail.isError ? (
        <Text style={styles.note}>
          {(detail.error as Error)?.message ?? "Lookup failed"}
        </Text>
      ) : detail.data ? (
        <View>
          <View style={styles.routeRow}>
            <Text style={styles.airport}>{detail.data.origin?.code ?? "???"}</Text>
            <Text style={styles.arrow}>→</Text>
            <Text style={styles.airport}>
              {detail.data.destination?.code ?? "???"}
            </Text>
          </View>
          <Text style={styles.routeSub}>
            {detail.data.origin?.city ?? "—"} →{" "}
            {detail.data.destination?.city ?? "—"}
          </Text>
          <View style={styles.grid}>
            <Field label="Airline" value={detail.data.airline ?? "—"} />
            <Field label="Aircraft" value={detail.data.aircraftType ?? "—"} />
            <Field label="Status" value={detail.data.status ?? "—"} />
            <Field
              label="Progress"
              value={
                detail.data.progressPercent != null
                  ? `${detail.data.progressPercent}%`
                  : "—"
              }
            />
            <Field label="Sched. out" value={fmtTime(detail.data.scheduledOut)} />
            <Field label="Est. in" value={fmtTime(detail.data.estimatedIn)} />
          </View>
        </View>
      ) : (
        <Text style={styles.note}>No route data found for {ident}.</Text>
      )}
      <View style={{ height: 24 }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  content: { paddingHorizontal: 18, paddingTop: 4 },
  headerRow: { flexDirection: "row", alignItems: "center", marginBottom: 8 },
  backBtn: { paddingRight: 10 },
  backText: { fontSize: 15, color: color.text.link, fontWeight: "600" },
  dot: { width: 12, height: 12, borderRadius: 6, marginRight: 10 },
  title: { flex: 1, fontSize: 19, fontWeight: "700", color: color.text.primary },
  followBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 14,
    backgroundColor: color.surface.alt,
  },
  followBtnActive: { backgroundColor: color.brand.accent },
  followText: { fontSize: 13, fontWeight: "700", color: color.text.link },
  followTextActive: { color: color.text.onAccent },
  section: {
    fontSize: 12,
    fontWeight: "700",
    color: color.text.faint,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginTop: 14,
    marginBottom: 6,
  },
  grid: { flexDirection: "row", flexWrap: "wrap" },
  field: { width: "50%", paddingVertical: 6, paddingRight: 8 },
  fieldLabel: { fontSize: 12, color: color.text.muted },
  fieldValue: { fontSize: 15, color: color.text.primary, fontWeight: "500", marginTop: 1 },
  note: { fontSize: 14, color: color.text.muted, paddingVertical: 4 },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 4,
  },
  routeRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  airport: { fontSize: 26, fontWeight: "800", color: color.text.primary },
  arrow: { fontSize: 22, color: color.text.link },
  routeSub: { fontSize: 13, color: color.text.quaternary, marginTop: 2 },
  photoWrap: { marginTop: 4, marginBottom: 2 },
  photo: { width: "100%", height: 180, borderRadius: 12, backgroundColor: color.surface.photoBg },
  photoCredit: { fontSize: 11, color: color.text.muted, marginTop: 4, textAlign: "right" },
});
