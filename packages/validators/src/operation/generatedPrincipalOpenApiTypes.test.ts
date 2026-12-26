import { test } from "bun:test";
import type { z } from "zod";
import type { CommitOrganizationGroupPolicyRequest } from "../request";
import type {
  CommitOrganizationGroupPolicyConflictResponseSchema,
  CommitOrganizationGroupPolicyResponse,
  PrincipalPolicyReadResponse,
} from "../response";
import type { operations, paths } from "./generatedOpenApi";
import {
  assertType,
  type IsAssignable,
  type IsEqual,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type CommitOrganizationGroupPolicyConflictResponse = z.infer<
  typeof CommitOrganizationGroupPolicyConflictResponseSchema
>;

type GetPolicyOperation = operations["principals.policy.get"];
type CommitPolicyOperation = operations["organizations.groups.policy.commit"];
type GetPolicyPathParams = GetPolicyOperation["parameters"]["path"];
type GetPolicyResponse =
  GetPolicyOperation["responses"][200]["content"]["application/json"];
type CommitPolicyRequest =
  CommitPolicyOperation["requestBody"]["content"]["application/json"];
type CommitPolicyResponse =
  CommitPolicyOperation["responses"][200]["content"]["application/json"];
type CommitPolicyConflict =
  CommitPolicyOperation["responses"][409]["content"]["application/json"];

test("generated OpenAPI types match principal policy contracts", () => {
  assertType<
    IsEqual<
      paths["/principals/{principalType}/{principalId}/policy"]["get"],
      GetPolicyOperation
    >
  >();
  assertType<
    IsEqual<
      paths["/organizations/{organizationId}/groups/{groupId}/policy-commit"]["put"],
      CommitPolicyOperation
    >
  >();
  assertType<
    IsAssignable<
      GetPolicyPathParams,
      { principalId: string; principalType: "group" | "organization" }
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<GetPolicyResponse>,
      NormalizeWireType<PrincipalPolicyReadResponse>
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<CommitPolicyRequest>,
      NormalizeWireType<CommitOrganizationGroupPolicyRequest>
    >
  >();
  // Nested loose response records intentionally use the same one-way
  // generated-to-runtime contract as the container mutation type test.
  assertType<
    IsAssignable<
      NormalizeWireType<CommitPolicyResponse>,
      NormalizeWireType<CommitOrganizationGroupPolicyResponse>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<CommitPolicyConflict>,
      NormalizeWireType<CommitOrganizationGroupPolicyConflictResponse>
    >
  >();
});
