import { expect, test } from "bun:test";
import {
  MAX_BLOB_ENCRYPTED_BYTES,
  MAX_INITIATE_PART_UPLOADS,
  ML_DSA87_SIGNATURE_BYTES,
} from "../util";
import {
  ChallengeRequestSchema,
  isChallengeRequest,
  isCreateOrganizationGroupRequest,
  isInitiateMultipartBlobStageRequest,
  isPutPrincipalPolicyRequest,
  isUpdateOrganizationProfileRequest,
  isUpdateOrganizationRosterEntryRequest,
  isVerifyRequest,
  OrganizationPrincipalPolicyRequestSchema,
  VerifyRequestSchema,
} from "./index";
import {
  createPrincipalPolicyRequest,
  expectRejectedMutations,
} from "./requestTestFixtures";

const VALID_FINGERPRINT = "a".repeat(64);
const signatureBytes = (length: number) =>
  Buffer.from(Array.from({ length }, (_, index) => index % 256));
const VALID_SIGNATURE = signatureBytes(ML_DSA87_SIGNATURE_BYTES).toString(
  "base64",
);

for (const [name, guard] of [
  [
    "isUpdateOrganizationRosterEntryRequest",
    isUpdateOrganizationRosterEntryRequest,
  ],
  ["isUpdateOrganizationProfileRequest", isUpdateOrganizationProfileRequest],
] as const) {
  test(name, () => {
    expect(
      guard({
        profileDocumentId: "550e8400-e29b-41d4-a716-446655440001",
      }),
    ).toBe(true);
    expect(guard({ profileDocumentId: null })).toBe(true);
    expect(guard({ profileDocumentId: "not-a-uuid" })).toBe(false);
    expect(guard({})).toBe(false);
  });
}

test("isChallengeRequest", () => {
  const request = { fingerprint: VALID_FINGERPRINT, extension: true };
  const result = ChallengeRequestSchema.safeParse(request);
  expect(result.success).toBe(true);
  expect(result.success && result.data).toBe(request);
  expect(isChallengeRequest(request)).toBe(true);
  expect(isChallengeRequest({ fingerprint: "abc" })).toBe(false);
  expect(isChallengeRequest({ fingerprint: 123 })).toBe(false);
  expect(isChallengeRequest({})).toBe(false);
  expect(isChallengeRequest(null)).toBe(false);
});

test("isVerifyRequest", () => {
  const request = {
    extension: true,
    fingerprint: VALID_FINGERPRINT,
    signature: VALID_SIGNATURE,
  };
  const result = VerifyRequestSchema.safeParse(request);
  expect(result.success).toBe(true);
  expect(result.success && result.data).toBe(request);
  expect(isVerifyRequest(request)).toBe(true);
  expect(isVerifyRequest({ fingerprint: "abc", signature: [1, 2] })).toBe(
    false,
  );
  expect(
    isVerifyRequest({ fingerprint: VALID_FINGERPRINT, signature: [] }),
  ).toBe(false);
  expect(isVerifyRequest({ fingerprint: VALID_FINGERPRINT })).toBe(false);
  expect(isVerifyRequest({ signature: [1, 2] })).toBe(false);
  expect(isVerifyRequest(null)).toBe(false);
  // Signatures travel as canonical base64: no number arrays, no missing
  // padding, and no nonzero bits after the last byte (one encoding per value).
  const refused = [
    Array.from(signatureBytes(ML_DSA87_SIGNATURE_BYTES)),
    VALID_SIGNATURE.replace(/=+$/u, ""),
    `${VALID_SIGNATURE.slice(0, -3)}B==`,
    signatureBytes(ML_DSA87_SIGNATURE_BYTES - 1).toString("base64"),
    `${VALID_SIGNATURE.slice(0, -4)}*A==`,
  ];
  for (const signature of refused) {
    expect(isVerifyRequest({ fingerprint: VALID_FINGERPRINT, signature })).toBe(
      false,
    );
  }
});

test("isInitiateMultipartBlobStageRequest", () => {
  const firstPart = {
    byteLength: 6,
    contentMd5: "AAAAAAAAAAAAAAAAAAAAAA==",
    partNumber: 1,
  };
  const request = {
    organizationId: "fd48148f-2bb0-420d-925a-7007d5c1c40f",
    byteLength: 6,
    firstParts: [firstPart],
    sha256: "sha256-1",
  };
  expect(isInitiateMultipartBlobStageRequest(request)).toBe(true);
  expect(
    isInitiateMultipartBlobStageRequest({
      ...request,
      byteLength: 2_147_483_648,
    }),
  ).toBe(true);
  expect(
    isInitiateMultipartBlobStageRequest({
      ...request,
      byteLength: MAX_BLOB_ENCRYPTED_BYTES,
    }),
  ).toBe(true);
  expect(
    isInitiateMultipartBlobStageRequest({
      ...request,
      byteLength: MAX_BLOB_ENCRYPTED_BYTES + 1,
    }),
  ).toBe(false);
  expect(
    isInitiateMultipartBlobStageRequest({ ...request, byteLength: 0 }),
  ).toBe(false);
  for (const firstParts of [
    [],
    Array.from({ length: MAX_INITIATE_PART_UPLOADS + 1 }, () => firstPart),
    [{ ...firstPart, contentMd5: "not-md5" }],
    [{ ...firstPart, partNumber: 0 }],
    [{ ...firstPart, unknown: true }],
  ]) {
    expect(
      isInitiateMultipartBlobStageRequest({ ...request, firstParts }),
    ).toBe(false);
  }
  expect(
    isInitiateMultipartBlobStageRequest({ byteLength: 6, sha256: "sha256-1" }),
  ).toBe(false);
  expect(isInitiateMultipartBlobStageRequest(null)).toBe(false);
});

test("isPutPrincipalPolicyRequest", () => {
  const request = createPrincipalPolicyRequest();

  expect(isPutPrincipalPolicyRequest(request)).toBe(true);
  expect(
    isPutPrincipalPolicyRequest({ ...request, containerMutations: [] }),
  ).toBe(true);
  expect(
    OrganizationPrincipalPolicyRequestSchema.safeParse({
      ...request,
      containerMutations: [],
    }).success,
  ).toBe(true);
  const organizationMutation =
    OrganizationPrincipalPolicyRequestSchema.safeParse({
      ...request,
      containerMutations: [{ event: null }],
    });
  expect(organizationMutation.success).toBe(false);
  expect(
    organizationMutation.success
      ? []
      : organizationMutation.error.issues.map((issue) => issue.message),
  ).toContain("array exceeds 0 items");
  expectRejectedMutations(isPutPrincipalPolicyRequest, request, [
    { containerMutations: [{ event: null }] },
    { state: { ...request.state, principalType: "team" } },
    { memberEnvelopes: [{ ...request.memberEnvelopes[0], userId: 42 }] },
    { memberEnvelopes: undefined },
    ...[
      "2026-09-12T00:00:00Z",
      "0050-01-01T00:00:00.000Z",
      "+010000-01-01T00:00:00.000Z",
    ].map((signedAt) => ({ state: { ...request.state, signedAt } })),
  ]);
});

test("isCreateOrganizationGroupRequest", () => {
  const userId = "550e8400-e29b-41d4-a716-446655440001";
  const groupId = "550e8400-e29b-41d4-a716-446655440002";
  const request = {
    groupId,
    initialGroupPolicy: createPrincipalPolicyRequest({
      principalId: groupId,
      principalType: "group",
      role: "admin",
      signerUserId: userId,
    }),
  };

  expect(isCreateOrganizationGroupRequest(request)).toBe(true);
  expectRejectedMutations(isCreateOrganizationGroupRequest, request, [
    { name: "" },
    { name: "   " },
    { groupId: "bad" },
    { groupId: groupId.toUpperCase() },
  ]);
});
