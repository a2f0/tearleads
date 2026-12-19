import type {
  DocumentSummary,
  LocalProjectionSnapshot,
} from "@tearleads/client-sdk";
import {
  DIRECTORY_IDLE,
  type DocumentSummaryDirectoryEvent,
  transitionDocumentSummaryDirectory,
} from "./documentSummaryDirectoryMachine";

interface SummaryDiscoveryView {
  getSnapshot: () => Pick<LocalProjectionSnapshot, "documentFolders">;
  subscribe: (listener: () => void) => () => void;
}

/**
 * Discovery, and changes that arrive from other devices, reach SQLite without
 * a document-store persistence notification. After `forget`, the next
 * notification counts as a change whatever it carries.
 */
function subscribeToDocumentSummaryChanges(input: {
  isCurrent: () => boolean;
  onChange: () => void;
  view: SummaryDiscoveryView;
}): { readonly forget: () => void; readonly stop: () => void } {
  const readFolders = () => {
    const folders = input.view.getSnapshot().documentFolders ?? [];
    return new Set(
      Array.from(folders, ([containerId, { content }]) =>
        JSON.stringify([containerId, content]),
      ),
    );
  };
  let observed: ReadonlySet<string> | null = readFolders();
  const stop = input.view.subscribe(() => {
    if (!input.isCurrent()) return;
    const held = observed;
    const current = readFolders();
    if (
      held?.size === current.size &&
      [...current].every((folder) => held.has(folder))
    )
      return;
    observed = current;
    input.onChange();
  });
  return {
    forget: () => {
      observed = null;
    },
    stop,
  };
}

/** Coalesce local reloads and keep an in-flight query behind live writes. */
export function subscribeToDocumentSummaryDirectory(input: {
  isCurrent: () => boolean;
  load: () => Promise<ReadonlyArray<DocumentSummary>>;
  onError: (error: unknown) => void;
  onLoaded: (summaries: ReadonlyArray<DocumentSummary>) => void;
  onPersisted: (summary: DocumentSummary) => void;
  subscribePersisted: (
    listener: (summary: DocumentSummary) => void,
  ) => () => void;
  view: SummaryDiscoveryView;
}): () => void {
  let state = DIRECTORY_IDLE;
  // Bumped by every live write; a query answers only if none landed since it
  // started, because its rows could be older than the write. Other changes only
  // ask for another query: under a steady stream of them, as in a first sync,
  // the list still shows what each query found.
  let revision = 0;
  const send = (event: DocumentSummaryDirectoryEvent) => {
    state = transitionDocumentSummaryDirectory(state, event);
  };
  const isCurrent = () => state.status !== "disposed" && input.isCurrent();
  const answersRevision = (requestedRevision: number) =>
    isCurrent() && revision === requestedRevision;
  const deliverRows = (
    requestedRevision: number,
    rows: ReadonlyArray<DocumentSummary>,
  ) => {
    if (answersRevision(requestedRevision)) input.onLoaded(rows);
  };
  const deliverError = (requestedRevision: number, error: unknown) => {
    if (!answersRevision(requestedRevision)) return;
    // The list shows none of what it was about to read.
    discovery.forget();
    input.onError(error);
  };
  // Keep the loop inline: an awaited helper would add microtask hops.
  const load = async () => {
    if (!isCurrent()) return;
    const startsLoop = state.status === "idle";
    send({ type: "load-requested" });
    if (!startsLoop) return;
    try {
      do {
        send({ type: "pass-started" });
        const requestedRevision = revision;
        try {
          deliverRows(requestedRevision, await input.load());
        } catch (error) {
          deliverError(requestedRevision, error);
        }
      } while (isCurrent() && state.status === "loading-with-reload");
    } finally {
      send({ type: "loop-finished" });
    }
  };
  const unsubscribePersisted = input.subscribePersisted((summary) => {
    if (!isCurrent()) return;
    revision += 1;
    send({ type: "persisted" });
    input.onPersisted(summary);
  });
  const discovery = subscribeToDocumentSummaryChanges({
    isCurrent,
    onChange: () => void load(),
    view: input.view,
  });
  void load();
  return () => {
    send({ type: "disposed" });
    discovery.stop();
    unsubscribePersisted();
  };
}
