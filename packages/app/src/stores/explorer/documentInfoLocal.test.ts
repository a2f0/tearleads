import { expect, test } from "bun:test";
import type { EngineClientCommandResult } from "@tearleads/client-sdk";
import { createFakeEngineClient } from "../../../test/helpers/engine/fakeEngineClient";
import { loadEngineLocalDocumentInfo } from "./documentInfoLocal";

const BINDER = {
  binderDeviceId: "dev-bob",
  binderDeviceLabel: "Bob Laptop",
  binderKeyFingerprint: "fp-bob",
  binderSignedAt: "2026-12-21T02:00:00.000Z",
  binderUserId: "user-bob",
};

const UPLOADER = {
  uploaderDeviceId: "dev-alice",
  uploaderDeviceLabel: "Alice Phone",
  uploaderKeyFingerprint: "fp-alice",
  uploaderSignedAt: "2026-12-21T01:59:00.000Z",
  uploaderUserId: "user-alice",
};

/** An event that no transparency log holds. */
const NO_LEAF = {
  transparencyLeafIndex: null,
  transparencyLogId: null,
  transparencyTreeSize: null,
};

const ANSWERS: Readonly<Record<string, EngineClientCommandResult>> = {
  loadDocumentSummary: {
    document: {
      accessStateHash: null,
      avatar: null,
      containerId: "ctr-1",
      createdAt: "2026-12-21T00:00:00.000Z",
      documentId: "srv-doc-1",
      documentKind: "note",
      effectiveAccessLevel: "admin",
      icon: null,
      localId: "loc-1",
      organizationId: "org-1",
      title: "Note",
      updatedAt: "2026-12-21T00:00:00.000Z",
    },
    kind: "documentSummary",
  },
  loadDocumentSyncState: {
    kind: "documentSyncState",
    state: {
      category: null,
      lastError: null,
      pendingAttachmentBytes: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      refusalCode: null,
      status: "synced",
      syncFailureAttemptedAt: null,
    },
  },
  listDocumentFinalVoidUpdateIds: {
    kind: "documentFinalVoidUpdateIds",
    updateIds: [],
  },
  listBlobInfo: {
    kind: "blobInfoList",
    result: {
      rows: [
        {
          blobId: "blob-1",
          byteLength: 42,
          createdAt: null,
          documentCount: 1,
          key: "blob-1",
          mimeType: "image/png",
          name: "photo.png",
          organizationId: "org-1",
          referenceCount: 1,
          references: [
            {
              attachmentKind: "local",
              ...BINDER,
              bindingId: "bind-1",
              blobId: "blob-1",
              byteLength: 42,
              containerId: "ctr-1",
              createdAt: null,
              documentIcon: null,
              documentId: "srv-doc-1",
              documentKind: "note",
              documentTitle: "Note",
              localId: "loc-1",
              mimeType: "image/png",
              name: "photo.png",
              previousBindingId: null,
              slotId: "hero",
              storageKey: "storage-1",
              updatedAt: "2026-12-21T02:00:00.000Z",
              ...UPLOADER,
            },
          ],
          storageKey: "storage-1",
          updatedAt: "2026-12-21T02:00:00.000Z",
        },
      ],
      totalCount: 1,
    },
  },
  listDocumentAttribution: {
    kind: "documentAttribution",
    result: {
      attachmentEvents: [
        {
          ...BINDER,
          bindingId: "bind-1",
          blobId: "blob-1",
          documentId: "srv-doc-1",
          documentManifestHash: "dmh-1",
          eventHash: "aev-1",
          eventType: "attachment.bind",
          localId: "loc-1",
          previousBindingId: null,
          slotId: "hero",
          ...NO_LEAF,
          ...UPLOADER,
          writeHeaderHash: "wh-1",
        },
      ],
      contributors: [],
      linkEvents: [
        {
          detailJson: '{"containerId":"ctr-1"}',
          epoch: 1,
          eventHash: "lev-1",
          eventId: "id-1",
          eventType: "document.link",
          manifestHash: "dmh-1",
          objectId: "srv-doc-1",
          objectKind: "document",
          organizationId: "org-1",
          previousManifestHash: null,
          signedAt: "2026-12-21T01:00:00.000Z",
          signerDeviceId: "dev-alice",
          signerDeviceLabel: "Alice Phone",
          signerKeyFingerprint: "fp-alice",
          signerUserId: "user-alice",
          ...NO_LEAF,
        },
      ],
      localId: "loc-1",
      peerWriters: {},
      spans: [],
    },
  },
  inspectDocumentBlame: {
    kind: "documentBlame",
    result: {
      blame: {
        contributors: [],
        documentKind: "note",
        fieldBlame: [],
        rowBlame: [],
        textBlame: null,
      },
      localId: "loc-1",
      stopCount: 0,
      stopIndex: 0,
    },
  },
};

test("loadEngineLocalDocumentInfo propagates verified link, attachment, and blob provenance", async () => {
  const { client } = createFakeEngineClient({
    async dispatch({ method }) {
      const answer = ANSWERS[method];
      if (!answer) throw new Error(`unexpected command: ${method}`);
      return answer;
    },
  });

  const info = await loadEngineLocalDocumentInfo(client, "loc-1");
  expect(info.attachments[0]?.uploaderUserId).toBe("user-alice");
  expect(info.attachments[0]?.binderDeviceLabel).toBe("Bob Laptop");
  expect(info.attribution?.linkEvents).toHaveLength(1);
  expect(info.attribution?.attachmentEvents).toHaveLength(1);
});
