import {
  encodeBuiltinGroupMetadata,
  type PrincipalContainerGrant,
} from "@tearleads/crypto";
import type { CreateOrganizationGroupRequest } from "@tearleads/validators/request";
import { type InitialPolicyMember, signInitialPolicy } from "./initialPolicy";

interface InitialGroupInput extends InitialPolicyMember {
  grants?: readonly PrincipalContainerGrant[] | undefined;
  groupId?: string | undefined;
}

export async function createInitialAdminGroupRequest(
  input: InitialGroupInput,
): Promise<CreateOrganizationGroupRequest> {
  return createInitialBuiltinGroupRequest(input, "admins");
}

// Members holds the registering user alone; the Admins group is no longer a
// nested member.
export async function createInitialMemberGroupRequest(
  input: InitialGroupInput,
): Promise<CreateOrganizationGroupRequest> {
  return createInitialBuiltinGroupRequest(input, "members");
}

async function createInitialBuiltinGroupRequest(
  input: InitialGroupInput,
  builtin: "admins" | "members",
): Promise<CreateOrganizationGroupRequest> {
  const groupId = input.groupId ?? crypto.randomUUID();
  return {
    groupId,
    initialGroupPolicy: await signInitialPolicy(input, {
      grants: input.grants ?? [],
      payloadCiphertext: encodeBuiltinGroupMetadata(builtin),
      principalId: groupId,
      principalType: "group",
    }),
  };
}
