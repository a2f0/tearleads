import { expect, test } from "bun:test";
import {
  commitOrganizationGroupPolicyOperation,
  getPrincipalMemberEnvelopesOperation,
} from "@tearleads/validators/operation";
import {
  commitOrganizationGroupPolicy,
  getPrincipalMemberEnvelopes,
} from "./policy";

const organizationId = "22222222-2222-4222-8222-222222222222";
const principalId = "11111111-1111-4111-8111-111111111111";
const stateHash = "a".repeat(64);

test("principal policy client metadata derives from shared operations", () => {
  expect(getPrincipalMemberEnvelopes).toMatchObject({
    method: getPrincipalMemberEnvelopesOperation.method,
  });
  expect(commitOrganizationGroupPolicy).toMatchObject({
    method: commitOrganizationGroupPolicyOperation.method,
  });
  expect(
    getPrincipalMemberEnvelopes.path("group", principalId, stateHash),
  ).toBe(
    `/principals/group/${principalId}/policy/member-envelopes?stateHash=${stateHash}`,
  );
  expect(commitOrganizationGroupPolicy.path(organizationId, principalId)).toBe(
    `/organizations/${organizationId}/groups/${principalId}/policy-commit`,
  );
  expect(getPrincipalMemberEnvelopes.isResponse).toBeDefined();
  expect(commitOrganizationGroupPolicy.isRequest).toBeDefined();
  expect(commitOrganizationGroupPolicy.isResponse).toBeDefined();
  expect(() =>
    getPrincipalMemberEnvelopes.path("group", "invalid", stateHash),
  ).toThrow(
    "Invalid path parameters for principals.policy.memberEnvelopes.get",
  );
});
