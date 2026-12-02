import { errorMessage } from "../../data/shared/errorMessage";
import { isDatabaseUnavailableError } from "../../data/sync/syncCoordinator";
import {
  type DocumentIndexEvent,
  type DocumentIndexMachineState,
  type DocumentIndexPass,
  type DocumentIndexSnapshot,
  INITIAL_DOCUMENT_INDEX_MACHINE_STATE,
  transitionDocumentIndex,
} from "./documentIndexMachine";

export type {
  DocumentIndexSnapshot,
  DocumentIndexState,
} from "./documentIndexMachine";

export type DocumentIndexName = "calendar" | "search";

export interface DocumentIndexesSnapshot {
  readonly calendar: DocumentIndexSnapshot;
  readonly search: DocumentIndexSnapshot;
}

/**
 * The scope's local search and calendar indexes, kept current in the
 * background while any host retains them. Each pass rebuilds the documents
 * whose stored version no longer matches their index entry from durable
 * history, so local edits and synced updates reach the index the same way.
 */
export interface DocumentIndexes {
  getSnapshot(): DocumentIndexesSnapshot;
  subscribe(listener: () => void): () => void;
  /**
   * Keeps both indexes current until the returned release runs: one pass when
   * the database is ready, and another after each locally saved document.
   * Retains nest; the last release stops indexing and cancels a running pass.
   */
  retain(): () => void;
  /**
   * Re-runs both passes and advances both revisions, for writes this process
   * does not hear about, such as another tab's.
   */
  requestRefresh(): void;
}

export interface DocumentIndexPassResult {
  readonly aborted: boolean;
  readonly indexedCount: number;
  readonly indexedThisRun: number;
  readonly totalCount: number;
}

/** What the indexes need from their scope; the composition root wires it. */
export interface DocumentIndexesHost {
  /** Whether the scope's database is ready and the runtime still belongs to it. */
  readonly canIndex: () => boolean;
  readonly logError: (message: string, error: unknown) => void;
  /** Runs one incremental pass over the named index. */
  readonly runPass: (
    name: DocumentIndexName,
    options: {
      readonly onProgress?: (progress: {
        readonly indexedCount: number;
        readonly totalCount: number;
      }) => void;
      readonly signal: AbortSignal;
    },
  ) => Promise<DocumentIndexPassResult>;
  /** Notifies after any of the scope's documents is saved or deleted locally. */
  readonly subscribeToDocumentChanges: (listener: () => void) => () => void;
  /** Notifies when the runtime may have changed, such as its database opening. */
  readonly subscribeToRuntime: (listener: () => void) => () => void;
}

interface RetainedSession {
  readonly controller: AbortController;
  count: number;
  /** Whether `canIndex` held at the last runtime notification. */
  databaseReady: boolean;
  stopListening: () => void;
}

type DocumentIndexesLifecycle =
  | { readonly status: "released" }
  | { readonly session: RetainedSession; readonly status: "retained" }
  | { readonly status: "disposed" };

const INDEX_NAMES: ReadonlyArray<DocumentIndexName> = ["search", "calendar"];

const FAILURE_LOG_MESSAGES: Readonly<Record<DocumentIndexName, string>> = {
  calendar: "Calendar: failed to backfill document index.",
  search: "Search: failed to backfill document index.",
};

const INITIAL_PASS = { forceRefresh: false, reportProgress: true } as const;
const REFRESH_PASS = { forceRefresh: true, reportProgress: false } as const;
/**
 * The database became ready during a session. Saves and refresh requests made
 * while it was not were dropped, so the pass advances the revision even if it
 * indexed nothing, and hosts re-run their queries.
 */
const CATCH_UP_PASS = { forceRefresh: true, reportProgress: true } as const;

function settledEvent(
  passId: number,
  result: DocumentIndexPassResult | null,
): DocumentIndexEvent {
  if (!result || result.aborted) {
    return { passId, type: "abandoned" };
  }
  return {
    indexedCount: result.indexedCount,
    indexedThisRun: result.indexedThisRun,
    passId,
    totalCount: result.totalCount,
    type: "completed",
  };
}

class ScopeDocumentIndexes implements DocumentIndexes {
  private readonly listeners = new Set<() => void>();
  private lifecycle: DocumentIndexesLifecycle = { status: "released" };
  private readonly machines: Record<
    DocumentIndexName,
    DocumentIndexMachineState
  > = {
    calendar: INITIAL_DOCUMENT_INDEX_MACHINE_STATE,
    search: INITIAL_DOCUMENT_INDEX_MACHINE_STATE,
  };
  private snapshot: DocumentIndexesSnapshot = {
    calendar: INITIAL_DOCUMENT_INDEX_MACHINE_STATE.snapshot,
    search: INITIAL_DOCUMENT_INDEX_MACHINE_STATE.snapshot,
  };

  constructor(private readonly host: DocumentIndexesHost) {}

  // Arrow fields, so hosts may pass these methods around detached.
  readonly getSnapshot = (): DocumentIndexesSnapshot => this.snapshot;

  readonly requestRefresh = (): void => this.requestAll(REFRESH_PASS);

  readonly retain = (): (() => void) => {
    if (this.lifecycle.status === "disposed") {
      return () => undefined;
    }
    if (this.lifecycle.status === "retained") {
      this.lifecycle.session.count += 1;
    } else {
      this.startSession();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release();
    };
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  dispose(): void {
    const previous = this.lifecycle;
    this.lifecycle = { status: "disposed" };
    if (previous.status === "retained") {
      this.stopSession(previous.session);
    }
  }

  private dispatch(name: DocumentIndexName, event: DocumentIndexEvent): void {
    this.apply([name], event);
  }

  /**
   * Applies `event` to every named index before publishing one snapshot, so a
   * listener never sees one index stopped and the other still running, and
   * anything it does re-entrantly starts from a settled state.
   */
  private apply(
    names: ReadonlyArray<DocumentIndexName>,
    event: DocumentIndexEvent,
  ): void {
    const passes: Array<{ name: DocumentIndexName; pass: DocumentIndexPass }> =
      [];
    let next = this.snapshot;
    for (const name of names) {
      const { effect, state } = transitionDocumentIndex(
        this.machines[name],
        event,
      );
      this.machines[name] = state;
      if (effect.type === "begin") {
        passes.push({ name, pass: effect.pass });
      }
      if (state.snapshot !== next[name]) {
        next = { ...next, [name]: state.snapshot };
      }
    }
    for (const { name, pass } of passes) {
      this.beginPass(name, pass);
    }
    if (next !== this.snapshot) {
      this.snapshot = next;
      this.notify();
    }
  }

  private notify(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        // One failing subscriber must not starve the rest.
      }
    }
  }

  // Runs on entering a pass. The pass starts on a later microtask, so its
  // settlement never dispatches inside the transition that began it.
  private beginPass(name: DocumentIndexName, pass: DocumentIndexPass): void {
    if (this.lifecycle.status !== "retained") {
      return;
    }
    const { signal } = this.lifecycle.session.controller;
    const { passId } = pass;
    const onProgress = (progress: {
      readonly indexedCount: number;
      readonly totalCount: number;
    }) => this.dispatch(name, { ...progress, passId, type: "progress" });
    void Promise.resolve()
      .then(() =>
        !signal.aborted && this.host.canIndex()
          ? this.host.runPass(name, {
              ...(pass.reportProgress ? { onProgress } : {}),
              signal,
            })
          : null,
      )
      .then(
        (result) => this.dispatch(name, settledEvent(passId, result)),
        (error: unknown) => this.failPass(name, passId, signal, error),
      );
  }

  private failPass(
    name: DocumentIndexName,
    passId: number,
    signal: AbortSignal,
    error: unknown,
  ): void {
    // A cancelled pass or a closed database is not an index failure.
    if (signal.aborted || isDatabaseUnavailableError(error)) {
      this.dispatch(name, { passId, type: "abandoned" });
      return;
    }
    // Settle the pass first, so a logger that throws cannot leave it running.
    this.dispatch(name, {
      message: errorMessage(error),
      passId,
      type: "failed",
    });
    // Logging is best-effort, whether the logger throws or rejects; the
    // error state above already reports the failure.
    try {
      void Promise.resolve(
        this.host.logError(FAILURE_LOG_MESSAGES[name], error),
      ).catch(() => undefined);
    } catch {
      // A synchronous throw is ignored the same way.
    }
  }

  private requestAll(request: {
    readonly forceRefresh: boolean;
    readonly reportProgress: boolean;
  }): void {
    if (this.lifecycle.status !== "retained" || !this.host.canIndex()) {
      return;
    }
    this.apply(INDEX_NAMES, { ...request, type: "request" });
  }

  private startSession(): void {
    const session: RetainedSession = {
      controller: new AbortController(),
      count: 1,
      databaseReady: this.host.canIndex(),
      stopListening: () => undefined,
    };
    this.lifecycle = { session, status: "retained" };
    this.apply(INDEX_NAMES, { type: "start" });
    const stopDocuments = this.host.subscribeToDocumentChanges(() =>
      this.requestAll(REFRESH_PASS),
    );
    const stopRuntime = this.host.subscribeToRuntime(() => {
      const ready = this.host.canIndex();
      const opened = ready && !session.databaseReady;
      session.databaseReady = ready;
      if (opened) {
        this.requestAll(CATCH_UP_PASS);
      }
    });
    session.stopListening = () => {
      stopDocuments();
      stopRuntime();
    };
    if (session.databaseReady) {
      this.requestAll(INITIAL_PASS);
    }
  }

  private stopSession(session: RetainedSession): void {
    session.stopListening();
    session.controller.abort();
    this.apply(INDEX_NAMES, { type: "stop" });
  }

  private release(): void {
    if (this.lifecycle.status !== "retained") {
      return;
    }
    const { session } = this.lifecycle;
    session.count -= 1;
    if (session.count > 0) {
      return;
    }
    this.lifecycle = { status: "released" };
    this.stopSession(session);
  }
}

/**
 * Builds a scope's document indexes over `host`. The scope calls `dispose`
 * when it retires; retains after that do nothing.
 */
export function createDocumentIndexes(host: DocumentIndexesHost): {
  readonly dispose: () => void;
  readonly indexes: DocumentIndexes;
} {
  const indexes = new ScopeDocumentIndexes(host);
  return { dispose: () => indexes.dispose(), indexes };
}
