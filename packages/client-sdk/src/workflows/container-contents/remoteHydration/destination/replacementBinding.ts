import {
  KeyingVerificationError,
  verifyOrganizationReplacementAuthorization,
} from "@tearleads/crypto";
import {
  assertHeldContainerBinding,
  type HeldContainerBinding,
} from "../../../../data/persistence/container-contents/containerBinding";
import { KeyingCheckpointRepository } from "../../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { loadOrganizationFounder } from "../../../../data/persistence/organizationFounderPersistence";
import { resolvePolicyArtifactSignerPublicKey } from "../../../../data/principalContracts/principalSignerKey";
import { ProjectionDependencyUnavailableError } from "../../../../data/shared/dependencyUnavailable";
import type {
  TrustedUserIdentity,
  TrustedUserIdentityResolver,
} from "../../../../data/trustedUserIdentity";
import type { RemoteContainer, RemoteContainerHydrationState } from "../types";
import type { DestinationRole } from "./destinationRoleCache";

export interface BindingInput {
  readonly stillCurrent?: (() => boolean) | undefined;
  readonly heldBinding: HeldContainerBinding | null;
  readonly listed: Pick<RemoteContainer, "id" | "organizationId">;
  readonly role: DestinationRole;
  readonly runtime: RemoteContainerHydrationState["runtime"];
}

async function acceptsSharedReplacement(
  input: BindingInput,
  oldOrganizationId: string,
): Promise<boolean> {
  const { listed, role, runtime } = input;
  const founder = await loadOrganizationFounder(
    runtime.infra.execSql,
    oldOrganizationId,
  );
  if (!founder || role.createSignerUserId !== founder.userId) return false;
  const identity = await runtime.resolveTrustedUserIdentity(founder.userId);
  if (!identity)
    throw new ProjectionDependencyUnavailableError(
      "Replacement founder identity is unavailable",
    );
  if (identity.signingKeyFingerprint !== founder.signingKeyFingerprint)
    throw new KeyingVerificationError(
      "signer_mismatch",
      "Replacement founder differs from the held organization's pinned identity",
    );
  const response =
    await runtime.apiClient.getContainerReplacementAuthorizationsResult(
      listed.id,
      oldOrganizationId,
    );
  if (!response.ok) {
    if (response.status === 404) return false;
    throw new ProjectionDependencyUnavailableError(response.message);
  }
  const last = await verifyReplacementLineage({
    authorizations: response.data.authorizations,
    deviceSigner: runtime.resolveTrustedUserIdentity.deviceSigner,
    identity,
    oldOrganizationId,
    userId: founder.userId,
  });
  const replacementFounder = await loadOrganizationFounder(
    runtime.infra.execSql,
    listed.organizationId,
  );
  if (
    last?.organizationId !== listed.organizationId ||
    replacementFounder?.userId !== founder.userId ||
    replacementFounder.signingKeyFingerprint !==
      founder.signingKeyFingerprint ||
    replacementFounder.genesisStateHash !== last.organizationStateHash ||
    role.rootContainerId !== last.rootContainerId ||
    role.rootCreateManifestHash !== last.rootManifestHash ||
    role.rootMetadataDocumentId !== last.rootMetadataDocumentId
  )
    throw new KeyingVerificationError(
      "object_mismatch",
      "Replacement authorization does not bind the destination genesis",
    );
  // The founder also commits the reserved groups' genesis. Pin those even
  // when the readable folder's projection does not cite both groups yet.
  await new KeyingCheckpointRepository(
    runtime.infra.execSql,
  ).persistOrganizationReplacementCheckpoints({
    authorization: last,
    stillCurrent: input.stillCurrent,
  });
  return true;
}

async function resolveReplacementCandidateSigningKey(input: {
  readonly candidate: unknown;
  readonly deviceSigner: TrustedUserIdentityResolver["deviceSigner"];
  readonly identity: TrustedUserIdentity;
}): Promise<Uint8Array> {
  if (typeof input.candidate !== "object" || input.candidate === null) {
    return input.identity.signingPublicKey;
  }
  const signerDeviceId: unknown = Reflect.get(
    input.candidate,
    "signerDeviceId",
  );
  const signerKeyFingerprint: unknown = Reflect.get(
    input.candidate,
    "signerKeyFingerprint",
  );
  if (
    typeof signerDeviceId !== "string" ||
    typeof signerKeyFingerprint !== "string"
  ) {
    return input.identity.signingPublicKey;
  }
  const signingPublicKey = await resolvePolicyArtifactSignerPublicKey({
    deviceSigner: input.deviceSigner,
    identity: input.identity,
    signerDeviceId,
    signingKeyFingerprint: signerKeyFingerprint,
  });
  if (!signingPublicKey) {
    throw new KeyingVerificationError(
      "signer_mismatch",
      "Replacement authorization signer could not be verified",
    );
  }
  return signingPublicKey;
}

async function verifyReplacementLineage(input: {
  readonly authorizations: readonly unknown[];
  readonly deviceSigner: TrustedUserIdentityResolver["deviceSigner"];
  readonly identity: TrustedUserIdentity;
  readonly oldOrganizationId: string;
  readonly userId: string;
}) {
  let expected = input.oldOrganizationId;
  const visited = new Set([expected]);
  let last:
    | ReturnType<typeof verifyOrganizationReplacementAuthorization>
    | undefined;
  for (const candidate of input.authorizations) {
    const signingPublicKey = await resolveReplacementCandidateSigningKey({
      candidate,
      deviceSigner: input.deviceSigner,
      identity: input.identity,
    });
    const proof = verifyOrganizationReplacementAuthorization(
      candidate,
      signingPublicKey,
    );
    if (
      proof.replacesOrganizationId !== expected ||
      proof.userId !== input.userId ||
      visited.has(proof.organizationId)
    )
      throw new KeyingVerificationError(
        "object_mismatch",
        "Replacement authorization lineage does not extend the held organization",
      );
    expected = proof.organizationId;
    visited.add(expected);
    last = proof;
  }
  return last;
}

/** A foreign creator needs the held organization's pinned founder to authorize rehome. */
export async function assertPermittedDestinationBinding(
  input: BindingInput,
): Promise<void> {
  const { heldBinding: held, listed, role, runtime } = input;
  if (role.createSignerUserId === runtime.auth.userId) return;
  if (held?.metadataDocumentId === null)
    throw new KeyingVerificationError(
      "signer_mismatch",
      "a local folder can bind only to its own signed create",
    );
  if (
    held?.organizationId &&
    held.organizationId !== listed.organizationId &&
    role.systemSlot === null &&
    (await acceptsSharedReplacement(input, held.organizationId))
  )
    return;
  assertHeldContainerBinding(held, {
    organizationId: listed.organizationId,
    metadataDocumentIds: [role.metadataDocumentId],
  });
}
