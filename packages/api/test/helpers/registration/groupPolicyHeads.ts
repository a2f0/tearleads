import {
  type ContainerGrantPrincipalHead,
  computePrincipalStateHash,
} from "@tearleads/crypto";
import type {
  CreateOrganizationGroupRequest,
  PrincipalPolicyRef,
} from "@tearleads/validators/request";
import { principalPolicyRef } from "../principals/principalPolicyRefs";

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

export async function principalPolicyRefFromInitialGroupPolicy(input: {
  group: CreateOrganizationGroupRequest;
}): Promise<PrincipalPolicyRef> {
  return principalPolicyRef(await principalHeadFromInitialGroupPolicy(input));
}
