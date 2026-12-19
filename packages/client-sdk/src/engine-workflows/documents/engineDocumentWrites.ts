import type {
  EngineApplyDocumentSessionEditInput,
  EngineDocumentSessionEdit,
  EngineDocumentSessionSnapshot,
} from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import {
  isCertainlyNotTaken,
  isDocumentGoneError,
  isSessionLostError,
  MAX_EDIT_ATTEMPTS,
  remainingDocumentEdit,
} from "./engineDocumentEditRecovery";
import type { createDocumentStoreLifecycle } from "./engineDocumentStoreLifecycle";
import type { EngineDocumentStoreState } from "./engineDocumentStoreState";
import {
  type EngineDocumentTypedTextEvent,
  resolveTypedText,
  transitionEngineDocumentTypedText,
  type UnsavedReason,
} from "./engineDocumentTypedText";

const FIRST_ENGINE_WAIT_MS = 250;
const MAX_ENGINE_WAIT_MS = 8_000;

type DocumentStoreLifecycle = ReturnType<typeof createDocumentStoreLifecycle>;

export interface EngineDocumentEditOptions {
  readonly commitMode?: "deferRemoteSync" | "immediate" | "stageOnly";
  readonly onBeforeApplySnapshot?: (() => void) | undefined;
  readonly stillCurrent?: (() => boolean) | undefined;
}

interface SessionWrite {
  /** The engine answered that it did not take the write. */
  readonly onNotTaken?: () => void;
  readonly onStored?: (session: EngineDocumentSessionSnapshot) => void;
  /**
   * What to send to a document that now holds `session`, or null when nothing
   * is left to do. `retried`: an engine was lost with an earlier attempt, which
   * it may have stored.
   */
  readonly prepare: (
    session: EngineDocumentSessionSnapshot,
    retried: boolean,
  ) => EngineApplyDocumentSessionEditInput | null;
  readonly stillCurrent?: (() => boolean) | undefined;
}

export interface EngineDocumentWriter {
  /** Opens the document and waits while no engine runs. False: it cannot be written. */
  readonly openForWriting: (isCurrent: () => boolean) => Promise<boolean>;
  readonly applyEdit: (
    edit: EngineDocumentSessionEdit,
    options?: EngineDocumentEditOptions,
  ) => Promise<boolean>;
  /** Sends a document whose first update was held back for a file. */
  readonly settleDeferredInitialUpdate: () => Promise<void>;
  /** Shows `text` at once. Null: the document cannot take it yet, or at all. */
  readonly showTypedText: (text: string) => number | null;
  readonly unsavedReason: () => UnsavedReason;
  readonly writeTypedText: (text: string, seq: number | null) => Promise<void>;
}

/** Waits for another engine to take over, or for `delayMs`. */
function waitForEngine(client: EngineClient, delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | undefined;
    const done = () => {
      clearTimeout(timer);
      unsubscribe?.();
      resolve();
    };
    const timer = setTimeout(done, delayMs);
    unsubscribe = client.onEngineRestart?.(done);
  });
}

interface WriterContext {
  readonly client: EngineClient;
  readonly lifecycle: DocumentStoreLifecycle;
  readonly localId: string;
  readonly state: EngineDocumentStoreState;
}

async function openForWriting(
  ctx: WriterContext,
  isCurrent: () => boolean,
): Promise<boolean> {
  let delayMs = FIRST_ENGINE_WAIT_MS;
  while (isCurrent()) {
    const outcome = await ctx.lifecycle.openSession();
    if (outcome === "open") return isCurrent() && ctx.state.snapshot.canWrite;
    if (outcome === "failed") return false;
    await waitForEngine(ctx.client, delayMs);
    delayMs = Math.min(delayMs * 2, MAX_ENGINE_WAIT_MS);
  }
  return false;
}

/** "not-open": nothing was sent, since the document closed just before. */
type WriteOutcome = "lost" | "not-open" | "refused" | "stored";

/** One attempt on the open session. Throws what opening again cannot help. */
async function tryWrite(
  ctx: WriterContext,
  input: SessionWrite,
  attempt: number,
): Promise<WriteOutcome> {
  const { client, lifecycle, state } = ctx;
  const session = state.engineSession;
  if (state.sessionState.status !== "open") return "not-open";
  if (!session) return "refused";
  const { sessionId } = state.sessionState;
  const params = input.prepare(session, attempt > 1);
  if (params === null) {
    input.onStored?.(session);
    lifecycle.applySessionSnapshot(session);
    return "stored";
  }
  try {
    const response = await client.dispatch({
      method: "applyDocumentSessionEdit",
      params,
    });
    if (response.kind !== "documentSessionSnapshot") return "refused";
    input.onStored?.(response.snapshot);
    lifecycle.applySessionSnapshot(response.snapshot);
    return "stored";
  } catch (error) {
    if (isCertainlyNotTaken(error)) input.onNotTaken?.();
    const opensAgain = isDocumentGoneError(error) || isSessionLostError(error);
    if (!opensAgain || attempt >= MAX_EDIT_ATTEMPTS) throw error;
    lifecycle.loseSession(sessionId);
    return "lost";
  }
}

/**
 * Keeps a write until the document has it. When its engine is lost, the
 * document is opened again in the next one, and only what that copy does not
 * hold yet is sent. False: the document cannot take it, or no longer.
 */
async function writeToSession(
  ctx: WriterContext,
  input: SessionWrite,
): Promise<boolean> {
  const isCurrent = () => !input.stillCurrent || input.stillCurrent();
  let attempt = 1;
  while (await openForWriting(ctx, isCurrent)) {
    const outcome = await tryWrite(ctx, input, attempt);
    if (outcome === "stored" || outcome === "refused") {
      return outcome === "stored";
    }
    if (outcome === "lost") attempt += 1;
  }
  return false;
}

function editParams(
  { localId, state }: WriterContext,
  edit: EngineDocumentSessionEdit,
  commitMode?: EngineDocumentEditOptions["commitMode"],
): EngineApplyDocumentSessionEditInput {
  const { userId } = state.runtime.auth;
  return {
    ...(commitMode ? { commitMode } : {}),
    edit,
    localId,
    ...(userId ? { userId } : {}),
  };
}

function changeTypedText(
  state: EngineDocumentStoreState,
  event: EngineDocumentTypedTextEvent,
): void {
  state.typedText = transitionEngineDocumentTypedText(state.typedText, event);
}

function unsavedReason(state: EngineDocumentStoreState): UnsavedReason {
  if (state.sessionState.status === "gone") return "deleted";
  // Nothing is known about the access to a document that was never open.
  const { canWrite, ready } = state.snapshot;
  return ready && !canWrite ? "read-only" : "refused";
}

function showTypedText(ctx: WriterContext, text: string): number | null {
  const { lifecycle, state } = ctx;
  if (!state.snapshot.ready || !state.snapshot.canWrite) return null;
  changeTypedText(state, {
    engineText: state.engineSession?.text ?? state.snapshot.text,
    text,
    type: "typed",
  });
  state.textWriteSeq += 1;
  lifecycle.showUnconfirmed();
  return state.textWriteSeq;
}

/** Sends everything typed so far, merged into what the engine holds. */
function storeTypedText(ctx: WriterContext, text: string): Promise<boolean> {
  const { state } = ctx;
  let sentFor = text;
  return writeToSession(ctx, {
    onNotTaken: () => changeTypedText(state, { type: "not-taken" }),
    onStored: ({ text: engineText }) =>
      changeTypedText(state, { engineText, text: sentFor, type: "stored" }),
    prepare: ({ text: engineText }, retried) => {
      if (state.typedText.status === "none") {
        changeTypedText(state, { engineText, text, type: "typed" });
      }
      if (state.typedText.status === "none") return null;
      sentFor = state.typedText.text;
      const next = resolveTypedText(state.typedText, engineText);
      if (retried && next === engineText) return null;
      changeTypedText(state, { engineText: next, text: sentFor, type: "sent" });
      return editParams(ctx, { kind: "setText", text: next });
    },
  });
}

async function writeTypedText(
  ctx: WriterContext,
  text: string,
  seq: number | null,
): Promise<void> {
  const { lifecycle, state } = ctx;
  // A later write takes everything typed until then along, or already did.
  const isCovered =
    state.textWriteSeq !== seq || state.typedText.status === "none";
  if (seq !== null && isCovered) return;
  const fail = () => {
    const reason = unsavedReason(state);
    if (state.typedText.status === "none" && reason !== "read-only") {
      // The document was never open, so nothing shows this text yet.
      const engineText = state.engineSession?.text ?? state.snapshot.text;
      changeTypedText(state, { engineText, text, type: "typed" });
    }
    changeTypedText(state, { reason, type: "failed" });
  };
  try {
    if (!(await storeTypedText(ctx, text))) fail();
  } catch (error) {
    fail();
    throw error;
  } finally {
    lifecycle.showUnconfirmed();
  }
}

export function createEngineDocumentWriter(
  client: EngineClient,
  localId: string,
  state: EngineDocumentStoreState,
  lifecycle: DocumentStoreLifecycle,
): EngineDocumentWriter {
  const ctx: WriterContext = { client, lifecycle, localId, state };
  return {
    applyEdit: (edit, options) =>
      writeToSession(ctx, {
        ...(options?.onBeforeApplySnapshot
          ? { onStored: options.onBeforeApplySnapshot }
          : {}),
        prepare: (session, retried) => {
          const left = retried ? remainingDocumentEdit(edit, session) : edit;
          return left && editParams(ctx, left, options?.commitMode);
        },
        stillCurrent: options?.stillCurrent,
      }),
    settleDeferredInitialUpdate: async () => {
      await writeToSession(ctx, {
        prepare: (session, retried) =>
          retried && !session.deferInitialUpdate
            ? null
            : { action: "settleDeferredInitialUpdate", localId },
      });
    },
    openForWriting: (isCurrent) => openForWriting(ctx, isCurrent),
    showTypedText: (text) => showTypedText(ctx, text),
    unsavedReason: () => unsavedReason(state),
    writeTypedText: (text, seq) => writeTypedText(ctx, text, seq),
  };
}
