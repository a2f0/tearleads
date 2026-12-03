import { expect, test } from "bun:test";
import {
  commitOrganizationGroupPolicyOperation,
  getPrincipalPolicyOperation,
} from "@tearleads/validators/operation";
import { commitOrganizationGroupPolicy, getPrincipalPolicy } from "./policy";

const organizationId = "22222222-2222-4222-8222-222222222222";
const principalId = "11111111-1111-4111-8111-111111111111";

test("principal policy client metadata derives from shared operations", () => {
  expect(getPrincipalPolicy).toMatchObject({
    method: getPrincipalPolicyOperation.method,
  });
  expect(commitOrganizationGroupPolicy).toMatchObject({
    method: commitOrganizationGroupPolicyOperation.method,
  });
  expect(getPrincipalPolicy.path("group", principalId)).toBe(
    `/principals/group/${principalId}/policy`,
  );
  expect(commitOrganizationGroupPolicy.path(organizationId, principalId)).toBe(
    `/organizations/${organizationId}/groups/${principalId}/policy-commit`,
  );
  expect(getPrincipalPolicy.isResponse).toBeDefined();
  expect(commitOrganizationGroupPolicy.isRequest).toBeDefined();
  expect(commitOrganizationGroupPolicy.isResponse).toBeDefined();
  expect(() => getPrincipalPolicy.path("group", "invalid")).toThrow(
    "Invalid path parameters for principals.policy.get",
  );
});
