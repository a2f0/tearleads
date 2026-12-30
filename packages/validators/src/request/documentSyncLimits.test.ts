import { expect, test } from "bun:test";
import { MAX_CONTAINER_PATH_LENGTH } from "../util/containerLimits";
import {
  MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
  MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS,
  MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
  MAX_DOCUMENT_SYNC_OUTGOING_UPDATES,
  MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH,
  MAX_DOCUMENT_SYNC_REQUEST_BYTES,
  MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES,
} from "../util/documentSyncLimits";
import { isDocumentSyncRequest } from "./index";
import {
  createDocumentContentKeyBundle,
  createDocumentContentKeyTarget,
  createDocumentSyncOutgoingUpdate,
  createDocumentSyncRequest,
  DEFAULT_CONTAINER_MANIFEST_REF,
} from "./requestTestFixtures";

const MANIFEST_REF = DEFAULT_CONTAINER_MANIFEST_REF;
const TARGET = createDocumentContentKeyTarget({ containerId: "container-1" });
const UPDATE = createDocumentSyncOutgoingUpdate({ writeHeader: {} });

function createSyncRequest() {
  return {
    ...createDocumentSyncRequest({ outgoingUpdates: [UPDATE] }),
    contentKeyBundle: createDocumentContentKeyBundle({ targets: [TARGET] }),
  };
}

function updateId(index: number): string {
  return `550e8400-e29b-41d4-a716-${String(446655440000 + index).padStart(12, "0")}`;
}

test("document sync bounds outgoing update count", () => {
  const valid = createSyncRequest();
  const outgoingUpdates = Array.from(
    { length: MAX_DOCUMENT_SYNC_OUTGOING_UPDATES + 1 },
    (_, index) => ({ ...UPDATE, id: updateId(index) }),
  );

  expect(isDocumentSyncRequest({ ...valid, outgoingUpdates })).toBe(false);
});

test("complete request validation does not rescan an oversized update array", () => {
  const valid = createSyncRequest();
  let idReads = 0;
  const outgoingUpdates = Array.from(
    { length: MAX_DOCUMENT_SYNC_OUTGOING_UPDATES + 1 },
    (_, index) => {
      const update = { ...UPDATE };
      Object.defineProperty(update, "id", {
        enumerable: true,
        get: () => {
          idReads += 1;
          return updateId(index);
        },
      });
      return update;
    },
  );

  expect(isDocumentSyncRequest({ ...valid, outgoingUpdates })).toBe(false);
  expect(idReads).toBe(0);
});

test("document sync bounds encrypted update data", () => {
  const valid = createSyncRequest();
  const encryptedData = "A".repeat(MAX_DOCUMENT_SYNC_REQUEST_BYTES + 1);

  expect(
    isDocumentSyncRequest({
      ...valid,
      outgoingUpdates: [{ ...UPDATE, encryptedData }],
    }),
  ).toBe(false);
});

test("document sync accepts ciphertext above the old half-body estimate", () => {
  const valid = createSyncRequest();
  const encryptedData = "A".repeat(
    Math.floor(MAX_DOCUMENT_SYNC_REQUEST_BYTES / 2) + 1,
  );

  expect(
    isDocumentSyncRequest({
      ...valid,
      outgoingUpdates: [{ ...UPDATE, encryptedData }],
    }),
  ).toBe(true);
});

test("document sync bounds version vectors", () => {
  const valid = createSyncRequest();
  const localVersionVector = "A".repeat(MAX_DOCUMENT_SYNC_REQUEST_BYTES + 1);

  expect(isDocumentSyncRequest({ ...valid, localVersionVector })).toBe(false);
});

test("document sync bounds and gates pull continuations", () => {
  const valid = createSyncRequest();
  expect(
    isDocumentSyncRequest({
      ...valid,
      supportsPullPagination: undefined,
    }),
  ).toBe(false);
  expect(
    isDocumentSyncRequest({
      ...valid,
      pullCursor: "A".repeat(MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH + 1),
      supportsPullPagination: true,
    }),
  ).toBe(false);
  expect(isDocumentSyncRequest({ ...valid, pullCursor: "valid-cursor" })).toBe(
    false,
  );
  expect(
    isDocumentSyncRequest({
      ...valid,
      authorizingContainerPathRefs: undefined,
      contentKeyBundle: undefined,
      outgoingUpdates: [],
      pullCursor: "valid-cursor",
      supportsPullPagination: true,
    }),
  ).toBe(true);
  expect(
    isDocumentSyncRequest({
      ...valid,
      authorizingContainerPathRefs: undefined,
      contentKeyBundle: undefined,
      outgoingUpdates: [],
      pullCursor: "valid-cursor",
      recoveryRepublish: true,
      supportsPullPagination: true,
    }),
  ).toBe(false);
  expect(
    isDocumentSyncRequest({
      ...valid,
      contentKeyBundle: undefined,
      outgoingUpdates: [],
      pullCursor: "valid-cursor",
    }),
  ).toBe(false);
  expect(
    isDocumentSyncRequest({
      ...valid,
      pullCursor: "valid-cursor",
      supportsPullPagination: true,
    }),
  ).toBe(false);
});

test("document sync accepts high-actor vectors above the old ceiling", () => {
  const valid = createSyncRequest();
  const highActorVector = "A".repeat(64 * 1024 + 1);

  expect(
    isDocumentSyncRequest({
      ...valid,
      localVersionVector: highActorVector,
      outgoingUpdates: [
        {
          ...UPDATE,
          dependencyVersionVector: "{}",
          partialEndVersionVector: highActorVector,
          partialStartVersionVector: highActorVector,
        },
      ],
    }),
  ).toBe(true);
});

test("document sync bounds authorization path count", () => {
  const valid = createSyncRequest();
  const authorizingContainerPathRefs = Array.from(
    { length: MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS + 1 },
    () => [MANIFEST_REF],
  );

  expect(
    isDocumentSyncRequest({ ...valid, authorizingContainerPathRefs }),
  ).toBe(false);
});

test("document sync bounds authorization path depth", () => {
  const valid = createSyncRequest();
  const path = Array.from(
    { length: MAX_CONTAINER_PATH_LENGTH + 1 },
    () => MANIFEST_REF,
  );

  expect(
    isDocumentSyncRequest({
      ...valid,
      authorizingContainerPathRefs: [path],
    }),
  ).toBe(false);
});

test("document sync admits the structurally maximal authorization reference set", () => {
  const valid = createSyncRequest();
  const authorizingContainerPathRefs = Array.from(
    { length: MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS },
    () => Array.from({ length: MAX_CONTAINER_PATH_LENGTH }, () => MANIFEST_REF),
  );

  expect(MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS).toBe(
    MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS * MAX_CONTAINER_PATH_LENGTH,
  );
  expect(
    isDocumentSyncRequest({ ...valid, authorizingContainerPathRefs }),
  ).toBe(true);
});

test("document sync bounds content-key targets", () => {
  const valid = createSyncRequest();
  const targets = Array.from(
    { length: MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS + 1 },
    () => TARGET,
  );

  expect(
    isDocumentSyncRequest({
      ...valid,
      contentKeyBundle: { ...valid.contentKeyBundle, targets },
    }),
  ).toBe(false);
});

test("document sync page limit is a whole number of updates within the server's", () => {
  const valid = createSyncRequest();
  for (const maxPageUpdates of [1, MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES]) {
    expect(isDocumentSyncRequest({ ...valid, maxPageUpdates })).toBe(true);
  }
  for (const maxPageUpdates of [
    0,
    1.5,
    MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES + 1,
    "1",
  ]) {
    expect(isDocumentSyncRequest({ ...valid, maxPageUpdates })).toBe(false);
  }
});
