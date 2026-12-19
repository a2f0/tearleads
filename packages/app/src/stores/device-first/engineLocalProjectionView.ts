import type {
  ContainerContentsStore,
  DocumentFolderFingerprints,
  DocumentSummary,
  EngineClient,
  LocalProjectionSnapshot,
  LocalProjectionView,
} from "@tearleads/client-sdk";
import {
  createEngineDocumentList,
  digestEngineDocumentFolders,
  type EngineDocumentList,
} from "@tearleads/client-sdk/engine-workflows";
import {
  DIRECTORY_IDLE,
  type DocumentSummaryDirectoryEvent,
  transitionDocumentSummaryDirectory,
} from "../documents/documentSummaryDirectoryMachine";

type DocumentFolders = ReadonlyMap<string | null, DocumentFolderFingerprints>;

const NO_FOLDERS: DocumentFolders = new Map();

function areFoldersEqual(
  left: DocumentFolders,
  right: DocumentFolders,
): boolean {
  if (left.size !== right.size) return false;
  for (const [containerId, { content, sync }] of left) {
    const other = right.get(containerId);
    if (other?.content !== content || other.sync !== sync) return false;
  }
  return true;
}

/**
 * The device-first view over the engine. It holds fingerprints of every
 * container's documents, and the documents themselves only of containers that
 * were active, so a change costs one pass over the documents and a read of the
 * few rows that changed, however many documents the device holds.
 */
export function createEngineLocalProjectionView(
  client: EngineClient,
  containerStore: ContainerContentsStore,
): LocalProjectionView {
  let snapshot: LocalProjectionSnapshot = {
    containers: containerStore.getSnapshot().nodes,
    documentFolders: NO_FOLDERS,
    documentSummariesByContainerId: new Map(),
    ready: containerStore.getSnapshot().ready,
  };
  const listeners = new Set<() => void>();
  // Two Explorer windows can show two containers, so one that stops being
  // active keeps following its documents.
  const opened = new Map<string, EngineDocumentList>();
  let stopFollowing: (() => void) | null = null;
  let loading = DIRECTORY_IDLE;

  const publish = (change: Partial<LocalProjectionSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of Array.from(listeners)) listener();
  };

  // Publishes once for both, so the fingerprints never run ahead of the rows. A
  // pass that fails publishes nothing, and the next one finds the same changes.
  const readDocuments = async () => {
    const heldFolders = snapshot.documentFolders ?? NO_FOLDERS;
    const read = await digestEngineDocumentFolders(client);
    const folders = areFoldersEqual(heldFolders, read) ? heldFolders : read;
    const heldRows = snapshot.documentSummariesByContainerId;
    const rows = new Map<string, ReadonlyArray<DocumentSummary>>(heldRows);
    for (const [containerId, list] of Array.from(opened)) {
      const isCurrent =
        heldRows.has(containerId) &&
        heldFolders.get(containerId)?.content ===
          folders.get(containerId)?.content;
      if (!isCurrent) rows.set(containerId, await list.read());
    }
    const changed = Array.from(rows).some(
      ([containerId, documents]) => heldRows.get(containerId) !== documents,
    );
    if (!changed && folders === heldFolders) return;
    publish({
      documentFolders: folders,
      documentSummariesByContainerId: changed ? rows : heldRows,
    });
  };

  const send = (event: DocumentSummaryDirectoryEvent) => {
    loading = transitionDocumentSummaryDirectory(loading, event);
  };
  /** One pass at a time; a change during a pass asks for one more. */
  const refreshDocuments = async () => {
    const startsLoop = loading.status === "idle";
    send({ type: "load-requested" });
    if (!startsLoop) return;
    do {
      send({ type: "pass-started" });
      // A closed engine answers nothing more; the next change tries again.
      await readDocuments().catch(() => undefined);
    } while (loading.status === "loading-with-reload");
    send({ type: "loop-finished" });
  };

  const follow = () => {
    const stopStore = containerStore.subscribe(() => {
      const { nodes, ready } = containerStore.getSnapshot();
      publish({ containers: nodes, ready });
      void refreshDocuments();
    });
    const stopExplorer = client.subscribe("explorer", () => {
      void refreshDocuments();
    });
    void refreshDocuments();
    return () => {
      stopStore();
      stopExplorer();
    };
  };

  return {
    getSnapshot: () => snapshot,
    setActiveContainer(containerId) {
      if (containerId === null || opened.has(containerId)) return;
      opened.set(
        containerId,
        createEngineDocumentList(client, { containerId }),
      );
      if (stopFollowing) void refreshDocuments();
    },
    subscribe(listener) {
      listeners.add(listener);
      stopFollowing ??= follow();
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stopFollowing?.();
        stopFollowing = null;
      };
    },
    updateRuntime(nextRuntime) {
      containerStore.updateRuntime(nextRuntime);
    },
  };
}
