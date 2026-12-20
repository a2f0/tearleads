import type {
  DocumentSummary,
  LocalProjectionView,
} from "@tearleads/client-sdk";
import {
  DIRECTORY_IDLE,
  type DocumentSummaryDirectoryEvent,
  transitionDocumentSummaryDirectory,
} from "./documentSummaryDirectoryMachine";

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
  view: Pick<LocalProjectionView, "subscribe">;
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
    if (answersRevision(requestedRevision)) input.onError(error);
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
  // Discovery, and changes that arrive from other devices, reach SQLite without
  // a persistence notification. The list itself finds out what changed, so every
  // change in the engine asks, which also repeats a read that failed.
  const stopView = input.view.subscribe(() => void load());
  void load();
  return () => {
    send({ type: "disposed" });
    stopView();
    unsubscribePersisted();
  };
}
