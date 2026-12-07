import type { MessageInitShape } from "@bufbuild/protobuf";
import {
  createIdentityServiceClient,
  type IdentityServiceClient,
} from "./generated/tearleads/core/v1/identity_client";
import {
  type CreateSeedPhraseRequestSchema,
  type DeriveIdentityKeyPairsRequestSchema,
  SeedPhraseStatus,
  type UserIdentityBundleFingerprintRequestSchema,
} from "./generated/tearleads/core/v1/identity_pb";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import { TearleadsCoreError } from "./rpc";
import type { CoreWasmTransport } from "./transport";

const SEED_PHRASE_ENTROPY_BYTES = 32;

/**
 * A lone surrogate cannot be written as UTF-8: the Protobuf encoder would
 * replace it with U+FFFD, and two different strings would reach the core as
 * one.
 */
function requireWellFormed(label: string, value: string | undefined): void {
  if (value !== undefined && !value.isWellFormed()) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `${label} must be well-formed Unicode`,
    );
  }
}

/**
 * Wraps the generated Sans-I/O `IdentityServiceClient` with the host CSPRNG
 * default and transport-boundary checks:
 * - `createSeedPhrase`: draws 32 bytes of entropy from
 *   `crypto.getRandomValues` unless explicit `entropy` is passed, and wipes
 *   what it drew.
 * - `deriveIdentityKeyPairs`: verifies that a response carries a normalized
 *   phrase and key pairs exactly when its status is `VALID`.
 * - `userIdentityBundleFingerprint`: refuses text holding a lone surrogate,
 *   so the commitment stays one-to-one with what the caller passed.
 */
export function createIdentityClient(
  transport: CoreWasmTransport,
): IdentityServiceClient {
  const raw = createIdentityServiceClient(transport);

  return {
    ...raw,
    createSeedPhrase(
      request?: MessageInitShape<typeof CreateSeedPhraseRequestSchema>,
    ) {
      if (request?.entropy !== undefined) {
        return raw.createSeedPhrase(request);
      }
      const entropy = crypto.getRandomValues(
        new Uint8Array(SEED_PHRASE_ENTROPY_BYTES),
      );
      try {
        return raw.createSeedPhrase({ ...request, entropy });
      } finally {
        entropy.fill(0);
      }
    },
    deriveIdentityKeyPairs(
      request?: MessageInitShape<typeof DeriveIdentityKeyPairsRequestSchema>,
    ) {
      const response = raw.deriveIdentityKeyPairs(request);
      const valid = response.status === SeedPhraseStatus.VALID;
      const derived =
        response.keyPairs !== undefined && response.seedPhrase !== "";
      const empty =
        response.keyPairs === undefined && response.seedPhrase === "";
      if (valid ? !derived : !empty) {
        response.keyPairs?.signingSecretKey.fill(0);
        response.keyPairs?.encapsulationSecretKey.fill(0);
        throw new TearleadsCoreError(
          ErrorCode.INTERNAL,
          "identity key derivation returned keys that disagree with its status",
        );
      }
      return response;
    },
    userIdentityBundleFingerprint(
      request?: MessageInitShape<
        typeof UserIdentityBundleFingerprintRequestSchema
      >,
    ) {
      requireWellFormed("identity trust domain", request?.identityTrustDomain);
      requireWellFormed("user id", request?.userId);
      return raw.userIdentityBundleFingerprint(request);
    },
  };
}
