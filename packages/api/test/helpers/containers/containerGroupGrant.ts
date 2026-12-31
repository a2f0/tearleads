import type { VerifiedContainerKekState } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type { AccessManifestBundleWire } from "@tearleads/validators/request";
import { joinOrg } from "../organizations/organizationMembership";
import {
  buildManagedGroupGrantMutation,
  createGrantedOrganizationReadGroup,
  submitSuccessor,
} from "../principals/rotatedReadGroupGrant";
import {
  asVerifiedContainerManifest,
  loadPrincipalPoliciesForContainerPaths,
} from "./containerEventWire";
import {
  type StoredContainerMutation,
  withStoredContainerMutation,
} from "./storedContainerMutation";

export interface GrantableContainerFixture {
  readonly bundle: AccessManifestBundleWire;
  readonly kekState: VerifiedContainerKekState;
  readonly plaintextKek: Uint8Array;
}

/**
 * Creates a read group (optionally seeded with `member`) and grants it on a
 * non-root container through the organization group policy commit. The
 * parent's KEK state and path come from the caller, as a client's do.
 */
export async function grantContainerThroughReadGroup(input: {
  readonly accessLevel?: "read" | "write";
  readonly actor: TestUser;
  readonly container: GrantableContainerFixture;
  readonly member?: TestUser | undefined;
  readonly parentKekState: VerifiedContainerKekState;
  readonly parentPath: readonly AccessManifestBundleWire[];
}): Promise<{
  readonly groupId: string;
  readonly response: StoredContainerMutation;
}> {
  const organizationId = asVerifiedContainerManifest(input.container.bundle)
    .state.organizationId;
  if (input.member) {
    await joinOrg(organizationId, input.actor, input.member);
  }
  const accessLevel = input.accessLevel ?? "read";
  const { granted, groupId } = await createGrantedOrganizationReadGroup({
    accessLevel,
    actor: input.actor,
    additionalMembers: input.member ? [input.member] : [],
    containerId: input.container.kekState.containerId,
    name: "Child readers",
    organizationId,
  });
  const previousContainerPath = [...input.parentPath, input.container.bundle];
  const pathPolicies = await loadPrincipalPoliciesForContainerPaths([
    previousContainerPath,
  ]);
  const response = await submitSuccessor({
    actor: input.actor,
    containerMutation: await buildManagedGroupGrantMutation({
      accessLevel,
      actor: input.actor,
      container: input.container,
      parentKekState: input.parentKekState,
      policy: granted.policy,
      previousContainerPath,
      principalPolicies: pathPolicies,
    }),
    groupId,
    organizationId,
    successor: granted,
  });
  return { groupId, response: await withStoredContainerMutation(response) };
}
