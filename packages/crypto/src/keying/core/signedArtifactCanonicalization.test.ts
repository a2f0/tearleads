import { expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { generateKemSeedAndKeyPair } from "../../encapsulation/generateKeyPair";
import { toFingerprint } from "../../primitives/fingerprint";
import {
  buildPrincipalStateSigningInput,
  computePrincipalStateHash,
  serializeUnsignedPrincipalState,
  signPrincipalState,
} from "../../principalState/principalState";
import {
  verifySignedPrincipalState,
  verifySignedPrincipalStateResult,
} from "../../principalState/principalStateVerification";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { sign } from "../../signing/sign";
import { verify } from "../../signing/verify";
import { verifySignedAccessEvent } from "../access/accessEvent";
import { createSignedContainerEvent } from "../access/accessEvent.testFixtures";
import {
  computeDocumentContentKeyBundleHash,
  verifyDocumentContentKeyBundle,
} from "../documentContentKey/documentContentKeyBundle";
import { makeEpoch2BundleFixture } from "../documentContentKey/documentContentKeyBundle.testFixtures";
import { verifySignedTransparencyTreeHead } from "../transparency/transparency";
import { signTransparencyTreeHeadFixture } from "../transparency/transparency.testFixtures";
import { verifyWriteHeader } from "../writeHeader/writeHeader";
import { createWriteHeaderFixture } from "../writeHeader/writeHeader.testFixtures";
import { encodeDomainPayload } from "./canonical";
import { fixtureHash } from "./canonical.testFixtures";
import { readSignedAt } from "./shared";

// Canonical `toISOString()` output that a `timestamp` column does not store
// verbatim: two-digit-year pivot (0001-0099), pre-epoch years no honest clock
// produces, expanded years Postgres rejects, and years past 9999.
const outOfRangeTimestamps = [
  "0001-01-01T00:00:00.000Z",
  "0050-01-01T00:00:00.000Z",
  "0099-12-31T23:59:59.999Z",
  "0100-01-01T00:00:00.000Z",
  "1969-12-31T23:59:59.999Z",
  "+010000-01-01T00:00:00.000Z",
  "10000-01-01T00:00:00.000Z",
];

const nonCanonicalTimestamps = [
  "2026-09-12T00:00:00Z",
  "2026-09-12T00:00:00.0000Z",
  "2026-09-12T01:00:00.000+01:00",
  "2026-09-12",
  "2026-02-30T00:00:00.000Z",
  "invalid",
  ...outOfRangeTimestamps,
];

const boundaryTimestamps = [
  "1970-01-01T00:00:00.000Z",
  "9999-12-31T23:59:59.999Z",
];

async function createPrincipalInput() {
  const { publicKey } = generateKemSeedAndKeyPair();
  const signing = generateSigningSeedAndKeyPair();
  const input = await buildPrincipalStateSigningInput({
    principalType: "group",
    principalId: "group-1",
    version: 1,
    prevStateHash: null,
    keyEpoch: 1,
    encapsulationPublicKey: bytesToBase64(publicKey),
    keyFingerprint: await toFingerprint(publicKey),
    members: [],
    memberEnvelopes: [],
    projection: [],
    grants: [],
    payloadCiphertext: "ciphertext",
    externalAuthority: null,
    signedAt: "2026-09-12T00:00:00.000Z",
    signerDeviceId: "root",
    signerUserId: "alice",
    signerUserKeyFingerprint: await toFingerprint(signing.signingPublicKey),
  });
  return { input, ...signing };
}

test("signed timestamps must survive database ISO serialization unchanged", () => {
  for (const signedAt of nonCanonicalTimestamps) {
    expect(() => readSignedAt({ signedAt }, "signedAt", "event")).toThrow(
      "event.signedAt must be",
    );
  }
  for (const signedAt of [...boundaryTimestamps, "2026-09-12T00:00:00.123Z"]) {
    expect(readSignedAt({ signedAt }, "signedAt", "event")).toBe(signedAt);
  }
});

test("out-of-range years are canonical toISOString output and still refused", () => {
  // Every vector is exactly what `Date` prints, so `toISOString() === value`
  // alone would accept it; only the range bound refuses it.
  for (const signedAt of outOfRangeTimestamps.filter(
    (value) => !value.startsWith("+") && value.length === 24,
  )) {
    expect(new Date(signedAt).toISOString()).toBe(signedAt);
  }
  expect(new Date("+010000-01-01T00:00:00.000Z").toISOString()).toBe(
    "+010000-01-01T00:00:00.000Z",
  );
});

test("principal state verification types shape failures apart from signature failures", async () => {
  const { input, signingPrivateKey, signingPublicKey } =
    await createPrincipalInput();
  const signed = await signPrincipalState(input, signingPrivateKey);
  expect(
    await verifySignedPrincipalStateResult(signed, signingPublicKey),
  ).toMatchObject({ ok: true });
  for (const signedAt of [...nonCanonicalTimestamps, ""]) {
    expect(
      await verifySignedPrincipalStateResult(
        { ...signed, signedAt },
        signingPublicKey,
      ),
    ).toMatchObject({ ok: false, error: { code: "invalid_shape" } });
  }
  // An undecodable signature is a bad signature, not a malformed header.
  expect(
    await verifySignedPrincipalStateResult(
      { ...signed, signature: "not base64!" },
      signingPublicKey,
    ),
  ).toMatchObject({ ok: false, error: { code: "signature_mismatch" } });
  const { signingPublicKey: otherPublicKey } = generateSigningSeedAndKeyPair();
  expect(
    await verifySignedPrincipalStateResult(signed, otherPublicKey),
  ).toMatchObject({ ok: false, error: { code: "signature_mismatch" } });
  for (const signedAt of boundaryTimestamps) {
    const boundary = await signPrincipalState(
      { ...input, signedAt },
      signingPrivateKey,
    );
    expect(
      await verifySignedPrincipalStateResult(boundary, signingPublicKey),
    ).toMatchObject({ ok: true });
  }
});

test("access event verification rejects a correctly signed noncanonical timestamp", async () => {
  const fixture = await createSignedContainerEvent({});
  const { signingPrivateKey, signingPublicKey } =
    generateSigningSeedAndKeyPair();
  const { signature: _signature, ...original } = fixture.event;
  const unsigned = {
    ...original,
    signedAt: "2026-09-12T00:00:00Z",
    signerKeyFingerprint: await toFingerprint(signingPublicKey),
  };
  const signature = sign(
    encodeDomainPayload("tearleads.keying.access-event-signing", unsigned),
    signingPrivateKey,
  );
  expect(
    await verifySignedAccessEvent({
      body: fixture.body,
      event: { ...unsigned, signature: bytesToBase64(signature) },
      signerPublicKey: signingPublicKey,
    }),
  ).toMatchObject({ ok: false, error: { code: "invalid_shape" } });
});

test("principal signing, hashing and verification reject noncanonical timestamps", async () => {
  const { input, signingPrivateKey, signingPublicKey } =
    await createPrincipalInput();
  const signed = await signPrincipalState(input, signingPrivateKey);
  expect(await verifySignedPrincipalState(signed, signingPublicKey)).toBe(true);
  for (const signedAt of nonCanonicalTimestamps) {
    const malformed = { ...input, signedAt };
    await expect(
      signPrincipalState(malformed, signingPrivateKey),
    ).rejects.toThrow();
    await expect(computePrincipalStateHash(malformed)).rejects.toThrow();
    expect(
      await verifySignedPrincipalState(
        { ...signed, signedAt },
        signingPublicKey,
      ),
    ).toBe(false);
  }
});

test("write headers reject correctly signed noncanonical timestamps", async () => {
  const signing = generateSigningSeedAndKeyPair();
  const header = await createWriteHeaderFixture({
    accessManifestHash: await fixtureHash("timestamp-access"),
    targetHash: await fixtureHash("timestamp-targets"),
    objectId: "document-1",
    organizationId: "organization-1",
    writerUserId: "alice",
    signing,
  });
  const { signature: _signature, ...original } = header;
  for (const signedAt of nonCanonicalTimestamps) {
    const unsigned = { ...original, signedAt };
    const signature = sign(
      encodeDomainPayload("tearleads.keying.write-header-signing", unsigned),
      signing.signingPrivateKey,
    );
    expect(
      await verifyWriteHeader({
        header: { ...unsigned, signature: bytesToBase64(signature) },
        writerPublicKey: signing.signingPublicKey,
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_shape" } });
  }
});

test("transparency heads reject correctly signed noncanonical timestamps", async () => {
  const signing = generateSigningSeedAndKeyPair();
  const { treeHead } = await signTransparencyTreeHeadFixture({
    leafHashes: [],
    signing,
  });
  const { signature: _signature, ...original } = treeHead;
  for (const signedAt of nonCanonicalTimestamps) {
    const unsigned = { ...original, signedAt };
    const signature = sign(
      encodeDomainPayload(
        "tearleads.keying.transparency-tree-head-signing",
        unsigned,
      ),
      signing.signingPrivateKey,
    );
    expect(
      await verifySignedTransparencyTreeHead({
        treeHead: { ...unsigned, signature: bytesToBase64(signature) },
        logPublicKey: signing.signingPublicKey,
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_shape" } });
  }
});

test("document content-key bundles reject correctly signed noncanonical timestamps", async () => {
  const fx = await makeEpoch2BundleFixture("doc-noncanonical-signed-at");
  const { signature: _signature, ...original } = fx.signed;
  for (const signedAt of nonCanonicalTimestamps) {
    const unsigned = { ...original, signedAt };
    const signature = sign(
      encodeDomainPayload(
        "tearleads.keying.document-content-key-bundle-signing",
        unsigned,
      ),
      fx.signer.signingPrivateKey,
    );
    expect(
      await verifyDocumentContentKeyBundle({
        bundle: { ...unsigned, signature: bytesToBase64(signature) },
        signerPublicKey: fx.signer.signingPublicKey,
        expectedDocumentId: fx.documentId,
        expectedOrganizationId: fx.organizationId,
        expectedContentKeyEpoch: 2,
        expectedContentKeyCommitment: fx.commitment2,
        expectedLinkSetManifestHash: fx.linkSetManifestHash,
        expectedOpeningContainerManifestHashes:
          fx.openingContainerManifestHashes,
        expectedAuthorizingManifestHashes: fx.authorizingManifestHashes,
        expectedSignerUserId: "user-alice",
        expectedSignerDeviceId: "device-alice-1",
        predecessorBridge: fx.bridge,
        sealedKeyring: fx.keyring,
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_shape" } });
  }
});

test("principal state signatures and hashes bind their signing domain", async () => {
  const { input, signingPrivateKey, signingPublicKey } =
    await createPrincipalInput();
  const serialized = await serializeUnsignedPrincipalState(input);
  expect(serialized).toStartWith('{"domain":"tearleads.principal-state",');
  const bytes = new TextEncoder().encode(serialized);
  const signature = sign(bytes, signingPrivateKey);
  expect(
    await verifySignedPrincipalState(
      { ...input, signature: bytesToBase64(signature) },
      signingPublicKey,
    ),
  ).toBe(true);
  expect(await computePrincipalStateHash(input)).toBe(
    await toFingerprint(bytes),
  );

  for (const unbound of [
    serialized.replace('"domain":"tearleads.principal-state",', ""),
    serialized.replace("tearleads.principal-state", "tearleads.other-state"),
  ]) {
    const otherBytes = new TextEncoder().encode(unbound);
    expect(verify(signature, otherBytes, signingPublicKey)).toBe(false);
    expect(await toFingerprint(otherBytes)).not.toBe(
      await computePrincipalStateHash(input),
    );
    expect(
      await verifySignedPrincipalState(
        {
          ...input,
          signature: bytesToBase64(sign(otherBytes, signingPrivateKey)),
        },
        signingPublicKey,
      ),
    ).toBe(false);
  }
});

test("document content-key bundle signatures and hashes bind their signing domain", async () => {
  const fx = await makeEpoch2BundleFixture("doc-domain-binding");
  const { signature: _signature, ...unsigned } = fx.signed;
  const expectedSigningBytes = encodeDomainPayload(
    "tearleads.keying.document-content-key-bundle-signing",
    unsigned,
  );
  const expectedBundleBytes = encodeDomainPayload(
    "tearleads.keying.document-content-key-bundle",
    { ...fx.signed },
  );

  expect(
    verify(
      base64ToBytes(fx.signed.signature),
      expectedSigningBytes,
      fx.signer.signingPublicKey,
    ),
  ).toBe(true);
  expect(await computeDocumentContentKeyBundleHash(fx.signed)).toBe(
    await toFingerprint(expectedBundleBytes),
  );

  const otherDomainSigningBytes = encodeDomainPayload(
    "tearleads.keying.write-header-signing",
    unsigned,
  );
  const crossDomainSignature = bytesToBase64(
    sign(otherDomainSigningBytes, fx.signer.signingPrivateKey),
  );
  expect(
    verify(
      sign(expectedSigningBytes, fx.signer.signingPrivateKey),
      otherDomainSigningBytes,
      fx.signer.signingPublicKey,
    ),
  ).toBe(false);
  expect(
    await verifyDocumentContentKeyBundle({
      bundle: { ...unsigned, signature: crossDomainSignature },
      signerPublicKey: fx.signer.signingPublicKey,
      expectedDocumentId: fx.documentId,
      expectedOrganizationId: fx.organizationId,
      expectedContentKeyEpoch: 2,
      expectedContentKeyCommitment: fx.commitment2,
      expectedLinkSetManifestHash: fx.linkSetManifestHash,
      expectedOpeningContainerManifestHashes: fx.openingContainerManifestHashes,
      expectedAuthorizingManifestHashes: fx.authorizingManifestHashes,
      expectedSignerUserId: "user-alice",
      expectedSignerDeviceId: "device-alice-1",
      predecessorBridge: fx.bridge,
      sealedKeyring: fx.keyring,
    }),
  ).toMatchObject({ ok: false, error: { code: "signature_mismatch" } });

  const otherDomainBundleHash = await toFingerprint(
    encodeDomainPayload("tearleads.keying.write-header", { ...fx.signed }),
  );
  expect(otherDomainBundleHash).not.toBe(
    await computeDocumentContentKeyBundleHash(fx.signed),
  );
});
