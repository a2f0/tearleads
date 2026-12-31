import { expect, test } from "bun:test";
import {
  commitOrganizationGroupPolicyOperation,
  getPrincipalMemberEnvelopesOperation,
  getPrincipalPolicyOperation,
} from "../principals";
import { openApiDocument } from "./openApi";

test("principal policy OpenAPI documents the shared read operation", () => {
  const policyPath =
    openApiDocument.paths["/principals/{principalType}/{principalId}/policy"];
  const getPolicy = policyPath?.get;
  if (getPolicy === undefined) {
    throw new Error("Principal policy OpenAPI operation is missing");
  }

  expect(getPolicy.operationId).toBe("principals.policy.get");
  expect(policyPath?.put).toBeUndefined();
  expect(getPolicy.parameters).toHaveLength(8);
  expect(getPolicy.parameters[0]).toMatchObject({
    in: "path",
    name: "principalType",
    required: true,
    schema: { enum: ["group", "organization"] },
  });
  expect(getPolicy.parameters[1]).toMatchObject({
    in: "path",
    name: "principalId",
    required: true,
  });
  expect(getPolicy.parameters.slice(2)).toEqual([
    expect.objectContaining({
      in: "query",
      name: "afterVersion",
      required: false,
      schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    }),
    expect.objectContaining({
      in: "query",
      name: "stateHash",
      required: false,
    }),
    expect.objectContaining({
      in: "query",
      name: "ifVersion",
      required: false,
      schema: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    }),
    expect.objectContaining({
      in: "query",
      name: "ifStateHash",
      required: false,
    }),
    expect.objectContaining({
      in: "query",
      name: "resume",
      required: false,
      schema: { type: "boolean" },
    }),
    expect.objectContaining({
      in: "header",
      name: "x-tearleads-known-checkpoints",
      required: false,
    }),
  ]);
  expect(Object.keys(getPolicy.responses)).toEqual([
    "200",
    "202",
    "400",
    "401",
    "403",
    "409",
    "500",
    "503",
  ]);
  expect(getPolicy.security).toEqual([{ bearerAuth: [] }]);
});

test("principal member envelope OpenAPI requires one exact state hash", () => {
  const getEnvelopes =
    openApiDocument.paths[
      "/principals/{principalType}/{principalId}/policy/member-envelopes"
    ]?.get;
  if (getEnvelopes === undefined)
    throw new Error("Principal member envelope OpenAPI operation is missing");

  expect(getEnvelopes.operationId).toBe(
    "principals.policy.memberEnvelopes.get",
  );
  expect(getEnvelopes.parameters.slice(2)).toEqual([
    expect.objectContaining({
      in: "query",
      name: "stateHash",
      required: true,
      schema: expect.objectContaining({
        maxLength: 64,
        minLength: 64,
      }),
    }),
    expect.objectContaining({
      in: "header",
      name: "x-tearleads-known-checkpoints",
      required: false,
    }),
  ]);
  expect(Object.keys(getEnvelopes.responses)).toEqual([
    "200",
    "202",
    "400",
    "401",
    "403",
    "404",
    "409",
    "500",
    "503",
  ]);
  expect(getEnvelopes.security).toEqual([{ bearerAuth: [] }]);
});

test("principal preparation contracts require rollback and changing progress", () => {
  const pending = {
    code: "principal_history_preparation_pending",
    committed: false,
    progressToken: "a".repeat(64),
  };
  for (const operation of [
    getPrincipalPolicyOperation,
    commitOrganizationGroupPolicyOperation,
    getPrincipalMemberEnvelopesOperation,
  ]) {
    const schema = operation.responses[202];
    expect(schema.safeParse(pending).success).toBe(true);
    for (const invalid of [
      { ...pending, committed: true },
      { ...pending, progressToken: undefined },
      { ...pending, progressToken: "not-a-progress-token" },
      { ...pending, unexpected: true },
    ])
      expect(schema.safeParse(invalid).success).toBe(false);
  }
});
