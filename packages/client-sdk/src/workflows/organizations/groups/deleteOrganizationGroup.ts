import type { SigningKeyPair } from "@tearleads/crypto";
import type { DeleteOrganizationGroupRequest } from "@tearleads/validators/request";
import type { DeleteOrganizationGroupResponse } from "@tearleads/validators/response";
import { assertProjectionVerificationCurrent } from "../../../data/keyingProjectionVerification/types";
import { PrincipalPolicyBundleRepository } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import { buildOrganizationGroupDirectoryPolicyRequest } from "../../../data/principals/organizationGroupDirectoryRequest";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { TrustedUserIdentityResolver } from "../../../data/trustedUserIdentity";
import { loadOrganizationExternalAdminPolicy } from "../../principals/externalAdminPolicy";
import { acknowledgeGroupPolicyBundle } from "../groupPolicy/groupPolicyMutationAcknowledgement";
import type { PrincipalPolicyReadApi } from "../groupPolicy/groupPolicyMutationContext";
import { groupPolicyMutationHead } from "../groupPolicy/groupPolicyMutationHead";
import {
  projectionUserIds,
  resolveRequiredUserEncryptionTargets,
  resolveRequiredUserIdentities,
} from "../trustedOrganizationUsers";
import { removeOrganizationGroupHead } from "./organizationGroupDirectory";

export async function deleteOrganizationGroup(input: {
  readonly apiClient: PrincipalPolicyReadApi & {
    deleteOrganizationGroup: (
      organizationId: string,
      groupId: string,
      request: DeleteOrganizationGroupRequest,
    ) => Promise<DeleteOrganizationGroupResponse | null>;
  };
  /** The signer's KEM secret; without it the organization directory rotates. */
  readonly currentUserSecretKey?: UnwrapSecretKey | null | undefined;
  readonly execSql: ExecSql;
  readonly groupId: string;
  readonly organizationId: string;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly signerDeviceId?: string | undefined;
  readonly signerUserId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: SigningKeyPair;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<DeleteOrganizationGroupResponse> {
  const stillCurrent = input.stillCurrent;
  assertProjectionVerificationCurrent(stillCurrent);
  await input.apiClient.recoverPendingPrincipalMutation?.(input.organizationId);
  assertProjectionVerificationCurrent(stillCurrent);
  const externalAdminPolicy = await loadOrganizationExternalAdminPolicy({
    currentPolicyReader: input.apiClient,
    execSql: input.execSql,
    organizationId: input.organizationId,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    stillCurrent,
  });
  assertProjectionVerificationCurrent(stillCurrent);
  if (!externalAdminPolicy?.signerUserIds.includes(input.signerUserId)) {
    throw new Error("Organization admin authority could not be verified");
  }
  const adminProjection = externalAdminPolicy.adminBundle.currentProjection;
  const adminUsers = await resolveRequiredUserIdentities({
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    userIds: projectionUserIds(adminProjection),
  });
  const adminUserEncryptionKeys = await resolveRequiredUserEncryptionTargets({
    identities: adminUsers,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
  });
  const organizationRequest =
    await buildOrganizationGroupDirectoryPolicyRequest({
      adminProjection,
      adminUserEncryptionKeys,
      adminUsers,
      currentPolicy: externalAdminPolicy.bundle,
      currentUserSecretKey: input.currentUserSecretKey ?? null,
      descriptor: externalAdminPolicy.descriptor,
      groupHeads: removeOrganizationGroupHead({
        descriptor: externalAdminPolicy.descriptor,
        groupId: input.groupId,
      }),
      refreshAdminUserEncryptionKeys: () =>
        resolveRequiredUserEncryptionTargets({
          identities: adminUsers,
          refresh: true,
          resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
        }),
      signerDeviceId: input.signerDeviceId,
      signerUserId: input.signerUserId,
      signingFingerprint: input.signingFingerprint,
      signingKeyPair: input.signingKeyPair,
    });
  assertProjectionVerificationCurrent(stillCurrent);
  const stored = await input.apiClient.deleteOrganizationGroup(
    input.organizationId,
    input.groupId,
    { organizationPolicy: organizationRequest },
  );
  assertProjectionVerificationCurrent(stillCurrent);
  if (!stored) {
    throw new Error("Group could not be deleted");
  }
  if (
    stored.organizationId !== input.organizationId ||
    stored.groupId !== input.groupId
  ) {
    throw new Error("Group deletion response target mismatch");
  }
  const organization = await acknowledgeGroupPolicyBundle({
    currentPolicy: externalAdminPolicy.bundle,
    expectedHead: await groupPolicyMutationHead(organizationRequest),
    request: organizationRequest,
    response: stored.organizationPolicy,
  });
  await new PrincipalPolicyBundleRepository(
    input.execSql,
  ).persistLocallyAcknowledgedPrincipalPolicyBundles({
    entries: [organization],
    organizationId: input.organizationId,
    stillCurrent,
  });
  assertProjectionVerificationCurrent(stillCurrent);
  return stored;
}
