import { expect, test } from "bun:test";
import {
  MAX_CONTAINER_PATH_LENGTH,
  MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS,
  MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
} from "../util";
import {
  isBlobAttachmentBindRequest,
  isContainerCreateWithMetadataDocumentRequest,
  isDocumentContentKeyBundleRequest,
  isDocumentCreateRequest,
  isDocumentLinkSetMutationRequest,
  isDocumentSyncRequest,
} from "./index";
import {
  createBlobContentKeyBundle,
  createContainerMutationRequest,
  createDocumentContentKeyBundle,
  createDocumentLinkRequestBase,
  createDocumentSyncOutgoingUpdate,
  createDocumentSyncRequest,
  DEFAULT_CONTAINER_MANIFEST_REF,
  expectDocumentVersionVectorRules,
  expectProcessedCursorRules,
  expectRejectedMutations,
} from "./requestTestFixtures";

const INVALID_REKEYS = [{ event: { eventType: "container.rekey" } }];

function createDocumentMutationFixture(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return createDocumentLinkRequestBase({
    authorizingContainerPathRefs: [[DEFAULT_CONTAINER_MANIFEST_REF]],
    containerRekeys: [createContainerMutationRequest()],
    manifest: { objectId: "doc-1", objectType: "document" },
    ...overrides,
  });
}

test("document content-key bundles enforce the greenfield link maximum", () => {
  const bundle = createDocumentContentKeyBundle();
  const target = bundle.targets[0];
  if (!target) throw new Error("Expected one content-key target fixture");

  expect(
    isDocumentContentKeyBundleRequest({
      ...bundle,
      targets: Array.from(
        { length: MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS + 1 },
        () => target,
      ),
    }),
  ).toBe(false);
});

test("isBlobAttachmentBindRequest", () => {
  const validRequest = {
    authorizingContainerPathRefs: [[DEFAULT_CONTAINER_MANIFEST_REF]],
    body: { eventType: "attachment.bind" },
    containerRekeys: [createContainerMutationRequest()],
    contentKeyBundle: createBlobContentKeyBundle(),
    documentVersionVector: "document-version-vector",
    event: { eventType: "attachment.bind" },
    stagedBlob: {
      stageId: "550e8400-e29b-41d4-a716-446655440004",
      writeHeader: { objectKind: "blob" },
    },
  };

  expect(isBlobAttachmentBindRequest(validRequest)).toBe(true);
  expectDocumentVersionVectorRules(isBlobAttachmentBindRequest, validRequest);
  expectProcessedCursorRules(isBlobAttachmentBindRequest, validRequest);
  expectRejectedMutations(isBlobAttachmentBindRequest, validRequest, [
    { contentKeyBundle: createBlobContentKeyBundle({ targetHash: "" }) },
    { stagedBlob: { stageId: "", writeHeader: {} } },
    { containerRekeys: INVALID_REKEYS },
    {
      containerRekeys: [
        createContainerMutationRequest({
          previousManifestRef: { containerId: "container-1" },
        }),
      ],
    },
    {
      containerRekeys: [
        createContainerMutationRequest({
          previousContainerPathRefs: [{ manifestHash: "manifest-hash" }],
        }),
      ],
    },
  ]);
});

test("isDocumentContentKeyBundleRequest", () => {
  const validBundle = createDocumentContentKeyBundle();
  expect(isDocumentContentKeyBundleRequest(validBundle)).toBe(true);
  expectRejectedMutations(isDocumentContentKeyBundleRequest, validBundle, [
    { contentKeyEpoch: 0 },
    { targets: [{ wrappedKey: "" }] },
    { contentKeyCommitment: undefined },
    { contentKeyCommitment: "C".repeat(64) },
    { contentKeyCommitment: "c".repeat(63) },
  ]);
});

test("isDocumentCreateRequest", () => {
  const validRequest = createDocumentMutationFixture({
    previousManifest: null,
  });

  expect(isDocumentCreateRequest(validRequest)).toBe(true);
  expectRejectedMutations(isDocumentCreateRequest, validRequest, [
    { expectedManifestHash: "" },
    { contentKeyBundle: createDocumentContentKeyBundle({ targetHash: "" }) },
    { containerRekeys: INVALID_REKEYS },
  ]);
});

test("isContainerCreateWithMetadataDocumentRequest", () => {
  const validRequest = {
    container: createContainerMutationRequest(),
    metadataDocument: createDocumentLinkRequestBase({
      manifest: { objectId: "doc-1", objectType: "document" },
      previousManifest: null,
    }),
  };

  expect(isContainerCreateWithMetadataDocumentRequest(validRequest)).toBe(true);
  expectRejectedMutations(
    isContainerCreateWithMetadataDocumentRequest,
    validRequest,
    [
      { container: { event: { eventType: "container.create" } } },
      { metadataDocument: { event: { eventType: "document.link" } } },
    ],
  );
});

test("isDocumentLinkSetMutationRequest", () => {
  const validRequest = createDocumentMutationFixture();

  expect(isDocumentLinkSetMutationRequest(validRequest)).toBe(true);
  expectRejectedMutations(isDocumentLinkSetMutationRequest, validRequest, [
    { targetContainerPathRefs: undefined },
    { authorizingContainerPathRefs: [DEFAULT_CONTAINER_MANIFEST_REF] },
    { containerRekeys: INVALID_REKEYS },
  ]);
});

test("document link mutations bound post-link authorization references", () => {
  const authorizingPath = Array.from(
    { length: MAX_CONTAINER_PATH_LENGTH },
    () => DEFAULT_CONTAINER_MANIFEST_REF,
  );
  const authorizingContainerPathRefs = Array.from(
    { length: MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS - 1 },
    () => authorizingPath,
  );
  const validRequest = createDocumentLinkRequestBase({
    authorizingContainerPathRefs,
    manifest: { objectId: "doc-1", objectType: "document" },
    targetContainerPathRefs: authorizingPath,
  });

  expect(isDocumentLinkSetMutationRequest(validRequest)).toBe(true);
  expect(
    isDocumentLinkSetMutationRequest({
      ...validRequest,
      authorizingContainerPathRefs: [
        ...authorizingContainerPathRefs,
        authorizingPath,
      ],
    }),
  ).toBe(false);
});

test("document link aggregate validation tolerates malformed paths", () => {
  const validRequest = createDocumentLinkRequestBase({
    authorizingContainerPathRefs: [null],
    manifest: { objectId: "doc-1", objectType: "document" },
    targetContainerPathRefs: [
      { containerId: "container-1", manifestHash: "manifest-1" },
    ],
  });

  expect(() => isDocumentLinkSetMutationRequest(validRequest)).not.toThrow();
  expect(isDocumentLinkSetMutationRequest(validRequest)).toBe(false);
});

test("document link aggregate validation does not rescan oversized path sets", () => {
  let itemReads = 0;
  const authorizingContainerPathRefs = Array.from(
    { length: MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS + 1 },
    () => [DEFAULT_CONTAINER_MANIFEST_REF],
  );
  Object.defineProperty(authorizingContainerPathRefs, 0, {
    enumerable: true,
    get: () => {
      itemReads += 1;
      return [DEFAULT_CONTAINER_MANIFEST_REF];
    },
  });

  expect(
    isDocumentLinkSetMutationRequest(
      createDocumentLinkRequestBase({
        authorizingContainerPathRefs,
        manifest: { objectId: "doc-1", objectType: "document" },
        targetContainerPathRefs: [
          { containerId: "container-1", manifestHash: "manifest-1" },
        ],
      }),
    ),
  ).toBe(false);
  expect(itemReads).toBe(0);
});

test("isDocumentSyncRequest", () => {
  const validOutgoingUpdate = createDocumentSyncOutgoingUpdate();
  const validRequest = createDocumentSyncRequest({
    containerRekeys: [createContainerMutationRequest()],
    inlineRekeyCommitId: "a".repeat(64),
    minLsn: "0/16B6C50",
    outgoingUpdates: [validOutgoingUpdate],
  });

  expect(isDocumentSyncRequest(validRequest)).toBe(true);
  expect(
    isDocumentSyncRequest({
      ...validRequest,
      authorizingContainerPathRefs: undefined,
      containerRekeys: undefined,
      inlineRekeyCommitId: undefined,
      outgoingUpdates: [],
    }),
  ).toBe(true);
  expectRejectedMutations(isDocumentSyncRequest, validRequest, [
    { authorizingContainerPathRefs: undefined },
    { authorizingContainerPathRefs: undefined, outgoingUpdates: [] },
    { minLsn: "not-an-lsn" },
    { outgoingUpdates: [{ id: validOutgoingUpdate.id }] },
    { outgoingUpdates: [validOutgoingUpdate, validOutgoingUpdate] },
    { containerRekeys: INVALID_REKEYS },
  ]);
});
