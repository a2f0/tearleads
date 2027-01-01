import { expect, test } from "bun:test";
import { CommitOrganizationGroupPolicyRequestSchema } from "../request";
import {
  CommitOrganizationGroupPolicyConflictResponseSchema,
  CommitOrganizationGroupPolicyResponseSchema,
  CurrentPrincipalMemberEnvelopesResponseSchema,
  PrincipalPolicyErrorResponseSchema,
  PrincipalPolicyReadResponseSchema,
} from "../response";
import { PrincipalHistoryPreparationFailureResponseSchema } from "../response/principalHistoryPreparation";
import { isCurrentPrincipalMemberEnvelopesResponse } from "../response/principalSnapshot";
import { operationRequestPath, operationRoutePath } from "./definition";
import { expectSessionContract } from "./operationContract.testUtils";
import {
  commitOrganizationGroupPolicyOperation,
  getPrincipalMemberEnvelopesOperation,
  getPrincipalPolicyOperation,
  PrincipalPolicyPathParamsSchema,
} from "./principals";

const principalId = "11111111-1111-4111-8111-111111111111";

test("principal policy operations own their HTTP contracts", () => {
  expectSessionContract(
    getPrincipalPolicyOperation,
    "principals.policy.get",
    "GET",
    [400, 401, 403, 409, 500, 503],
    {
      params: PrincipalPolicyPathParamsSchema,
      path: "/principals/{principalType}/{principalId}/policy",
      responses: { 200: PrincipalPolicyReadResponseSchema },
    },
  );
});

test("compound organization group policy commits declare billing failures", () => {
  expectSessionContract(
    commitOrganizationGroupPolicyOperation,
    "organizations.groups.policy.commit",
    "PUT",
    [400, 401, 402, 403, 404, 409, 500, 503],
    {
      body: CommitOrganizationGroupPolicyRequestSchema,
      responses: { 200: CommitOrganizationGroupPolicyResponseSchema },
    },
    {
      400: PrincipalPolicyErrorResponseSchema,
      403: PrincipalPolicyErrorResponseSchema,
      404: PrincipalPolicyErrorResponseSchema,
      409: CommitOrganizationGroupPolicyConflictResponseSchema,
      503: PrincipalHistoryPreparationFailureResponseSchema,
    },
  );
});

test("principal policy paths derive from the shared path schema", () => {
  expect(operationRoutePath(getPrincipalPolicyOperation)).toBe(
    "/principals/:principalType/:principalId/policy",
  );
  expect(
    operationRequestPath(getPrincipalPolicyOperation, {
      principalId,
      principalType: "group",
    }),
  ).toBe(`/principals/group/${principalId}/policy`);
  expect(() =>
    operationRequestPath(getPrincipalPolicyOperation, {
      principalId: "invalid",
      principalType: "group",
    }),
  ).toThrow("Invalid path parameters for principals.policy.get");
  expect(() =>
    operationRequestPath(getPrincipalPolicyOperation, {
      principalId,
      principalType: "team" as never,
    }),
  ).toThrow("Invalid path parameters for principals.policy.get");
});

test("principal member envelope reads name one exact state", () => {
  expectSessionContract(
    getPrincipalMemberEnvelopesOperation,
    "principals.policy.memberEnvelopes.get",
    "GET",
    [400, 401, 403, 404, 409, 500, 503],
    {
      params: PrincipalPolicyPathParamsSchema,
      path: "/principals/{principalType}/{principalId}/policy/member-envelopes",
      responses: { 200: CurrentPrincipalMemberEnvelopesResponseSchema },
    },
  );
  const query = getPrincipalMemberEnvelopesOperation.query;
  expect(query.safeParse({ stateHash: "a".repeat(64) }).success).toBe(true);
  for (const invalid of [
    {},
    { stateHash: "A".repeat(64) },
    { stateHash: "a".repeat(63) },
    { stateHash: "a".repeat(64), afterVersion: "1" },
  ])
    expect(query.safeParse(invalid).success).toBe(false);
  expect(
    operationRequestPath(getPrincipalMemberEnvelopesOperation, {
      principalId,
      principalType: "group",
    }),
  ).toBe(`/principals/group/${principalId}/policy/member-envelopes`);
  const envelopes = {
    envelopes: [],
    epoch: 1,
    principalId,
    principalType: "group",
    stateHash: "a".repeat(64),
  };
  expect(isCurrentPrincipalMemberEnvelopesResponse(envelopes)).toBe(true);
  expect(
    isCurrentPrincipalMemberEnvelopesResponse({ ...envelopes, epoch: 0 }),
  ).toBe(false);
});
