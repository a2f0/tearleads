import type { PrincipalMemberEnvelopesQuery } from "@tearleads/validators/operation";
import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type { CurrentPrincipalMemberEnvelopesResponse } from "@tearleads/validators/response";
import { runReadPrincipalMemberEnvelopesWorkflow } from "../../workflows/principals/reads/readPrincipalMemberEnvelopes";
import type { ApiServiceRuntime } from "../runtime";
import { resolvePrincipalPolicyTransparencyProof } from "../transparency/proofAttachment";

/**
 * The member envelopes of one named state of a principal, to the policy read's
 * callers; strangers receive 403 and a state the principal never had 404.
 */
export async function getPrincipalMemberEnvelopes(
  runtime: ApiServiceRuntime,
  input: PrincipalMemberEnvelopesQuery & {
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly principalId: string;
    readonly principalType: "group" | "organization";
    readonly requesterUserId: string;
  },
): Promise<CurrentPrincipalMemberEnvelopesResponse> {
  const { knownCheckpoints, ...workflowInput } = input;
  const result = await runReadPrincipalMemberEnvelopesWorkflow(
    runtime.db,
    workflowInput,
  );
  const transparencyProof = await resolvePrincipalPolicyTransparencyProof(
    runtime,
    {
      principalRefs: [
        {
          principalId: result.principalId,
          principalType: result.principalType,
          stateHash: result.stateHash,
        },
      ],
    },
    { knownCheckpoints },
  );
  return {
    ...result,
    ...(transparencyProof === undefined ? {} : { transparencyProof }),
  };
}
