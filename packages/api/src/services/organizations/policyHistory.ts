import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type { OrganizationPolicyHistoryResponse } from "@tearleads/validators/response";
import { runGetOrganizationPolicyHistoryWorkflow } from "../../workflows/organizations/policyHistory";
import type { ApiServiceRuntime } from "../runtime";
import { resolvePrincipalPolicyTransparencyProof } from "../transparency/proofAttachment";

export async function getOrganizationPolicyHistory(
  runtime: ApiServiceRuntime,
  input: {
    organizationId: string;
    requesterUserId: string;
    stateHash: string;
    beforeVersion?: number | undefined;
    afterVersion?: number | undefined;
    knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
  },
): Promise<OrganizationPolicyHistoryResponse> {
  const { knownCheckpoints, ...workflowInput } = input;
  const result = await runGetOrganizationPolicyHistoryWorkflow(
    runtime.db,
    workflowInput,
  );
  const principalRefs = [
    {
      principalId: result.organizationId,
      principalType: "organization" as const,
      stateHash: result.stateHash,
    },
    ...(result.evidence.organization
      ? [result.evidence.organization.head]
      : []),
    ...result.evidence.organizationPayloads.map((entry) => entry.reference),
    ...result.evidence.groups.map((entry) => entry.head),
  ];
  const transparencyProof = await resolvePrincipalPolicyTransparencyProof(
    runtime,
    { principalRefs },
    knownCheckpoints,
  );
  return {
    ...result,
    ...(transparencyProof === undefined ? {} : { transparencyProof }),
  };
}
