import { describe, expect, test } from "bun:test";
import { createEngineRuntimeShell } from "@tearleads/client-sdk";
import {
  createEngineDocumentLinks,
  isEngineDocumentStore,
  localAttachmentStorageKey,
} from "@tearleads/client-sdk/engine-workflows";
import { sha256Hex } from "@tearleads/crypto";
import { upsertEngineTestContainer } from "../../../test/helpers/engine/rustEngineStoreTestHarness";
import { openEngineClientForTest } from "../../../test/helpers/engineIntegrationHarness";

describe("createEngineDocumentLinks (real engine)", () => {
  test("openDocument returns EngineDocumentStore, copy duplicates attachments/skips missing blobs, and purge deletes local docs only", async () => {
    const client = await openEngineClientForTest();
    const tearleads = createEngineRuntimeShell({
      apiBaseUrl: "http://localhost:3001",
    });
    try {
      const rootId = "root-links-1";
      const targetId = "folder-links-2";
      await client.dispatch({
        method: "upsertContainer",
        params: {
          displayName: "Root",
          id: rootId,
          organizationId: "org-links",
        },
      });
      await upsertEngineTestContainer(client, {
        displayName: "Archive",
        id: targetId,
        organizationId: "org-links",
        parentId: rootId,
      });

      let execSqlCalls = 0;
      const links = createEngineDocumentLinks(client, tearleads, {
        dbStatus: "ready",
        execSql: async () => {
          execSqlCalls += 1;
          throw new Error("execSql must not be called in rust-engine mode");
        },
      });
      expect(links.canMutateDocumentLinks).toBe(true);
      expect(links.canMutateUnsyncedDocumentLinks).toBe(true);

      const sourceId = "doc-copy-source";
      const store = links.openDocument({
        containerId: rootId,
        createIfMissing: true,
        documentId: null,
        initialDocumentKind: "note",
        initialText: "Original Note",
        localId: sourceId,
      });
      expect(isEngineDocumentStore(store)).toBe(true);
      expect(await store.ensureInitialized()).toBe(true);

      const presentBytes = new TextEncoder().encode("present-payload");
      const presentSha = await sha256Hex(presentBytes);
      const presentKey = localAttachmentStorageKey(presentSha);
      await client.dispatch({
        bytes: presentBytes,
        method: "writeBlob",
        storageKey: presentKey,
      });
      const missingBytes = new TextEncoder().encode("ephemeral-missing");
      const missingSha = await sha256Hex(missingBytes);
      const missingKey = localAttachmentStorageKey(missingSha);
      await client.dispatch({
        bytes: missingBytes,
        method: "writeBlob",
        storageKey: missingKey,
      });
      await client.dispatch({
        method: "saveDocument",
        params: {
          attachments: [
            {
              byteLength: presentBytes.byteLength,
              contentSha256: presentSha,
              mimeType: "text/plain",
              name: "present.txt",
              slotId: "slot-present",
              storageKey: presentKey,
            },
            {
              byteLength: missingBytes.byteLength,
              contentSha256: missingSha,
              mimeType: "application/octet-stream",
              name: "missing.bin",
              slotId: "slot-missing",
              storageKey: missingKey,
            },
          ],
          containerId: rootId,
          documentKind: "note",
          fields: { category: "spec" },
          localId: sourceId,
          rows: [{ fields: { k: "v" }, id: "row-1" }],
          text: "Original Note",
        },
      });
      await client.dispatch({ method: "deleteBlob", storageKey: missingKey });

      const copied = await links.copyDocumentToContainer({
        sourceLocalId: sourceId,
        targetContainerId: targetId,
      });
      expect(copied).not.toBeNull();
      expect(copied?.localId).not.toBe(sourceId);
      expect(copied?.skippedAttachmentNames).toEqual(["missing.bin"]);
      expect(copied?.summary.containerId).toBe(targetId);

      const readCopied = await client.dispatch({
        localId: copied?.localId ?? "",
        method: "readDocument",
      });
      expect(readCopied.kind).toBe("documentRead");
      if (readCopied.kind === "documentRead") {
        expect(readCopied.document.text).toBe("Original Note");
        expect(readCopied.document.fields).toMatchObject({ category: "spec" });
        expect(readCopied.document.rows).toHaveLength(1);
        expect(
          readCopied.document.attachments.map(
            (att: { readonly name: string }) => att.name,
          ),
        ).toEqual(["present.txt"]);
      }

      const syncedRefused = await links.purgeDocument({
        note: {
          accessStateHash: null,
          containerId: rootId,
          documentId: "server-doc-1",
          documentKind: "note",
          icon: null,
          id: sourceId,
          title: "Original Note",
          updatedAt: new Date().toISOString(),
        },
      });
      expect(syncedRefused).toBeNull();

      const purged = await links.purgeDocument({
        note: {
          accessStateHash: null,
          containerId: targetId,
          documentId: null,
          documentKind: "note",
          icon: null,
          id: copied?.localId ?? "",
          title: "Original Note",
          updatedAt: new Date().toISOString(),
        },
      });
      expect(purged?.documentId).toBe(copied?.localId);

      const cancelIdle = await links.cancelDocumentMove({ localId: sourceId });
      expect(cancelIdle).toEqual({ cancelled: false });

      expect(execSqlCalls).toBe(0);
    } finally {
      tearleads.dispose();
      await client.close();
    }
  });

  test("cancelDocumentMove reverts a pending linkDocumentToContainer without unlinking the primary folder", async () => {
    const client = await openEngineClientForTest();
    const tearleads = createEngineRuntimeShell({
      apiBaseUrl: "http://localhost:3001",
    });
    try {
      const rootId = "root-cancel-1";
      const draftsId = "folder-cancel-drafts";
      const archiveId = "folder-cancel-archive";
      await client.dispatch({
        method: "upsertContainer",
        params: {
          displayName: "Root",
          id: rootId,
          organizationId: "org-cancel",
        },
      });
      await upsertEngineTestContainer(client, {
        displayName: "Drafts",
        id: draftsId,
        organizationId: "org-cancel",
        parentId: rootId,
      });
      await upsertEngineTestContainer(client, {
        displayName: "Archive",
        id: archiveId,
        organizationId: "org-cancel",
        parentId: rootId,
      });
      const links = createEngineDocumentLinks(client, tearleads, {
        dbStatus: "ready",
        execSql: async () => [],
      });

      const linkLocalId = "doc-cancel-link";
      await client.dispatch({
        method: "saveDocument",
        params: {
          containerId: draftsId,
          documentId: "srv-cancel-link",
          localId: linkLocalId,
          organizationId: "org-cancel",
          text: "Linked note",
        },
      });
      const linked = await links.linkDocumentToContainer({
        mergeDocumentSummary: () => undefined,
        note: {
          accessStateHash: null,
          containerId: draftsId,
          documentId: "srv-cancel-link",
          documentKind: "note",
          icon: null,
          id: linkLocalId,
          title: "Linked note",
          updatedAt: new Date().toISOString(),
        },
        setLinkedContainerIdsForDocument: () => undefined,
        targetContainerId: archiveId,
      });
      expect(linked?.id).toBe(linkLocalId);
      const cancelLink = await links.cancelDocumentMove({
        localId: linkLocalId,
      });
      expect(cancelLink).toEqual({
        cancelled: true,
        restoredContainerId: draftsId,
      });
      const linkedAfter = await client.dispatch({
        localId: linkLocalId,
        method: "listDocumentContainerLinks",
      });
      expect(linkedAfter).toMatchObject({ containerIds: [draftsId] });
      const intentsAfterLink = await client.dispatch({
        method: "listLocalIntents",
      });
      expect(
        intentsAfterLink.kind === "localIntents" && intentsAfterLink.intents,
      ).toMatchObject([
        {
          holdKind: "cancelled",
          lane: "document.placement",
          subjectId: "srv-cancel-link",
          syncStatus: "pending",
          targetContainerId: draftsId,
        },
      ]);
    } finally {
      tearleads.dispose();
      await client.close();
    }
  });
});
