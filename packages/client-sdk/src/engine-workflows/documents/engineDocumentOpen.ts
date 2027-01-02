import type {
  EngineDocumentSessionEdit,
  EngineDocumentSessionSnapshot,
  EngineOpenDocumentSessionInput,
} from "@tearleads/core/engine-wasm";
import { type EngineClient, isEngineClosedError } from "../../engine";
import { isEngineLostError } from "../../sqlite/engine-worker/engineLostError";
import { isDocumentGoneError } from "./engineDocumentEditRecovery";
import type {
  EngineDocumentOpenFailure,
  EngineDocumentSessionEvent,
} from "./engineDocumentSessionMachine";
import { normalizeInitialFields } from "./engineDocumentStoreHelpers";
import {
  type EngineDocumentStoreState,
  hasInitialContent,
  hasInputToStore,
} from "./engineDocumentStoreState";
import { fileDocumentWhenFolderIsKnown } from "./engineUnfiledDocuments";
import { takeTypedTextAlong } from "./engineUnstoredDocument";

export function buildOpenSessionParams(
  localId: string,
  state: EngineDocumentStoreState,
  createIfMissing: boolean,
): EngineOpenDocumentSessionInput {
  const { config, runtime } = state;
  const fields = normalizeInitialFields(config.initialStructuredFields);
  return {
    ...(config.containerId ? { containerId: config.containerId } : {}),
    createIfMissing,
    ...(config.deferInitialUpdate ? { deferInitialUpdate: true } : {}),
    ...(config.documentId ? { documentId: config.documentId } : {}),
    documentKind: config.initialDocumentKind,
    ...(fields ? { initialFields: fields } : {}),
    ...(config.initialText.length > 0
      ? { initialText: config.initialText }
      : {}),
    localId,
    ...(runtime.auth.organizationId
      ? { organizationId: runtime.auth.organizationId }
      : {}),
    ...(runtime.auth.userId ? { userId: runtime.auth.userId } : {}),
  };
}

async function applyInitialRowsToCreatedSession(input: {
  readonly applySessionSnapshot: (snap: EngineDocumentSessionSnapshot) => void;
  readonly client: EngineClient;
  readonly initialRows:
    | ReadonlyArray<Readonly<Record<string, string>>>
    | undefined;
  readonly localId: string;
  readonly userId: string | null;
}): Promise<void> {
  const { applySessionSnapshot, client, initialRows, localId, userId } = input;
  if (!initialRows || initialRows.length === 0) return;
  const rowEdits: EngineDocumentSessionEdit[] = initialRows.map((fields) => ({
    fields,
    kind: "upsertRow",
    replaceAllFields: true,
    rowId: crypto.randomUUID(),
    ...(userId ? { userId } : {}),
  }));
  const batchRes = await client.dispatch({
    method: "applyDocumentSessionEdit",
    params: {
      edit: { edits: rowEdits, kind: "batch" },
      localId,
      ...(userId ? { userId } : {}),
    },
  });
  if (batchRes.kind === "documentSessionSnapshot") {
    applySessionSnapshot(batchRes.snapshot);
  }
}

function openFailureOf(
  error: unknown,
  createsLater: boolean,
): EngineDocumentOpenFailure {
  if (isEngineLostError(error)) return "engine-lost";
  if (!isDocumentGoneError(error)) return "refused";
  return createsLater ? "unstored" : "missing";
}

type Creation = "later" | "never" | "now";

/** The engine was closed on purpose, and nothing written here is lost by it. */
function isHarmlessClose(
  error: unknown,
  state: EngineDocumentStoreState,
  creation: Creation,
): boolean {
  return (
    isEngineClosedError(error) &&
    !hasInputToStore(state) &&
    !(creation === "now" && hasInitialContent(state.config))
  );
}

/** Whether this opening creates a missing document, or a first write is to. */
function creationNow({
  config,
  engineSession,
  sessionState,
}: EngineDocumentStoreState): Creation {
  const { creating, reopening } =
    sessionState.status === "opening" ? sessionState : {};
  if (reopening || config.creation === "never") return "never";
  if (config.creation === "on-opening") return "now";
  // It was stored when it was open here, so it has been deleted if it is missing.
  if (engineSession) return "never";
  return creating ? "now" : "later";
}

export async function runEngineOpenSessionEffect(input: {
  readonly applySessionSnapshot: (
    session: EngineDocumentSessionSnapshot,
  ) => void;
  readonly client: EngineClient;
  readonly dispatchEvent: (event: EngineDocumentSessionEvent) => void;
  readonly localId: string;
  readonly requestId: number;
  readonly state: EngineDocumentStoreState;
}): Promise<void> {
  const { applySessionSnapshot, client, dispatchEvent, localId, requestId } =
    input;
  const { state } = input;
  const { organizationId } = state.runtime.auth;
  const creation = creationNow(state);
  const params = buildOpenSessionParams(localId, state, creation === "now");
  const taken = takeTypedTextAlong(state, params);
  const isCurrent = () =>
    state.sessionState.status === "opening" &&
    state.sessionState.requestId === requestId;
  try {
    const response = await client.dispatch({
      method: "openDocumentSession",
      params: taken.params,
    });
    if (response.kind !== "documentSessionSnapshot") {
      dispatchEvent({ cause: "refused", requestId, type: "open-failed" });
      return;
    }
    if (isCurrent()) taken.onOpened(response.snapshot);
    if (response.snapshot.created === true && !response.snapshot.containerId) {
      fileDocumentWhenFolderIsKnown(
        client,
        { localId, organizationId },
        (message, error) => state.runtime.util.logError?.(message, error),
      );
    }
    const stillWantsOpen =
      state.sessionState.status === "opening" &&
      state.sessionState.requestId === requestId &&
      state.sessionState.closeWhenDone === "none";
    if (stillWantsOpen) {
      applySessionSnapshot(response.snapshot);
      if (response.snapshot.created === true) {
        await applyInitialRowsToCreatedSession({
          applySessionSnapshot,
          client,
          initialRows: state.config.initialRows,
          localId,
          userId: state.runtime.auth.userId,
        });
      }
    }
    dispatchEvent({
      nextRequestId: ++state.nextRequestId,
      requestId,
      type: "open-succeeded",
    });
  } catch (error) {
    const cause = openFailureOf(error, creation === "later");
    if (cause === "refused" && isCurrent()) taken.onRefused();
    if (cause !== "unstored" && !isHarmlessClose(error, state, creation)) {
      state.runtime.util.logError?.(
        "Failed to open engine document session",
        error,
      );
    }
    dispatchEvent({ cause, requestId, type: "open-failed" });
  }
}
