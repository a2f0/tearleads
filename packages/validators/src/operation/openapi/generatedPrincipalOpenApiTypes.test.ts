import { test } from "bun:test";
import type { z } from "zod";
import type { CommitOrganizationGroupPolicyRequest } from "../../request";
import type {
  CommitOrganizationGroupPolicyConflictResponseSchema,
  CommitOrganizationGroupPolicyResponse,
  PrincipalPolicyReadResponse,
} from "../../response";
import {
  assertTypes,
  type IsAssignable,
  type OperationPathParams,
  type PathOperationMatches,
  type RequestWireAssignable,
  type ResponseWireAssignable,
  type ResponseWireEqual,
} from "./openApiTypeAssertions.testUtils";

type CommitOrganizationGroupPolicyConflictResponse = z.infer<
  typeof CommitOrganizationGroupPolicyConflictResponseSchema
>;

test("generated OpenAPI types match principal policy contracts", () => {
  assertTypes<
    [
      PathOperationMatches<
        "/principals/{principalType}/{principalId}/policy",
        "get",
        "principals.policy.get"
      >,
      PathOperationMatches<
        "/organizations/{organizationId}/groups/{groupId}/policy-commit",
        "put",
        "organizations.groups.policy.commit"
      >,
      IsAssignable<
        OperationPathParams<"principals.policy.get">,
        { principalId: string; principalType: "group" | "organization" }
      >,
      ResponseWireEqual<"principals.policy.get", PrincipalPolicyReadResponse>,
      RequestWireAssignable<
        "organizations.groups.policy.commit",
        CommitOrganizationGroupPolicyRequest
      >,
      // Nested loose response records intentionally use the same one-way
      // generated-to-runtime contract as the container mutation type test.
      ResponseWireAssignable<
        "organizations.groups.policy.commit",
        CommitOrganizationGroupPolicyResponse
      >,
      ResponseWireEqual<
        "organizations.groups.policy.commit",
        CommitOrganizationGroupPolicyConflictResponse,
        409
      >,
    ]
  >();
});
