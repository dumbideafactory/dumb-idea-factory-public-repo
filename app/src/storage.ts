import AsyncStorage from "@react-native-async-storage/async-storage";

// Tiny JSON wrapper around AsyncStorage. Persistence is best-effort — a read or
// write failure must never break the app, so everything swallows errors and
// falls back to the provided default.
const PREFIX = "flightradius:";

export async function loadJSON<T>(key: string, fallback: T): Promise<T> {
  try {
    const raw = await AsyncStorage.getItem(PREFIX + key);
    if (raw == null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function saveJSON(key: string, value: unknown): Promise<void> {
  try {
    await AsyncStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    // ignore — persistence is non-critical
  }
}
