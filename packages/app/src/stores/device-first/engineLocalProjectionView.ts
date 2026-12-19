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
  for (const [containerId, { identities }] of left) {
    if (right.get(containerId)?.identities !== identities) return false;
  }
  return true;
}

type DocumentRows = LocalProjectionSnapshot["documentSummariesByContainerId"];

/** The rows of the opened containers, of which each list reads what changed. */
async function readOpenedRows(
  opened: ReadonlyMap<string, EngineDocumentList>,
  heldRows: DocumentRows,
): Promise<DocumentRows> {
  const changed = new Map<string, ReadonlyArray<DocumentSummary>>();
  for (const [containerId, list] of Array.from(opened)) {
    // A container whose read fails keeps its rows until the next pass.
    const documents = await list.read().catch(() => null);
    if (documents && documents !== heldRows.get(containerId)) {
      changed.set(containerId, documents);
    }
  }
  return changed.size === 0 ? heldRows : new Map([...heldRows, ...changed]);
}

/** What changed since `held`, or null. */
async function readChanges(
  client: EngineClient,
  opened: ReadonlyMap<string, EngineDocumentList>,
  held: LocalProjectionSnapshot,
): Promise<Partial<LocalProjectionSnapshot> | null> {
  const heldFolders = held.documentFolders ?? NO_FOLDERS;
  const heldRows = held.documentSummariesByContainerId;
  const folders = await digestEngineDocumentFolders(client);
  const rows = await readOpenedRows(opened, heldRows);
  const sameFolders = areFoldersEqual(heldFolders, folders);
  if (sameFolders && rows === heldRows) return null;
  return {
    documentFolders: sameFolders ? heldFolders : folders,
    documentSummariesByContainerId: rows,
  };
}

/**
 * The device-first view over the engine. It knows which documents every
 * container holds, and has the documents themselves only of containers that
 * were active. A change costs one pass over the IDs, one over the documents of
 * those containers, and a read of the few rows that changed.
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

  const notify = () => {
    for (const listener of Array.from(listeners)) listener();
  };
  const publish = (change: Partial<LocalProjectionSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    notify();
  };

  const send = (event: DocumentSummaryDirectoryEvent) => {
    loading = transitionDocumentSummaryDirectory(loading, event);
  };
  /** One pass at a time; a change during a pass asks for one more. */
  const refreshDocuments = async () => {
    const startsLoop = loading.status === "idle";
    send({ type: "load-requested" });
    if (!startsLoop) return;
    try {
      do {
        send({ type: "pass-started" });
        // A closed engine answers nothing more; the next change tries again.
        const change = await readChanges(client, opened, snapshot).catch(
          () => null,
        );
        if (change) publish(change);
        // Subscribers also show what this view does not hold, and a reader
        // whose own read failed takes this as a reason to try again.
        else notify();
      } while (loading.status === "loading-with-reload");
    } finally {
      send({ type: "loop-finished" });
    }
  };

  const follow = () => {
    const refresh = () => {
      const { nodes, ready } = containerStore.getSnapshot();
      if (nodes !== snapshot.containers || ready !== snapshot.ready) {
        publish({ containers: nodes, ready });
      }
      void refreshDocuments();
    };
    const stopStore = containerStore.subscribe(refresh);
    const stopExplorer = client.subscribe("explorer", refresh);
    // The store can have loaded while nobody followed this view.
    refresh();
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
