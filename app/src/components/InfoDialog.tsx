import React from "react";
import { Modal, View, Text, StyleSheet, Pressable, ScrollView } from "react-native";
import { color } from "../theme";

interface Props {
  visible: boolean;
  title: string;
  emoji?: string;
  children: React.ReactNode;
  onClose: () => void;
  cta?: string;
}

/**
 * Generic explanation dialog — a centered card over a scrim, mirroring the WhatsNew
 * card so popups read as one family. Used for tap-to-explain affordances (e.g. the
 * Routes score breakdown). Pass arbitrary content as children.
 */
export default function InfoDialog({
  visible,
  title,
  emoji,
  children,
  onClose,
  cta = "Got it",
}: Props) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        {/* Stop touches inside the card from closing the dialog. */}
        <Pressable style={styles.card} onPress={() => {}}>
          {emoji ? <Text style={styles.emoji}>{emoji}</Text> : null}
          <Text style={styles.title}>{title}</Text>
          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
          >
            {children}
          </ScrollView>
          <Pressable
            style={styles.cta}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={`Dismiss ${title}`}
          >
            <Text style={styles.ctaText}>{cta}</Text>
          </Pressable>
        </Pressable>
      </Pressable>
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
    marginBottom: 14,
  },
  scroll: { maxHeight: 380 },
  scrollContent: { paddingBottom: 4 },
  cta: {
    backgroundColor: color.brand.accent,
    borderRadius: 14,
    paddingVertical: 13,
    alignItems: "center",
    marginTop: 12,
  },
  ctaText: { color: color.text.onAccent, fontSize: 16, fontWeight: "700" },
});
