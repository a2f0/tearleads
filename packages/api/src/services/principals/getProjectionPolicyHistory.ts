import type { ProjectionPolicyHistoryQuery } from "@tearleads/validators/operation";
import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type { PrincipalPolicySnapshotPageResponse } from "@tearleads/validators/response";
import { readProjectionPolicyHistoryGrant } from "../../workflows/principals/projection/projectionPolicyHistoryGrant";
import { runReadProjectionPolicyHistoryWorkflow } from "../../workflows/principals/projection/readProjectionPolicyHistory";
import type { ApiServiceRuntime } from "../runtime";
import {
  resolvePrincipalPolicyTransparencyProof,
  resolveRuntimeActiveTransparencyLogId,
} from "../transparency/proofAttachment";

export async function getProjectionPolicyHistory(
  runtime: ApiServiceRuntime,
  input: ProjectionPolicyHistoryQuery & {
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly requesterUserId: string;
  },
): Promise<PrincipalPolicySnapshotPageResponse> {
  const { knownCheckpoints, ...workflowInput } = input;
  const page = await runReadProjectionPolicyHistoryWorkflow(
    runtime.db,
    workflowInput,
  );
  if (resolveRuntimeActiveTransparencyLogId(runtime) === null) {
    return page;
  }
  const headRef =
    page.currentState ??
    readProjectionPolicyHistoryGrant(input.grant, input.requesterUserId).head;
  const transparencyProof = await resolvePrincipalPolicyTransparencyProof(
    runtime,
    {
      principalRefs: [
        headRef,
        ...page.previousStates.map((entry) => entry.state),
      ],
    },
    { knownCheckpoints },
  );
  return {
    ...page,
    ...(transparencyProof === undefined ? {} : { transparencyProof }),
  };
}
