import { beforeAll, expect, test } from "bun:test";
import {
  computeAccessEventBodyHash,
  computeAccessEventHash,
  deviceSignerName,
  generateUserDeviceKeys,
  KeyingVerificationError,
  signAccessEvent,
  toFingerprint,
} from "@tearleads/crypto";
import {
  createUserRoot,
  UserDeviceChainFixture,
} from "@tearleads/crypto/user-device-state-test-fixtures";
import { createDeviceSignerResolver } from "../../trustedUserIdentity/deviceSigners";
import { createTestTrustedUserIdentity } from "../../trustedUserIdentity/testFixtures";
import type { ProjectionUserKeyResolver } from "../types";
import { verifyStandaloneAccessEventBundle } from "./bundleVerification";

const root = createUserRoot();
const laptop = generateUserDeviceKeys();
const phone = generateUserDeviceKeys();
const chain = new UserDeviceChainFixture(root);
let resolveUserKey: ProjectionUserKeyResolver;
let fingerprints: { laptop: string; phone: string; root: string };

beforeAll(async () => {
  await chain.apply({ add: [laptop, phone] });
  await chain.apply({ remove: [phone], signer: laptop });
  fingerprints = {
    laptop: await toFingerprint(laptop.signingKeyPair.signingPublicKey),
    phone: await toFingerprint(phone.signingKeyPair.signingPublicKey),
    root: await toFingerprint(root.identity.rootSigningPublicKey),
  };
  const identity = createTestTrustedUserIdentity({
    encapsulationPublicKey: root.identity.rootRecoveryPublicKey,
    signingKeyFingerprint: fingerprints.root,
    signingPublicKey: root.identity.rootSigningPublicKey,
    userId: root.identity.userId,
  });
  const hashes = chain.verified.stateHashes;
  resolveUserKey = Object.assign(async () => identity, {
    deviceSigner: createDeviceSignerResolver({
      loadPage: async (_userId, afterVersion) => ({
        head: { version: hashes.length, stateHash: hashes.at(-1) ?? "" },
        links: chain.links.slice(afterVersion),
      }),
    }),
  });
});

/** A signed event bundle as a server serves it, verified by the SDK. */
async function verify(signer: {
  readonly fingerprint: string;
  readonly privateKey: Uint8Array;
  readonly signerDeviceId: string;
}) {
  const body = {};
  const event = await signAccessEvent(
    {
      version: 1,
      eventId: crypto.randomUUID(),
      eventType: "document.link",
      objectKind: "document",
      objectId: crypto.randomUUID(),
      organizationId: crypto.randomUUID(),
      previousManifestHash: null,
      dependencyManifestHashes: [],
      bodyHash: await computeAccessEventBodyHash(body),
      signerUserId: root.identity.userId,
      signerDeviceId: signer.signerDeviceId,
      signerKeyFingerprint: signer.fingerprint,
      signedAt: "2026-12-03T12:00:00.000Z",
    },
    signer.privateKey,
  );
  return verifyStandaloneAccessEventBundle({
    bundle: {
      body,
      event: { ...event },
      eventHash: await computeAccessEventHash(event),
    },
    label: "Test",
    resolveUserKey,
  });
}

function nameAt(device: { deviceId: string }, version: number) {
  return deviceSignerName({
    deviceId: device.deviceId,
    stateHash: chain.verified.stateHashes[version - 1] ?? "",
  });
}

test("an event signed by a device verifies under its chain", async () => {
  const verified = await verify({
    fingerprint: fingerprints.laptop,
    privateKey: laptop.signingKeyPair.signingPrivateKey,
    signerDeviceId: nameAt(laptop, 2),
  });
  expect(verified.event.signerKeyFingerprint).toBe(fingerprints.laptop);
  // What a device signed before its removal still verifies.
  await expect(
    verify({
      fingerprint: fingerprints.phone,
      privateKey: phone.signingKeyPair.signingPrivateKey,
      signerDeviceId: nameAt(phone, 1),
    }),
  ).resolves.toBeDefined();
});

test("a key and the name it signs under must agree", async () => {
  const refused = (attempt: Promise<unknown>) =>
    expect(attempt).rejects.toBeInstanceOf(KeyingVerificationError);
  // The root key under a device's name.
  await refused(
    verify({
      fingerprint: fingerprints.root,
      privateKey: root.rootSigningKeyPair.signingPrivateKey,
      signerDeviceId: nameAt(laptop, 2),
    }),
  );
  // A device key under a free name, which names the root key.
  await refused(
    verify({
      fingerprint: fingerprints.laptop,
      privateKey: laptop.signingKeyPair.signingPrivateKey,
      signerDeviceId: "laptop",
    }),
  );
  // One device's key under another device's name.
  await refused(
    verify({
      fingerprint: fingerprints.laptop,
      privateKey: laptop.signingKeyPair.signingPrivateKey,
      signerDeviceId: nameAt(phone, 1),
    }),
  );
  // A device citing a state after its removal.
  await refused(
    verify({
      fingerprint: fingerprints.phone,
      privateKey: phone.signingKeyPair.signingPrivateKey,
      signerDeviceId: nameAt(phone, 2),
    }),
  );
});
