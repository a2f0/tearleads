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

type DocumentRows = LocalProjectionSnapshot["documentSummariesByContainerId"];

/**
 * The rows of the opened containers, read again where `folders` has another
 * fingerprint than `heldFolders`. A container whose read fails keeps its old
 * fingerprint with its old rows, so that the next pass finds the same change.
 */
async function readOpenedRows(
  opened: ReadonlyMap<string, EngineDocumentList>,
  heldFolders: DocumentFolders,
  heldRows: DocumentRows,
  folders: Map<string | null, DocumentFolderFingerprints>,
): Promise<DocumentRows> {
  const changed = new Map<string, ReadonlyArray<DocumentSummary>>();
  for (const [containerId, list] of Array.from(opened)) {
    const heldFolder = heldFolders.get(containerId);
    const hasRows = heldRows.has(containerId);
    if (hasRows && heldFolder?.content === folders.get(containerId)?.content) {
      continue;
    }
    const documents = await list.read().catch(() => null);
    if (documents) {
      if (documents !== heldRows.get(containerId))
        changed.set(containerId, documents);
    } else if (hasRows && heldFolder) folders.set(containerId, heldFolder);
    else if (hasRows) folders.delete(containerId);
  }
  return changed.size === 0 ? heldRows : new Map([...heldRows, ...changed]);
}

/**
 * What changed since `held`, or null. Fingerprints and rows go together, so the
 * fingerprints never run ahead of the rows.
 */
async function readChanges(
  client: EngineClient,
  opened: ReadonlyMap<string, EngineDocumentList>,
  held: LocalProjectionSnapshot,
): Promise<Partial<LocalProjectionSnapshot> | null> {
  const heldFolders = held.documentFolders ?? NO_FOLDERS;
  const heldRows = held.documentSummariesByContainerId;
  const read = await digestEngineDocumentFolders(client);
  const folders = new Map(read.folders);
  const rows = await readOpenedRows(opened, heldFolders, heldRows, folders);
  const sameFolders = areFoldersEqual(heldFolders, folders);
  if (
    sameFolders &&
    rows === heldRows &&
    read.containerDigest === held.containerDigest
  ) {
    return null;
  }
  return {
    containerDigest: read.containerDigest,
    documentFolders: sameFolders ? heldFolders : folders,
    documentSummariesByContainerId: rows,
  };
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
        // A reader whose own read failed takes this as a reason to try again.
        else notify();
      } while (loading.status === "loading-with-reload");
    } finally {
      send({ type: "loop-finished" });
    }
  };

  const follow = () => {
    // The store can have loaded while nobody followed this view.
    const { nodes, ready } = containerStore.getSnapshot();
    snapshot = { ...snapshot, containers: nodes, ready };
    const stopStore = containerStore.subscribe(() => {
      const current = containerStore.getSnapshot();
      publish({ containers: current.nodes, ready: current.ready });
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
