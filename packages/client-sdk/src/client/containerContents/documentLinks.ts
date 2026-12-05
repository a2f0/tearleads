import { DEFAULT_DOCUMENT_KIND } from "../../data/documents/documentConstants";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import {
  discardLocalOnlyDocument,
  discardOrphanedDocument,
  flushRegisteredDocumentStoreWrites,
  openDocumentStore,
} from "../../stores/documents";
import { relinkDocumentStoreWithCommitSideEffect } from "../../stores/documents/documentStore/internalRelink";
import {
  cancelDocumentMove,
  copyDocumentToContainer,
} from "../../workflows/container-contents";
import {
  activateDocumentLink,
  addDocumentLink,
  canMutateDocumentLink,
  canMutateLocalDocumentLink,
  type DocumentStructuralMutationHost,
  moveDocumentLink,
  removeDocumentLink,
} from "../../workflows/container-contents/documentQueries/documentStructure";
import { createContainerContentsDocumentProjectionUserKeyResolver } from "../../workflows/container-contents/projectionKeys";
import {
  type ContainerContentsStoreWorkflowRuntime,
  createContainerContentsDocumentsRuntime,
} from "../../workflows/container-contents/runtime";
import {
  deleteDocumentPlacements,
  hasActiveDocumentLinksInTransaction,
  purgeRemoteContainerDocument,
} from "../../workflows/container-contents/tombstones/documentPurge";
import type { DocumentsWorkflowRuntime } from "../../workflows/documents";
import type {
  ContainerDocumentLinks,
  MergeDocumentSummary,
  MoveDocumentToContainerInput,
  OpenContainerDocumentInput,
} from "./types";

function createDocumentLinkHost(
  runtime: ContainerDocumentLinks,
  mergeDocumentSummary: MergeDocumentSummary,
): DocumentStructuralMutationHost<DocumentsWorkflowRuntime> {
  return {
    documentWorkflowRuntime: runtime.documentRuntime,
    mergeDocumentSummary,
    openDocumentStore: (input) => {
      const store = runtime.openDocument({
        containerId: input.containerId,
        documentId: input.documentId,
        localId: input.localId,
      });
      return {
        ...store,
        relink: ({ commitSideEffect, ...relinkInput }) =>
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
}

function moveDocumentLinkNote(
  input: Pick<MoveDocumentToContainerInput, "note" | "sourceContainerId">,
): DocumentSummary {
  if (
    input.note.documentId &&
    input.sourceContainerId &&
    input.sourceContainerId !== input.note.containerId
  ) {
    return { ...input.note, containerId: input.sourceContainerId };
  }

  return input.note;
}

function openContainerDocument(
  runtime: ContainerContentsStoreWorkflowRuntime,
  documentRuntime: (containerId: string | null) => DocumentsWorkflowRuntime,
  input: OpenContainerDocumentInput,
) {
  return openDocumentStore(
    runtime.state.domainScope,
    input.localId,
    documentRuntime(input.containerId),
    input.documentId ?? null,
    input.initialText,
    input.initialDocumentKind,
    {
      createIfMissing: input.createIfMissing,
      deferInitialUpdate: input.deferInitialUpdate,
      initialRows: input.initialRows,
      initialStructuredFields: input.initialStructuredFields,
      remoteSyncMode: input.remoteSyncMode,
    },
  );
}

async function purgeDocumentFromLinks(input: {
  readonly document: Parameters<ContainerDocumentLinks["purgeDocument"]>[0];
  readonly resolveProjectionUserKey: ContainerDocumentLinks["resolveProjectionUserKey"];
  readonly runtime: ContainerDocumentLinks;
}) {
  const { note } = input.document;
  if (!note.documentId) {
    let discarded = false;
    try {
      discarded = await input.runtime.discardLocalOnlyDocument(note.id);
    } catch (error) {
      input.runtime.util.logError?.(
        `Container contents: failed to discard local-only document ${note.id}`,
        error,
      );
      return null;
    }
    if (!discarded) return null;
    return {
      documentId: note.id,
      purgedAt: new Date().toISOString(),
      reclaimedBlobStorageKeys: [],
    };
  }
  return purgeRemoteContainerDocument({
    documentId: note.documentId,
    documentKind: note.documentKind ?? DEFAULT_DOCUMENT_KIND,
    noteId: note.id,
    resolveProjectionUserKey: input.resolveProjectionUserKey,
    runtime: input.runtime,
  });
}

function createDocumentLinkRecoveryActions(
  runtime: ContainerContentsStoreWorkflowRuntime,
  getLinks: () => ContainerDocumentLinks,
): Pick<
  ContainerDocumentLinks,
  | "cancelDocumentMove"
  | "copyDocumentToContainer"
  | "discardLocalOnlyDocument"
  | "discardOrphanedDocument"
> {
  return {
    cancelDocumentMove: (cancelInput) => {
      const links = getLinks();
      return cancelDocumentMove({
        host: createDocumentLinkHost(
          links,
          cancelInput.mergeDocumentSummary ?? (() => undefined),
        ),
        localId: cancelInput.localId,
        runtime: links,
        setLinkedContainerIdsForDocument:
          cancelInput.setLinkedContainerIdsForDocument,
      });
    },
    copyDocumentToContainer: (copyInput) => {
      const links = getLinks();
      return copyDocumentToContainer({
        allowCrossOrganizationCopy: copyInput.allowCrossOrganizationCopy,
        host: {
          flushSourceWrites: () =>
            flushRegisteredDocumentStoreWrites(
              runtime.state.domainScope,
              copyInput.sourceLocalId,
            ),
          flushTargetWrites: (targetLocalId) =>
            flushRegisteredDocumentStoreWrites(
              runtime.state.domainScope,
              targetLocalId,
            ),
          openTargetDocument: (targetInput) => links.openDocument(targetInput),
        },
        runtime: links,
        sourceLocalId: copyInput.sourceLocalId,
        targetContainerId: copyInput.targetContainerId,
      });
    },
    discardLocalOnlyDocument: (localId) =>
      discardLocalOnlyDocument({
        domainScope: runtime.state.domainScope,
        localId,
        runtime: {
          deleteDocumentPlacements,
          infra: runtime.infra,
          util: runtime.util,
        },
      }),
    discardOrphanedDocument: (localId) =>
      discardOrphanedDocument({
        domainScope: runtime.state.domainScope,
        hasActiveDocumentLinks: hasActiveDocumentLinksInTransaction,
        localId,
        runtime: {
          deleteDocumentPlacements,
          infra: runtime.infra,
          util: runtime.util,
        },
      }),
  };
}

export function createContainerDocumentLinks(input: {
  readonly runtime: ContainerContentsStoreWorkflowRuntime;
  readonly scheduleSync: () => void;
}): ContainerDocumentLinks {
  const { runtime, scheduleSync } = input;
  const resolveProjectionUserKey =
    createContainerContentsDocumentProjectionUserKeyResolver(runtime);
  const documentRuntime = (containerId: string | null) =>
    createContainerContentsDocumentsRuntime(runtime, containerId);
  const documentLinks: ContainerDocumentLinks = {
    ...runtime,
    ...createDocumentLinkRecoveryActions(runtime, () => documentLinks),
    documentRuntime,
    openDocument: (openInput) =>
      openContainerDocument(runtime, documentRuntime, openInput),
    setActiveDocumentContainer: (activateInput) =>
      activateDocumentLink({
        host: createDocumentLinkHost(
          documentLinks,
          activateInput.mergeDocumentSummary,
        ),
        note: activateInput.note,
        runtime: documentLinks,
        targetContainerId: activateInput.targetContainerId,
      }),
    canMutateDocumentLinks: canMutateDocumentLink(runtime),
    canMutateUnsyncedDocumentLinks: canMutateLocalDocumentLink(runtime),
    linkDocumentToContainer: (linkInput) =>
      addDocumentLink({
        host: createDocumentLinkHost(
          documentLinks,
          linkInput.mergeDocumentSummary,
        ),
        note: linkInput.note,
        runtime: documentLinks,
        scheduleSync,
        setLinkedContainerIdsForDocument:
          linkInput.setLinkedContainerIdsForDocument,
        targetContainerId: linkInput.targetContainerId,
      }),
    moveDocumentToContainer: (moveInput) =>
      moveDocumentLink({
        expandNode: moveInput.expandNode,
        host: createDocumentLinkHost(
          documentLinks,
          moveInput.mergeDocumentSummary,
        ),
        note: moveDocumentLinkNote(moveInput),
        replaceLinkedContainers: moveInput.replaceLinkedContainers,
        runtime: documentLinks,
        scheduleSync,
        setLinkedContainerIdsForDocument:
          moveInput.setLinkedContainerIdsForDocument,
        targetContainerId: moveInput.targetContainerId,
      }),
    purgeDocument: (document) =>
      purgeDocumentFromLinks({
        document,
        resolveProjectionUserKey,
        runtime: documentLinks,
      }),
    resolveProjectionUserKey,
    unlinkDocumentFromContainer: (unlinkInput) =>
      removeDocumentLink({
        host: createDocumentLinkHost(
          documentLinks,
          unlinkInput.mergeDocumentSummary,
        ),
        note: unlinkInput.note,
        removedContainerId: unlinkInput.removedContainerId,
        runtime: documentLinks,
        scheduleSync,
        setLinkedContainerIdsForDocument:
          unlinkInput.setLinkedContainerIdsForDocument,
      }),
  };

  return documentLinks;
}
