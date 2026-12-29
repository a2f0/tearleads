import type {
  DocumentInfo,
  EngineClient,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import {
  buildVerifiedDocumentInfoRemoteDetails,
  EngineRemoteWorkflowError,
  runEngineReadDocumentAccess,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import type { RuntimeSnapshot } from "../../providers/sdk/TearleadsProvider";
import {
  emptyDocumentInfo,
  type LocalEngineDocumentInfo,
  loadEngineLocalDocumentInfo,
  localOnlyDocumentInfo,
} from "./documentInfoLocal";
import { useExplorerDocumentLinks } from "./documentRuntime";

export function documentInfoRefreshKey(
  events: readonly unknown[],
  documentId: string | null | undefined,
  documentUpdatedAt: string | null | undefined = null,
  syncCompletionRevision = 0,
): string {
  if (!documentId) {
    return "";
  }

  const eventKey = latestDocumentEventKey(events, documentId);
  let baseKey = documentUpdatedAt ?? "";
  if (eventKey !== null) {
    baseKey = documentUpdatedAt
      ? `${documentUpdatedAt}\u0000${eventKey}`
      : eventKey;
  }
  return syncCompletionRevision > 0
    ? `${baseKey}\u0000sync:${syncCompletionRevision}`
    : baseKey;
}

/** Key of the newest update or mutation event for the document, if any. */
function latestDocumentEventKey(
  events: readonly unknown[],
  documentId: string,
): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || typeof event !== "object") {
      continue;
    }
    const eventType = Reflect.get(event, "type");
    if (
      Reflect.get(event, "documentId") === documentId &&
      (eventType === "document_update_created" ||
        eventType === "document_mutation_created")
    ) {
      const eventId = Reflect.get(event, "id");
      return typeof eventId === "string" ? eventId : String(index);
    }
  }
  return null;
}

interface SyncCompletionStore {
  getSnapshot: () => { readonly syncing: boolean };
  subscribe: (listener: () => void) => () => void;
}

export function subscribeDocumentSyncCompletions(
  store: SyncCompletionStore,
  onComplete: () => void,
): () => void {
  let wasSyncing = store.getSnapshot().syncing;
  return store.subscribe(() => {
    const syncing = store.getSnapshot().syncing;
    if (wasSyncing && !syncing) {
      onComplete();
    }
    wasSyncing = syncing;
  });
}

function useDocumentSyncCompletionRevision(input: {
  documentContainerId: string | null | undefined;
  documentId: string | null | undefined;
  documentKind: StoredDocumentKind | undefined;
  documentLocalId: string | null | undefined;
}): number {
  const [revision, setRevision] = useState(0);
  const documentLinks = useExplorerDocumentLinks();
  const store = useMemo(() => {
    if (!input.documentContainerId || !input.documentLocalId) {
      return null;
    }
    return documentLinks.openDocument({
      containerId: input.documentContainerId,
      createIfMissing: false,
      documentId: input.documentId,
      initialDocumentKind: input.documentKind,
      localId: input.documentLocalId,
    });
  }, [
    documentLinks,
    input.documentContainerId,
    input.documentId,
    input.documentKind,
    input.documentLocalId,
  ]);

  useEffect(() => {
    if (!store) {
      return;
    }
    return subscribeDocumentSyncCompletions(store, () => {
      setRevision((current) => current + 1);
    });
  }, [store]);
  return revision;
}

function isOrgSyncPausedError(error: unknown): boolean {
  if (error instanceof EngineRemoteWorkflowError) {
    return error.errorCode === "org_sync_paused";
  }
  return error instanceof Error && error.message.includes("[org_sync_paused]");
}

async function loadVerifiedRemoteDocumentInfo(input: {
  readonly engineClient: EngineClient;
  readonly localDocumentInfo: LocalEngineDocumentInfo;
  readonly remoteDocumentId: string;
}): Promise<DocumentInfo> {
  const { engineClient, localDocumentInfo, remoteDocumentId } = input;
  let access: Awaited<ReturnType<typeof runEngineReadDocumentAccess>>;
  try {
    access = await runEngineReadDocumentAccess(engineClient, remoteDocumentId);
  } catch (error) {
    if (isOrgSyncPausedError(error)) {
      return localOnlyDocumentInfo(localDocumentInfo);
    }
    throw error;
  }
  if (access.status === "unavailable") {
    throw new Error(
      "This document no longer exists, or you no longer have access to it.",
    );
  }
  return {
    attachments: localDocumentInfo.attachments,
    attribution: localDocumentInfo.attribution,
    local: localDocumentInfo.local,
    remoteInfo: buildVerifiedDocumentInfoRemoteDetails({ access }),
  };
}

export function useExplorerDocumentInfoLoader(input: {
  readonly appData: Pick<RuntimeSnapshot, "auth" | "state">;
  readonly documentContainerId?: string | null | undefined;
  readonly documentId?: string | null | undefined;
  readonly documentKind?: StoredDocumentKind | undefined;
  readonly documentLocalId?: string | null | undefined;
  readonly documentUpdatedAt?: string | null | undefined;
}): (localId: string) => Promise<DocumentInfo> {
  const {
    appData,
    documentContainerId,
    documentId,
    documentKind,
    documentLocalId,
    documentUpdatedAt,
  } = input;
  const engineClient = useIdentityEngineClient();
  const isAuthenticated = appData.auth.isAuthenticated;
  const online = appData.state.online;
  const syncCompletionRevision = useDocumentSyncCompletionRevision({
    documentContainerId,
    documentId,
    documentKind,
    documentLocalId,
  });
  const refreshKey = documentInfoRefreshKey(
    appData.state.events,
    documentId,
    documentUpdatedAt,
    syncCompletionRevision,
  );

  return useCallback(
    async (localId: string) => {
      // The key deliberately participates in callback identity so the mounted
      // Info panel refreshes for this document's events, not every runtime event.
      void refreshKey;
      if (!engineClient) return emptyDocumentInfo(localId);
      const localDocumentInfo = await loadEngineLocalDocumentInfo(
        engineClient,
        localId,
      );
      const remoteDocumentId = localDocumentInfo.local.documentId;
      if (!isAuthenticated || !online || !remoteDocumentId) {
        return localOnlyDocumentInfo(localDocumentInfo);
      }
      return loadVerifiedRemoteDocumentInfo({
        engineClient,
        localDocumentInfo,
        remoteDocumentId,
      });
    },
    [engineClient, isAuthenticated, online, refreshKey],
  );
}
