import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import { isStaleParentContainerPathFailure } from "../../../../data/containers/shared/mutationFailures";
import type {
  ContainerCreateApi,
  ContainerMutationSubmitFailure,
} from "../../../../data/containers/shared/types";
import type { ReferencedPrincipalPolicyWarmer } from "../../../../data/keyingProjectionVerification";
import { recoverPrincipalPolicyRepair } from "../../../principals/policyRepair";
import type { PrincipalPolicyRepairBudget } from "../../../principals/policyRepairBudget";

export interface ContainerCreateRepairState {
  didRepairStaleParent: boolean;
  policyRepairs: PrincipalPolicyRepairBudget;
}

type ContainerCreateFailureRepair =
  | { readonly kind: "none" }
  | { readonly kind: "unavailable" }
  | {
      readonly kind: "retry";
      readonly parentProjection: ContainerWriterProjectionResponse;
    };

export async function repairContainerCreateFailure(input: {
  readonly apiClient: ContainerCreateApi;
  readonly failure: ContainerMutationSubmitFailure;
  readonly parentContainerId: string;
  readonly parentProjection: ContainerWriterProjectionResponse;
  readonly state: ContainerCreateRepairState;
  readonly warmReferencedPrincipalPolicies?:
    | ReferencedPrincipalPolicyWarmer
    | undefined;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<ContainerCreateFailureRepair> {
  if (input.stillCurrent?.() === false) {
    return { kind: "unavailable" };
  }
  const repairedPolicy =
    input.state.policyRepairs.take(input.failure.stalePrincipalHeads) &&
    (await recoverPrincipalPolicyRepair({
      heads: input.failure.stalePrincipalHeads,
      organizationId: input.parentProjection.organizationId,
      warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
      stillCurrent: input.stillCurrent,
    }));
  if (input.stillCurrent?.() === false) {
    return { kind: "unavailable" };
  }
  if (!repairedPolicy) {
    if (
      input.state.didRepairStaleParent ||
      !isStaleParentContainerPathFailure(input.failure)
    )
      return { kind: "none" };
    input.state.didRepairStaleParent = true;
  }
  // Recovery may select newer policies. Rebuild against a fresh public evidence
  // source so the old projection cannot conflict with newly admitted pins.
  input.apiClient.evictContainerWriterProjection(input.parentContainerId);
  const parentProjection = await input.apiClient.getContainerWriterProjection(
    input.parentContainerId,
    { stillCurrent: input.stillCurrent },
  );
  if (input.stillCurrent?.() === false) {
    return { kind: "unavailable" };
  }
  return parentProjection
    ? { kind: "retry", parentProjection }
    : { kind: "unavailable" };
}
