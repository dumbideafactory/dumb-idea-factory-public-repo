import React, { useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  Modal,
  ScrollView,
  ActivityIndicator,
  TextInput,
  Alert,
} from "react-native";
import { CannonballDriver, DriverStat } from "../useCannonballTracker";
import { resolveContactByPhone, pickContact } from "../contacts";
import { fmtMph, formatDuration } from "../format";
import { color } from "../theme";
import { confirmDriverSwitch } from "./CannonballPanel";

interface Props {
  visible: boolean;
  onClose: () => void;
  /** Home-indicator safe-area inset, passed from the screen (Modal breaks context). */
  bottomInset?: number;
  drivers: CannonballDriver[];
  /** A run is under way: Drive and Remove then ask first (see below). */
  runActive: boolean;
  onAddDriver: (name: string, phone: string | null, fromContact: boolean) => string;
  onRemoveDriver: (id: string) => void;
  onSetCurrentDriver: (id: string) => void;
  /** This build can look drivers up in the phone's contacts (contacts.ts). Off by default. */
  contactsLookup?: boolean;
}

function DStat({ value, label }: { value: string; label: string }) {
  return (
    <View style={styles.dStat}>
      <Text style={styles.dStatValue} numberOfLines={1} maxFontSizeMultiplier={1.3}>
        {value}
      </Text>
      <Text style={styles.dStatSub}>{label}</Text>
    </View>
  );
}

function DriverStatRow({ label, stat }: { label: string; stat: DriverStat | null }) {
  return (
    <View style={styles.dStatBlock}>
      <Text style={styles.dStatRowLabel}>{label}</Text>
      <View style={styles.dStatGrid}>
        <DStat value={stat ? `${stat.miles.toFixed(1)} mi` : "—"} label="Miles" />
        <DStat value={stat ? fmtMph(stat.avgMph) : "—"} label="Avg" />
        <DStat
          value={stat && stat.maxMph > 0 ? fmtMph(Math.round(stat.maxMph)) : "—"}
          label="High"
        />
        <DStat value={stat ? formatDuration(stat.elapsedSec) : "—"} label="Time" />
      </View>
    </View>
  );
}

/**
 * Standalone Driver Info screen for the Cannonball roster — its own top-level modal
 * (opened from Menu → Driver Info or the Cannonball panel's "Change" link), NOT nested
 * inside another modal (iOS won't present a modal over a presented one). Add a driver
 * by first name (in a build with the contacts lookup, also by phone number or from
 * Contacts), tap Drive to put someone behind the wheel, and read each driver's Overall +
 * last-leg stats. Wired to the Cannonball tracker's roster + segment log.
 */
export default function DriversPanel({
  visible,
  onClose,
  bottomInset = 0,
  drivers,
  runActive,
  onAddDriver,
  onRemoveDriver,
  onSetCurrentDriver,
  contactsLookup = false,
}: Props) {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  // During a run these two are not a single tap: Drive ends one driver's leg, begins the
  // next and changes the name on the live map (the same question as the Cannonball panel's
  // chips, from the same helper), and Remove sits a few points from it. Removing the
  // driver at the wheel also leaves nobody driving. Outside a run both act at once.
  function handleDrive(driver: CannonballDriver) {
    if (!runActive) return onSetCurrentDriver(driver.id);
    confirmDriverSwitch(driver.name, () => onSetCurrentDriver(driver.id));
  }

  function handleRemove(driver: CannonballDriver) {
    if (!runActive) return onRemoveDriver(driver.id);
    Alert.alert(
      `Remove ${driver.name}?`,
      driver.isCurrent ? "Nobody will be marked as driving." : "They come off the crew list.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Remove", style: "destructive", onPress: () => onRemoveDriver(driver.id) },
      ]
    );
  }

  async function add(fromPicker: boolean) {
    setBusy(true);
    setNote(null);
    try {
      if (fromPicker) {
        const c = await pickContact();
        if (!c) return; // cancelled
        if (c.denied) {
          setNote("Contacts permission denied — add by phone or name instead.");
          return;
        }
        onAddDriver(c.name ?? c.phone ?? "Driver", c.phone, c.fromContact);
      } else {
        const raw = input.trim();
        if (!raw) return;
        const digits = raw.replace(/\D/g, "");
        // Without the lookup a driver is added exactly as typed.
        if (contactsLookup && digits.length >= 3) {
          const r = await resolveContactByPhone(raw);
          if (r.denied) setNote("Added by number — contacts permission was denied.");
          onAddDriver(r.name ?? raw, r.phone ?? raw, r.fromContact);
        } else {
          onAddDriver(raw, null, false);
        }
        setInput("");
      }
    } catch {
      setNote("Couldn't add that driver.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} />
      <View style={[styles.card, { paddingBottom: 28 + bottomInset }]}>
        <ScrollView keyboardShouldPersistTaps="handled">
          <View style={styles.headerRow}>
            <Text style={styles.cardTitle}>👥 Driver Info</Text>
            <Pressable onPress={onClose} hitSlop={12}>
              <Text style={styles.close}>✕</Text>
            </Pressable>
          </View>
          <Text style={styles.subtitle}>
            {contactsLookup
              ? "Add by phone — resolves to a contact name when possible. "
              : "Add each driver by first name. "}
            Tap Drive to put someone behind the wheel; stats track each driver's legs.
          </Text>

          <View style={styles.addRow}>
            <TextInput
              style={styles.input}
              placeholder={contactsLookup ? "Phone number or name" : "First name"}
              placeholderTextColor={color.text.muted}
              value={input}
              onChangeText={setInput}
              autoCapitalize="words"
              editable={!busy}
              returnKeyType="done"
              onSubmitEditing={() => add(false)}
            />
            <Pressable
              style={[styles.addBtn, busy && styles.btnDim]}
              disabled={busy}
              onPress={() => add(false)}
              accessibilityRole="button"
              accessibilityLabel="Add driver"
            >
              <Text style={styles.addBtnText}>Add</Text>
            </Pressable>
          </View>
          {contactsLookup && (
            <Pressable
              style={[styles.pickBtn, busy && styles.btnDim]}
              disabled={busy}
              onPress={() => add(true)}
              accessibilityRole="button"
              accessibilityLabel="Pick a driver from contacts"
            >
              {busy ? (
                <ActivityIndicator color={color.text.accentDeep} />
              ) : (
                <Text style={styles.pickText}>📇 Pick from contacts</Text>
              )}
            </Pressable>
          )}
          {note && <Text style={styles.note}>{note}</Text>}

          {drivers.length === 0 ? (
            <Text style={styles.hint}>
              No drivers yet. Add the crew so you can hand off the wheel and track each
              person's miles, average speed, and top speed.
            </Text>
          ) : (
            drivers.map((d) => (
              <View key={d.id} style={styles.driverCard}>
                <View style={styles.driverHead}>
                  <Text style={styles.driverName} numberOfLines={1}>
                    {d.isCurrent ? "🟢 " : ""}
                    {d.name}
                  </Text>
                  <View style={styles.driverActions}>
                    {!d.isCurrent && (
                      <Pressable
                        style={styles.driveBtn}
                        // The button draws 27 points high; the slop makes the touch
                        // area 45 without moving anything on screen.
                        hitSlop={{ top: 9, bottom: 9, left: 4, right: 4 }}
                        onPress={() => handleDrive(d)}
                        accessibilityRole="button"
                        accessibilityLabel={`Make ${d.name} the driver`}
                      >
                        <Text style={styles.driveBtnText}>Drive</Text>
                      </Pressable>
                    )}
                    <Pressable
                      // 45 points of touch height; 6 at the sides keeps it clear of Drive.
                      hitSlop={{ top: 15, bottom: 15, left: 6, right: 6 }}
                      onPress={() => handleRemove(d)}
                      accessibilityRole="button"
                      accessibilityLabel={`Remove ${d.name}`}
                    >
                      <Text style={styles.removeText}>Remove</Text>
                    </Pressable>
                  </View>
                </View>
                {d.isCurrent && <Text style={styles.drivingTag}>Driving now</Text>}
                <DriverStatRow
                  label="Overall"
                  stat={
                    d.overall.miles > 0 || d.overall.elapsedSec > 0 ? d.overall : null
                  }
                />
                <DriverStatRow label="Last leg" stat={d.last} />
              </View>
            ))
          )}
        </ScrollView>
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
  subtitle: { fontSize: 12.5, color: color.text.muted, marginTop: 4, marginBottom: 12 },
  hint: { fontSize: 12.5, color: color.text.muted, lineHeight: 17, marginTop: 12 },
  btnDim: { opacity: 0.6 },
  addRow: { flexDirection: "row", gap: 8 },
  input: {
    flex: 1,
    height: 44,
    borderRadius: 10,
    paddingHorizontal: 12,
    fontSize: 15,
    color: color.text.primary,
    backgroundColor: color.surface.alt,
  },
  addBtn: {
    paddingHorizontal: 18,
    borderRadius: 10,
    backgroundColor: color.brand.accentDeep,
    alignItems: "center",
    justifyContent: "center",
  },
  addBtnText: { fontSize: 15, fontWeight: "700", color: color.text.onAccent },
  pickBtn: {
    marginTop: 8,
    paddingVertical: 11,
    borderRadius: 10,
    backgroundColor: color.surface.alt,
    alignItems: "center",
  },
  pickText: { fontSize: 13, fontWeight: "700", color: color.text.accentDeep },
  note: { fontSize: 12.5, color: color.text.danger, marginTop: 8 },
  driverCard: {
    marginTop: 12,
    padding: 12,
    borderRadius: 12,
    backgroundColor: color.surface.alt,
  },
  driverHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  driverName: { flex: 1, fontSize: 15, fontWeight: "700", color: color.text.primary },
  driverActions: { flexDirection: "row", alignItems: "center", gap: 12 },
  driveBtn: {
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 8,
    backgroundColor: color.brand.accentDeep,
  },
  driveBtnText: { fontSize: 12.5, fontWeight: "700", color: color.text.onAccent },
  removeText: { fontSize: 12.5, fontWeight: "600", color: color.text.danger },
  drivingTag: {
    fontSize: 11.5,
    color: color.status.success,
    fontWeight: "700",
    marginTop: 2,
  },
  dStatBlock: { marginTop: 10 },
  dStatRowLabel: {
    fontSize: 11,
    fontWeight: "700",
    color: color.text.faint,
    textTransform: "uppercase",
    letterSpacing: 0.4,
    marginBottom: 4,
  },
  dStatGrid: { flexDirection: "row", justifyContent: "space-between" },
  dStat: { flex: 1, alignItems: "flex-start" },
  dStatValue: {
    fontSize: 15,
    fontWeight: "800",
    color: color.text.primary,
    fontVariant: ["tabular-nums"],
  },
  dStatSub: { fontSize: 11, color: color.text.muted, marginTop: 1 },
});
