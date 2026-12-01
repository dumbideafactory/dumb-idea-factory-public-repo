import React from "react";
import { Modal, View, Text, StyleSheet, Pressable, ScrollView } from "react-native";
import { color } from "../theme";

export interface WhatsNewSection {
  label: string; // "App" / "Server"
  notes: string[];
}

interface Props {
  visible: boolean;
  version: string;
  sections: WhatsNewSection[];
  onDone: () => void;
}

function Bullet({ text }: { text: string }) {
  return (
    <View style={styles.bulletRow}>
      <Text style={styles.bulletIcon}>•</Text>
      <Text style={styles.bulletText}>{text}</Text>
    </View>
  );
}

/**
 * "What's New" card shown once after an app or server version the user hasn't seen.
 * Mirrors the Onboarding card so the two read as one family. When both the app and
 * the server changed, notes are grouped under labelled sections.
 */
export default function WhatsNew({ visible, version, sections, onDone }: Props) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onDone}>
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <Text style={styles.emoji}>✨</Text>
          <Text style={styles.title}>What's new</Text>
          <Text style={styles.version}>Version {version}</Text>
          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
          >
            {sections.map((s) => (
              <View key={s.label} style={styles.section}>
                {sections.length > 1 && (
                  <Text style={styles.sectionLabel}>{s.label}</Text>
                )}
                {s.notes.map((n, i) => (
                  <Bullet key={`${s.label}-${i}`} text={n} />
                ))}
              </View>
            ))}
          </ScrollView>
          <Pressable
            style={styles.cta}
            onPress={onDone}
            accessibilityRole="button"
            accessibilityLabel="Dismiss what's new"
          >
            <Text style={styles.ctaText}>Got it</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: color.surface.scrimBackdrop,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  card: {
    backgroundColor: color.surface.base,
    borderRadius: 20,
    paddingHorizontal: 22,
    paddingVertical: 26,
    width: "100%",
    maxWidth: 400,
    shadowColor: "#000",
    shadowOpacity: 0.25,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 10,
  },
  emoji: { fontSize: 40, textAlign: "center" },
  title: {
    fontSize: 22,
    fontWeight: "800",
    color: color.text.primary,
    textAlign: "center",
    marginTop: 6,
  },
  version: {
    fontSize: 13,
    color: color.text.muted,
    textAlign: "center",
    marginTop: 2,
    marginBottom: 14,
  },
  scroll: { maxHeight: 320 },
  scrollContent: { paddingBottom: 4 },
  section: { marginBottom: 10 },
  sectionLabel: {
    fontSize: 12,
    fontWeight: "700",
    color: color.text.faint,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginBottom: 6,
  },
  bulletRow: { flexDirection: "row", alignItems: "flex-start", marginBottom: 10 },
  bulletIcon: {
    fontSize: 15,
    color: color.brand.accent,
    width: 18,
    textAlign: "center",
    lineHeight: 20,
  },
  bulletText: { flex: 1, fontSize: 15, color: color.text.secondary, lineHeight: 20 },
  cta: {
    backgroundColor: color.brand.accent,
    borderRadius: 14,
    paddingVertical: 13,
    alignItems: "center",
    marginTop: 12,
  },
  ctaText: { color: color.text.onAccent, fontSize: 16, fontWeight: "700" },
});
