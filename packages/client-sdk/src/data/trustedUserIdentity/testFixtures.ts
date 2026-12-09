import {
  toFingerprint,
  USER_DEVICE_STATE_SUITE,
  type UserDeviceChainProgress,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type { UserIdentityResponse } from "@tearleads/validators/response";
import {
  brandTrustedUserIdentity,
  type TrustedUserIdentity,
  type TrustedUserIdentityResolver,
  type ValidatedUserIdentityCandidate,
} from "./types";

const SYNTHETIC_USER_DEVICE_STATE_HASH = "0".repeat(64);

async function syntheticUserDeviceChainProgress(
  identity: ValidatedUserIdentityCandidate,
): Promise<UserDeviceChainProgress | null> {
  if (identity.encapsulationPublicKey.length === 0) return null;
  const userEncryptionKeyFingerprint = await toFingerprint(
    identity.encapsulationPublicKey,
  );
  const userEncryptionPublicKey = bytesToBase64(
    identity.encapsulationPublicKey,
  );
  return {
    userId: identity.userId,
    rootSigningKeyFingerprint: identity.signingKeyFingerprint,
    rootRecoveryKeyFingerprint: userEncryptionKeyFingerprint,
    head: {
      suite: USER_DEVICE_STATE_SUITE,
      userId: identity.userId,
      version: 1,
      prevStateHash: null,
      keyEpoch: 1,
      rootSigningKeyFingerprint: identity.signingKeyFingerprint,
      rootRecoveryKeyFingerprint: userEncryptionKeyFingerprint,
      userEncryptionKeyFingerprint,
      devices: [],
      keyEnvelopesHash: SYNTHETIC_USER_DEVICE_STATE_HASH,
      sealedUserKeyringHash: null,
      signedAt: "2026-05-12T12:00:00.000Z",
      signerKind: "root",
      signerDeviceId: null,
      signerKeyFingerprint: identity.signingKeyFingerprint,
    },
    stateHashes: [SYNTHETIC_USER_DEVICE_STATE_HASH],
    devices: [],
    keyEpochs: [
      {
        keyEpoch: 1,
        openedVersion: 1,
        userEncryptionKeyFingerprint,
        userEncryptionPublicKey,
      },
    ],
  };
}

interface TestTrustedUserIdentityInput {
  readonly encapsulationKeyFingerprint?: string | undefined;
  readonly encapsulationPublicKey?: Uint8Array | undefined;
  readonly identityTrustDomain?: string | undefined;
  readonly signingKeyFingerprint: string;
  readonly signingPublicKey: Uint8Array;
  readonly userId: string;
}

export function createTestTrustedUserIdentity(
  input: TestTrustedUserIdentityInput,
): TrustedUserIdentity {
  return brandTrustedUserIdentity({
    encapsulationKeyFingerprint:
      input.encapsulationKeyFingerprint ?? "test-encapsulation-fingerprint",
    encapsulationPublicKey: input.encapsulationPublicKey ?? new Uint8Array(),
    identityTrustDomain:
      input.identityTrustDomain ?? "https://api.example.test",
    signingKeyFingerprint: input.signingKeyFingerprint,
    signingPublicKey: input.signingPublicKey,
    userId: input.userId,
  });
}

export function createTestTrustedUserIdentityResolver(
  input: TestTrustedUserIdentityInput,
): TrustedUserIdentityResolver {
  const identity = createTestTrustedUserIdentity(input);
  return Object.assign(
    async (userId: string) => (userId === identity.userId ? identity : null),
    {
      userDeviceChain: async (requested: ValidatedUserIdentityCandidate) =>
        requested.userId === identity.userId
          ? syntheticUserDeviceChainProgress(identity)
          : null,
    },
  );
}

export function createTestTrustedUserIdentityLookupResolver(
  lookup: (
    userId: string,
  ) => TrustedUserIdentity | null | Promise<TrustedUserIdentity | null>,
): TrustedUserIdentityResolver {
  return Object.assign(async (userId: string) => lookup(userId), {
    userDeviceChain: async (requested: ValidatedUserIdentityCandidate) =>
      syntheticUserDeviceChainProgress(requested),
  });
}

export function trustedUserIdentityFromResponse(
  response: UserIdentityResponse,
): TrustedUserIdentity {
  return createTestTrustedUserIdentity({
    encapsulationKeyFingerprint: response.encapsulationKeyFingerprint,
    encapsulationPublicKey: base64ToBytes(response.encapsulationPublicKey),
    signingKeyFingerprint: response.signingKeyFingerprint,
    signingPublicKey: base64ToBytes(response.signingPublicKey),
    userId: response.userId,
  });
}

/** Test-only adapter for lower-level workflow runtimes backed by mock APIs. */
export function createMockApiTrustedUserIdentityResolver(
  loadIdentity: (userId: string) => Promise<UserIdentityResponse | null>,
): TrustedUserIdentityResolver {
  return Object.assign(
    async (userId: string) => {
      const response = await loadIdentity(userId);
      return response ? trustedUserIdentityFromResponse(response) : null;
    },
    {
      userDeviceChain: async (requested: ValidatedUserIdentityCandidate) =>
        syntheticUserDeviceChainProgress(requested),
    },
  );
}
