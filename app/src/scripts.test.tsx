/** The two helper scripts (scripts/ota.js, scripts/licences.js): the rules, without EAS or a network. */
const { judge, parseArgs } = require("../scripts/ota");
const { nameOf, licenceOf, linkOf } = require("../scripts/licences");

const build = (channel: string, status: string, runtimeVersion: string) => ({ channel, status, runtimeVersion });

describe("scripts/ota.js", () => {
  it("publishes only when the newest finished build on the channel has the same runtime", () => {
    const builds = [build("preview", "FINISHED", "x"), build("production", "IN_PROGRESS", "new"), build("production", "FINISHED", "abc"), build("production", "FINISHED", "old")];
    expect(judge("abc", builds, "production")).toMatchObject({ ok: true });
    expect(judge("old", builds, "production")).toMatchObject({ ok: false, why: "older-build" });
    expect(judge("zzz", builds, "production")).toMatchObject({ ok: false, why: "no-match" });
    expect(judge("abc", [], "production")).toMatchObject({ ok: false, why: "no-build" });
    expect(judge("x", builds, "production")).toMatchObject({ ok: false }); // another channel's build does not count
    expect(judge("abc", null, "production")).toMatchObject({ ok: false, why: "no-build" });
  });
  it("reads its command line", () => {
    expect(parseArgs(["--message", "hello"])).toMatchObject({ channel: "production", platform: "ios", message: "hello" });
    expect(parseArgs(["preview", "--message", "hello", "--platform", "all"])).toMatchObject({ channel: "preview", platform: "all" });
    expect(parseArgs([])).toHaveProperty("error");
    expect(parseArgs(["--check"])).toMatchObject({ check: true });
    expect(parseArgs(["--message"])).toHaveProperty("error");
    expect(parseArgs(["--branch", "x"])).toHaveProperty("error");
  });
});

describe("scripts/licences.js", () => {
  it("reads names and licences however a package states them", () => {
    expect(nameOf("node_modules/a/node_modules/@s/b")).toBe("@s/b");
    expect(licenceOf({ license: "MIT" })).toBe("MIT");
    expect(licenceOf({ license: { type: "ISC" } })).toBe("ISC");
    expect(licenceOf({ licenses: [{ type: "MIT" }, { type: "Apache-2.0" }] })).toBe("MIT OR Apache-2.0");
    expect(licenceOf({})).toBeNull();
    expect(linkOf({ repository: { url: "git+https://github.com/expo/expo.git" } })).toBe("https://github.com/expo/expo");
  });
});
