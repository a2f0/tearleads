import type { SigningKeyPair } from "@tearleads/crypto";
import { assertProjectionVerificationCurrent } from "../../../data/keyingProjectionVerification/types";
import { buildOrganizationGroupDirectoryPolicyRequest } from "../../../data/principals/organizationGroupDirectoryRequest";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { TrustedUserIdentityResolver } from "../../../data/trustedUserIdentity";
import type { CurrentOrganizationMutationContext } from "../principalMutations/runtimeCurrentOrganizationMutation";
import {
  projectionUserIds,
  resolveRequiredUserEncryptionTargets,
  resolveRequiredUserIdentities,
} from "../trustedOrganizationUsers";
import type { deleteOrganizationGroup } from "./deleteOrganizationGroup";
import { removeOrganizationGroupHead } from "./organizationGroupDirectory";

/** Delete against a verified directory without loading the removed group's history. */
export async function deleteCurrentOrganizationGroup(input: {
  readonly apiClient: Pick<
    Parameters<typeof deleteOrganizationGroup>[0]["apiClient"],
    "deleteOrganizationGroup"
  >;
  readonly context: CurrentOrganizationMutationContext;
  readonly groupId: string;
  readonly organizationId: string;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  readonly signerDeviceId?: string | undefined;
  readonly signerUserId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: SigningKeyPair;
  /** The signer's KEM secret; it checks the kept directory key still opens. */
  readonly currentUserSecretKey: UnwrapSecretKey | null;
}) {
  const { context } = input;
  assertProjectionVerificationCurrent(context.stillCurrent);
  const adminProjection = context.admins.policy.projection;
  const adminUsers = await resolveRequiredUserIdentities({
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    userIds: projectionUserIds(adminProjection),
  });
  const adminUserEncryptionKeys = await resolveRequiredUserEncryptionTargets({
    identities: adminUsers,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
  });
  const request = await buildOrganizationGroupDirectoryPolicyRequest({
    ...input,
    adminProjection,
    adminUserEncryptionKeys,
    adminUsers,
    currentPolicy: context.directory.current,
    currentUserSecretKey: input.currentUserSecretKey,
    descriptor: context.descriptor,
    groupHeads: removeOrganizationGroupHead({
      descriptor: context.descriptor,
      groupId: input.groupId,
    }),
    refreshAdminUserEncryptionKeys: () =>
      resolveRequiredUserEncryptionTargets({
        identities: adminUsers,
        refresh: true,
        resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
      }),
  });
  assertProjectionVerificationCurrent(context.stillCurrent);
  const stored = await input.apiClient.deleteOrganizationGroup(
    input.organizationId,
    input.groupId,
    { organizationPolicy: request },
  );
  assertProjectionVerificationCurrent(context.stillCurrent);
  if (!stored) throw new Error("Group could not be deleted");
  if (
    stored.organizationId !== input.organizationId ||
    stored.groupId !== input.groupId
  )
    throw new Error("Group deletion response target mismatch");
  await context.retainDirectory(request, stored.organizationPolicy);
  assertProjectionVerificationCurrent(context.stillCurrent);
  return stored;
}
