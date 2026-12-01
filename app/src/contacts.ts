import Constants from "expo-constants";

/**
 * Looking a driver up in the phone's contacts: a typed phone number becomes a name, or the
 * user picks a contact.
 *
 * The app is made without it. The contacts package (expo-contacts) is not installed and
 * nothing imports it, so the phone is never asked for Contacts access. Until a team builds
 * it in, a lookup finds nobody and the driver is added as typed.
 *
 * To build it in:
 *   1. Install the package: npx expo install expo-contacts
 *   2. Hand it over once, before the app starts. In index.ts, before registerRootComponent:
 *        import { requireOptionalNativeModule } from "expo";
 *        import { setContactsPackage } from "./src/contacts";
 *        if (requireOptionalNativeModule("ExpoContacts")) setContactsPackage(require("expo-contacts"));
 *      Load the package only there, behind the check, never with an import: loading it
 *      reaches for its native half at once. A build made without that half (an older one
 *      that still gets this code as an update) would stop at launch; with the check it just
 *      has no lookup.
 *   3. Make a new store build. It is a change to the app itself: an update cannot carry it.
 * app.config.ts finds the package in package.json and adds the text the phone shows when
 * it asks; Driver Info then offers the lookup.
 */

/** A contact as the contacts package returns it: only the fields used here. */
interface Contact {
  name?: string | null;
  phoneNumbers?: { number?: string | null }[];
}

/** The three calls of the contacts package that this file uses. */
export interface ContactsPackage {
  requestPermissionsAsync(): Promise<{ status: string }>;
  getContactsAsync(query: { fields: ("name" | "phoneNumbers")[] }): Promise<{ data: Contact[] }>;
  presentContactPickerAsync(): Promise<Contact | null>;
}

let handedOver: ContactsPackage | null = null;

/** Builds the lookup in. Call it once, before the app starts (see above). */
export function setContactsPackage(contacts: ContactsPackage): void {
  handedOver = contacts;
}

/**
 * True when this build can look drivers up in Contacts. Asks the phone for nothing.
 * The package alone is not enough: the build must also have been made with it (the config
 * then says so). Otherwise the phone has no text to show when it asks, and iOS ends an app
 * that asks without one.
 */
export function contactsAvailable(): boolean {
  return handedOver != null && Constants.expoConfig?.extra?.contactsLookup === true;
}

/** The contacts package, while the lookup is on. */
function contactsPackage(): ContactsPackage | null {
  return contactsAvailable() ? handedOver : null;
}

/** Reduce a phone string to its last 10 digits for forgiving matching (ignores
 *  country code, spaces, punctuation). */
function normPhone(s: string): string {
  const digits = (s ?? "").replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export interface ResolvedDriver {
  name: string | null; // null = not found / permission denied
  phone: string | null;
  fromContact: boolean;
  denied: boolean; // true when permission was refused
}

/** Look up a contact name for a typed phone number. Permission is asked for on first use. */
export async function resolveContactByPhone(
  phone: string
): Promise<ResolvedDriver> {
  const target = normPhone(phone);
  const base: ResolvedDriver = {
    name: null,
    phone: phone.trim() || null,
    fromContact: false,
    denied: false,
  };
  if (!target) return base;
  const Contacts = contactsPackage();
  if (!Contacts) return base;
  const perm = await Contacts.requestPermissionsAsync();
  if (perm.status !== "granted") return { ...base, denied: true };
  const { data } = await Contacts.getContactsAsync({ fields: ["name", "phoneNumbers"] });
  for (const c of data) {
    for (const pn of c.phoneNumbers ?? []) {
      if (pn.number && normPhone(pn.number) === target) {
        return {
          name: c.name ?? null,
          phone: phone.trim() || null,
          fromContact: true,
          denied: false,
        };
      }
    }
  }
  return base;
}

/** Present the native contact picker and return the chosen person (name + a phone).
 *  Returns null if the user cancels, or when this build has no contacts lookup. */
export async function pickContact(): Promise<ResolvedDriver | null> {
  const Contacts = contactsPackage();
  if (!Contacts) return null;
  const perm = await Contacts.requestPermissionsAsync();
  if (perm.status !== "granted") return { name: null, phone: null, fromContact: false, denied: true };
  const contact = await Contacts.presentContactPickerAsync();
  if (!contact) return null;
  const phone = contact.phoneNumbers?.[0]?.number ?? null;
  return {
    name: contact.name ?? null,
    phone: phone ? phone.trim() : null,
    fromContact: true,
    denied: false,
  };
}
