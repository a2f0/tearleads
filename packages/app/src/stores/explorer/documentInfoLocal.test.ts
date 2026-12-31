import { expect, test } from "bun:test";
import type { EngineClientCommandResult } from "@tearleads/client-sdk";
import { createFakeEngineClient } from "../../../test/helpers/engine/fakeEngineClient";
import { loadEngineLocalDocumentInfo } from "./documentInfoLocal";

test("loadEngineLocalDocumentInfo propagates verified link, attachment, and blob provenance", async () => {
  const client = createFakeEngineClient({
    async dispatch(command): Promise<EngineClientCommandResult> {
      if (command.method === "loadDocumentSummary") {
        return {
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
        };
      }
      if (command.method === "loadDocumentSyncState") {
        return {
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
        };
      }
      if (command.method === "listDocumentFinalVoidUpdateIds") {
        return { kind: "documentFinalVoidUpdateIds", updateIds: [] };
      }
      if (command.method === "listBlobInfo") {
        return {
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
                    binderDeviceId: "dev-bob",
                    binderDeviceLabel: "Bob Laptop",
                    binderKeyFingerprint: "fp-bob",
                    binderSignedAt: "2026-12-21T02:00:00.000Z",
                    binderUserId: "user-bob",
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
                    uploaderDeviceId: "dev-alice",
                    uploaderDeviceLabel: "Alice Phone",
                    uploaderKeyFingerprint: "fp-alice",
                    uploaderSignedAt: "2026-12-21T01:59:00.000Z",
                    uploaderUserId: "user-alice",
                  },
                ],
                storageKey: "storage-1",
                updatedAt: "2026-12-21T02:00:00.000Z",
              },
            ],
            totalCount: 1,
          },
        };
      }
      if (command.method === "listDocumentAttribution") {
        return {
          kind: "documentAttribution",
          result: {
            attachmentEvents: [
              {
                binderDeviceId: "dev-bob",
                binderDeviceLabel: "Bob Laptop",
                binderKeyFingerprint: "fp-bob",
                binderSignedAt: "2026-12-21T02:00:00.000Z",
                binderUserId: "user-bob",
                bindingId: "bind-1",
                blobId: "blob-1",
                documentId: "srv-doc-1",
                documentManifestHash: "dmh-1",
                eventHash: "aev-1",
                eventType: "attachment.bind",
                localId: "loc-1",
                previousBindingId: null,
                slotId: "hero",
                transparencyLeafIndex: null,
                transparencyLogId: null,
                transparencyTreeSize: null,
                uploaderDeviceId: "dev-alice",
                uploaderDeviceLabel: "Alice Phone",
                uploaderKeyFingerprint: "fp-alice",
                uploaderSignedAt: "2026-12-21T01:59:00.000Z",
                uploaderUserId: "user-alice",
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
                transparencyLeafIndex: null,
                transparencyLogId: null,
                transparencyTreeSize: null,
              },
            ],
            localId: "loc-1",
            peerWriters: {},
            spans: [],
          },
        };
      }
      if (command.method === "inspectDocumentBlame") {
        return {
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
        };
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
  }).client;

  const info = await loadEngineLocalDocumentInfo(client, "loc-1");
  expect(info.attachments[0]?.uploaderUserId).toBe("user-alice");
  expect(info.attachments[0]?.binderDeviceLabel).toBe("Bob Laptop");
  expect(info.attribution?.linkEvents).toHaveLength(1);
  expect(info.attribution?.attachmentEvents).toHaveLength(1);
});
