import { expect, test } from "bun:test";
import { createContainerMutation } from "../operation/openapi/openApiTestFixtures";
import {
  DocumentSyncResponseSchema,
  isDocumentSyncResponse,
} from "../response";
import { MAX_DOCUMENT_SYNC_OUTGOING_UPDATES } from "../util/documentSyncLimits";
import { DocumentSyncRequestSchema, isDocumentSyncRequest } from ".";
import {
  createDocumentContentKeyBundle,
  createDocumentContentKeyTarget,
  createDocumentSyncOutgoingUpdate,
  createDocumentSyncRequest,
  DEFAULT_UPDATE_ID,
} from "./requestTestFixtures";

function createSyncRequest() {
  return {
    ...createDocumentSyncRequest({ minLsn: "0/16B6C50" }),
    contentKeyBundle: createDocumentContentKeyBundle({
      targets: [createDocumentContentKeyTarget({ containerId: "container-1" })],
    }),
  };
}

function createSyncResponse() {
  return {
    acceptedOutgoingUpdateIds: [DEFAULT_UPDATE_ID],
    commitLsn: null,
    commitLsnMode: "tracked",
    contentKeyBundles: [],
    documentId: "document-1",
    pullPage: {
      hasMore: false,
      nextCursor: null,
      throughUpdateCount: 0,
      throughUpdateId: null,
    },
    updates: [
      {
        ...createDocumentSyncOutgoingUpdate(),
        accessEpoch: 1,
        authorizationTargets: [
          {
            containerId: "container-1",
            containerKeyEpoch: 1,
            containerKeyEpochId: "container-key-epoch-id",
            containerManifestHash: "manifest-hash",
          },
        ],
        authorFingerprint: "author-fingerprint",
        createdAt: "2026-07-17T00:00:00.000Z",
        documentId: "document-1",
      },
    ],
  };
}

function withNullPrototype(value: Record<string, unknown>) {
  return Object.assign(Object.create(null) as Record<string, unknown>, value);
}

function expectPreservesSignedAndExtensionFields(
  schema: {
    safeParse(
      value: unknown,
    ):
      | { readonly success: true; readonly data: object }
      | { readonly success: false; readonly error: unknown };
  },
  valid: Readonly<Record<string, unknown>>,
  updatesField: "outgoingUpdates" | "updates",
): void {
  const originalUpdates = valid[updatesField];
  if (!Array.isArray(originalUpdates) || originalUpdates.length === 0) {
    throw new Error(`Expected non-empty ${updatesField} fixture`);
  }
  const firstUpdate: unknown = originalUpdates[0];
  if (typeof firstUpdate !== "object" || firstUpdate === null) {
    throw new Error(`Expected object entry in ${updatesField} fixture`);
  }
  const writeHeader: unknown = Reflect.get(firstUpdate, "writeHeader");
  const input: Record<string, unknown> = {
    ...valid,
    futureField: true,
    [updatesField]: [{ ...firstUpdate, futureUpdateField: "preserved" }],
  };
  Object.defineProperty(input, "__proto__", {
    configurable: true,
    enumerable: true,
    value: { extensionField: "preserved" },
    writable: true,
  });
  const result = schema.safeParse(input);

  expect(result.success).toBe(true);
  if (!result.success) {
    throw result.error;
  }

  expect(Object.is(result.data, input)).toBe(true);
  expect(Reflect.get(result.data, "futureField")).toBe(true);
  expect(Object.hasOwn(result.data, "__proto__")).toBe(true);
  expect(Object.getPrototypeOf(result.data)).toBe(Object.prototype);
  const parsedUpdates: unknown = Reflect.get(result.data, updatesField);
  const parsedFirst: unknown = Array.isArray(parsedUpdates)
    ? parsedUpdates[0]
    : undefined;
  expect(typeof parsedFirst === "object" && parsedFirst !== null).toBe(true);
  if (typeof parsedFirst === "object" && parsedFirst !== null) {
    expect(Reflect.get(parsedFirst, "futureUpdateField")).toBe("preserved");
    expect(Reflect.get(parsedFirst, "writeHeader")).toBe(writeHeader);
  }
}

test("document sync request guard preserves permissive envelope behavior", () => {
  const valid = createSyncRequest();
  const classEnvelope = Object.assign(new (class SyncRequest {})(), valid);

  expect(isDocumentSyncRequest({ ...valid, futureField: true })).toBe(true);
  expect(
    isDocumentSyncRequest({
      ...valid,
      outgoingUpdates: [{ ...valid.outgoingUpdates[0], futureField: true }],
    }),
  ).toBe(true);
  expect(isDocumentSyncRequest(withNullPrototype(valid))).toBe(true);
  expect(isDocumentSyncRequest({ ...valid, localVersionVector: "" })).toBe(
    true,
  );
  expect(
    isDocumentSyncRequest({ ...valid, authorizingContainerPathRefs: [] }),
  ).toBe(true);
  expect(
    isDocumentSyncRequest({
      ...valid,
      contentKeyBundle: { ...valid.contentKeyBundle, targets: [] },
    }),
  ).toBe(true);
  expect(isDocumentSyncRequest({ ...valid, minLsn: undefined })).toBe(true);
  expect(isDocumentSyncRequest(classEnvelope)).toBe(false);
});

test("document sync request guard preserves cross-field rules", () => {
  const valid = createSyncRequest();
  const update = valid.outgoingUpdates[0];

  expect(isDocumentSyncRequest({})).toBe(false);
  expect(isDocumentSyncRequest({ outgoingUpdates: "invalid" })).toBe(false);

  expect(
    isDocumentSyncRequest({
      ...valid,
      authorizingContainerPathRefs: undefined,
    }),
  ).toBe(false);
  expect(
    isDocumentSyncRequest({
      ...valid,
      outgoingUpdates: [update, update],
    }),
  ).toBe(false);
  expect(isDocumentSyncRequest({ ...valid, minLsn: "not-an-lsn" })).toBe(false);
  expect(
    isDocumentSyncRequest({
      ...valid,
      authorizingContainerPathRefs: [[]],
    }),
  ).toBe(false);
  expect(
    isDocumentSyncRequest({
      ...valid,
      contentKeyEpoch: Number.MAX_SAFE_INTEGER + 1,
      minLsn: "FFFFFFFF/FFFFFFFF",
    }),
  ).toBe(true);
  expect(
    isDocumentSyncRequest({ ...valid, contentKeyEpoch: Number.MAX_VALUE }),
  ).toBe(true);
  expect(isDocumentSyncRequest({ ...valid, contentKeyEpoch: 1e-10 })).toBe(
    false,
  );
  expect(
    isDocumentSyncRequest({
      ...valid,
      outgoingUpdates: [{ ...update, id: DEFAULT_UPDATE_ID.toUpperCase() }],
    }),
  ).toBe(false);
  expect(isDocumentSyncRequest({ ...valid, minLsn: "100000000/0" })).toBe(
    false,
  );
  expect(
    isDocumentSyncRequest({
      ...valid,
      localVersionVector: undefined,
    }),
  ).toBe(false);
  expect(
    isDocumentSyncRequest({
      ...valid,
      outgoingUpdates: [{ ...update, writeHeader: {} }],
    }),
  ).toBe(true);
  expect(
    isDocumentSyncRequest({
      ...valid,
      authorizingContainerPathRefs: undefined,
      outgoingUpdates: [],
    }),
  ).toBe(true);
  expect(
    isDocumentSyncRequest({
      ...valid,
      authorizingContainerPathRefs: [new Array(1)],
      contentKeyBundle: {
        ...valid.contentKeyBundle,
        targets: new Array(1),
      },
    }),
  ).toBe(true);
  expect(
    isDocumentSyncRequest({ ...valid, outgoingUpdates: new Array(1) }),
  ).toBe(false);
});

test("document sync request mode preserves issue mapping", () => {
  const valid = createSyncRequest();
  const update = valid.outgoingUpdates[0];

  const missingPathsResult = DocumentSyncRequestSchema.safeParse({
    ...valid,
    authorizingContainerPathRefs: undefined,
    outgoingUpdates: [update, update],
  });
  expect(missingPathsResult.success).toBe(false);
  if (!missingPathsResult.success) {
    expect(missingPathsResult.error.issues).toEqual([
      {
        code: "custom",
        message:
          "authorizing container paths are required for outgoing updates",
        path: ["authorizingContainerPathRefs"],
      },
      {
        code: "custom",
        message: "outgoing update ids must be unique",
        path: ["outgoingUpdates"],
      },
    ]);
  }

  const rekeysWithoutWriteResult = DocumentSyncRequestSchema.safeParse({
    ...valid,
    inlineRekeyCommitId: "a".repeat(64),
    containerRekeys: [createContainerMutation()],
    outgoingUpdates: [],
  });
  expect(rekeysWithoutWriteResult.success).toBe(false);
  if (!rekeysWithoutWriteResult.success) {
    expect(rekeysWithoutWriteResult.error.issues).toEqual([
      {
        code: "custom",
        message: "container rekeys require an outgoing update",
        path: ["containerRekeys"],
      },
    ]);
  }

  const malformedRekeysResult = DocumentSyncRequestSchema.safeParse({
    ...valid,
    inlineRekeyCommitId: "a".repeat(64),
    containerRekeys: "invalid",
    outgoingUpdates: [],
  });
  expect(malformedRekeysResult.success).toBe(false);
  if (!malformedRekeysResult.success) {
    expect(malformedRekeysResult.error.issues).toEqual([
      {
        code: "custom",
        message: "Invalid input",
        path: ["containerRekeys"],
      },
      {
        code: "custom",
        message: "container rekeys require an outgoing update",
        path: ["containerRekeys"],
      },
    ]);
  }

  expect(
    DocumentSyncRequestSchema.safeParse({
      ...valid,
      authorizingContainerPathRefs: [],
      containerRekeys: [],
    }).success,
  ).toBe(true);
  expect(
    DocumentSyncRequestSchema.safeParse({
      ...valid,
      containerRekeys: [createContainerMutation()],
      inlineRekeyCommitId: "a".repeat(64),
    }).success,
  ).toBe(true);
  expect(
    DocumentSyncRequestSchema.safeParse({
      ...valid,
      authorizingContainerPathRefs: undefined,
      containerRekeys: [],
      outgoingUpdates: [],
    }).success,
  ).toBe(true);
});

test("document sync request schema preserves signed and extension fields", () => {
  expectPreservesSignedAndExtensionFields(
    DocumentSyncRequestSchema,
    createSyncRequest(),
    "outgoingUpdates",
  );
});

test("document sync response guard preserves permissive envelope behavior", () => {
  const valid = createSyncResponse();
  const update = valid.updates[0];
  const classEnvelope = Object.assign(new (class SyncResponse {})(), valid);

  expect(isDocumentSyncResponse({ ...valid, futureField: true })).toBe(true);
  expect(
    isDocumentSyncResponse({
      ...valid,
      updates: [{ ...update, futureField: true }],
    }),
  ).toBe(true);
  expect(isDocumentSyncResponse(withNullPrototype(valid))).toBe(true);
  expect(
    isDocumentSyncResponse({
      ...valid,
      acceptedOutgoingUpdateIds: [""],
      commitLsn: "",
      contentKeyBundles: [],
      documentId: "",
      updates: [
        {
          ...update,
          authorFingerprint: "",
          createdAt: "",
          documentId: "",
          encryptedData: "",
          dependencyVersionVector: "",
          id: "",
          partialEndVersionVector: "",
          partialStartVersionVector: "",
        },
      ],
    }),
  ).toBe(true);
  expect(
    isDocumentSyncResponse({
      ...valid,
      acceptedOutgoingUpdateIds: new Array(1),
      contentKeyBundles: new Array(1),
      updates: new Array(1),
    }),
  ).toBe(true);
  expect(isDocumentSyncResponse(classEnvelope)).toBe(false);
  expect(
    isDocumentSyncResponse({
      ...valid,
      updates: [{ ...update, accessEpoch: 1e-10 }],
    }),
  ).toBe(false);
});

test("document sync response schema preserves signed and extension fields", () => {
  expectPreservesSignedAndExtensionFields(
    DocumentSyncResponseSchema,
    createSyncResponse(),
    "updates",
  );
});

test("document sync response validates acceptedOutgoingUpdateCreatedAt bounds", () => {
  const valid = createSyncResponse();

  expect(
    isDocumentSyncResponse({
      ...valid,
      acceptedOutgoingUpdateCreatedAt: {
        [DEFAULT_UPDATE_ID]: "2026-07-17T00:00:00.000Z",
      },
    }),
  ).toBe(true);
  expect(
    isDocumentSyncResponse({
      ...valid,
      acceptedOutgoingUpdateCreatedAt: { [DEFAULT_UPDATE_ID]: "" },
    }),
  ).toBe(false);
  expect(
    isDocumentSyncResponse({
      ...valid,
      acceptedOutgoingUpdateCreatedAt: { "": "2026-07-17T00:00:00.000Z" },
    }),
  ).toBe(false);
  const tooMany: Record<string, string> = {};
  for (let i = 0; i <= MAX_DOCUMENT_SYNC_OUTGOING_UPDATES; i += 1) {
    tooMany[`u-${i}`] = "2026-07-17T00:00:00.000Z";
  }
  expect(
    isDocumentSyncResponse({
      ...valid,
      acceptedOutgoingUpdateCreatedAt: tooMany,
    }),
  ).toBe(false);
});
