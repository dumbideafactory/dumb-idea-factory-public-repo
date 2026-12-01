import React, { useEffect, useRef, useState } from "react";
import { View, Text, StyleSheet, Pressable, Modal, FlatList, Linking } from "react-native";
import { fetchVersion } from "../api";
import type { Credit } from "../api";
import { APP_NAME, NO_SERVER_MESSAGE } from "../config";
import { APP_LICENCE, FIXED_CREDITS } from "../credits";
import { color } from "../theme";

interface Props {
  visible: boolean;
  onClose: () => void;
  /** Home-indicator safe-area inset, passed from the screen (Modal breaks context). */
  bottomInset?: number;
  /** False in a build made without a server address: there is no server to ask. */
  serverConfigured: boolean;
}

/** src/licences.json, written by scripts/licences.js. */
interface Licences {
  basis: "bundle" | "installed";
  packages: { name: string; version: string; licence: string; url: string | null }[];
}

/** What the team's server said about its providers. */
type ServerCredits =
  | { state: "no-server" }
  | { state: "asking" }
  | { state: "listed"; credits: Credit[] }
  | { state: "unsaid" };

function isHttps(url: string | null | undefined): url is string {
  return typeof url === "string" && /^https:\/\/\S+$/.test(url);
}

/** Opens a link only when it is https: the server's list is not the app's own text. */
function openSafely(url: string | null | undefined) {
  if (isHttps(url)) Linking.openURL(url).catch(() => {});
}

/** The server's list, or "unsaid" when it sent none (an older server) or not a list. */
function readCredits(value: unknown): ServerCredits {
  if (!Array.isArray(value)) return { state: "unsaid" };
  const credits: Credit[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { id, name, use, url } = item as Record<string, unknown>;
    if (typeof name !== "string" || !name.trim()) continue;
    credits.push({
      id: typeof id === "string" && id ? id : name,
      name: name.trim(),
      use: typeof use === "string" ? use.trim() : "",
      url: typeof url === "string" ? url : "",
    });
  }
  return { state: "listed", credits };
}

/** One line of credit. With an https link the whole row opens it. */
function CreditRow({ title, detail, url }: { title: string; detail?: string; url?: string | null }) {
  const linked = isHttps(url);
  return (
    <Pressable
      style={styles.row}
      onPress={() => openSafely(url)}
      disabled={!linked}
      accessibilityRole={linked ? "link" : "text"}
    >
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{title}</Text>
        {!!detail && <Text style={styles.rowDetail}>{detail}</Text>}
      </View>
      {linked && <Text style={styles.chevron}>›</Text>}
    </Pressable>
  );
}

/**
 * "Data sources and licences": where the data comes from (the app's own credits and the
 * ones the team's server reports), the open-source packages inside the app, and the app's
 * own licence. Opened from Menu → About.
 */
export default function DataSourcesPanel({ visible, onClose, bottomInset = 0, serverConfigured }: Props) {
  const [server, setServer] = useState<ServerCredits>({ state: "asking" });

  // Asked afresh each time the sheet opens. A build with no server asks nobody.
  useEffect(() => {
    if (!visible) return;
    if (!serverConfigured) {
      setServer({ state: "no-server" });
      return;
    }
    let current = true;
    setServer({ state: "asking" });
    fetchVersion()
      .then((v) => {
        if (current) setServer(readCredits(v?.credits));
      })
      .catch(() => {
        if (current) setServer({ state: "unsaid" });
      });
    return () => {
      current = false;
    };
  }, [visible, serverConfigured]);

  // The package list is read the first time the sheet opens, not when the app starts.
  const licencesRef = useRef<Licences | null>(null);
  if (visible && !licencesRef.current) licencesRef.current = require("../licences.json") as Licences;
  const licences = licencesRef.current;

  const header = (
    <>
      <Text style={styles.section}>Data</Text>
      {FIXED_CREDITS.map((c) => (
        <CreditRow key={c.text} title={c.text} url={c.url} />
      ))}

      <Text style={styles.section}>From your team's server</Text>
      {server.state === "no-server" && <Text style={styles.hint}>{NO_SERVER_MESSAGE}</Text>}
      {server.state === "asking" && <Text style={styles.hint}>Asking your team's server…</Text>}
      {server.state === "unsaid" && (
        <Text style={styles.hint}>
          This server did not say which providers it uses. Ask whoever runs it.
        </Text>
      )}
      {server.state === "listed" &&
        (server.credits.length === 0 ? (
          <Text style={styles.hint}>This server says it uses no outside data providers.</Text>
        ) : (
          // The position is part of the key: the list is the server's, and may repeat an id.
          server.credits.map((c, i) => (
            <CreditRow key={`${i}:${c.id}`} title={c.name} detail={c.use} url={c.url} />
          ))
        ))}

      <Text style={styles.section}>Open-source software</Text>
      <Text style={styles.hint}>
        {licences?.basis === "installed"
          ? "This app is built with these open-source packages."
          : "This app contains these open-source packages."}{" "}
        Tap one to open its project page, which has the full licence.
      </Text>
    </>
  );

  const footer = (
    <>
      <Text style={styles.section}>This app</Text>
      <Text style={styles.hint}>
        {APP_NAME} is open-source software under the {APP_LICENCE} licence.
      </Text>
    </>
  );

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} />
      <View style={[styles.card, { paddingBottom: 28 + bottomInset }]}>
        <View style={styles.headerRow}>
          <Text style={styles.cardTitle}>ℹ️ Data sources and licences</Text>
          <Pressable onPress={onClose} hitSlop={12} accessibilityRole="button" accessibilityLabel="Close">
            <Text style={styles.close}>✕</Text>
          </Pressable>
        </View>
        <FlatList
          data={licences?.packages ?? []}
          keyExtractor={(p) => `${p.name}@${p.version}`}
          ListHeaderComponent={header}
          ListFooterComponent={footer}
          renderItem={({ item }) => (
            <CreditRow title={`${item.name} ${item.version}`} detail={item.licence} url={item.url} />
          )}
        />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: color.surface.scrimSoft },
  card: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    maxHeight: "85%",
    backgroundColor: color.surface.base,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    paddingHorizontal: 18,
    paddingTop: 14,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  cardTitle: { fontSize: 18, fontWeight: "700", color: color.text.primary },
  close: { fontSize: 18, color: color.text.muted, paddingHorizontal: 4 },
  section: {
    fontSize: 12,
    fontWeight: "700",
    color: color.text.faint,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginTop: 16,
    marginBottom: 6,
  },
  hint: { fontSize: 12.5, color: color.text.muted, lineHeight: 17 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.surface.hairline,
  },
  rowText: { flex: 1 },
  rowTitle: { fontSize: 14, color: color.text.secondary, lineHeight: 19 },
  rowDetail: { fontSize: 12.5, color: color.text.muted, marginTop: 2 },
  chevron: { fontSize: 18, color: color.text.link, paddingLeft: 10 },
});
