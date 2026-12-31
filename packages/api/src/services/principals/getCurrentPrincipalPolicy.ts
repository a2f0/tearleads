import type { PrincipalPolicyPageQuery } from "@tearleads/validators/operation";
import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type { PrincipalPolicyReadResponse } from "@tearleads/validators/response";
import { runReadCurrentPrincipalPolicyWorkflow } from "../../workflows/principals/reads/readCurrentPrincipalPolicy";
import type { ApiServiceRuntime } from "../runtime";
import { resolvePrincipalPolicyTransparencyProof } from "../transparency/proofAttachment";

/**
 * A pinned policy page, or the bare head of a conditional read naming the live
 * head, with current read authorization; strangers receive 403.
 */
export async function getCurrentPrincipalPolicy(
  runtime: ApiServiceRuntime,
  input: PrincipalPolicyPageQuery & {
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly principalId: string;
    readonly principalType: "group" | "organization";
    readonly requesterUserId: string;
  },
): Promise<PrincipalPolicyReadResponse> {
  const { knownCheckpoints, ...workflowInput } = input;
  const result = await runReadCurrentPrincipalPolicyWorkflow(
    runtime.db,
    workflowInput,
  );
  const principalRefs =
    "unchanged" in result
      ? [result.head]
      : [
          result.currentState,
          ...result.previousStates.map((entry) => entry.state),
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
