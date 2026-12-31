import { expect } from "bun:test";
import type { createTestUser, TestUser } from "@tearleads/test-utils";
import { getDefaultOrganizationId } from "../principals/principalPolicy";
import { submitAddOrganizationMember } from "./organizationGroupPolicyCommit";

export { getDefaultOrganizationId };

/**
 * Re-add a registered user to the organization's Members group through the
 * real signed policy PUT — the same access-gain transition production runs,
 * so tests exercising gain-side effects (roster sync, tombstone pruning) go
 * through the actual route wiring.
 */
export async function addOrganizationMember(input: {
  actor: ReturnType<typeof createTestUser>;
  member: TestUser;
  organizationId: string;
}): Promise<void> {
  const { response } = await submitAddOrganizationMember(input);
  if (!response) {
    return;
  }
  expect(response.status, await response.clone().text()).toBe(200);
}

export async function joinOrg(
  organizationId: string,
  actor: ReturnType<typeof createTestUser>,
  member: TestUser,
): Promise<void> {
  return addOrganizationMember({ actor, member, organizationId });
}
