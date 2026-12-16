import type {
  CancelDocumentMoveInput,
  CancelDocumentMoveResult,
  ContainerDocumentLinks,
  CopyDocumentToContainerInput,
  CopyDocumentToContainerResult,
  DocumentsRuntime,
  PurgeDocumentResult,
} from "../../client";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { loadEngineDocumentSummary } from "../documents/engineDocumentQueries";
import { getOrCreateEngineDocumentStore } from "../documents/engineDocumentStore";
import { probeEngineAttachmentBlobKey } from "../documents/engineDocumentStoreHelpers";
import { runEngineContainerDeletePurge } from "../org/engineContainerRemoteWorkflow";
import {
  type EngineWorkflowInfraOverlay,
  withEngineWorkflowInfraOverlay,
} from "../overlayEngineWorkflowInfra";

interface RelinkAndNotifyInput {
  readonly addContainerIds?: ReadonlyArray<string> | undefined;
  readonly documentId?: string | null | undefined;
  readonly expandNode?: ((nodeId: string) => void) | undefined;
  readonly localId: string;
  readonly mergeDocumentSummary: (doc: DocumentSummary) => void;
  readonly removeContainerIds?: ReadonlyArray<string> | undefined;
  readonly replaceLinkedContainers?: boolean | undefined;
  readonly setLinkedContainerIdsForDocument?:
    | ((docId: string, ids: ReadonlyArray<string>) => void)
    | undefined;
  readonly sourceContainerId?: string | null | undefined;
  readonly targetContainerId?: string | undefined;
}

async function applyEngineDocumentRelink(
  client: EngineClient,
  input: RelinkAndNotifyInput,
): Promise<{
  readonly linkedContainerIds: ReadonlyArray<string>;
  readonly linksChanged: boolean;
  readonly note: DocumentSummary | null;
}> {
  const response = await client.dispatch({
    method: "relinkDocument",
    params: {
      ...(input.addContainerIds
        ? { addContainerIds: input.addContainerIds }
        : {}),
      ...(input.documentId ? { documentId: input.documentId } : {}),
      localId: input.localId,
      ...(input.removeContainerIds
        ? { removeContainerIds: input.removeContainerIds }
        : {}),
      ...(input.replaceLinkedContainers !== undefined
        ? { replaceLinkedContainers: input.replaceLinkedContainers }
        : {}),
      ...(input.sourceContainerId
        ? { sourceContainerId: input.sourceContainerId }
        : {}),
      ...(input.targetContainerId
        ? { targetContainerId: input.targetContainerId }
        : {}),
    },
  });
  if (response.kind !== "documentRelinked") {
    return { linkedContainerIds: [], linksChanged: false, note: null };
  }
  const summary = await loadEngineDocumentSummary(client, input.localId);
  if (summary) input.mergeDocumentSummary(summary);
  const resolvedDocId = response.result.documentId ?? input.documentId ?? null;
  if (resolvedDocId && input.setLinkedContainerIdsForDocument) {
    input.setLinkedContainerIdsForDocument(
      resolvedDocId,
      response.result.linkedContainerIds,
    );
  }
  if (input.targetContainerId) input.expandNode?.(input.targetContainerId);
  return {
    linkedContainerIds: response.result.linkedContainerIds,
    linksChanged: response.result.changed,
    note: summary,
  };
}

async function tryCancelSpecialPlacementIntent(
  client: EngineClient,
  input: CancelDocumentMoveInput,
  documentId: string,
  intent: {
    readonly holdKind: string | null;
    readonly intentType: string;
    readonly sourceContainerId: string | null;
    readonly targetContainerId: string;
  },
): Promise<CancelDocumentMoveResult | null> {
  if (intent.holdKind === "placement_reconciled") {
    const res = await applyEngineDocumentRelink(client, {
      documentId,
      localId: input.localId,
      mergeDocumentSummary: (doc) => input.mergeDocumentSummary?.(doc),
      setLinkedContainerIdsForDocument: input.setLinkedContainerIdsForDocument,
    });
    if (!res.linksChanged) return null;
    const restored = res.note?.containerId ?? res.linkedContainerIds[0] ?? null;
    return {
      cancelled: true,
      linkedContainerIds: res.linkedContainerIds,
      mode:
        restored !== null && restored === intent.sourceContainerId
          ? "reverted"
          : "reconciled_partial",
      restoredContainerId: restored,
    };
  }
  if (intent.sourceContainerId || intent.intentType !== "document.link") {
    return null;
  }
  const res = await applyEngineDocumentRelink(client, {
    documentId,
    localId: input.localId,
    mergeDocumentSummary: (doc) => input.mergeDocumentSummary?.(doc),
    removeContainerIds: [intent.targetContainerId],
    setLinkedContainerIdsForDocument: input.setLinkedContainerIdsForDocument,
  });
  return res.linksChanged
    ? {
        cancelled: true,
        linkedContainerIds: res.linkedContainerIds,
        mode: "reverted",
        restoredContainerId:
          res.note?.containerId ?? res.linkedContainerIds[0] ?? null,
      }
    : { cancelled: false };
}

async function cancelEngineDocumentMove(
  client: EngineClient,
  input: CancelDocumentMoveInput,
): Promise<CancelDocumentMoveResult> {
  const summary = await loadEngineDocumentSummary(client, input.localId);
  const intentsRes = await client.dispatch({ method: "listLocalIntents" });
  if (intentsRes.kind !== "localIntents") return { cancelled: false };
  const pendingIntent = intentsRes.intents.find(
    (intent) =>
      intent.lane === "document.placement" &&
      (intent.localId === input.localId ||
        (summary?.documentId != null &&
          intent.subjectId === summary.documentId)),
  );
  if (!pendingIntent) return { cancelled: false };
  const documentId = summary?.documentId ?? pendingIntent.subjectId;
  const special = await tryCancelSpecialPlacementIntent(
    client,
    input,
    documentId,
    pendingIntent,
  );
  if (special) return special;
  if (
    !pendingIntent.sourceContainerId ||
    pendingIntent.sourceContainerId === pendingIntent.targetContainerId
  ) {
    return { cancelled: false };
  }
  // Reverting a non-replace placement intent back to its original source
  // container coalesces the pending link/unlink diff to empty in Rust's
  // `relink_document`, deleting the queued `document.placement` intent.
  const reverted = await applyEngineDocumentRelink(client, {
    addContainerIds: [pendingIntent.sourceContainerId],
    documentId: summary?.documentId ?? pendingIntent.subjectId,
    localId: input.localId,
    mergeDocumentSummary: (doc) => input.mergeDocumentSummary?.(doc),
    removeContainerIds: [pendingIntent.targetContainerId],
    setLinkedContainerIdsForDocument: input.setLinkedContainerIdsForDocument,
    targetContainerId: pendingIntent.sourceContainerId,
  });
  if (!reverted.linksChanged) {
    return { cancelled: false };
  }
  return {
    cancelled: true,
    linkedContainerIds: reverted.linkedContainerIds,
    mode: "reverted",
    restoredContainerId: pendingIntent.sourceContainerId,
  };
}

async function resolveCopyAttachmentStorageKey(
  client: EngineClient,
  att: { readonly contentSha256: string; readonly storageKey?: string },
): Promise<string | null> {
  if (att.storageKey) {
    const direct = await client
      .dispatch({ method: "readBlob", storageKey: att.storageKey })
      .catch(() => null);
    if (direct?.kind === "blobRead" && direct.bytes !== null) {
      return att.storageKey;
    }
  }
  const probe = await probeEngineAttachmentBlobKey(client, att.contentSha256);
  return probe.status === "found" ? probe.storageKey : null;
}

async function copyEngineDocumentToContainer(
  client: EngineClient,
  input: CopyDocumentToContainerInput,
  scope: {
    readonly organizationId?: string | null | undefined;
    readonly userId?: string | null | undefined;
  },
): Promise<CopyDocumentToContainerResult | null> {
  const readRes = await client.dispatch({
    localId: input.sourceLocalId,
    method: "readDocument",
  });
  if (readRes.kind !== "documentRead") return null;
  const source = readRes.document;
  const newLocalId = crypto.randomUUID();
  const fields = Object.fromEntries(
    Object.entries(source.fields).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const copiedAttachments = [];
  const skippedAttachmentNames: string[] = [];
  for (const att of source.attachments) {
    const storageKey = await resolveCopyAttachmentStorageKey(client, att);
    if (!storageKey) {
      skippedAttachmentNames.push(att.name);
      continue;
    }
    copiedAttachments.push({
      byteLength: att.byteLength,
      contentSha256: att.contentSha256,
      ...(att.mimeType ? { mimeType: att.mimeType } : {}),
      name: att.name,
      slotId: crypto.randomUUID(),
      storageKey,
    });
  }
  const targetOrgId = await client
    .dispatch({ method: "listContainers" })
    .then((res) =>
      res.kind === "containers"
        ? (res.containers.find((c) => c.id === input.targetContainerId)
            ?.organizationId ?? scope.organizationId)
        : scope.organizationId,
    )
    .catch(() => scope.organizationId);
  await client.dispatch({
    method: "saveDocument",
    params: {
      ...(copiedAttachments.length > 0
        ? { attachments: copiedAttachments }
        : {}),
      containerId: input.targetContainerId,
      documentKind: source.documentKind,
      fields,
      localId: newLocalId,
      ...(targetOrgId ? { organizationId: targetOrgId } : {}),
      ...(source.rows.length > 0 ? { rows: source.rows } : {}),
      text: source.text,
      ...(scope.userId ? { userId: scope.userId } : {}),
    },
  });
  const summary = await loadEngineDocumentSummary(client, newLocalId);
  return summary
    ? { localId: newLocalId, skippedAttachmentNames, summary }
    : null;
}

async function deleteEngineLocalDocument(
  client: EngineClient,
  localId: string,
): Promise<boolean> {
  const response = await client.dispatch({
    force: true,
    localId,
    method: "deleteDocument",
    purgeBlobs: true,
  });
  return response.kind === "documentDeleted" && response.result.deleted;
}

function mapRemotePurgeResult(
  data: Readonly<Record<string, unknown>>,
  fallbackDocumentId: string,
): PurgeDocumentResult {
  const { documentId, purgedAt, reclaimedBlobStorageKeys } = data;
  return {
    documentId:
      typeof documentId === "string" ? documentId : fallbackDocumentId,
    purgedAt:
      typeof purgedAt === "string" ? purgedAt : new Date().toISOString(),
    reclaimedBlobStorageKeys: Array.isArray(reclaimedBlobStorageKeys)
      ? reclaimedBlobStorageKeys.filter(
          (key): key is string => typeof key === "string",
        )
      : [],
  };
}

async function purgeEngineDocument(
  client: EngineClient,
  input: Parameters<ContainerDocumentLinks["purgeDocument"]>[0],
): Promise<PurgeDocumentResult | null> {
  if (input.note.documentId === null) {
    const deleted = await deleteEngineLocalDocument(client, input.note.id);
    return deleted
      ? {
          documentId: input.note.id,
          purgedAt: new Date().toISOString(),
          reclaimedBlobStorageKeys: [],
        }
      : null;
  }
  try {
    const outcome = await runEngineContainerDeletePurge(
      client,
      {
        documentId: input.note.documentId,
        localId: input.note.id,
        method: "purgeDocument",
      },
      "purgeDocument",
    );
    if (outcome.mode === "local") {
      return "deleted" in outcome.result &&
        outcome.result.deleted &&
        "purgedAt" in outcome.result
        ? {
            documentId: outcome.result.documentId,
            purgedAt: outcome.result.purgedAt,
            reclaimedBlobStorageKeys: outcome.result.reclaimedBlobStorageKeys,
          }
        : null;
    }
    return mapRemotePurgeResult(outcome.data, input.note.documentId);
  } catch {
    return null;
  }
}

function createEngineDocumentLinkMutations(
  client: EngineClient,
  scope: {
    readonly organizationId?: string | null | undefined;
    readonly userId?: string | null | undefined;
  },
): Pick<
  ContainerDocumentLinks,
  | "cancelDocumentMove"
  | "copyDocumentToContainer"
  | "discardLocalOnlyDocument"
  | "discardOrphanedDocument"
  | "linkDocumentToContainer"
  | "moveDocumentToContainer"
  | "purgeDocument"
  | "setActiveDocumentContainer"
  | "unlinkDocumentFromContainer"
> {
  return {
    cancelDocumentMove: (input) => cancelEngineDocumentMove(client, input),
    copyDocumentToContainer: (input) =>
      copyEngineDocumentToContainer(client, input, scope),
    discardLocalOnlyDocument: (localId) =>
      deleteEngineLocalDocument(client, localId),
    discardOrphanedDocument: (localId) =>
      deleteEngineLocalDocument(client, localId),
    async linkDocumentToContainer(input) {
      const { note } = await applyEngineDocumentRelink(client, {
        addContainerIds: [input.targetContainerId],
        documentId: input.note.documentId,
        localId: input.note.id,
        mergeDocumentSummary: input.mergeDocumentSummary,
        setLinkedContainerIdsForDocument:
          input.setLinkedContainerIdsForDocument,
      });
      return note;
    },
    async moveDocumentToContainer(input) {
      const sourceContainerId =
        input.sourceContainerId ??
        (input.replaceLinkedContainers === undefined
          ? (input.note.containerId ?? undefined)
          : undefined);
      const replaceLinkedContainers =
        input.replaceLinkedContainers ??
        (input.note.documentId === null ? true : undefined);
      const { linksChanged, note } = await applyEngineDocumentRelink(client, {
        documentId: input.note.documentId,
        expandNode: input.expandNode,
        localId: input.note.id,
        mergeDocumentSummary: input.mergeDocumentSummary,
        replaceLinkedContainers,
        setLinkedContainerIdsForDocument:
          input.setLinkedContainerIdsForDocument,
        sourceContainerId,
        targetContainerId: input.targetContainerId,
      });
      return { linksChanged, note };
    },
    purgeDocument: (input) => purgeEngineDocument(client, input),
    async setActiveDocumentContainer(input) {
      const { note } = await applyEngineDocumentRelink(client, {
        documentId: input.note.documentId,
        localId: input.note.id,
        mergeDocumentSummary: input.mergeDocumentSummary,
        targetContainerId: input.targetContainerId,
      });
      return note;
    },
    async unlinkDocumentFromContainer(input) {
      const { note } = await applyEngineDocumentRelink(client, {
        documentId: input.note.documentId,
        localId: input.note.id,
        mergeDocumentSummary: input.mergeDocumentSummary,
        removeContainerIds: [input.removedContainerId],
        setLinkedContainerIdsForDocument:
          input.setLinkedContainerIdsForDocument,
      });
      return note;
    },
  };
}

/**
 * Creates a `ContainerDocumentLinks` facade backed exclusively by the Rust
 * `EngineClient` (`relinkDocument`, `deleteDocument`, `readDocument`,
 * `saveDocument`, `readBlob`, `listLocalIntents`, and `EngineDocumentStore`),
 * without delegating any method to legacy SQLite `execSql`.
 */
export function createEngineDocumentLinks(
  client: EngineClient,
  tearleads: Tearleads,
  infraOverlay?: EngineWorkflowInfraOverlay | undefined,
): ContainerDocumentLinks {
  const rawWorkflowRuntime = tearleads.containerContents.workflowRuntime();
  const effectiveOverlay: EngineWorkflowInfraOverlay = infraOverlay ?? {
    dbStatus: "ready",
    execSql: rawWorkflowRuntime.infra.execSql,
  };
  const workflowRuntime = withEngineWorkflowInfraOverlay(
    rawWorkflowRuntime,
    effectiveOverlay,
  );
  const canMutate = workflowRuntime.infra.dbStatus === "ready";

  const resolveDocumentRuntime = (
    containerId: string | null,
  ): DocumentsRuntime => {
    const raw = tearleads.documents.workflowRuntime(containerId);
    return withEngineWorkflowInfraOverlay(raw, effectiveOverlay);
  };

  return {
    ...createEngineDocumentLinkMutations(client, {
      organizationId: workflowRuntime.auth.organizationId,
      userId: workflowRuntime.auth.userId,
    }),
    apiClient: workflowRuntime.apiClient,
    auth: workflowRuntime.auth,
    canMutateDocumentLinks: canMutate,
    canMutateUnsyncedDocumentLinks: canMutate,
    crypto: workflowRuntime.crypto,
    documentRuntime: resolveDocumentRuntime,
    infra: workflowRuntime.infra,
    openDocument(input) {
      const docRuntime = resolveDocumentRuntime(input.containerId);
      const openOptions = {
        containerId: input.containerId,
        createIfMissing: input.createIfMissing,
        deferInitialUpdate: input.deferInitialUpdate,
        documentId: input.documentId,
        initialDocumentKind: input.initialDocumentKind,
        initialRows: input.initialRows,
        initialStructuredFields: input.initialStructuredFields,
        initialText: input.initialText,
      };
      const store = getOrCreateEngineDocumentStore(
        client,
        input.localId,
        docRuntime,
        openOptions,
      );
      store.joinOpen(openOptions);
      store.updateRuntime(docRuntime);
      return store;
    },
    state: workflowRuntime.state,
    util: workflowRuntime.util,
  };
}
