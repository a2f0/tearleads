import { expect, test } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  toFingerprint,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import {
  createUserDeviceChainResolver,
  type TrustedUserIdentity,
  type TrustedUserIdentityResolver,
} from "../../../../data/trustedUserIdentity";
import { collectRotationReferencedUserDeviceHeads } from "./rotationWraps";

test("collectRotationReferencedUserDeviceHeads refreshes cached direct-user chains after a recipient removes a device", async () => {
  const userId = crypto.randomUUID();
  const rootSigning = generateSigningSeedAndKeyPair();
  const rootRecovery = generateKemSeedAndKeyPair();
  const identityRoot = {
    rootRecoveryPublicKey: rootRecovery.publicKey,
    rootSigningPublicKey: rootSigning.signingPublicKey,
    userId,
  };
  const device1 = generateUserDeviceKeys();
  const device2 = generateUserDeviceKeys();
  const epoch1Secret = createUserKeyEpochSecret();
  const genesis = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: device1.deviceId,
        encapsulationPublicKey: device1.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: null,
        signingPublicKey: device1.signingKeyPair.signingPublicKey,
      },
      {
        deviceId: device2.deviceId,
        encapsulationPublicKey: device2.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: null,
        signingPublicKey: device2.signingKeyPair.signingPublicKey,
      },
    ],
    identity: identityRoot,
    keyEpochSecrets: [epoch1Secret],
    progress: null,
    removeDeviceIds: [],
    signedAt: "2026-04-08T00:00:00.000Z",
    signer: {
      kind: "root",
      signingPrivateKey: rootSigning.signingPrivateKey,
    },
  });
  const links: UserDeviceStateLink[] = [genesis.bundle.link];
  const trustedIdentity = {
    encapsulationKeyFingerprint: await toFingerprint(rootRecovery.publicKey),
    encapsulationPublicKey: rootRecovery.publicKey,
    identityTrustDomain: "https://api.example.test",
    signingKeyFingerprint: await toFingerprint(rootSigning.signingPublicKey),
    signingPublicKey: rootSigning.signingPublicKey,
    userId,
  } as TrustedUserIdentity;

  const { resolveUserDeviceChain } = createUserDeviceChainResolver({
    loadPage: async (_id, afterVersion) => {
      const headLink = links.at(-1);
      if (!headLink) return { head: null, links: [] };
      const verified = await verifyUserDeviceChain({
        identity: identityRoot,
        links,
      });
      if (!verified.ok) throw verified.error;
      return {
        head: {
          stateHash: verified.value.stateHashes.at(-1) ?? "",
          userId,
          version: headLink.state.version,
        },
        links: links.slice(afterVersion),
      };
    },
  });

  const resolveUserKey = Object.assign(
    async (requestedId: string) =>
      requestedId === userId ? trustedIdentity : null,
    { userDeviceChain: resolveUserDeviceChain },
  ) as TrustedUserIdentityResolver;

  // Prime the resolver cache at epoch 1.
  const first = await collectRotationReferencedUserDeviceHeads({
    directGrants: [
      { accessLevel: "write", subjectId: userId, subjectType: "user" },
    ],
    operationLabel: "Container rekey",
    resolveUserKey,
  });
  expect(first).toHaveLength(1);
  expect(first[0]?.userKeyEpoch).toBe(1);

  // Recipient removes device2, advancing the server chain to epoch 2.
  const epoch2Secret = createUserKeyEpochSecret();
  const rotated = await authorUserDeviceState({
    addDevices: [],
    identity: identityRoot,
    keyEpochSecrets: [epoch1Secret, epoch2Secret],
    progress: genesis.progress,
    removeDeviceIds: [device2.deviceId],
    signedAt: "2026-04-08T00:01:00.000Z",
    signer: {
      kind: "root",
      signingPrivateKey: rootSigning.signingPrivateKey,
    },
  });
  links.push(rotated.bundle.link);

  // Subsequent rotation MUST refresh past the cached epoch-1 chain and return epoch 2.
  const second = await collectRotationReferencedUserDeviceHeads({
    directGrants: [
      { accessLevel: "write", subjectId: userId, subjectType: "user" },
    ],
    operationLabel: "Container revoke",
    resolveUserKey,
  });
  expect(second).toHaveLength(1);
  expect(second[0]?.userKeyEpoch).toBe(2);
  expect(second[0]?.userDeviceStateHash).toBe(rotated.progress.stateHashes[1]);
});
