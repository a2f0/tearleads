import {
  KeyingVerificationError,
  parseArtifactSigner,
  toFingerprint,
  type VerifiedOrganizationReplacementAuthorization,
  verifyOrganizationReplacementAuthorization,
} from "@tearleads/crypto";
import type { CreateOrganizationResponse } from "@tearleads/validators/response";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { TrustedUserIdentityResolver } from "../../../data/trustedUserIdentity";

async function resolveReplacementSignerPublicKey(input: {
  readonly authorization: unknown;
  readonly deviceSigner?:
    | TrustedUserIdentityResolver["deviceSigner"]
    | undefined;
  readonly encapsulationPublicKey?: Uint8Array | undefined;
  readonly signingPublicKey: Uint8Array;
  readonly userId: string;
}): Promise<Uint8Array> {
  if (typeof input.authorization !== "object" || input.authorization === null) {
    return input.signingPublicKey;
  }
  const signerDeviceId: unknown = Reflect.get(
    input.authorization,
    "signerDeviceId",
  );
  const signerKeyFingerprint: unknown = Reflect.get(
    input.authorization,
    "signerKeyFingerprint",
  );
  if (
    typeof signerDeviceId !== "string" ||
    typeof signerKeyFingerprint !== "string"
  ) {
    return input.signingPublicKey;
  }
  const cited = parseArtifactSigner(signerDeviceId);
  const rootSigningFingerprint = await toFingerprint(input.signingPublicKey);
  if (cited.kind === "root") {
    if (rootSigningFingerprint !== signerKeyFingerprint) {
      throw new KeyingVerificationError(
        "signer_mismatch",
        "Organization replacement signer fingerprint does not match root key",
      );
    }
    return input.signingPublicKey;
  }
  if (!input.deviceSigner || !input.encapsulationPublicKey) {
    throw new KeyingVerificationError(
      "missing_dependency",
      "A device-signed organization replacement needs a device chain reader",
    );
  }
  const deviceKey = await input.deviceSigner(
    {
      encapsulationKeyFingerprint: await toFingerprint(
        input.encapsulationPublicKey,
      ),
      encapsulationPublicKey: input.encapsulationPublicKey,
      identityTrustDomain: "",
      signingKeyFingerprint: rootSigningFingerprint,
      signingPublicKey: input.signingPublicKey,
      userId: input.userId,
    },
    {
      deviceId: cited.deviceId,
      signingKeyFingerprint: signerKeyFingerprint,
      stateHash: cited.stateHash,
    },
  );
  if (!deviceKey || (await toFingerprint(deviceKey)) !== signerKeyFingerprint) {
    throw new KeyingVerificationError(
      "signer_mismatch",
      "Organization replacement device signer could not be verified",
    );
  }
  return deviceKey;
}

/** The API's user/organization echoes are not authority to rehome local data. */
export async function verifyOrganizationReplacementResponse(input: {
  readonly deviceSigner?:
    | TrustedUserIdentityResolver["deviceSigner"]
    | undefined;
  readonly encapsulationPublicKey?: Uint8Array | undefined;
  readonly replacesOrganizationId: string;
  readonly response: CreateOrganizationResponse;
  readonly signingPublicKey: Uint8Array;
  readonly userId: string;
}): Promise<VerifiedOrganizationReplacementAuthorization> {
  const { response } = input;
  const signerPublicKey = await resolveReplacementSignerPublicKey({
    authorization: response.replacementAuthorization,
    deviceSigner: input.deviceSigner,
    encapsulationPublicKey: input.encapsulationPublicKey,
    signingPublicKey: input.signingPublicKey,
    userId: input.userId,
  });
  const authorization = verifyOrganizationReplacementAuthorization(
    response.replacementAuthorization,
    signerPublicKey,
  );
  if (
    authorization.replacesOrganizationId !== input.replacesOrganizationId ||
    authorization.userId !== input.userId ||
    response.userId !== input.userId ||
    authorization.organizationId !== response.organizationId ||
    authorization.rootContainerId !== response.rootContainerId ||
    authorization.rootManifestHash !== response.rootMetadataAccessStateHash ||
    authorization.rootMetadataDocumentId !== response.rootMetadataDocumentId ||
    response.rootMetadataAccessEpoch !== 1
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Organization replacement response does not match its signed authorization",
    );
  }
  return authorization;
}

export async function pinOrganizationReplacementResponse(
  input: Parameters<typeof verifyOrganizationReplacementResponse>[0] & {
    readonly execSql: ExecSql;
    readonly stillCurrent?: (() => boolean) | undefined;
  },
): Promise<boolean> {
  return new KeyingCheckpointRepository(
    input.execSql,
  ).persistOrganizationReplacementCheckpoints({
    authorization: await verifyOrganizationReplacementResponse(input),
    stillCurrent: input.stillCurrent,
  });
}
