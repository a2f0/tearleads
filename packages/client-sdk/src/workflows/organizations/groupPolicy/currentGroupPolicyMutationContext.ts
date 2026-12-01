import {
  type PrincipalPolicyExternalAuthority,
  type ReferencedPrincipalHead,
  serializeKeyingCanonicalJson,
  type VerifiedPrincipalPolicyCurrent,
} from "@tearleads/crypto";
import { assertProjectionVerificationCurrent } from "../../../data/keyingProjectionVerification/types";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { requireOrganizationGroupHead } from "../../../data/principalContracts/organizationAuthorityDescriptor";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { PrincipalPolicyCurrentResolver } from "../../principals/runtimePolicyRecovery";
import { createSelectedCurrentGroupMetadataContainerVerifier } from "../groupMetadata/currentGroupMetadataAuthority";
import { assertGroupMetadataBinding } from "../groupMetadata/groupMetadataBinding";
import { loadCurrentOrganizationMutationAuthority } from "../principalMutations/currentOrganizationMutationAuthority";
import { requireSignerCanManageGroup } from "./groupMutationAuthorization";

/** Exact current directory, strict Admins and group evidence for one mutation. */
export async function loadCurrentGroupPolicyMutationContext(input: {
  readonly authority?:
    | Awaited<ReturnType<typeof loadCurrentOrganizationMutationAuthority>>
    | undefined;
  readonly execSql: ExecSql;
  readonly groupId: string;
  readonly organizationId: string;
  readonly signerUserId: string;
  readonly resolveCurrentPolicy: PrincipalPolicyCurrentResolver;
  readonly recoverPendingPrincipalMutation: (
    organizationId: string,
  ) => Promise<void>;
  readonly stillCurrent: () => boolean;
}) {
  input = { ...input };
  const { authority, currentOrgAdminUserIds } =
    input.authority ?? (await loadCurrentOrganizationMutationAuthority(input));
  const group = await authority.readGroup(input.groupId);
  const stillCurrent = () =>
    input.stillCurrent() && authority.stillCurrent() && group.stillCurrent();
  assertProjectionVerificationCurrent(stillCurrent);
  assertGroupMetadataBinding(group.current, authority.descriptor);
  requireSignerCanManageGroup(
    group.current,
    currentOrgAdminUserIds,
    input.signerUserId,
  );
  await new KeyingCheckpointRepository(
    input.execSql,
  ).advanceKeyingCheckpointsAtomically({
    access: [],
    organizationId: input.organizationId,
    policies: [...group.dependencies, group.policy],
    stillCurrent,
  });
  assertProjectionVerificationCurrent(stillCurrent);
  const adminHead = requireOrganizationGroupHead(
    authority.descriptor,
    authority.descriptor.adminGroupId,
  );
  const externalAuthority: PrincipalPolicyExternalAuthority = {
    currentHead: adminHead,
    states: [
      { head: adminHead, projection: authority.admins.policy.projection },
    ],
  };
  // A reused citation keeps the lifetime of the read that produced it.
  const references = new Map<
    string,
    Promise<{
      readonly policy: VerifiedPrincipalPolicyCurrent;
      readonly stillCurrent: () => boolean;
    }>
  >();
  return {
    adminGroupId: authority.descriptor.adminGroupId,
    adminCurrent: authority.admins,
    currentPolicy: group.current,
    verifiedCurrentPolicy: group.policy,
    verifyMetadataContainer:
      createSelectedCurrentGroupMetadataContainerVerifier({
        authority,
        organizationId: input.organizationId,
        stillCurrent,
      }),
    currentOrgAdminUserIds,
    externalAuthority,
    isOrganizationAdminsGroup:
      input.groupId === authority.descriptor.adminGroupId,
    localPolicyCheckpoint: group.policy.checkpoint,
    memberGroupId: authority.descriptor.memberGroupId,
    organizationDescriptor: authority.descriptor,
    organizationCurrent: authority.directory,
    async readPredecessorReference(reference: ReferencedPrincipalHead) {
      assertProjectionVerificationCurrent(stillCurrent);
      const owned = structuredClone(reference);
      const key = serializeKeyingCanonicalJson({ ...owned });
      let pending = references.get(key);
      if (!pending) {
        // Keep at most one bounded selection's citations, even across many paths.
        if (references.size === 128) {
          const oldest = references.keys().next().value;
          if (oldest !== undefined) references.delete(oldest);
        }
        pending = authority.readGroup(input.groupId, owned);
        references.set(key, pending);
      }
      const selected = await pending.catch((error: unknown) => {
        if (references.get(key) === pending) references.delete(key);
        throw error;
      });
      assertProjectionVerificationCurrent(stillCurrent);
      assertProjectionVerificationCurrent(selected.stillCurrent);
      return selected.policy;
    },
    stillCurrent,
  };
}
