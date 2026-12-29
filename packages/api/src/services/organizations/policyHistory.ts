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
  // Prove the organization's own head and returned directory payloads (bounded
  // by PRINCIPAL_DISPLAY_HISTORY_PAGE_SIZE + 2 <= 34 leaves regardless of org
  // group count). Every group head in `evidence.groups` is cryptographically
  // committed inside those signed directory payloads, and each group's own
  // `principal_policy_head` is proved when fetched via GET /principals/history.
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
  ];
  const transparencyProof = await resolvePrincipalPolicyTransparencyProof(
    runtime,
    { principalRefs },
    { knownCheckpoints },
  );
  return {
    ...result,
    ...(transparencyProof === undefined ? {} : { transparencyProof }),
  };
}
