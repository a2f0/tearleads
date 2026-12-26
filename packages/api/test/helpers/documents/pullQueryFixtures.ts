import { expect } from "bun:test";
import type { TestUser } from "@tearleads/test-utils";
import type {
  DocumentPullQueryItem,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import { MAX_DOCUMENT_SYNC_OUTGOING_UPDATES } from "@tearleads/validators/util";
import type { CreatedDocumentFixture } from "../documentAcknowledgementFixture";
import { sharedWriterDocument } from "../documentPeerOwnership";
import { createSignedDocumentSyncRequest } from "../documentUpdateRequests";
import {
  bootstrapRoot,
  createDocument,
  registeredRootDocument,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";
import { getDefaultOrganizationId } from "../organizationMembership";
import { postDocumentSync } from "../staleBundleHealKit";

export interface DocumentPullTargetRef {
  readonly contentKeyEpoch: number;
  readonly id: string;
  readonly manifestHash: string;
  readonly targetHash: string;
}

export function buildDocumentPullQueryItem(
  doc: DocumentPullTargetRef,
  overrides: Partial<DocumentPullQueryItem> = {},
): DocumentPullQueryItem {
  return {
    contentKeyEpoch: doc.contentKeyEpoch,
    documentId: doc.id,
    expectedLinkSetManifestHash: doc.manifestHash,
    expectedTargetHash: doc.targetHash,
    localVersionVector: null,
    supportsPullPagination: true,
    ...overrides,
  };
}

export function buildDocumentPullSyncRequest(
  doc: DocumentPullTargetRef,
  overrides: Partial<DocumentSyncRequest> = {},
): DocumentSyncRequest {
  return {
    contentKeyEpoch: doc.contentKeyEpoch,
    expectedLinkSetManifestHash: doc.manifestHash,
    expectedTargetHash: doc.targetHash,
    localVersionVector: null,
    outgoingUpdates: [],
    supportsPullPagination: true,
    ...overrides,
  };
}

export async function commitDocumentUpdate(input: {
  readonly created: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}): Promise<{ readonly end: string; readonly id: string }> {
  const { request, updateId } = await createSignedDocumentSyncRequest(input);
  const response = await postDocumentSync(
    input.owner,
    input.created.id,
    request,
  );
  expect(response.status).toBe(200);
  const [update] = request.outgoingUpdates;
  if (!update) throw new Error("Expected one update");
  return { end: update.partialEndVersionVector, id: updateId };
}

export async function createDocumentWithUpdates(count: number) {
  const { created, owner, root } = await registeredRootDocument();
  const signed = await Promise.all(
    Array.from({ length: count }, () =>
      createSignedDocumentSyncRequest({ created, owner, root }),
    ),
  );
  for (
    let offset = 0;
    offset < signed.length;
    offset += MAX_DOCUMENT_SYNC_OUTGOING_UPDATES
  ) {
    const batch = signed.slice(
      offset,
      offset + MAX_DOCUMENT_SYNC_OUTGOING_UPDATES,
    );
    const first = batch[0];
    if (!first) throw new Error("Expected signed update batch");
    const response = await postDocumentSync(owner, created.id, {
      ...first.request,
      outgoingUpdates: batch.flatMap(({ request }) => request.outgoingUpdates),
    });
    expect(response.status).toBe(200);
  }
  return { created, owner, root, signed };
}

export async function createSharedAndPersonalPullBatch() {
  const shared = await sharedWriterDocument();
  const writerPersonalRoot = await bootstrapRoot(shared.writer);
  const docPersonal = await createDocument({
    owner: shared.writer,
    root: writerPersonalRoot,
  });
  const docShared = shared.created;
  const sharedOrgId = await getDefaultOrganizationId(shared.owner.userId);
  const items: DocumentPullQueryItem[] = [
    buildDocumentPullQueryItem(docPersonal),
    buildDocumentPullQueryItem(docShared),
  ];
  return { docPersonal, docShared, items, shared, sharedOrgId };
}
