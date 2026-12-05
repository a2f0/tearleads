import { expect, test } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  deviceSignerName,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  KeyingVerificationError,
  organizationReplacementSigningBytes,
  sign,
  toFingerprint,
  type UserDeviceChainProgress,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { ValidatedUserIdentityCandidate } from "../trustedUserIdentity";
import {
  createPolicyDeviceMonotonicityTracker,
  resolvePolicyArtifactSignerPublicKey,
  resolveReplacementAuthorizationSignerPublicKey,
} from "./principalSignerKey";

async function createChainFixture() {
  const userId = crypto.randomUUID();
  const rootSigning = generateSigningSeedAndKeyPair();
  const rootRecovery = generateKemSeedAndKeyPair();
  const identityTrustDomain = "https://api.example.test";
  const identity: ValidatedUserIdentityCandidate = {
    encapsulationKeyFingerprint: await toFingerprint(rootRecovery.publicKey),
    encapsulationPublicKey: rootRecovery.publicKey,
    identityTrustDomain,
    signingKeyFingerprint: await toFingerprint(rootSigning.signingPublicKey),
    signingPublicKey: rootSigning.signingPublicKey,
    userId,
  };
  const chainIdentity = {
    rootRecoveryPublicKey: rootRecovery.publicKey,
    rootSigningPublicKey: rootSigning.signingPublicKey,
    userId,
  };
  const phone = generateUserDeviceKeys();
  const laptop = generateUserDeviceKeys();
  const epoch1 = createUserKeyEpochSecret();
  const epoch2 = createUserKeyEpochSecret();

  // v1: phone + laptop both active
  const v1 = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: phone.deviceId,
        encapsulationPublicKey: phone.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: "Phone",
        signingPublicKey: phone.signingKeyPair.signingPublicKey,
      },
      {
        deviceId: laptop.deviceId,
        encapsulationPublicKey: laptop.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: "Laptop",
        signingPublicKey: laptop.signingKeyPair.signingPublicKey,
      },
    ],
    identity: chainIdentity,
    keyEpochSecrets: [epoch1],
    progress: null,
    removeDeviceIds: [],
    signedAt: "2026-10-01T00:00:00.000Z",
    signer: { kind: "root", signingPrivateKey: rootSigning.signingPrivateKey },
  });
  const v1Hash = v1.progress.stateHashes.at(-1);
  if (!v1Hash) throw new Error("expected v1 hash");

  // v2: laptop removes phone (epoch advances 1 -> 2)
  const v2 = await authorUserDeviceState({
    addDevices: [],
    identity: chainIdentity,
    keyEpochSecrets: [epoch1, epoch2],
    progress: v1.progress,
    removeDeviceIds: [phone.deviceId],
    signedAt: "2026-10-02T00:00:00.000Z",
    signer: {
      deviceId: laptop.deviceId,
      kind: "device",
      signingPrivateKey: laptop.signingKeyPair.signingPrivateKey,
    },
  });
  const v2Hash = v2.progress.stateHashes.at(-1);
  if (!v2Hash) throw new Error("expected v2 hash");

  return {
    identity,
    laptop,
    laptopFp: await toFingerprint(laptop.signingKeyPair.signingPublicKey),
    phone,
    phoneFp: await toFingerprint(phone.signingKeyPair.signingPublicKey),
    progressV1: v1.progress,
    progressV2: v2.progress,
    rootSigning,
    v1Hash,
    v2Hash,
  };
}

test("resolvePolicyArtifactSignerPublicKey verifies root and device signers and returns null on mismatches", async () => {
  const f = await createChainFixture();
  const userDeviceChain = async (): Promise<UserDeviceChainProgress> =>
    f.progressV2;

  // Root match and mismatch
  expect(
    await resolvePolicyArtifactSignerPublicKey({
      identity: f.identity,
      signerDeviceId: "root",
      signingKeyFingerprint: f.identity.signingKeyFingerprint,
    }),
  ).toEqual(f.identity.signingPublicKey);
  expect(
    await resolvePolicyArtifactSignerPublicKey({
      identity: f.identity,
      signerDeviceId: "root",
      signingKeyFingerprint: f.phoneFp,
    }),
  ).toBeNull();

  // Active laptop device match
  expect(
    await resolvePolicyArtifactSignerPublicKey({
      identity: f.identity,
      signerDeviceId: deviceSignerName({
        deviceId: f.laptop.deviceId,
        stateHash: f.v2Hash,
      }),
      signingKeyFingerprint: f.laptopFp,
      userDeviceChain,
    }),
  ).toEqual(f.laptop.signingKeyPair.signingPublicKey);

  // Wrong fingerprint returns null (never throws uncaught KeyingVerificationError)
  expect(
    await resolvePolicyArtifactSignerPublicKey({
      identity: f.identity,
      signerDeviceId: deviceSignerName({
        deviceId: f.laptop.deviceId,
        stateHash: f.v2Hash,
      }),
      signingKeyFingerprint: f.phoneFp,
      userDeviceChain,
    }),
  ).toBeNull();

  // Device-only fallback path maps signer_mismatch to null
  expect(
    await resolvePolicyArtifactSignerPublicKey({
      deviceSigner: async () => {
        throw new KeyingVerificationError("signer_mismatch", "mismatch");
      },
      identity: f.identity,
      signerDeviceId: deviceSignerName({
        deviceId: f.laptop.deviceId,
        stateHash: f.v2Hash,
      }),
      signingKeyFingerprint: f.phoneFp,
    }),
  ).toBeNull();

  // Missing device chain reader throws missing_dependency
  await expect(
    resolvePolicyArtifactSignerPublicKey({
      identity: f.identity,
      signerDeviceId: deviceSignerName({
        deviceId: f.laptop.deviceId,
        stateHash: f.v2Hash,
      }),
      signingKeyFingerprint: f.laptopFp,
    }),
  ).rejects.toMatchObject({ code: "missing_dependency" });

  // Historical removed phone citation passes by default, but fails when requireActiveAtHead is true
  expect(
    await resolvePolicyArtifactSignerPublicKey({
      identity: f.identity,
      signerDeviceId: deviceSignerName({
        deviceId: f.phone.deviceId,
        stateHash: f.v1Hash,
      }),
      signingKeyFingerprint: f.phoneFp,
      userDeviceChain,
    }),
  ).toEqual(f.phone.signingKeyPair.signingPublicKey);
  expect(
    await resolvePolicyArtifactSignerPublicKey({
      identity: f.identity,
      requireActiveAtHead: true,
      signerDeviceId: deviceSignerName({
        deviceId: f.phone.deviceId,
        stateHash: f.v1Hash,
      }),
      signingKeyFingerprint: f.phoneFp,
      userDeviceChain,
    }),
  ).toBeNull();

  // requireActiveAtHead refuses the deviceSigner fallback when no chain reader is supplied
  await expect(
    resolvePolicyArtifactSignerPublicKey({
      deviceSigner: async () => f.phone.signingKeyPair.signingPublicKey,
      identity: f.identity,
      requireActiveAtHead: true,
      signerDeviceId: deviceSignerName({
        deviceId: f.phone.deviceId,
        stateHash: f.v1Hash,
      }),
      signingKeyFingerprint: f.phoneFp,
    }),
  ).rejects.toMatchObject({ code: "missing_dependency" });

  // Null chain progress raises missing_dependency rather than null mismatch
  await expect(
    resolvePolicyArtifactSignerPublicKey({
      identity: f.identity,
      signerDeviceId: deviceSignerName({
        deviceId: f.laptop.deviceId,
        stateHash: f.v2Hash,
      }),
      signingKeyFingerprint: f.laptopFp,
      userDeviceChain: async () => null,
    }),
  ).rejects.toMatchObject({ code: "missing_dependency" });
});

test("createPolicyDeviceMonotonicityTracker rejects a removed device citing pre-removal state after a post-removal state", async () => {
  const f = await createChainFixture();
  const userDeviceChain = async (): Promise<UserDeviceChainProgress> =>
    f.progressV2;

  // Honest historical order: phone at v1, then laptop at v2 -> accepted
  const honest = createPolicyDeviceMonotonicityTracker(userDeviceChain);
  expect(
    await honest.checkState({
      identity: f.identity,
      signerDeviceId: deviceSignerName({
        deviceId: f.phone.deviceId,
        stateHash: f.v1Hash,
      }),
      signerUserKeyFingerprint: f.phoneFp,
    }),
  ).toBe(true);
  expect(
    await honest.checkState({
      identity: f.identity,
      signerDeviceId: deviceSignerName({
        deviceId: f.laptop.deviceId,
        stateHash: f.v2Hash,
      }),
      signerUserKeyFingerprint: f.laptopFp,
    }),
  ).toBe(true);

  // Dishonest backdated state: laptop at v2 already proved phone was removed,
  // so a later state signed by phone citing v1 MUST be rejected!
  expect(
    await honest.checkState({
      identity: f.identity,
      signerDeviceId: deviceSignerName({
        deviceId: f.phone.deviceId,
        stateHash: f.v1Hash,
      }),
      signerUserKeyFingerprint: f.phoneFp,
    }),
  ).toBe(false);

  // Still-active laptop citing older v1 after v2 remains accepted (no false positive).
  const activeOlder = createPolicyDeviceMonotonicityTracker(userDeviceChain);
  expect(
    await activeOlder.checkState({
      identity: f.identity,
      signerDeviceId: deviceSignerName({
        deviceId: f.laptop.deviceId,
        stateHash: f.v2Hash,
      }),
      signerUserKeyFingerprint: f.laptopFp,
    }),
  ).toBe(true);
  expect(
    await activeOlder.checkState({
      identity: f.identity,
      signerDeviceId: deviceSignerName({
        deviceId: f.laptop.deviceId,
        stateHash: f.v1Hash,
      }),
      signerUserKeyFingerprint: f.laptopFp,
    }),
  ).toBe(true);
});

test("resolveReplacementAuthorizationSignerPublicKey validates schema and device signer", async () => {
  const f = await createChainFixture();
  const userDeviceChain = async (): Promise<UserDeviceChainProgress> =>
    f.progressV2;
  const payload = {
    adminGroupId: crypto.randomUUID(),
    adminGroupStateHash: "a".repeat(64),
    memberGroupId: crypto.randomUUID(),
    memberGroupStateHash: "b".repeat(64),
    organizationId: crypto.randomUUID(),
    organizationStateHash: "c".repeat(64),
    replacesOrganizationId: crypto.randomUUID(),
    rootContainerId: crypto.randomUUID(),
    rootManifestHash: "d".repeat(64),
    rootMetadataDocumentId: crypto.randomUUID(),
    signerDeviceId: deviceSignerName({
      deviceId: f.laptop.deviceId,
      stateHash: f.v2Hash,
    }),
    signerKeyFingerprint: f.laptopFp,
    userId: f.identity.userId,
  };
  const auth = {
    ...payload,
    signature: bytesToBase64(
      sign(
        organizationReplacementSigningBytes(payload),
        f.laptop.signingKeyPair.signingPrivateKey,
      ),
    ),
  };

  expect(
    await resolveReplacementAuthorizationSignerPublicKey({
      candidate: auth,
      identity: f.identity,
      rootSigningPublicKey: f.identity.signingPublicKey,
      userDeviceChain,
    }),
  ).toEqual(f.laptop.signingKeyPair.signingPublicKey);

  // Malformed payload throws invalid_shape
  await expect(
    resolveReplacementAuthorizationSignerPublicKey({
      candidate: { broken: true },
      identity: f.identity,
      rootSigningPublicKey: f.identity.signingPublicKey,
      userDeviceChain,
    }),
  ).rejects.toMatchObject({ code: "invalid_shape" });

  // Wrong device fingerprint throws signer_mismatch
  await expect(
    resolveReplacementAuthorizationSignerPublicKey({
      candidate: { ...auth, signerKeyFingerprint: f.phoneFp },
      identity: f.identity,
      rootSigningPublicKey: f.identity.signingPublicKey,
      userDeviceChain,
    }),
  ).rejects.toMatchObject({ code: "signer_mismatch" });
});
