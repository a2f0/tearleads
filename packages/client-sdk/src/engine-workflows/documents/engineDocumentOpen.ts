import type {
  EngineDocumentSessionEdit,
  EngineDocumentSessionSnapshot,
  EngineOpenDocumentSessionInput,
} from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import { isEngineLostError } from "../../sqlite/engine-worker/engineLostError";
import { isDocumentGoneError } from "./engineDocumentEditRecovery";
import type {
  EngineDocumentOpenFailure,
  EngineDocumentSessionEvent,
} from "./engineDocumentSessionMachine";
import { normalizeInitialFields } from "./engineDocumentStoreHelpers";
import type { EngineDocumentStoreState } from "./engineDocumentStoreState";
import { fileDocumentWhenFolderIsKnown } from "./engineUnfiledDocuments";

export function buildOpenSessionParams(
  localId: string,
  state: EngineDocumentStoreState,
  overrideCreateIfMissing?: boolean,
): EngineOpenDocumentSessionInput {
  const { config, runtime } = state;
  const fields = normalizeInitialFields(config.initialStructuredFields);
  return {
    ...(config.containerId ? { containerId: config.containerId } : {}),
    createIfMissing: overrideCreateIfMissing ?? config.createIfMissing,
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

function openFailureOf(error: unknown): EngineDocumentOpenFailure {
  if (isEngineLostError(error)) return "engine-lost";
  return isDocumentGoneError(error) ? "missing" : "refused";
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
  const reopening =
    state.sessionState.status === "opening" && state.sessionState.reopening;
  try {
    const response = await client.dispatch({
      method: "openDocumentSession",
      params: buildOpenSessionParams(
        localId,
        state,
        reopening ? false : undefined,
      ),
    });
    if (response.kind !== "documentSessionSnapshot") {
      dispatchEvent({ cause: "refused", requestId, type: "open-failed" });
      return;
    }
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
    state.runtime.util.logError?.(
      "Failed to open engine document session",
      error,
    );
    dispatchEvent({
      cause: openFailureOf(error),
      requestId,
      type: "open-failed",
    });
  }
}
