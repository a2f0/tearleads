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

/**
 * How many containers keep their rows. Each costs a query after every change,
 * and Explorer windows side by side show about this many.
 */
const MAX_OPENED = 4;

/** `identities` changes with everything else that a folder has here. */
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
  const rows = new Map<string, ReadonlyArray<DocumentSummary>>();
  for (const [containerId, list] of Array.from(opened)) {
    // A container whose read fails keeps its rows until the next pass.
    const documents = await list
      .read()
      .catch(() => heldRows.get(containerId) ?? null);
    if (documents) rows.set(containerId, documents);
  }
  const isSame =
    rows.size === heldRows.size &&
    Array.from(rows).every(([id, documents]) => heldRows.get(id) === documents);
  return isSame ? heldRows : rows;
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
  // active keeps following its documents. The one that was active last is last.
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
        // Whoever follows next starts with a pass of their own.
      } while (stopFollowing && loading.status === "loading-with-reload");
    } finally {
      send({ type: "loop-finished" });
    }
  };

  const takeContainers = () => {
    const { nodes, ready } = containerStore.getSnapshot();
    const isSame = nodes === snapshot.containers && ready === snapshot.ready;
    if (!isSame) snapshot = { ...snapshot, containers: nodes, ready };
    return !isSame;
  };

  const follow = () => {
    const refresh = () => {
      if (takeContainers()) notify();
      void refreshDocuments();
    };
    const stopStore = containerStore.subscribe(refresh);
    const stopExplorer = client.subscribe("explorer", refresh);
    // The store can have loaded while nobody followed this view. The end of the
    // pass tells of it, because a listener is not called while it subscribes.
    takeContainers();
    void refreshDocuments();
    return () => {
      stopStore();
      stopExplorer();
    };
  };

  return {
    getSnapshot: () => snapshot,
    setActiveContainer(containerId) {
      if (containerId === null) return;
      const held = opened.get(containerId);
      opened.delete(containerId);
      opened.set(
        containerId,
        held ?? createEngineDocumentList(client, { containerId }),
      );
      const isShown = snapshot.documentSummariesByContainerId.has(containerId);
      if (held && isShown) return;
      const [oldest] = opened.keys();
      if (opened.size > MAX_OPENED && oldest) opened.delete(oldest);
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
