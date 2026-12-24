import type { EngineDocumentSessionSnapshot } from "@tearleads/core/engine-wasm";
import type { DocumentAttachmentStatus } from "../../client";
import { DEFAULT_DOCUMENT_KIND } from "../../data/documents/documentConstants";
import type { StoredDocumentKind } from "../../data/documents/documentKindTypes";
import type {
  DocumentSnapshot,
  DocumentStoreOpenOptions,
  DocumentStructuredFieldPatch,
} from "../../stores/documents/types";
import type { DocumentsRuntime } from "../../workflows/shared/shellRuntimeTypes";
import {
  type EngineDocumentSessionState,
  INITIAL_ENGINE_DOCUMENT_SESSION_STATE,
} from "./engineDocumentSessionMachine";
import { createInitialEngineDocumentSnapshot } from "./engineDocumentStoreHelpers";
import {
  type EngineDocumentTypedFields,
  NO_TYPED_FIELDS,
  unsavedFieldPatch,
  unsavedFieldsReason,
} from "./engineDocumentTypedFields";
import {
  type EngineDocumentTypedText,
  NO_TYPED_TEXT,
  type UnsavedReason,
} from "./engineDocumentTypedText";

export interface EngineDocumentStoreOptions extends DocumentStoreOpenOptions {
  readonly containerId?: string | null | undefined;
  /**
   * A document that does not exist opens empty and writable, and is stored with
   * the first thing written into it. Has no effect with `createIfMissing: false`,
   * or with initial text, rows or fields: those are written on opening.
   */
  readonly createOnFirstWrite?: boolean | undefined;
  readonly documentId?: string | null | undefined;
  readonly initialDocumentKind?: StoredDocumentKind | undefined;
  readonly initialText?: string | undefined;
}

export interface EngineDocumentSessionConfig {
  containerId: string | null;
  /** When a document that does not exist is created. */
  creation: "never" | "on-first-write" | "on-opening";
  deferInitialUpdate: boolean;
  documentId: string | null;
  initialDocumentKind: StoredDocumentKind;
  initialRows: ReadonlyArray<Readonly<Record<string, string>>> | undefined;
  initialStructuredFields: DocumentStructuredFieldPatch | undefined;
  initialText: string;
}

/**
 * How an attempt to open the document ended. Only a lost engine is waited for.
 * An unstored document is shown, and a write has to create it.
 */
export type EngineDocumentOpenOutcome =
  | "engine-lost"
  | "failed"
  | "open"
  | "unstored";

export interface EngineDocumentStoreState {
  readonly closeWaiters: Array<() => void>;
  readonly config: EngineDocumentSessionConfig;
  /** What the engine holds, as of its last answer. */
  engineSession: EngineDocumentSessionSnapshot | null;
  readonly listeners: Set<() => void>;
  nextRequestId: number;
  readonly openWaiters: Array<(outcome: EngineDocumentOpenOutcome) => void>;
  fieldWriteSeq: number;
  queuedWriteCount: number;
  retainCount: number;
  runtime: DocumentsRuntime;
  sessionState: EngineDocumentSessionState;
  /** Number of the newest repeated read of the open note. */
  refreshSeq: number;
  /** Number of the newest such read whose result was shown. */
  shownRefreshSeq: number;
  /** Writes that have been under way for a while (see `SLOW_WRITE_MS`). */
  slowWriteCount: number;
  snapshot: DocumentSnapshot;
  statusBySlot: Readonly<Record<string, DocumentAttachmentStatus>>;
  storageKeysBySlot: Readonly<Record<string, string>>;
  syncing: boolean;
  textWriteSeq: number;
  typedFields: EngineDocumentTypedFields;
  typedText: EngineDocumentTypedText;
  unsavedLocalEdits: boolean;
  unsubscribeEngineRestart: (() => void) | null;
  unsubscribeSlice: (() => void) | null;
  unsubscribeSyncStatus: (() => void) | null;
  writeChain: Promise<void>;
}

/** The file that the engine recorded for a slot in its last answer. */
export function recordedStorageKey(
  state: Pick<EngineDocumentStoreState, "engineSession">,
  slotId: string,
): string | undefined {
  const key = state.engineSession?.attachments.find(
    (attachment) => attachment.slotId === slotId,
  )?.storageKey;
  return key || undefined;
}

/** Why something typed here could not be stored, if so. */
export function unsavedReasonOf(
  state: EngineDocumentStoreState,
): UnsavedReason | null {
  return state.typedText.status === "unsaved"
    ? state.typedText.reason
    : unsavedFieldsReason(state.typedFields);
}

/** What was typed here and could not be stored. */
export function unsavedInputOf(
  state: EngineDocumentStoreState,
): DocumentSnapshot["unsavedInput"] {
  if (unsavedReasonOf(state) === null) return undefined;
  return {
    structuredFields: unsavedFieldPatch(state.typedFields),
    text: state.typedText.status === "unsaved" ? state.typedText.text : null,
  };
}

type InitialContent = Pick<
  EngineDocumentStoreOptions,
  "initialRows" | "initialStructuredFields" | "initialText"
>;

/** What an opener brings along for a new document. Empty parts are left out. */
export function initialContentOf(options: InitialContent): InitialContent {
  const { initialRows, initialStructuredFields, initialText } = options;
  return {
    ...(initialRows?.length ? { initialRows } : {}),
    ...(Object.keys(initialStructuredFields ?? {}).length > 0
      ? { initialStructuredFields }
      : {}),
    ...(initialText ? { initialText } : {}),
  };
}

/**
 * Drops what earlier openers brought along. That is done once the document was
 * open, and must not bring back one that was deleted since.
 */
export function dropInitialContent(config: EngineDocumentSessionConfig): void {
  config.creation = "on-first-write";
  config.initialRows = undefined;
  config.initialStructuredFields = undefined;
  config.initialText = "";
}

export function creationOf(
  options: InitialContent &
    Pick<EngineDocumentStoreOptions, "createIfMissing" | "createOnFirstWrite">,
): EngineDocumentSessionConfig["creation"] {
  if (options.createIfMissing === false) return "never";
  const isBlank = Object.keys(initialContentOf(options)).length === 0;
  return options.createOnFirstWrite && isBlank
    ? "on-first-write"
    : "on-opening";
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
      creation: creationOf(options),
      deferInitialUpdate: options.deferInitialUpdate === true,
      documentId,
      initialDocumentKind,
      initialRows: options.initialRows,
      initialStructuredFields: options.initialStructuredFields,
      initialText: options.initialText ?? "",
    },
    engineSession: null,
    listeners: new Set(),
    nextRequestId: 0,
    openWaiters: [],
    fieldWriteSeq: 0,
    queuedWriteCount: 0,
    retainCount: 0,
    runtime: initialRuntime,
    sessionState: INITIAL_ENGINE_DOCUMENT_SESSION_STATE,
    refreshSeq: 0,
    shownRefreshSeq: 0,
    slowWriteCount: 0,
    snapshot: createInitialEngineDocumentSnapshot({
      documentId,
      documentKind: initialDocumentKind,
      userId: initialRuntime.auth.userId,
    }),
    statusBySlot: {},
    storageKeysBySlot: {},
    syncing: false,
    textWriteSeq: 0,
    typedFields: NO_TYPED_FIELDS,
    typedText: NO_TYPED_TEXT,
    unsavedLocalEdits: false,
    unsubscribeEngineRestart: null,
    unsubscribeSlice: null,
    unsubscribeSyncStatus: null,
    writeChain: Promise.resolve(),
  };
}
