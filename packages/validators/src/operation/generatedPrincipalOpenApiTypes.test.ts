import { test } from "bun:test";
import type { z } from "zod";
import type { CommitOrganizationGroupPolicyRequest } from "../request";
import type {
  CommitOrganizationGroupPolicyConflictResponseSchema,
  CommitOrganizationGroupPolicyResponse,
  PrincipalPolicyReadResponse,
} from "../response";
import type { operations, paths } from "./generatedOpenApi";

type CommitOrganizationGroupPolicyConflictResponse = z.infer<
  typeof CommitOrganizationGroupPolicyConflictResponseSchema
>;

type IsAssignable<Source, Target> = [Source] extends [Target] ? true : false;
type IsEqual<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <
    Value,
  >() => Value extends Right ? 1 : 2
    ? (<Value>() => Value extends Right ? 1 : 2) extends <
        Value,
      >() => Value extends Left ? 1 : 2
      ? true
      : false
    : false;
type WithoutIndexSignatures<Value> = {
  [Key in keyof Value as string extends Key
    ? never
    : number extends Key
      ? never
      : symbol extends Key
        ? never
        : Key]: Value[Key];
};
type NormalizeWireType<Value> = Value extends readonly (infer Item)[]
  ? NormalizeWireType<Item>[]
  : Value extends object
    ? {
        [Key in keyof WithoutIndexSignatures<Value>]: NormalizeWireType<
          Exclude<WithoutIndexSignatures<Value>[Key], undefined>
        >;
      }
    : Value;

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

function assertType<Condition extends true>(_condition?: Condition): void {}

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
