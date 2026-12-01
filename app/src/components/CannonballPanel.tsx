import React, { useRef, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  Modal,
  ScrollView,
  ActivityIndicator,
  Switch,
  Alert,
  Platform,
  Share,
} from "react-native";
import type { AlertButton } from "react-native";
import {
  CannonballStats,
  CannonballRouteEta,
  CannonballDriver,
} from "../useCannonballTracker";
import { publicDriverName } from "../cannonballUplink";
import type { UplinkStatus } from "../cannonballUplink";
import { errText, logEvent, prepareLogShare } from "../cannonballLog";
import { CANNONBALL_DESTINATION } from "../config";
import { fmtMph, fmtArrivalTime, formatDuration } from "../format";
import { color, hit, maxFontScale, radius } from "../theme";

interface Props {
  visible: boolean;
  onClose: () => void;
  /** Home-indicator safe-area inset, passed from the screen (Modal breaks context). */
  bottomInset?: number;
  stats: CannonballStats;
  onStart: () => Promise<{ ok: boolean; error?: string }>;
  onStop: () => void;
  onReset: () => void;
  /** Open the Routes panel so the user can build the 3 NYC→LA routes. */
  onOpenRoutes: () => void;
  /** Open the standalone Driver Info screen (adding, removing, per-driver stats). */
  onOpenDrivers: () => void;
  /** Open the Time & Fuel Planner (predicted finish per route). */
  onOpenPlanner: () => void;
  /** Public live-map upload: the switch, what the server last said, the queue. */
  live: UplinkStatus;
  /** Flip the "Share live" switch. */
  onToggleLive: (on: boolean) => void;
  /** "Driving now" picker: put this roster driver at the wheel. */
  onSetCurrentDriver: (id: string) => void;
  /** "Driving now" picker: add a driver to the roster. Returns the new driver's id. */
  onAddDriver: (name: string, phone: string | null, fromContact: boolean) => string;
  /** False in a build that was made without a server address: sharing is then not on offer. */
  serverConfigured?: boolean;
}

/** Opens a question: the system alert, or (iOS only) the system prompt with a text field. */
export type Ask = (
  title: string,
  message: string,
  buttons: AlertButton[],
  textPrompt?: boolean
) => void;

const openAlert: Ask = (title, message, buttons, textPrompt) => {
  if (textPrompt) Alert.prompt(title, message, buttons, "plain-text");
  else Alert.alert(title, message, buttons);
};

// Two presses closer together than this are one tap that landed twice.
const DOUBLE_TAP_MS = 800;

/**
 * `ask` for a screen whose buttons ask before they act. iOS shows every alert in a window
 * of its own, so a double tap would stack two copies of the question, and the second would
 * still be there after the first was answered. A question asked less than DOUBLE_TAP_MS
 * after one that has not been answered yet is ignored instead. This is a time, not a flag:
 * whatever happens to an alert, no button can stay dead for longer than that.
 */
function useAskOnce(): Ask {
  const lastAskAt = useRef(0);
  return (title, message, buttons, textPrompt) => {
    const now = Date.now();
    if (Math.abs(now - lastAskAt.current) < DOUBLE_TAP_MS) return;
    lastAskAt.current = now;
    openAlert(
      title,
      message,
      buttons.map((button) => ({
        ...button,
        onPress: (value?: string) => {
          lastAskAt.current = 0; // answered: the next question may follow at once
          // (The cast: the type also allows a login/password prompt, which is never used.)
          (button.onPress as ((text?: string) => void) | undefined)?.(value);
        },
      })),
      textPrompt
    );
  };
}

/**
 * The question before the wheel changes hands during a run: it ends one driver's leg,
 * begins the next and changes the name on the live map, so it is never a single tap.
 * One wording for the panel's "Driving now" chips and the Driver Info screen.
 */
export function confirmDriverSwitch(
  name: string,
  onConfirm: () => void,
  ask: Ask = openAlert
): void {
  ask(`Switch driver to ${name}?`, "Their leg starts now.", [
    { text: "Cancel", style: "cancel" },
    { text: "Switch", isPreferred: true, onPress: onConfirm },
  ]);
}

/**
 * The one status line under the "Share live" switch. Exported for unit tests.
 * `now` is passed in so the "sent N s ago" count is testable; `runActive` says whether a
 * run is under way on this phone.
 */
export function liveStatusText(live: UplinkStatus, now: number, runActive = false): string {
  if (!live.enabled) {
    // "Off" has to mean that the server knows. Until its "hide" message has been accepted
    // the live map still shows the car where it last was.
    if (live.hideFailed) return "Off — hide not sent. Switch on, then off.";
    if (live.hidePending || live.lastError) return "Off — hide not sent yet, retrying";
    return "Off";
  }
  // A failing upload outranks what the server last said: that answer is going stale.
  if (live.lastError) return `Not sending — ${live.queued} queued, retrying`;
  switch (live.pub) {
    case "unapproved":
      return `Waiting for approval — code ${live.code}`;
    case "armed":
      // Before a run this is the state to see at the garage. With a run under way it
      // means the server has no public run for it yet.
      return runActive ? "Armed — not on the map yet" : "Armed — goes live at the garage";
    case "live": {
      if (live.lastOkAt == null) return "Live on site";
      const ago = Math.max(0, Math.round((now - live.lastOkAt) / 1000));
      return `Live on site — sent ${ago} s ago`;
    }
    case "hidden":
      return "Hidden";
    case "finished":
      return "Finished";
    case "off":
      return "Live map off on server";
    default:
      // Switched on, but the server has not answered yet.
      return "Connecting…";
  }
}

/**
 * "Share log": put the phone's activity log (every day of it, oldest first, in one file)
 * in front of the iOS share sheet: AirDrop, Files, Mail. The log never leaves the phone
 * otherwise. Exported for unit tests.
 */
export async function shareActivityLog(code: string): Promise<void> {
  if (Platform.OS !== "ios") {
    Alert.alert("Share log", "Sharing the activity log works on iPhone only.");
    return;
  }
  const file = await prepareLogShare(code);
  if (!file) {
    Alert.alert("No activity log yet", "Nothing has been written to it on this phone yet.");
    return;
  }
  try {
    const result = await Share.share({ url: file.uri }, { subject: file.name });
    logEvent("log-shared", {
      action: result?.action ?? null,
      activity: result?.activityType ?? null,
    });
  } catch (e) {
    logEvent("log-shared", { err: errText(e) });
    Alert.alert("Couldn't share the log", "Try again in a moment.");
  }
}

/** Clock time to the second: at the garage the check is "within 30 seconds". */
function fmtClockSeconds(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

/**
 * The line under the live status that says whether the server has this run's Start press
 * (it begins the public run from it). Null when there is nothing to say: no run, sharing
 * off, or the answer is not known (the app was restarted since). Exported for unit tests.
 *
 * The time it shows is the run's own start (`startedAt`, the press the server stored),
 * never the time of the server's answer: that answer can come minutes later (no signal
 * in the garage) or again hours later (sharing switched off and on), and a time on this
 * line is read as the time the public clock started.
 */
export function startNoteText(
  live: UplinkStatus,
  active: boolean,
  startedAt: number | null = null
): string | null {
  if (!active || !live.enabled) return null;
  if (live.startAckAt != null) {
    return startedAt != null
      ? `Start ${fmtClockSeconds(startedAt)} — registered by server`
      : "Start registered by server";
  }
  return live.startPending ? "Start not registered yet — still sending" : null;
}

/**
 * The body of the Start confirmation: the time, who drives first, what the live map will
 * do with this run, and when the clock starts. Exported for unit tests; `now` is passed
 * in. `hasCrew` is false while no driver has been added yet.
 */
export function startConfirmText(
  driverName: string | null,
  live: UplinkStatus,
  now: number,
  hasCrew = true
): string {
  const noDriver = hasCrew
    ? "First driver: not set. Cancel and tap a name under “Driving now”."
    : "First driver: not set. Cancel and add one under “Driving now”.";
  return [
    `Time now: ${fmtArrivalTime(now)}`,
    driverName ? `First driver: ${driverName}` : noDriver,
    live.enabled
      ? `Live map: ${liveStatusText(live, now)}`
      : "Live map: off. This run will not be shown.",
    // "Time now" is when this check opened. The run is stamped when it is confirmed.
    "The clock starts when you confirm.",
  ].join("\n");
}

function StatTile({ value, unit, label }: { value: string; unit?: string; label: string }) {
  return (
    <View style={styles.tile}>
      <Text style={styles.tileValue} maxFontSizeMultiplier={1.3} numberOfLines={1}>
        {value}
        {unit ? <Text style={styles.tileUnit}> {unit}</Text> : null}
      </Text>
      <Text style={styles.tileLabel}>{label}</Text>
    </View>
  );
}

// Exported for unit tests (regression guard: eliminated routes gray out, not
// strikethrough).
export function RouteRow({
  route,
  onOpenRoutes,
}: {
  route: CannonballRouteEta;
  onOpenRoutes: () => void;
}) {
  const dim = route.eliminated || !route.built;
  return (
    <View style={styles.routeRow}>
      <View
        style={[
          styles.routeDot,
          { backgroundColor: route.color },
          dim && styles.dotDim,
        ]}
      />
      <View style={styles.routeText}>
        <Text
          style={[styles.routeName, dim && styles.routeNameDim]}
          numberOfLines={1}
        >
          {route.name}
        </Text>
        {!route.built ? (
          <Pressable onPress={onOpenRoutes} hitSlop={6}>
            <Text style={styles.routeNotBuilt}>Not built — tap to build</Text>
          </Pressable>
        ) : route.eliminated ? (
          <Text style={styles.routeTag}>Off-route — frozen</Text>
        ) : (
          <Text style={styles.routeSub}>
            {route.remainingMiles != null
              ? `${route.remainingMiles.toFixed(0)} mi to go`
              : "—"}
            {(() => {
              // Conditions tag relative to the other routes (ETA already tilted). Hidden
              // when ~1 so a no-data run reads exactly like before.
              const t = route.conditionsTilt ?? 1;
              return t > 1.03 ? " · heavier" : t < 0.97 ? " · lighter" : "";
            })()}
          </Text>
        )}
      </View>
      <Text
        style={[styles.routeEta, dim && styles.routeEtaDim]}
        maxFontSizeMultiplier={1.3}
      >
        {route.built ? fmtArrivalTime(route.etaEpochMs) : "—"}
      </Text>
    </View>
  );
}

export default function CannonballPanel({
  visible,
  onClose,
  bottomInset = 0,
  stats,
  onStart,
  onStop,
  onReset,
  onOpenRoutes,
  onOpenDrivers,
  onOpenPlanner,
  live,
  onToggleLive,
  onSetCurrentDriver,
  onAddDriver,
  serverConfigured = true,
}: Props) {
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // True from a confirmed Start until the tracker has answered. A ref, because two
  // confirmations can be answered before the first has re-rendered the button as busy.
  const startingRef = useRef(false);
  // Every question this panel asks goes through this, so a double tap opens it once.
  const ask = useAskOnce();
  // True while the log is being put together for the share sheet (a double tap opens it once).
  const [sharingLog, setSharingLog] = useState(false);
  const sharingLogRef = useRef(false);

  async function handleShareLog() {
    if (sharingLogRef.current) return;
    sharingLogRef.current = true;
    setSharingLog(true);
    try {
      await shareActivityLog(live.code);
    } finally {
      sharingLogRef.current = false;
      setSharingLog(false);
    }
  }

  const currentDriver = stats.drivers.find((d) => d.isCurrent) ?? null;

  async function beginRun() {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setError(null);
    try {
      const res = await onStart();
      if (!res.ok) setError(res.error ?? "Couldn't start the trip.");
    } catch {
      setError("Couldn't start the trip.");
    } finally {
      // Always released, or one failed start would leave the Start button dead.
      startingRef.current = false;
      setStarting(false);
    }
  }

  // The start time is public and cannot be moved from the car afterwards, so Start asks
  // first and shows what it is about to begin: the time, who drives first, and whether
  // the live map will show the run (with one tap to switch sharing on if it is off).
  function handleStart() {
    const buttons: AlertButton[] = [{ text: "Cancel", style: "cancel" }];
    // The answer that starts a shared run is the emphasised one, but only when nothing is
    // missing: with no driver picked, the emphasis stays on Cancel (go back and pick one).
    const ready = currentDriver != null;
    // With no server in this build there is nothing to share with: one way to start.
    if (live.enabled || !serverConfigured) {
      buttons.push({ text: "Start now", isPreferred: ready, onPress: () => void beginRun() });
    } else {
      // Sharing was forgotten: one tap puts it right, and it is the answer that stands out.
      buttons.push({
        text: "Share live and start",
        isPreferred: ready,
        onPress: () => {
          onToggleLive(true);
          void beginRun();
        },
      });
      buttons.push({ text: "Start without sharing", onPress: () => void beginRun() });
    }
    ask(
      "Start the run now?",
      startConfirmText(currentDriver?.name ?? null, live, Date.now(), stats.drivers.length > 0),
      buttons
    );
  }

  // Stop and Reset sit side by side and neither can be undone (a stopped run cannot be
  // resumed; Start begins a new one), so a stray tap mid-run must not be enough.
  function handleStop() {
    if (!stats.active) return onStop();
    ask("Stop the run?", "Miles and time stop counting. Starting again begins a new run.", [
      { text: "Cancel", style: "cancel" },
      { text: "Stop", style: "destructive", onPress: onStop },
    ]);
  }

  // Reset during a run does more than zero the counters: it ends the run, so no more
  // positions go to the live map until Start is pressed again.
  function handleReset() {
    if (!stats.active) return onReset();
    ask(
      "Reset the run?",
      "This ends the run and clears miles and time. The live map stops until you press Start again.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Reset", style: "destructive", onPress: onReset },
      ]
    );
  }

  // Switching off hides the car and its run from the live map and throws away the
  // positions not yet sent, and the switch sits right under the driver row. So a stray
  // tap must not be enough whenever there is something to lose: a run on this phone
  // (active, or stopped and still shown: after the finish, switching off replaces the
  // public result with "paused"), anything still waiting to be sent, or a car the server
  // says is on the map. Until the answer the switch stays where it was, because its
  // value only changes when the tracker says so.
  function handleToggleLive(next: boolean) {
    // A build with no server could only queue positions that never leave the phone, and
    // then warn every few minutes that the upload is failing. Say why instead.
    if (next && !serverConfigured) {
      ask("No server in this build", "It was made without a server address, so it cannot share the trip.", [
        { text: "OK" },
      ]);
      return;
    }
    const somethingToLose =
      stats.active ||
      stats.startedAt != null ||
      live.queued > 0 ||
      live.pub === "live" ||
      live.pub === "finished";
    if (next || !somethingToLose) return onToggleLive(next);
    ask(
      "Hide the car?",
      "The live map stops showing this car and its run until Share live is back on. Positions not yet sent are dropped.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Hide", style: "destructive", onPress: () => onToggleLive(false) },
      ]
    );
  }

  // "Driving now": tap a name to put them at the wheel. Mid-run it asks first.
  function handlePickDriver(driver: CannonballDriver) {
    if (driver.isCurrent) return;
    if (!stats.active) return onSetCurrentDriver(driver.id);
    confirmDriverSwitch(driver.name, () => onSetCurrentDriver(driver.id), ask);
  }

  // A quick-added driver is stored under the name the live map will show for them (first
  // word, letters only, at most 16), so the chip and the public page always agree. A name
  // the map could only show as "Driver", or one it could not tell from a driver already
  // in the crew, is turned down with the reason.
  function addDriverNamed(raw: string | undefined) {
    const typed = (raw ?? "").trim();
    if (!typed) return;
    const name = publicDriverName(typed);
    // "Driver" is what the map falls back to when it cannot use a name (a digit in it, no
    // letters at all). Only someone who really typed that word gets it.
    if (name === "Driver" && typed.split(/\s+/)[0] !== "Driver") {
      Alert.alert(
        "Name not added",
        "Use a first name, letters only. It is what the live map shows."
      );
      return;
    }
    const same = stats.drivers
      .map((d) => publicDriverName(d.name))
      .find((existing) => existing.toLowerCase() === name.toLowerCase());
    if (same != null) {
      Alert.alert(
        "Name not added",
        `${same} is already in the crew. The live map shows first names only.`
      );
      return;
    }
    onAddDriver(name, null, false);
  }

  // The quick "Add" takes just a first name. It uses the system's own prompt, which sits
  // above the keyboard by itself; that prompt is iOS-only, and anywhere else the Driver
  // Info screen has the same field.
  function handleAddDriver() {
    if (Platform.OS !== "ios") return onOpenDrivers();
    ask(
      "Add a driver",
      "First name only: it is what the live map shows.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Add", isPreferred: true, onPress: (name?: string) => addDriverNamed(name) },
      ],
      true
    );
  }

  const anyUnbuilt = stats.routes.some((r) => !r.built);
  // If sharing is somehow on in a build with no server, the usual status says what is wrong.
  const liveText =
    serverConfigured || live.enabled
      ? liveStatusText(live, Date.now(), stats.active)
      : "Not available: this build has no server";
  // Red: an upload that is failing, or a "hide" that has failed to reach the server.
  const liveFailing = live.enabled
    ? live.lastError != null
    : live.hideFailed || live.lastError != null;
  const liveOnSite = live.enabled && !liveFailing && live.pub === "live";
  const startNote = startNoteText(live, stats.active, stats.startedAt);

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} />
      <View style={[styles.card, { paddingBottom: 28 + bottomInset }]}>
        <ScrollView>
          <View style={styles.headerRow}>
            <Text style={styles.cardTitle}>🏁 Cannonball</Text>
            <Pressable onPress={onClose} hitSlop={12}>
              <Text style={styles.close}>✕</Text>
            </Pressable>
          </View>
          <Text style={styles.subtitle}>
            Finish · {CANNONBALL_DESTINATION.name}, Redondo Beach
          </Text>

          {/* Live trip stats. */}
          <View style={styles.grid}>
            <StatTile value={stats.miles.toFixed(1)} unit="mi" label="Miles traveled" />
            <StatTile value={fmtMph(stats.avgMph)} label="Avg speed" />
            <StatTile value={fmtMph(stats.paceMph)} label="Current pace" />
            <StatTile value={formatDuration(stats.elapsedSec)} label="Elapsed" />
          </View>

          {/* Who is at the wheel, picked right here: one chip per driver (the highlighted
              one is driving), plus a quick Add. Removing a driver, the contacts lookup
              (when built in) and the per-driver stats stay in Driver Info. */}
          <View style={styles.sectionRow}>
            <Text style={[styles.section, styles.sectionInRow]} numberOfLines={1}>
              Driving now
            </Text>
            <Pressable
              style={styles.driverInfoBtn}
              onPress={onOpenDrivers}
              hitSlop={{ left: 12, right: 12 }}
              accessibilityRole="button"
              accessibilityLabel="Open Driver Info"
            >
              <Text style={styles.driverInfoLink} numberOfLines={1}>
                Driver Info ›
              </Text>
            </Pressable>
          </View>
          <View style={styles.driverChips}>
            {/* "+ Add" comes first so that it never moves. After the drivers it shifted one
                chip to the right with every name added, and the next tap in the same
                place landed on the driver just added instead. */}
            <Pressable
              style={styles.driverChip}
              onPress={handleAddDriver}
              accessibilityRole="button"
              accessibilityLabel="Add a driver"
            >
              <Text style={styles.driverChipAddText} numberOfLines={1}>
                + Add
              </Text>
            </Pressable>
            {stats.drivers.map((d) => (
              <Pressable
                key={d.id}
                style={[styles.driverChip, d.isCurrent && styles.driverChipCurrent]}
                onPress={() => handlePickDriver(d)}
                accessibilityRole="button"
                accessibilityState={{ selected: d.isCurrent }}
                accessibilityLabel={
                  d.isCurrent ? `${d.name}, driving now` : `Make ${d.name} the driver`
                }
              >
                <Text
                  style={[styles.driverChipText, d.isCurrent && styles.driverChipTextCurrent]}
                  numberOfLines={1}
                >
                  {d.name}
                </Text>
              </Pressable>
            ))}
          </View>
          {!currentDriver && (
            <Text style={styles.driverHint}>
              {stats.drivers.length === 0
                ? "No drivers yet. Add the crew by first name."
                : "No driver set. Tap who is driving."}
            </Text>
          )}

          {/* Public live map. Off until switched on here; off again hides the car. Every
              line is single-line and shrinks to fit: wrapped labels have bitten this app.
              Each also carries the text-size ceiling itself (the app-wide default set on
              Text.defaultProps does not reach a function component): without it, at the
              larger accessibility sizes these lines would be cut off with an ellipsis. */}
          <Text style={styles.section}>Live map</Text>
          <View style={styles.liveRow}>
            <Text
              style={styles.liveLabel}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.8}
              maxFontSizeMultiplier={maxFontScale.default}
            >
              Share live
            </Text>
            <Switch
              value={live.enabled}
              onValueChange={handleToggleLive}
              trackColor={{ true: color.brand.accentDeep, false: color.control.trackOff }}
              accessibilityLabel="Share live"
            />
          </View>
          <Text
            style={[
              styles.liveStatus,
              liveFailing && styles.liveStatusFailing,
              liveOnSite && styles.liveStatusOnSite,
            ]}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.75}
            maxFontSizeMultiplier={maxFontScale.default}
          >
            {liveText}
          </Text>
          {/* After a confirmed Start: has the server got the Start press yet? */}
          {startNote != null && (
            <Text
              style={[
                styles.liveStatus,
                styles.liveStartNote,
                live.startAckAt != null && styles.liveStatusOnSite,
              ]}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.75}
              maxFontSizeMultiplier={maxFontScale.default}
            >
              {startNote}
            </Text>
          )}
          <Text
            style={styles.liveCode}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.75}
            maxFontSizeMultiplier={maxFontScale.default}
          >
            Device code {live.code || "—"}
          </Text>

          {/* Per-route ETAs to the Portofino. */}
          <Text style={styles.section}>Route ETAs</Text>
          {stats.routes.length === 0 ? (
            <Text style={styles.hint}>
              Build the three NYC→LA routes to see a live ETA for each.
            </Text>
          ) : (
            stats.routes.map((r) => (
              <RouteRow key={r.id} route={r} onOpenRoutes={onOpenRoutes} />
            ))
          )}
          {anyUnbuilt && (
            <Pressable style={styles.buildBtn} onPress={onOpenRoutes}>
              <Text style={styles.buildText}>🛣️ Build routes in Routes panel</Text>
            </Pressable>
          )}

          {/* Predicted finish (time + fuel) lives in its own screen. */}
          <Pressable
            style={styles.plannerBar}
            onPress={onOpenPlanner}
            accessibilityRole="button"
            accessibilityLabel="Open Time and Fuel Planner"
          >
            <Text style={styles.plannerLabel} numberOfLines={1}>
              ⏱ Time &amp; fuel planner
            </Text>
            <Text style={styles.plannerChange}>Plan ›</Text>
          </Pressable>

          {error && <Text style={styles.error}>{error}</Text>}

          {/* Controls. */}
          {!stats.active ? (
            <Pressable
              style={[styles.primaryBtn, starting && styles.btnDim]}
              onPress={handleStart}
              disabled={starting}
              accessibilityRole="button"
              accessibilityLabel="Start Cannonball trip"
            >
              {starting ? (
                <ActivityIndicator color={color.text.onAccent} />
              ) : (
                <Text style={styles.primaryText}>
                  {stats.miles > 0 || stats.startedAt ? "Start a new run" : "Start"}
                </Text>
              )}
            </Pressable>
          ) : (
            <View style={styles.controlRow}>
              <Pressable
                style={[styles.stopBtn, styles.controlBtn]}
                onPress={handleStop}
                accessibilityRole="button"
                accessibilityLabel="Stop trip"
              >
                <Text style={styles.stopText}>Stop</Text>
              </Pressable>
              <Pressable
                style={[styles.resetBtn, styles.controlBtn]}
                onPress={handleReset}
                accessibilityRole="button"
                accessibilityLabel="Reset trip"
              >
                <Text style={styles.resetText}>Reset</Text>
              </Pressable>
            </View>
          )}

          {/* The phone's own activity log: kept on the phone, handed out only from here. */}
          <Pressable
            style={[styles.plannerBar, styles.logBar]}
            onPress={() => void handleShareLog()}
            disabled={sharingLog}
            accessibilityRole="button"
            accessibilityLabel="Share activity log"
          >
            <Text style={styles.plannerLabel} numberOfLines={1}>
              📋 Activity log
            </Text>
            {sharingLog ? (
              <ActivityIndicator color={color.text.link} />
            ) : (
              <Text style={styles.plannerChange}>Share log ›</Text>
            )}
          </Pressable>

          <Text style={styles.footnote}>
            Tracking keeps running with the app open, and the screen stays on during a
            run. Background tracking (screen off) needs the installed app, not Expo Go.
            Average speed includes stops. With “Share live” on, this car's position goes to
            your team's server during a run, and that server can show it on a public map.
            The activity log stays on this phone; it keeps positions only while “Share
            live” is on.
          </Text>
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
  subtitle: { fontSize: 12.5, color: color.text.muted, marginTop: 4, marginBottom: 10 },
  grid: { flexDirection: "row", flexWrap: "wrap" },
  tile: {
    width: "50%",
    paddingVertical: 10,
  },
  tileValue: {
    fontSize: 26,
    fontWeight: "800",
    color: color.text.primary,
    fontVariant: ["tabular-nums"],
  },
  tileUnit: { fontSize: 15, fontWeight: "600", color: color.text.muted },
  tileLabel: {
    fontSize: 12,
    color: color.text.muted,
    marginTop: 2,
  },
  section: {
    fontSize: 12,
    fontWeight: "700",
    color: color.text.faint,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginTop: 14,
    marginBottom: 6,
  },
  hint: { fontSize: 12.5, color: color.text.muted, lineHeight: 17 },
  // "Driving now": a section label with the Driver Info link beside it, then one chip
  // per driver. Chips wrap onto further rows; a chip's own text never does.
  // The row is a full touch target high so that the link is one (the chips row right
  // below takes the touches there, so a slop could not make up the height). Its text
  // sits in the middle, which is where the old 14 pt top margin put it.
  sectionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: hit.min,
  },
  sectionInRow: { flexShrink: 1, marginTop: 0, marginBottom: 0, marginRight: 8 },
  driverInfoBtn: { minHeight: hit.min, justifyContent: "center", paddingLeft: 12 },
  driverInfoLink: { fontSize: 13.5, fontWeight: "700", color: color.text.link },
  driverChips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  driverChip: {
    minHeight: hit.min,
    maxWidth: "100%",
    paddingHorizontal: 16,
    borderRadius: radius.pill,
    justifyContent: "center",
    backgroundColor: color.surface.alt,
  },
  driverChipCurrent: { backgroundColor: color.brand.accentDeep },
  driverChipText: { fontSize: 15, fontWeight: "600", color: color.text.secondary },
  driverChipTextCurrent: { fontWeight: "700", color: color.text.onAccent },
  driverChipAddText: { fontSize: 15, fontWeight: "700", color: color.text.accentDeep },
  driverHint: { fontSize: 12.5, color: color.text.muted, lineHeight: 17, marginTop: 6 },
  // "Share live" switch row (same shape as the drawer's switch rows) + its two lines.
  liveRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: hit.min,
  },
  liveLabel: {
    flex: 1,
    marginRight: 8,
    fontSize: 15,
    fontWeight: "600",
    color: color.text.primary,
  },
  liveStatus: { fontSize: 12.5, color: color.text.muted },
  liveStatusFailing: { color: color.text.danger },
  liveStatusOnSite: { color: color.text.success },
  liveStartNote: { marginTop: 2 },
  liveCode: {
    fontSize: 12,
    color: color.text.muted,
    marginTop: 2,
    fontVariant: ["tabular-nums"],
  },
  routeRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: hit.min,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.surface.hairline,
  },
  routeDot: { width: 12, height: 12, borderRadius: 6, marginRight: 10 },
  dotDim: { opacity: 0.35 },
  routeText: { flex: 1 },
  routeName: { fontSize: 15, fontWeight: "600", color: color.text.primary },
  // Eliminated / not-yet-built routes read as "grayed out" (muted color, matching
  // the dot's opacity dim) rather than struck through — strikethrough implied the
  // route was deleted; these are just inactive.
  routeNameDim: {
    color: color.text.muted,
  },
  routeSub: { fontSize: 12, color: color.text.muted, marginTop: 1 },
  routeTag: { fontSize: 12, color: color.text.muted, marginTop: 1, fontStyle: "italic" },
  routeNotBuilt: { fontSize: 12, color: color.text.link, marginTop: 1 },
  routeEta: {
    fontSize: 16,
    fontWeight: "700",
    color: color.text.primary,
    fontVariant: ["tabular-nums"],
  },
  routeEtaDim: { color: color.text.muted, fontWeight: "600" },
  buildBtn: {
    marginTop: 10,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: color.surface.alt,
    alignItems: "center",
  },
  buildText: { fontSize: 13, fontWeight: "700", color: color.text.accentDeep },
  plannerBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    minHeight: hit.min,
    marginTop: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.surface.hairline,
  },
  plannerLabel: { flex: 1, fontSize: 15, fontWeight: "600", color: color.text.primary },
  // The activity log row sits under the Start / Stop controls, away from them.
  logBar: { marginTop: 14 },
  plannerChange: { fontSize: 13.5, fontWeight: "700", color: color.text.link },
  error: { color: color.text.danger, fontSize: 12.5, marginTop: 10 },
  primaryBtn: {
    marginTop: 16,
    paddingVertical: 14,
    borderRadius: 12,
    backgroundColor: color.brand.accentDeep,
    alignItems: "center",
  },
  primaryText: { fontSize: 16, fontWeight: "700", color: color.text.onAccent },
  btnDim: { opacity: 0.6 },
  controlRow: { flexDirection: "row", gap: 10, marginTop: 16 },
  controlBtn: { flex: 1, paddingVertical: 14, borderRadius: 12, alignItems: "center" },
  stopBtn: { backgroundColor: color.status.danger },
  stopText: { fontSize: 16, fontWeight: "700", color: color.text.onAccent },
  resetBtn: { backgroundColor: color.surface.alt },
  resetText: { fontSize: 16, fontWeight: "700", color: color.text.secondary },
  footnote: { fontSize: 11.5, color: color.text.muted, marginTop: 14, lineHeight: 16 },
});
