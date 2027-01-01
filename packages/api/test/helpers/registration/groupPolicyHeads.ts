import {
  type ContainerGrantPrincipalHead,
  computePrincipalStateHash,
} from "@tearleads/crypto";
import type { CreateOrganizationGroupRequest } from "@tearleads/validators/request";

export async function principalHeadFromInitialGroupPolicy(input: {
  group: CreateOrganizationGroupRequest;
}): Promise<ContainerGrantPrincipalHead> {
  const { initialGroupPolicy } = input.group;

  return {
    principalType: "group",
    principalId: input.group.groupId,
    version: initialGroupPolicy.state.version,
    keyEpoch: initialGroupPolicy.state.keyEpoch,
    stateHash: await computePrincipalStateHash(initialGroupPolicy.state),
    keyFingerprint: initialGroupPolicy.state.keyFingerprint,
  };
}
