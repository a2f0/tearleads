import type { DocumentAttachmentStatus } from "../../client";
import { DEFAULT_DOCUMENT_KIND } from "../../data/documents/documentConstants";
import type { StoredDocumentKind } from "../../data/documents/documentKindTypes";
import type {
  DocumentSnapshot,
  DocumentStoreOpenOptions,
} from "../../stores/documents/types";
import type { DocumentsRuntime } from "../../workflows/shared/shellRuntimeTypes";
import {
  type EngineDocumentSessionState,
  INITIAL_ENGINE_DOCUMENT_SESSION_STATE,
} from "./engineDocumentSessionMachine";
import { createInitialEngineDocumentSnapshot } from "./engineDocumentStoreHelpers";
import type { EngineDocumentSessionConfig } from "./engineDocumentStoreMutations";

export interface EngineDocumentStoreOptions extends DocumentStoreOpenOptions {
  readonly containerId?: string | null | undefined;
  readonly documentId?: string | null | undefined;
  readonly initialDocumentKind?: StoredDocumentKind | undefined;
  readonly initialText?: string | undefined;
}

export interface EngineDocumentStoreState {
  readonly closeWaiters: Array<() => void>;
  readonly config: EngineDocumentSessionConfig;
  readonly listeners: Set<() => void>;
  nextRequestId: number;
  readonly openWaiters: Array<(ok: boolean) => void>;
  optimisticStructuredFields: Record<string, string> | null;
  optimisticText: string | null;
  fieldWriteSeq: number;
  queuedWriteCount: number;
  retainCount: number;
  runtime: DocumentsRuntime;
  sessionState: EngineDocumentSessionState;
  sliceRefreshSeq: number;
  snapshot: DocumentSnapshot;
  statusBySlot: Readonly<Record<string, DocumentAttachmentStatus>>;
  storageKeysBySlot: Readonly<Record<string, string>>;
  syncing: boolean;
  textWriteSeq: number;
  unsavedLocalEdits: boolean;
  unsubscribeSlice: (() => void) | null;
  unsubscribeSyncStatus: (() => void) | null;
  writeChain: Promise<void>;
}

export function createInitialStoreState(
  initialRuntime: DocumentsRuntime,
  options: EngineDocumentStoreOptions,
): EngineDocumentStoreState {
  const initialDocumentKind =
    options.initialDocumentKind ?? DEFAULT_DOCUMENT_KIND;
  const documentId = options.documentId ?? null;
  return {
    closeWaiters: [],
    config: {
      containerId:
        options.containerId ?? initialRuntime.state.documentContainerId ?? null,
      createIfMissing: options.createIfMissing !== false,
      deferInitialUpdate: options.deferInitialUpdate === true,
      documentId,
      initialDocumentKind,
      initialRows: options.initialRows,
      initialStructuredFields: options.initialStructuredFields,
      initialText: options.initialText ?? "",
    },
    listeners: new Set(),
    nextRequestId: 0,
    openWaiters: [],
    optimisticStructuredFields: null,
    optimisticText: null,
    fieldWriteSeq: 0,
    queuedWriteCount: 0,
    retainCount: 0,
    runtime: initialRuntime,
    sessionState: INITIAL_ENGINE_DOCUMENT_SESSION_STATE,
    sliceRefreshSeq: 0,
    snapshot: createInitialEngineDocumentSnapshot({
      documentId,
      documentKind: initialDocumentKind,
      userId: initialRuntime.auth.userId,
    }),
    statusBySlot: {},
    storageKeysBySlot: {},
    syncing: false,
    textWriteSeq: 0,
    unsavedLocalEdits: false,
    unsubscribeSlice: null,
    unsubscribeSyncStatus: null,
    writeChain: Promise.resolve(),
  };
}
