import {
  KeyingVerificationError,
  parseArtifactSigner,
} from "@tearleads/crypto";
import type { DocumentWriterPublicKeyResolver } from "../../data/documents/shared/types";
import { ProjectionDependencyUnavailableError } from "../../data/shared/dependencyUnavailable";
import {
  isDatabaseTransactionBusyError,
  isDatabaseUnavailableError,
} from "../../data/sqlite/availability/databaseUnavailable";
import {
  requireTrustedUserIdentityResolver,
  type TrustedUserIdentityResolver,
} from "../../data/trustedUserIdentity";

interface DocumentWriterPublicKeyRuntime {
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly util: {
    readonly log: (message: string) => void;
  };
}

/**
 * The writer's device chain could not be read. Kept apart from the identity
 * read's own unavailability, which this resolver answers with null.
 */
class DeviceChainUnavailable extends ProjectionDependencyUnavailableError {}

export function createDocumentWriterPublicKeyResolver(input: {
  readonly logPrefix: string;
  readonly runtime: DocumentWriterPublicKeyRuntime;
  readonly writerKeyLabel: string;
}): DocumentWriterPublicKeyResolver {
  const resolveTrustedUserIdentity = requireTrustedUserIdentityResolver(
    input.runtime.resolveTrustedUserIdentity,
  );
  const cache = new Map<string, Promise<Uint8Array | null>>();

  return async ({
    writerDeviceId,
    writerSigningKeyFingerprint,
    writerUserId,
  }) => {
    // A root-signed header's name is its writer's to choose, so it is no
    // part of the key: every such name resolves the same root key.
    const signerName =
      parseArtifactSigner(writerDeviceId).kind === "device"
        ? writerDeviceId
        : "root";
    const cacheKey = `${writerUserId}:${writerSigningKeyFingerprint}:${signerName}`;
    let cached = cache.get(cacheKey);
    if (!cached) {
      cached = resolveWriterPublicKey({
        authorFingerprint: writerSigningKeyFingerprint,
        logPrefix: input.logPrefix,
        resolveTrustedUserIdentity,
        util: input.runtime.util,
        writerDeviceId,
        writerKeyLabel: input.writerKeyLabel,
        writerUserId,
      }).catch((error: unknown) => {
        cache.delete(cacheKey);
        throw error;
      });
      cache.set(cacheKey, cached);
    }

    return cached;
  };
}

async function resolveWriterPublicKey(input: {
  readonly authorFingerprint: string;
  readonly logPrefix: string;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly util: DocumentWriterPublicKeyRuntime["util"];
  readonly writerDeviceId: string;
  readonly writerKeyLabel: string;
  readonly writerUserId: string;
}): Promise<Uint8Array | null> {
  try {
    const identity = await input.resolveTrustedUserIdentity(input.writerUserId);
    if (!identity) {
      return null;
    }
    const cited = parseArtifactSigner(input.writerDeviceId);
    if (cited.kind === "device") {
      const { deviceSigner } = input.resolveTrustedUserIdentity;
      if (!deviceSigner) {
        throw new KeyingVerificationError(
          "missing_dependency",
          "a device-signed write header needs a device chain reader",
        );
      }
      return await deviceSigner(identity, {
        deviceId: cited.deviceId,
        signingKeyFingerprint: input.authorFingerprint,
        stateHash: cited.stateHash,
      }).catch((error: unknown) => {
        throw error instanceof ProjectionDependencyUnavailableError
          ? new DeviceChainUnavailable(error.message)
          : error;
      });
    }

    if (identity.signingKeyFingerprint !== input.authorFingerprint) {
      input.util.log(
        `${input.logPrefix}: skipped ${input.writerKeyLabel} for ${input.writerUserId} because the signing fingerprint does not match the writer.`,
      );
      return null;
    }

    return identity.signingPublicKey;
  } catch (error) {
    // A device chain that could not be read says nothing about the writer:
    // the pass fails and runs again, where a null would reject the header.
    if (
      error instanceof KeyingVerificationError ||
      error instanceof DeviceChainUnavailable
    ) {
      throw error;
    }
    // A vanished database is infrastructure loss, not an unresolvable writer.
    // Returning null here would surface downstream as a generic "writer public
    // key missing" verification error that sync lanes cannot classify, so the
    // lane would count a real failure for a routine runtime swap. Rethrow and
    // let the lanes' shouldIgnoreError treat it as the benign signal it is. A
    // read another tab's transaction held off is no more an unresolvable
    // writer: rethrow it so the pass fails and re-runs instead of rejecting.
    if (
      isDatabaseUnavailableError(error) ||
      isDatabaseTransactionBusyError(error)
    ) {
      throw error;
    }
    input.util.log(
      `${input.logPrefix}: skipped ${input.writerKeyLabel} for ${input.writerUserId} because it could not be loaded.`,
    );
    return null;
  }
}
