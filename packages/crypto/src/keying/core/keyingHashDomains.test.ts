import { expect, test } from "bun:test";
import { sha256Hex } from "../../primitives/seedDerivation";
import { computeKeyingDomainHash, encodeDomainPayload } from "./canonical";
import { canonicalClient } from "./canonicalClient";
import type { KeyingHashDomain } from "./keyingHashDomains";

/*
 * `@tearleads/core` lists the keying hash domains; `KeyingHashDomain` is this
 * package's view of that list. The record below must name every member of the
 * union and nothing else, or it does not compile, and the test holds it equal
 * to the core's list.
 */
const DOMAINS: Record<KeyingHashDomain, true> = {
  "tearleads.document.content-record-ciphertext": true,
  "tearleads.document.content-record-metadata": true,
  "tearleads.keying.access-event-body": true,
  "tearleads.keying.access-event-signing": true,
  "tearleads.keying.access-event": true,
  "tearleads.keying.access-manifest": true,
  "tearleads.keying.blob-access-manifest": true,
  "tearleads.keying.blob-content-key-targets": true,
  "tearleads.keying.content-record-nonce-domain": true,
  "tearleads.keying.container-access-direct-grants": true,
  "tearleads.keying.container-access-key-target": true,
  "tearleads.keying.container-access-structural": true,
  "tearleads.keying.container-key-epoch": true,
  "tearleads.keying.container-kek-public-commitment": true,
  "tearleads.keying.container-kek-keyring": true,
  "tearleads.keying.container-kek-level-citation": true,
  "tearleads.keying.access-manifest-bundle-citation": true,
  "tearleads.keying.container-kek-predecessor-bridge": true,
  "tearleads.keying.container-kek-recipient-targets": true,
  "tearleads.keying.document-content-key-bundle": true,
  "tearleads.keying.document-content-key-bundle-signing": true,
  "tearleads.keying.document-content-key-keyring": true,
  "tearleads.keying.document-content-key-predecessor-bridge": true,
  "tearleads.keying.document-content-key-targets": true,
  "tearleads.keying.document-link-set-grants": true,
  "tearleads.keying.document-link-set-key-target": true,
  "tearleads.keying.document-link-set-structural": true,
  "tearleads.keying.document-peer-claim-signing": true,
  "tearleads.keying.principal-history-leaf": true,
  "tearleads.keying.root-identity-pop": true,
  "tearleads.keying.root-identity-pop-signing": true,
  "tearleads.keying.transparency-attachment-slot": true,
  "tearleads.keying.transparency-checkpoint-signing": true,
  "tearleads.keying.transparency-content-version-vector": true,
  "tearleads.keying.transparency-empty-tree": true,
  "tearleads.keying.transparency-leaf": true,
  "tearleads.keying.transparency-node": true,
  "tearleads.keying.user-device-state-signing": true,
  "tearleads.keying.user-device-state": true,
  "tearleads.keying.user-key-envelopes": true,
  "tearleads.keying.user-keyring": true,
  "tearleads.keying.write-header-signing": true,
  "tearleads.keying.write-header": true,
};

// `Object.keys` of a record keyed by the union gives back the union's members.
function isDomain(value: string): value is KeyingHashDomain {
  return Object.hasOwn(DOMAINS, value);
}
const domains = Object.keys(DOMAINS).filter(isDomain);

test("the KeyingHashDomain union is the core's list of domains", () => {
  expect(domains).toHaveLength(43);
  expect(canonicalClient.listKeyingHashDomains().domains).toEqual(domains);
});

test("every domain frames its payload under its own name", async () => {
  const payload = { fixture: "ä\u{1f600}", z: [1, null] };
  const digests = new Set<string>();
  for (const domain of domains) {
    const frame = `{"domain":"${domain}","payload":{"fixture":"ä\u{1f600}","z":[1,null]}}`;
    expect(new TextDecoder().decode(encodeDomainPayload(domain, payload))).toBe(
      frame,
    );
    const digest = await computeKeyingDomainHash(domain, payload);
    expect(digest).toBe(sha256Hex(frame));
    digests.add(digest);
  }
  expect(digests.size).toBe(domains.length);
});

test("the core refuses a domain it does not list", () => {
  for (const domain of [
    "",
    "tearleads.keying.made-up",
    "tearleads.keying.access-event ",
    "TEARLEADS.KEYING.ACCESS-EVENT",
    "tearleads.document.content-record-plaintext",
  ]) {
    for (const outcome of [
      canonicalClient.keyingDomainFrame({ domain, json: "{}" }).outcome,
      canonicalClient.keyingDomainHash({ domain, json: "{}" }).outcome,
    ]) {
      expect(outcome.case).toBe("refusal");
      if (outcome.case !== "refusal") continue;
      expect(outcome.value.message).toBe(
        "keying hash domain is not one the core lists",
      );
    }
  }
});
