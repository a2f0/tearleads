import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import { CREATE_INTENT_HOLD_KINDS } from "../../data/containers/shared/createIntentHoldMachine";
import { DEFAULT_DOCUMENT_KIND } from "../../data/documents/documentConstants";
import { addDocumentAttachments } from "../../data/documents/documentContent";
import { writeStoredDocumentIcon } from "../../data/documents/documentIcon";
import { defaultDocumentProjectorRegistry } from "../../data/documents/documentKinds";
import { discardBlockedLocalContainerCreate } from "../../data/persistence/container-contents/containerBlockedCreateDiscard";
import {
  DocumentContainerProjectionRepository,
  deleteDocumentPlacements,
  hasActiveDocumentLinksInTransaction,
} from "../../data/persistence/container-contents/documentContainerProjectionPersistence";
import { DocumentMoveIntentRepository } from "../../data/persistence/container-contents/documentMoveIntentPersistence";
import { sqlDocumentsPersistence } from "../../data/persistence/documents/documentsPersistence";
import { createDomainScope } from "../../data/shared/domainScope";
import {
  discardLocalOnlyDocument,
  discardOrphanedDocument,
  flushRegisteredDocumentStoreWrites,
  openDocumentStore,
} from "../../stores/documents";
import { relinkDocumentStoreWithCommitSideEffect } from "../../stores/documents/documentStore/internalRelink";
import { subscribeToPersistedDocumentDeletions } from "../../stores/documents/registry";
import {
  type CopyDocumentToContainerHost,
  cancelDocumentMove,
  copyDocumentToContainer,
} from "../../workflows/container-contents";
import { defaultContainerContentsPersistence } from "../../workflows/container-contents/containerPersistence";
import { saveTestSyncedContainer } from "../../workflows/container-contents/documentQueries/documentQueries.testFixtures";
import type { DocumentStructuralMutationRelinkInput } from "../../workflows/container-contents/documentQueries/documentStructureTypes";
import { createContainerContentsDocumentsRuntime } from "../../workflows/container-contents/runtime";
import {
  createNoteDoc,
  createPersistedDocument,
} from "../../workflows/container-contents/search/searchDocuments.testFixtures";
import {
  defaultDocumentsPersistence,
  loadPersistedDocumentContent,
  saveLocalDocumentAttachments,
} from "../../workflows/documents";

const T0 = "2026-12-05T00:00:00.000Z";

function createWorkflowRuntime(input: {
  blobStore: ReturnType<typeof createMemoryBlobStore>;
  domainScope: ReturnType<typeof createDomainScope>;
  execSql: Awaited<ReturnType<typeof createTestExecSql>>["execSql"];
}) {
  return {
    apiClient: {},
    auth: { isAuthenticated: false, organizationId: "org-1", userId: "user-1" },
    crypto: {
      encapsulationKeyPair: null,
      signingKeyPair: null,
      userEncryptionSecretKeys: [new Uint8Array(32)],
    },
    infra: {
      blobStore: input.blobStore,
      dbStatus: "ready" as const,
      documentProjectors: defaultDocumentProjectorRegistry,
      execSql: input.execSql,
    },
    principalPolicies: { createWarmer: () => async () => undefined },
    resolveTrustedUserIdentity: async () => null,
    state: {
      domainScope: input.domainScope,
      events: [],
      online: false,
      organizationId: "org-1",
    },
    util: {
      isRemoteSyncBlocked: () => false,
      log: () => undefined,
      logError: () => undefined,
      reportSecurityIncident: async () => undefined,
    },
  };
}

test("escape hatches handle orphan discard, local-only discard, pre-commit & partial move cancel, blocked folder create discard, and lossless copy", async () => {
  const { close, execSql } = await createTestExecSql("recovery-escape-hatches");
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const domainScope = createDomainScope();
    const blobStore = createMemoryBlobStore();
    const runtime = createWorkflowRuntime({ blobStore, domainScope, execSql });
    const deletedLocalIds: string[] = [];
    const unsubscribe = subscribeToPersistedDocumentDeletions(
      domainScope,
      (localId) => deletedLocalIds.push(localId),
    );

    for (const [id, name, organizationId] of [
      ["folder-src", "Source", "org-1"],
      ["folder-dst", "Destination", "org-1"],
      ["folder-readonly", "Read Only", "org-1"],
      ["folder-other-org", "Other Org", "org-2"],
    ] as const) {
      await saveTestSyncedContainer({
        execSql,
        id,
        name,
        organizationId,
        parentId: "root",
        timestamp: T0,
      });
    }
    await execSql(
      `UPDATE containers SET effective_access_level = 'read' WHERE id = 'folder-readonly'`,
    );

    // 1. discardOrphanedDocument: discards unlinked remote-backed doc & refuses linked doc.
    await createPersistedDocument({
      containerId: "folder-src",
      doc: await createNoteDoc({ body: "Orphan body", title: "Orphan" }),
      documentId: "remote-orphan",
      execSql,
      localId: "local-orphan",
      projectSearch: false,
      title: "Orphan",
      updatedAt: T0,
    });
    await execSql(
      `UPDATE document_projection SET container_id = NULL, organization_id = 'org-1' WHERE local_id = 'local-orphan'`,
    );
    await createPersistedDocument({
      containerId: "folder-src",
      doc: await createNoteDoc({ body: "Linked body", title: "Linked" }),
      documentId: "remote-linked",
      execSql,
      localId: "local-linked",
      projectSearch: false,
      title: "Linked",
      updatedAt: T0,
    });
    const discardRuntime = {
      deleteDocumentPlacements,
      infra: runtime.infra,
      util: runtime.util,
    };
    expect(
      await discardOrphanedDocument({
        domainScope,
        hasActiveDocumentLinks: hasActiveDocumentLinksInTransaction,
        localId: "local-linked",
        runtime: discardRuntime,
      }),
    ).toBe(false);
    expect(
      await discardOrphanedDocument({
        domainScope,
        hasActiveDocumentLinks: hasActiveDocumentLinksInTransaction,
        localId: "local-orphan",
        runtime: discardRuntime,
      }),
    ).toBe(true);
    expect(
      await defaultDocumentsPersistence.loadDocument(execSql, "local-orphan"),
    ).toBeNull();
    expect(deletedLocalIds).toContain("local-orphan");

    // 2. discardLocalOnlyDocument: serializes through open DocumentStore and refuses remote-backed docs.
    const localDocRuntime = createContainerContentsDocumentsRuntime(
      runtime as never,
      "folder-src",
    );
    const openLocalStore = openDocumentStore(
      domainScope,
      "local-only-doc",
      localDocRuntime,
      null,
      "Draft text",
      DEFAULT_DOCUMENT_KIND,
      { createIfMissing: true },
    );
    await openLocalStore.ensureInitialized();
    const racingWrite = openLocalStore.setText("Draft text + racing edit");
    const localDiscarded = await discardLocalOnlyDocument({
      domainScope,
      localId: "local-only-doc",
      runtime: discardRuntime,
    });
    await racingWrite.catch(() => undefined);
    expect(localDiscarded).toBe(true);
    expect(
      await defaultDocumentsPersistence.loadDocument(execSql, "local-only-doc"),
    ).toBeNull();
    expect(
      await discardLocalOnlyDocument({
        domainScope,
        localId: "local-linked",
        runtime: discardRuntime,
      }),
    ).toBe(false);

    // 3. cancelDocumentMove: pre-commit rollback restores source link and container_id.
    const linksRepo = new DocumentContainerProjectionRepository(execSql);
    const moveIntents = new DocumentMoveIntentRepository(execSql);
    await linksRepo.replaceDocumentLinksBatch([
      { containerIds: ["folder-dst"], documentId: "remote-linked" },
    ]);
    await moveIntents.enqueueMoveIntent({
      documentId: "remote-linked",
      localId: "local-linked",
      sourceContainerId: "folder-src",
      targetContainerId: "folder-dst",
    });
    await moveIntents.recordMoveIntentError({
      code: "move_access_denied",
      denied: true,
      documentId: "remote-linked",
      message: "Move denied (403)",
    });
    const host = {
      documentWorkflowRuntime: (containerId: string | null) =>
        createContainerContentsDocumentsRuntime(runtime as never, containerId),
      mergeDocumentSummary: () => undefined,
      openDocumentStore: (openInput: {
        containerId: string | null;
        documentId: string | null;
        localId: string;
      }) => {
        const store = openDocumentStore(
          domainScope,
          openInput.localId,
          createContainerContentsDocumentsRuntime(
            runtime as never,
            openInput.containerId,
          ),
          openInput.documentId,
        );
        return {
          ...store,
          relink: ({
            commitSideEffect,
            ...relinkInput
          }: DocumentStructuralMutationRelinkInput) =>
            commitSideEffect
              ? relinkDocumentStoreWithCommitSideEffect(
                  store,
                  relinkInput,
                  commitSideEffect,
                )
              : store.relink(relinkInput),
        };
      },
    };
    const cancelledPreCommit = await cancelDocumentMove({
      host: host as never,
      localId: "local-linked",
      runtime: runtime as never,
    });
    expect(cancelledPreCommit).toEqual({
      cancelled: true,
      linkedContainerIds: ["folder-src"],
      mode: "reverted",
      restoredContainerId: "folder-src",
    });
    expect(await linksRepo.listLinkedContainerIds("remote-linked")).toEqual([
      "folder-src",
    ]);

    // 4. cancelDocumentMove: partial move reconciles and keeps both committed links.
    await linksRepo.replaceDocumentLinksBatch([
      {
        containerIds: ["folder-src", "folder-dst"],
        documentId: "remote-linked",
      },
    ]);
    await moveIntents.enqueueMoveIntent({
      documentId: "remote-linked",
      localId: "local-linked",
      sourceContainerId: "folder-src",
      targetContainerId: "folder-dst",
    });
    await moveIntents.recordMoveIntentError({
      code: "move_partially_applied",
      documentId: "remote-linked",
      message: "Unlink failed (403)",
    });
    const cancelledPartial = await cancelDocumentMove({
      host: host as never,
      localId: "local-linked",
      runtime: runtime as never,
    });
    expect(cancelledPartial).toEqual({
      cancelled: true,
      linkedContainerIds: ["folder-dst", "folder-src"],
      mode: "reconciled_partial",
      restoredContainerId: "folder-dst",
    });
    expect(
      [...(await linksRepo.listLinkedContainerIds("remote-linked"))].sort(),
    ).toEqual(["folder-dst", "folder-src"]);

    // 4b. cancelDocumentMove: refuses healthy pending move; detaches to Recovery when denied & source gone.
    await linksRepo.replaceDocumentLinksBatch([
      { containerIds: ["folder-dst"], documentId: "remote-linked" },
    ]);
    await moveIntents.enqueueMoveIntent({
      documentId: "remote-linked",
      localId: "local-linked",
      sourceContainerId: "folder-deleted-source",
      targetContainerId: "folder-dst",
    });
    expect(
      await cancelDocumentMove({
        host: host as never,
        localId: "local-linked",
        runtime: runtime as never,
      }),
    ).toEqual({ cancelled: false });
    await moveIntents.recordMoveIntentError({
      code: "move_access_denied",
      denied: true,
      documentId: "remote-linked",
      message: "Denied (403)",
    });
    const cancelledToRecovery = await cancelDocumentMove({
      host: host as never,
      localId: "local-linked",
      runtime: runtime as never,
    });
    expect(cancelledToRecovery).toEqual({
      cancelled: true,
      linkedContainerIds: [],
      mode: "reverted",
      restoredContainerId: null,
    });
    expect(
      (await defaultDocumentsPersistence.loadDocument(execSql, "local-linked"))
        ?.containerId,
    ).toBeNull();

    // 5. discardBlockedLocalContainerCreate: refuses transient errors, deletes terminal holds.
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: "folder-too-deep",
        metadataDocumentId: null,
        name: "Too Deep",
        organizationId: "org-1",
        parentId: "folder-src",
      },
      null,
      {
        createIntent: { parentContainerId: "folder-src" },
        localUpdatedAt: T0,
      },
    );
    await execSql(
      `UPDATE local_intents SET last_error = 'Temporary 503' WHERE subject_id = 'folder-too-deep'`,
    );
    expect(
      await discardBlockedLocalContainerCreate(execSql, "folder-too-deep"),
    ).toBe(false);
    await execSql(
      `UPDATE local_intents SET hold_kind = ? WHERE subject_id = 'folder-too-deep'`,
      [CREATE_INTENT_HOLD_KINDS.pathTooDeep],
    );
    expect(
      await discardBlockedLocalContainerCreate(execSql, "folder-too-deep"),
    ).toBe(true);
    expect(
      await defaultContainerContentsPersistence.containerExists(
        execSql,
        "folder-too-deep",
      ),
    ).toBe(false);

    // 6. copyDocumentToContainer: salvages content + icon + readable local attachment, refuses read-only target.
    const sourceDoc = await createNoteDoc({
      body: "Salvaged body",
      title: "Salvaged Title",
    });
    writeStoredDocumentIcon(sourceDoc, "phosphor:star");
    const attachmentBytes = new TextEncoder().encode("attached payload");
    await blobStore.writeBytes("blob-key-1", attachmentBytes);
    addDocumentAttachments(sourceDoc, [
      {
        byteLength: attachmentBytes.byteLength,
        contentSha256: "a".repeat(64),
        mimeType: "text/plain",
        name: "notes.txt",
        slotId: "slot-1",
      },
      {
        byteLength: 12,
        contentSha256: "b".repeat(64),
        mimeType: "text/plain",
        name: "missing.txt",
        slotId: "slot-missing",
      },
    ]);
    await createPersistedDocument({
      containerId: "folder-src",
      doc: sourceDoc,
      documentId: "remote-purged-src",
      execSql,
      localId: "local-purged-src",
      projectSearch: false,
      title: "Salvaged Title",
      updatedAt: T0,
    });
    await execSql(
      `UPDATE document_projection SET container_id = NULL, organization_id = 'org-1' WHERE local_id = 'local-purged-src'`,
    );
    await saveLocalDocumentAttachments({
      attachments: [
        {
          blobId: "blob-1",
          byteLength: attachmentBytes.byteLength,
          contentSha256: "a".repeat(64),
          detachedAt: null,
          localId: "local-purged-src",
          mimeType: "text/plain",
          slotId: "slot-1",
          storageKey: "blob-key-1",
        },
      ],
      execSql,
      persistence: defaultDocumentsPersistence,
    });
    const copyHost: CopyDocumentToContainerHost = {
      flushSourceWrites: () =>
        flushRegisteredDocumentStoreWrites(domainScope, "local-purged-src"),
      flushTargetWrites: (targetLocalId) =>
        flushRegisteredDocumentStoreWrites(domainScope, targetLocalId),
      openTargetDocument: (targetInput) =>
        openDocumentStore(
          domainScope,
          targetInput.localId,
          createContainerContentsDocumentsRuntime(
            runtime as never,
            targetInput.containerId,
          ),
          null,
          targetInput.initialText,
          targetInput.initialDocumentKind,
          {
            createIfMissing: true,
            initialRows: targetInput.initialRows,
            initialStructuredFields: targetInput.initialStructuredFields,
          },
        ),
    };
    const runCopy = (
      targetContainerId: string,
      allowCrossOrganizationCopy?: boolean,
    ) =>
      copyDocumentToContainer({
        allowCrossOrganizationCopy,
        host: copyHost,
        runtime: runtime as never,
        sourceLocalId: "local-purged-src",
        targetContainerId,
      });
    expect(await runCopy("folder-other-org")).toBeNull();
    expect(await runCopy("folder-other-org", true)).not.toBeNull();
    expect(await runCopy("folder-readonly")).toBeNull();
    const copied = await runCopy("folder-dst");
    const copiedId = copied?.localId ?? "";
    expect(copied?.skippedAttachmentNames).toEqual(["missing.txt"]);
    const pending = await defaultDocumentsPersistence.listPendingAttachments(
      execSql,
      copiedId,
    );
    expect(pending).toHaveLength(1);
    expect(copied?.summary).toMatchObject({
      containerId: "folder-dst",
      documentId: null,
      icon: "phosphor:star",
      title: "Salvaged Title",
    });
    const copiedDoc = await loadPersistedDocumentContent({
      execSql,
      localId: copiedId,
      persistence: defaultDocumentsPersistence,
    });
    expect(copiedDoc?.getText("text").toString()).toContain("Salvaged body");
    copiedDoc?.free();
    // Original source remains untouched.
    const original = await defaultDocumentsPersistence.loadDocument(
      execSql,
      "local-purged-src",
    );
    expect(original).not.toBeNull();
    unsubscribe();
  } finally {
    close();
  }
});
