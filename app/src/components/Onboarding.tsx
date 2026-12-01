import React from "react";
import { Modal, View, Text, StyleSheet, Pressable, ScrollView } from "react-native";
import { APP_NAME } from "../config";
import { color } from "../theme";

interface Props {
  visible: boolean;
  onDone: () => void; // the phone asks for location and notifications after this (see App)
}

function Bullet({ icon, text }: { icon: string; text: string }) {
  return (
    <View style={styles.bulletRow}>
      <Text style={styles.bulletIcon}>{icon}</Text>
      <Text style={styles.bulletText}>{text}</Text>
    </View>
  );
}

/** First-run explainer that primes permissions after the user understands why. */
export default function Onboarding({ visible, onDone }: Props) {
  return (
    <Modal visible={visible} transparent animationType="fade">
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <Text style={styles.emoji}>🛩️</Text>
          <Text style={styles.title}>Welcome to {APP_NAME}</Text>
          {/* Scrolls on a small phone, so the button below always stays on screen. */}
          <ScrollView style={styles.scroll}>
            <View style={styles.bullets}>
              <Bullet
                icon="📍"
                text="See live aircraft within a radius you set around your location."
              />
              <Bullet
                icon="✈︎"
                text="Tap any aircraft for altitude, speed, route, and a photo."
              />
              <Bullet
                icon="🔔"
                text="Get alerted when military or police aircraft come into range."
              />
              <Bullet
                icon="🧭"
                text="Set a destination to overlay your driving route."
              />
              <Bullet
                icon="🏁"
                text="Time a long trip by driver. With Share live on, the car's position goes to your team's server, which can show it on a public map."
              />
            </View>
            <Text style={styles.perm}>
              Next, your phone asks whether {APP_NAME} may use your location and send
              notifications. Your position goes to the server this app was built for (the
              one your team runs) to look up aircraft, routes and road conditions near you.
              It is sent all the time only during a trip with Share live on, or while
              background alerts are on, and you can switch either off whenever you like.
              Starting a trip or background alerts asks for “Always”, so they keep working
              with the screen off. All of it can be changed in Settings.
            </Text>
            {/* One line of DISCLAIMER.md, at the root of the repository. */}
            <Text style={styles.fine}>
              An independent, open-source app, not affiliated with any event, film or data
              provider. Always obey traffic laws.
            </Text>
          </ScrollView>
          <Pressable
            style={styles.cta}
            onPress={onDone}
            accessibilityRole="button"
            accessibilityLabel="Get started"
          >
            <Text style={styles.ctaText}>Get started</Text>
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
  emoji: { fontSize: 44, textAlign: "center" },
  title: {
    fontSize: 22,
    fontWeight: "800",
    color: color.text.primary,
    textAlign: "center",
    marginTop: 8,
    marginBottom: 16,
  },
  scroll: { maxHeight: 320 },
  bullets: { gap: 12 },
  bulletRow: { flexDirection: "row", alignItems: "flex-start" },
  bulletIcon: { fontSize: 18, width: 28, textAlign: "center" },
  bulletText: { flex: 1, fontSize: 15, color: color.text.secondary, lineHeight: 20 },
  perm: {
    fontSize: 12.5,
    color: color.text.muted,
    marginTop: 18,
    marginBottom: 10,
    lineHeight: 17,
  },
  fine: {
    fontSize: 12,
    color: color.text.muted,
    marginBottom: 18,
    lineHeight: 16,
  },
  cta: {
    backgroundColor: color.brand.accent,
    borderRadius: 14,
    paddingVertical: 13,
    alignItems: "center",
  },
  ctaText: { color: color.text.onAccent, fontSize: 16, fontWeight: "700" },
});
