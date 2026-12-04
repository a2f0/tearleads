import {
  KeyingVerificationError,
  toFingerprint,
  type VerifiedOrganizationReplacementAuthorization,
  verifyOrganizationReplacementAuthorization,
} from "@tearleads/crypto";
import type { CreateOrganizationResponse } from "@tearleads/validators/response";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { resolveReplacementAuthorizationSignerPublicKey } from "../../../data/principalContracts/principalSignerKey";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type {
  TrustedUserIdentityResolver,
  ValidatedUserIdentityCandidate,
} from "../../../data/trustedUserIdentity";

async function buildOptionalReplacementIdentity(input: {
  readonly encapsulationPublicKey?: Uint8Array | undefined;
  readonly identityTrustDomain?: string | undefined;
  readonly signingPublicKey: Uint8Array;
  readonly userId: string;
}): Promise<ValidatedUserIdentityCandidate | null> {
  if (!input.encapsulationPublicKey || !input.identityTrustDomain) {
    return null;
  }
  return {
    encapsulationKeyFingerprint: await toFingerprint(
      input.encapsulationPublicKey,
    ),
    encapsulationPublicKey: input.encapsulationPublicKey,
    identityTrustDomain: input.identityTrustDomain,
    signingKeyFingerprint: await toFingerprint(input.signingPublicKey),
    signingPublicKey: input.signingPublicKey,
    userId: input.userId,
  };
}

/** The API's user/organization echoes are not authority to rehome local data. */
export async function verifyOrganizationReplacementResponse(input: {
  readonly deviceSigner?:
    | TrustedUserIdentityResolver["deviceSigner"]
    | undefined;
  readonly encapsulationPublicKey?: Uint8Array | undefined;
  readonly identityTrustDomain?: string | undefined;
  readonly replacesOrganizationId: string;
  readonly response: CreateOrganizationResponse;
  readonly signingPublicKey: Uint8Array;
  readonly userDeviceChain?:
    | TrustedUserIdentityResolver["userDeviceChain"]
    | undefined;
  readonly userId: string;
}): Promise<VerifiedOrganizationReplacementAuthorization> {
  const { response } = input;
  const identity = await buildOptionalReplacementIdentity(input);
  const signerPublicKey = await resolveReplacementAuthorizationSignerPublicKey({
    candidate: response.replacementAuthorization,
    deviceSigner: input.deviceSigner,
    identity,
    rootSigningPublicKey: input.signingPublicKey,
    userDeviceChain: input.userDeviceChain,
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
