import type {
  CommitOrganizationGroupPolicyRequest,
  KnownTransparencyCheckpoints,
} from "@tearleads/validators/request";
import {
  type CommitOrganizationGroupPolicyResult,
  runCommitOrganizationGroupPolicyWorkflow,
} from "../../workflows/principals/commitOrganizationGroupPolicy";
import { createIdentityBoundDatabaseWorkflowService } from "../identityBoundDatabaseWorkflowService";
import type { ApiServiceRuntime } from "../runtime";
import { resolvePrincipalPolicyTransparencyProof } from "../transparency/proofAttachment";

interface CommitOrganizationGroupPolicyServiceInput {
  readonly groupId: string;
  readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
  readonly organizationId: string;
  readonly readModelCursor?: string | undefined;
  readonly request: CommitOrganizationGroupPolicyRequest;
  readonly requesterUserId: string;
}

const runCommitOrganizationGroupPolicy =
  createIdentityBoundDatabaseWorkflowService<
    Omit<CommitOrganizationGroupPolicyServiceInput, "knownCheckpoints">,
    CommitOrganizationGroupPolicyResult
  >(runCommitOrganizationGroupPolicyWorkflow);

export async function commitOrganizationGroupPolicy(
  runtime: ApiServiceRuntime,
  input: CommitOrganizationGroupPolicyServiceInput,
  requestUrl?: string,
): Promise<CommitOrganizationGroupPolicyResult> {
  const { knownCheckpoints, ...workflowInput } = input;
  const result = await runCommitOrganizationGroupPolicy(
    runtime,
    workflowInput,
    requestUrl,
  );
  const { policy } = result;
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
    knownCheckpoints,
  );
  if (transparencyProof === undefined) {
    return result;
  }
  return {
    ...result,
    policy: {
      ...policy,
      transparencyProof,
    },
  };
}
