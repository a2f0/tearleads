import { expect, test } from "bun:test";
import {
  isSessionRefreshRequiredFailure,
  SESSION_ERROR_CODES,
  SessionFailureResponseSchema,
} from "./auth/sessionFailure";
import {
  CONTAINER_MUTATION_ERROR_CODES,
  ContainerMutationFailureResponseSchema,
} from "./containers/containerMutationError";
import {
  CONTAINER_NOT_FOUND_ERROR_CODE,
  ContainerNotFoundErrorResponseSchema,
} from "./containers/containerNotFoundError";
import {
  DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE,
  DOCUMENT_SYNC_ERROR_CODES,
  DocumentSyncBadRequestErrorResponseSchema,
} from "./documentSyncError";
import {
  DOCUMENT_MUTATION_ERROR_CODES,
  DocumentMutationFailureResponseSchema,
} from "./documents/documentMutationError";
import {
  MULTIPART_BLOB_STAGE_ERROR_CODES,
  MultipartBlobStageConflictErrorResponseSchema,
  MultipartBlobStageExpiredErrorResponseSchema,
  MultipartBlobStageNotFoundErrorResponseSchema,
} from "./multipartBlobStageError";
import {
  ORGANIZATION_PRESENTATION_ERROR_CODES,
  OrganizationPresentationFailureResponseSchema,
} from "./organizationPresentationError";
import {
  ORGANIZATION_READ_MODEL_ERROR_CODES,
  OrganizationReadModelFailureResponseSchema,
} from "./organizationReadModelError";

test("behavior-bearing failure schemas accept every registered code", () => {
  expect(
    SessionFailureResponseSchema.safeParse({
      code: SESSION_ERROR_CODES.refreshRequired,
      error: "Diagnostic",
    }).success,
  ).toBe(true);
  expect(
    ContainerNotFoundErrorResponseSchema.safeParse({
      code: CONTAINER_NOT_FOUND_ERROR_CODE,
      error: "Diagnostic",
    }).success,
  ).toBe(true);
  expect(
    OrganizationPresentationFailureResponseSchema.safeParse({
      code: ORGANIZATION_PRESENTATION_ERROR_CODES.accessDenied,
      error: "Diagnostic",
    }).success,
  ).toBe(true);
  expect(
    OrganizationReadModelFailureResponseSchema.safeParse({
      code: ORGANIZATION_READ_MODEL_ERROR_CODES.cursorInvalid,
      error: "Diagnostic",
    }).success,
  ).toBe(true);
  expect(
    MultipartBlobStageNotFoundErrorResponseSchema.safeParse({
      code: MULTIPART_BLOB_STAGE_ERROR_CODES.notFound,
      error: "Diagnostic",
    }).success,
  ).toBe(true);
  expect(
    MultipartBlobStageExpiredErrorResponseSchema.safeParse({
      code: MULTIPART_BLOB_STAGE_ERROR_CODES.expired,
      error: "Diagnostic",
    }).success,
  ).toBe(true);
  expect(
    MultipartBlobStageConflictErrorResponseSchema.safeParse({
      error: "Terminal integrity conflict",
    }).success,
  ).toBe(true);

  for (const code of Object.values(DOCUMENT_MUTATION_ERROR_CODES)) {
    expect(
      DocumentMutationFailureResponseSchema.safeParse({
        code,
        error: "Diagnostic",
      }).success,
    ).toBe(true);
  }

  for (const code of Object.values(CONTAINER_MUTATION_ERROR_CODES)) {
    expect(
      ContainerMutationFailureResponseSchema.safeParse({
        code,
        error: "Diagnostic",
      }).success,
    ).toBe(true);
  }
  expect(
    ContainerMutationFailureResponseSchema.safeParse({
      code: "principal_policy_stale",
      error: "Diagnostic",
      principalHeads: [],
    }).success,
  ).toBe(true);

  for (const code of Object.values(DOCUMENT_SYNC_ERROR_CODES)) {
    expect(
      DocumentMutationFailureResponseSchema.safeParse({
        code,
        error: "Diagnostic",
      }).success,
    ).toBe(true);
    expect(
      ContainerMutationFailureResponseSchema.safeParse({
        code,
        error: "Diagnostic",
      }).success,
    ).toBe(true);
  }
  expect(
    DocumentSyncBadRequestErrorResponseSchema.safeParse({
      code: DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE,
      error: "Diagnostic",
    }).success,
  ).toBe(true);
});

test("terminal uncoded failures remain valid but carry no behavior", () => {
  const terminal = { error: "Opaque terminal failure" };

  expect(SessionFailureResponseSchema.safeParse(terminal).success).toBe(true);
  expect(
    DocumentMutationFailureResponseSchema.safeParse(terminal).success,
  ).toBe(true);
  expect(
    ContainerMutationFailureResponseSchema.safeParse(terminal).success,
  ).toBe(true);
  expect(
    OrganizationReadModelFailureResponseSchema.safeParse(terminal).success,
  ).toBe(true);
  expect(
    DocumentSyncBadRequestErrorResponseSchema.safeParse(terminal).success,
  ).toBe(true);
  expect(isSessionRefreshRequiredFailure(terminal)).toBe(false);
});

test("container stale-policy failures require repair evidence at the operation boundary", () => {
  for (const principalHeads of [undefined, null, {}, [null]]) {
    expect(
      ContainerMutationFailureResponseSchema.safeParse({
        code: "principal_policy_stale",
        error: "Refresh the policy",
        principalHeads,
      }).success,
    ).toBe(false);
  }
  expect(
    ContainerMutationFailureResponseSchema.safeParse({
      code: "principal_policy_stale",
      error: "Refresh the policy",
      principalHeads: [],
    }).success,
  ).toBe(true);
});

test("malformed and unknown behavior tags fail schema validation", () => {
  const invalidCodes: readonly unknown[] = [
    null,
    false,
    0,
    {},
    [],
    "",
    " ",
    "unknown_code",
    ` ${SESSION_ERROR_CODES.refreshRequired} `,
  ];
  const failureSchemas = [
    SessionFailureResponseSchema,
    ContainerNotFoundErrorResponseSchema,
    OrganizationPresentationFailureResponseSchema,
    OrganizationReadModelFailureResponseSchema,
    MultipartBlobStageNotFoundErrorResponseSchema,
    MultipartBlobStageExpiredErrorResponseSchema,
    MultipartBlobStageConflictErrorResponseSchema,
    DocumentMutationFailureResponseSchema,
    ContainerMutationFailureResponseSchema,
    DocumentSyncBadRequestErrorResponseSchema,
  ] as const;

  for (const code of invalidCodes) {
    const failure = { code, error: "Diagnostic" };
    for (const schema of failureSchemas) {
      expect(schema.safeParse(failure).success).toBe(false);
    }
    expect(isSessionRefreshRequiredFailure(failure)).toBe(false);
  }
});

test("organization read-model failures require a diagnostic", () => {
  expect(
    OrganizationReadModelFailureResponseSchema.safeParse({
      code: ORGANIZATION_READ_MODEL_ERROR_CODES.cursorInvalid,
      error: "",
    }).success,
  ).toBe(false);
});
