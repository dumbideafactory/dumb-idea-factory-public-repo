/**
 * The User-Agent of aircraft-photo requests (providers/planespotters.ts): a product token
 * that names no deployment, and the deployer's contact after it when PROVIDER_CONTACT is
 * set. The request itself goes to a stand-in for fetch, so nothing leaves the process.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { fetchPhoto, providerUserAgent } from "./providers/planespotters.js";

const realFetch = globalThis.fetch;
const realContact = process.env.PROVIDER_CONTACT;
after(() => {
  globalThis.fetch = realFetch;
  if (realContact === undefined) delete process.env.PROVIDER_CONTACT;
  else process.env.PROVIDER_CONTACT = realContact;
});

test("with no contact set, the User-Agent is the product token alone", () => {
  // undefined falls back to PROVIDER_CONTACT, so the shell this runs in must not decide the answer.
  delete process.env.PROVIDER_CONTACT;
  for (const contact of [undefined, "", "   "]) {
    assert.equal(providerUserAgent(contact), "CannonballTracker/1.0", JSON.stringify(contact));
  }
});

test("with a contact set, it ends with the contact: a URL or an e-mail address", () => {
  assert.equal(providerUserAgent("https://example.org/contact"), "CannonballTracker/1.0 (+https://example.org/contact)");
  assert.equal(providerUserAgent(" ops@example.org "), "CannonballTracker/1.0 (+ops@example.org)");
  // A line break cannot go into a header (fetch would throw), so control characters are dropped.
  assert.equal(providerUserAgent("\tops@example.org\r\n"), "CannonballTracker/1.0 (+ops@example.org)");
  // Outside printable ASCII is dropped too: fetch throws on a header value beyond Latin-1.
  assert.equal(providerUserAgent("https://bücher.example/contact"), "CannonballTracker/1.0 (+https://bcher.example/contact)");
  assert.doesNotThrow(() => new Headers({ "user-agent": providerUserAgent("ops@例え.example") }));
});

test("each photo request carries it, with the contact from PROVIDER_CONTACT when that is set", async () => {
  const sent: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(new Headers(init?.headers).get("user-agent") ?? "");
    return new Response(JSON.stringify({ photos: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  delete process.env.PROVIDER_CONTACT;
  assert.equal(await fetchPhoto("a0b1c1"), null);
  process.env.PROVIDER_CONTACT = "https://example.org/contact";
  assert.equal(await fetchPhoto("a0b1c2"), null); // another aircraft: the first one's answer is cached
  assert.deepEqual(sent, ["CannonballTracker/1.0", "CannonballTracker/1.0 (+https://example.org/contact)"]);
});
