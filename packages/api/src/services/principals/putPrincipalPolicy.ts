import type {
  CommitOrganizationGroupPolicyRequest,
  KnownTransparencyCheckpoints,
} from "@tearleads/validators/request";
import type { CommitOrganizationGroupPolicyResponse } from "@tearleads/validators/response";
import {
  type CommitOrganizationGroupPolicyResult,
  runCommitOrganizationGroupPolicyWorkflow,
} from "../../workflows/principals/commitOrganizationGroupPolicy";
import { createIdentityBoundDatabaseWorkflowService } from "../identityBoundDatabaseWorkflowService";
import type { ApiServiceRuntime } from "../runtime";
import { resolvePrincipalPolicyTransparencyProof } from "../transparency/proofAttachment";

interface CommitOrganizationGroupPolicyServiceInput {
  readonly groupId: string;
  readonly organizationId: string;
  readonly readModelCursor?: string | undefined;
  readonly request: CommitOrganizationGroupPolicyRequest;
  readonly requesterUserId: string;
}

export const commitOrganizationGroupPolicy =
  createIdentityBoundDatabaseWorkflowService<
    CommitOrganizationGroupPolicyServiceInput,
    CommitOrganizationGroupPolicyResult
  >(runCommitOrganizationGroupPolicyWorkflow);

/**
 * Resolves and attaches `transparencyProof` to an already-committed policy
 * response. Must run AFTER post-commit session revocation and realtime
 * publishes so a post-commit `503` proof-assembly failure can never skip them
 * or strand them behind an idempotent replay.
 */
export async function attachCommitOrganizationGroupPolicyTransparencyProof(
  runtime: ApiServiceRuntime,
  policy: CommitOrganizationGroupPolicyResponse,
  knownCheckpoints?: KnownTransparencyCheckpoints | undefined,
): Promise<CommitOrganizationGroupPolicyResponse> {
  const principalRefs = [
    policy.groupPolicy.head,
    policy.organizationPolicy.head,
    ...(policy.memberPolicy ? [policy.memberPolicy.head] : []),
  ];
  const containerManifestHashes = [
    ...policy.groupPolicy.containerMutations,
    ...policy.organizationPolicy.containerMutations,
    ...(policy.memberPolicy?.containerMutations ?? []),
  ].map((mutation) => mutation.manifestHead.manifestHash);
  const transparencyProof = await resolvePrincipalPolicyTransparencyProof(
    runtime,
    { containerManifestHashes, principalRefs },
    { knownCheckpoints, postCommit: true },
  );
  if (transparencyProof === undefined) {
    return policy;
  }
  return {
    ...policy,
    transparencyProof,
  };
}
