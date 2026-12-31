import { expect, test } from "bun:test";
import {
  createContainerKekFixture,
  createContainerWithMetadataDocumentResponse,
  createContainerWriterProjectionResponse,
  createContentKeyBundleResponse,
  createDocumentCreateResponse,
  createDocumentMutationAcknowledgement,
  createDocumentWriterProjectionResponse,
  createSyncResponse,
} from "../../operation/openapi/openApiTestFixtures";
import {
  ContainerWriterProjectionResponseSchema,
  DocumentWriterProjectionResponseSchema,
  isContainerCreateWithMetadataDocumentResponse,
  isContainerMutationResponse,
  isContainerWriterProjectionResponse,
  isDocumentCreateResponse,
  isDocumentLinkSetMutationResponse,
  isDocumentSyncResponse,
  isDocumentWriterProjectionResponse,
} from "..";
import { expectSchemaPreservesIdentity } from "../response.testFixtures";

function expectDocumentAcknowledgementGuard(
  guard: (value: unknown) => boolean,
  validResponse: Readonly<Record<string, unknown>>,
): void {
  expect(guard(validResponse)).toBe(true);
  for (const invalid of [
    { manifestHash: "" },
    { eventHash: "" },
    { targetHash: "" },
    { contentKeyEpoch: 0 },
  ]) {
    expect(guard({ ...validResponse, ...invalid })).toBe(false);
  }
  expect(guard(null)).toBe(false);
}

test("isDocumentCreateResponse", () => {
  expectDocumentAcknowledgementGuard(
    isDocumentCreateResponse,
    createDocumentCreateResponse(),
  );
});

test("isContainerCreateWithMetadataDocumentResponse", () => {
  const validResponse = createContainerWithMetadataDocumentResponse({
    container: { containerId: "550e8400-e29b-41d4-a716-446655440000" },
    metadataDocument: { id: "550e8400-e29b-41d4-a716-446655440001" },
  });

  expect(isContainerMutationResponse(validResponse.container)).toBe(true);
  expect(isContainerCreateWithMetadataDocumentResponse(validResponse)).toBe(
    true,
  );
  expect(
    isContainerCreateWithMetadataDocumentResponse({
      ...validResponse,
      container: { containerId: "550e8400-e29b-41d4-a716-446655440000" },
    }),
  ).toBe(false);
  expect(
    isContainerCreateWithMetadataDocumentResponse({
      ...validResponse,
      metadataDocument: { id: "550e8400-e29b-41d4-a716-446655440001" },
    }),
  ).toBe(false);
  expect(isContainerCreateWithMetadataDocumentResponse(null)).toBe(false);
});

test("isDocumentLinkSetMutationResponse", () => {
  expectDocumentAcknowledgementGuard(
    isDocumentLinkSetMutationResponse,
    createDocumentMutationAcknowledgement(),
  );
});

test("isDocumentSyncResponse", () => {
  const validResponse = {
    ...createSyncResponse(),
    contentKeyBundles: [createContentKeyBundleResponse()],
  };

  expect(isDocumentSyncResponse(validResponse)).toBe(true);
  for (const invalid of [
    { ...validResponse, commitLsn: 123 },
    {
      ...validResponse,
      contentKeyBundles: [createContentKeyBundleResponse({ targetHash: "" })],
    },
    { ...validResponse, updates: [{ id: "update-2" }] },
    null,
  ]) {
    expect(isDocumentSyncResponse(invalid)).toBe(false);
  }
});

function expectWriterProjectionGuard(
  schema: {
    safeParse(value: unknown): { readonly success: boolean; data?: unknown };
  },
  guard: (value: unknown) => boolean,
  validResponse: Readonly<Record<string, unknown>>,
  invalidCases: readonly unknown[],
): void {
  expectSchemaPreservesIdentity(schema, validResponse, guard);
  for (const invalid of invalidCases) {
    expect(guard(invalid)).toBe(false);
  }
}

test("isContainerWriterProjectionResponse", () => {
  const validResponse = {
    ...createContainerWriterProjectionResponse(),
    extension: true,
  };

  expectWriterProjectionGuard(
    ContainerWriterProjectionResponseSchema,
    isContainerWriterProjectionResponse,
    validResponse,
    [
      { ...validResponse, path: [{ manifestHash: "" }] },
      { ...validResponse, containerKeks: [] },
      {
        ...validResponse,
        containerKeks: [createContainerKekFixture({ containerKeyEpoch: 0 })],
      },
      {
        ...validResponse,
        containerKeks: [createContainerKekFixture({ containerKeyEpoch: 2 })],
      },
      {
        ...validResponse,
        containerKeks: [
          createContainerKekFixture({
            keyring: {
              containerId: "container-id",
              containerKeyEpochId: "container-key-epoch-id",
              iv: "iv",
              sealed: "sealed",
              sealingSuite: "aes-256-gcm",
              version: 1,
            },
          }),
        ],
      },
      null,
    ],
  );
});

test("isDocumentWriterProjectionResponse", () => {
  const validResponse = {
    ...createDocumentWriterProjectionResponse(),
    extension: true,
  };

  expectWriterProjectionGuard(
    DocumentWriterProjectionResponseSchema,
    isDocumentWriterProjectionResponse,
    validResponse,
    [
      { ...validResponse, authorizingContainerPaths: [{ containerId: "" }] },
      { ...validResponse, authorizingContainerPaths: [] },
      {
        ...validResponse,
        contentKeyBundle: createContentKeyBundleResponse({ targetHash: "" }),
      },
      null,
    ],
  );
});
