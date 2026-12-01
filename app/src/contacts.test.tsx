/**
 * The contacts lookup (contacts.ts) is off unless a team builds it in: the contacts package
 * handed over, and the build made with it. Off means the phone is never asked for access.
 */
import type { ContactsPackage } from "./contacts";

let mockExtra: Record<string, unknown> | undefined;
jest.mock("expo-constants", () => ({
  __esModule: true,
  default: {
    get expoConfig() {
      return mockExtra ? { extra: mockExtra } : null;
    },
  },
}));

/** A stand-in for the contacts package, with one person in it. */
function fakePackage(permission: "granted" | "denied") {
  return {
    requestPermissionsAsync: jest.fn(async () => ({ status: permission })),
    getContactsAsync: jest.fn(async () => ({
      data: [{ name: "Alex Example", phoneNumbers: [{ number: "+1 (555) 010-0199" }] }],
    })),
    presentContactPickerAsync: jest.fn(async () => ({
      name: "Alex Example",
      phoneNumbers: [{ number: "555 010 0199" }],
    })),
  } satisfies ContactsPackage;
}

/** contacts.ts afresh: what was handed over before is forgotten. */
function load() {
  jest.resetModules();
  return require("./contacts") as typeof import("./contacts");
}

beforeEach(() => {
  mockExtra = undefined;
});

describe("contacts lookup not built in (the default)", () => {
  it("finds nobody and picks nobody, even in a build that says it is on", async () => {
    mockExtra = { contactsLookup: true };
    const contacts = load();
    expect(contacts.contactsAvailable()).toBe(false);
    await expect(contacts.resolveContactByPhone("555 010 0199")).resolves.toEqual({
      name: null,
      phone: "555 010 0199",
      fromContact: false,
      denied: false,
    });
    await expect(contacts.pickContact()).resolves.toBeNull();
  });

  it("asks nothing when the package is handed over but the build was made without it", async () => {
    const pkg = fakePackage("granted");
    for (const extra of [undefined, { contactsLookup: false }]) {
      mockExtra = extra;
      const contacts = load();
      contacts.setContactsPackage(pkg);
      expect(contacts.contactsAvailable()).toBe(false);
      await expect(contacts.resolveContactByPhone("555 010 0199")).resolves.toMatchObject({ name: null });
      await expect(contacts.pickContact()).resolves.toBeNull();
    }
    expect(pkg.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(pkg.getContactsAsync).not.toHaveBeenCalled();
  });
});

describe("contacts lookup built in", () => {
  beforeEach(() => {
    mockExtra = { contactsLookup: true };
  });

  it("asks for access on first use and resolves a number to a name", async () => {
    const pkg = fakePackage("granted");
    const contacts = load();
    contacts.setContactsPackage(pkg);
    expect(contacts.contactsAvailable()).toBe(true);
    expect(pkg.requestPermissionsAsync).not.toHaveBeenCalled(); // not before it is used
    await expect(contacts.resolveContactByPhone("555-010-0199")).resolves.toEqual({
      name: "Alex Example",
      phone: "555-010-0199",
      fromContact: true,
      denied: false,
    });
    expect(pkg.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    await expect(contacts.pickContact()).resolves.toMatchObject({ name: "Alex Example", phone: "555 010 0199" });
  });

  it("reports a refusal", async () => {
    const contacts = load();
    contacts.setContactsPackage(fakePackage("denied"));
    await expect(contacts.pickContact()).resolves.toMatchObject({ denied: true });
    await expect(contacts.resolveContactByPhone("555 010 0199")).resolves.toMatchObject({
      name: null,
      denied: true,
    });
  });
});
