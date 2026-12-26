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
import {
  FIRST_ENGINE_WAIT_MS,
  MAX_ENGINE_WAIT_MS,
  waitForEngine,
} from "./engineDocumentEngineLoss";
import type { createDocumentStoreLifecycle } from "./engineDocumentStoreLifecycle";
import type { EngineDocumentStoreState } from "./engineDocumentStoreState";
import {
  type EngineDocumentTypedTextEvent,
  resolveTypedText,
  transitionEngineDocumentTypedText,
  type UnsavedReason,
} from "./engineDocumentTypedText";

type DocumentStoreLifecycle = ReturnType<typeof createDocumentStoreLifecycle>;

export interface EngineDocumentEditOptions {
  readonly commitMode?: "deferRemoteSync" | "immediate" | "stageOnly";
  /** True when an earlier lost command may already have persisted the edit. */
  readonly mayAlreadyBeStored?: boolean | undefined;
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
  ) =>
    | EngineApplyDocumentSessionEditInput
    | null
    | Promise<EngineApplyDocumentSessionEditInput | null>;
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
  /** Shows `text` at once. Null: the document can only be read. */
  readonly showTypedText: (text: string) => number | null;
  readonly unsavedReason: () => UnsavedReason;
  readonly writeTypedText: (text: string, seq: number | null) => Promise<void>;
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
    let outcome = await ctx.lifecycle.openSession();
    if (outcome === "unstored" && isCurrent()) {
      outcome = await ctx.lifecycle.createSession();
    }
    if (outcome === "open") return isCurrent() && ctx.state.snapshot.canWrite;
    if (outcome === "failed") return false;
    if (outcome === "unstored") continue;
    await waitForEngine(ctx.client, delayMs);
    delayMs = Math.min(delayMs * 2, MAX_ENGINE_WAIT_MS);
  }
  return false;
}

/**
 * "not-open": nothing was sent, since the document closed just before.
 * "overtaken": nothing was stored, since the document has a change that this
 * page had not seen. It has now.
 */
type WriteOutcome = "lost" | "not-open" | "overtaken" | "refused" | "stored";

function isPreparedSessionCurrent(
  state: EngineDocumentStoreState,
  sessionId: number,
  session: EngineDocumentSessionSnapshot,
  stillCurrent?: (() => boolean) | undefined,
): boolean {
  return (
    state.sessionState.status === "open" &&
    state.sessionState.sessionId === sessionId &&
    state.engineSession === session &&
    stillCurrent?.() !== false
  );
}

async function dispatchPreparedWrite(
  ctx: WriterContext,
  input: SessionWrite,
  params: EngineApplyDocumentSessionEditInput,
  sessionId: number,
  attempt: number,
): Promise<WriteOutcome> {
  const { client, lifecycle } = ctx;
  try {
    const response = await client.dispatch({
      method: "applyDocumentSessionEdit",
      params,
    });
    if (response.kind !== "documentSessionSnapshot") return "refused";
    if (response.snapshot.overtaken) {
      input.onNotTaken?.();
      lifecycle.applySessionSnapshot(response.snapshot);
      return "overtaken";
    }
    input.onStored?.(response.snapshot);
    lifecycle.applySessionSnapshot(response.snapshot);
    return "stored";
  } catch (error) {
    if (isCertainlyNotTaken(error)) input.onNotTaken?.();
    const isGone = isDocumentGoneError(error);
    // Only opening again tells whether the document itself is gone, so that is
    // done once more after the last attempt. Anything else can be missing too.
    const limit = isGone ? MAX_EDIT_ATTEMPTS + 1 : MAX_EDIT_ATTEMPTS;
    if (attempt >= limit || !(isGone || isSessionLostError(error))) throw error;
    lifecycle.loseSession(sessionId);
    return "lost";
  }
}

/** One attempt on the open session. Throws what opening again cannot help. */
async function tryWrite(
  ctx: WriterContext,
  input: SessionWrite,
  attempt: number,
): Promise<WriteOutcome> {
  const { lifecycle, state } = ctx;
  const session = state.engineSession;
  if (state.sessionState.status !== "open") return "not-open";
  if (!session) return "refused";
  const { sessionId } = state.sessionState;
  const prepared = input.prepare(session, attempt > 1);
  let params: EngineApplyDocumentSessionEditInput | null;
  if (prepared instanceof Promise) {
    params = await prepared;
    if (
      !isPreparedSessionCurrent(state, sessionId, session, input.stillCurrent)
    ) {
      return "not-open";
    }
  } else {
    params = prepared;
  }
  if (params === null) {
    input.onStored?.(session);
    lifecycle.applySessionSnapshot(session);
    return "stored";
  }
  return dispatchPreparedWrite(ctx, input, params, sessionId, attempt);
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
  const { canWrite, ready, text: shownText } = state.snapshot;
  if (ready && !canWrite) return null;
  changeTypedText(state, {
    engineText: ready ? (state.engineSession?.text ?? shownText) : null,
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
    prepare: ({ text: engineText, versionVector: version }, retried) => {
      changeTypedText(state, { type: "still-at", version });
      const typed = state.typedText;
      // The document was created with all of it.
      if (typed.status === "none") return null;
      if (typed.versions.length === 0) {
        changeTypedText(state, { engineText, text: typed.text, type: "typed" });
      }
      if (state.typedText.status === "none") return null;
      sentFor = state.typedText.text;
      const next = resolveTypedText(state.typedText, engineText);
      if (retried && next === engineText) return null;
      changeTypedText(state, {
        engineText: next,
        text: sentFor,
        type: "sent",
        version,
      });
      // The engine replaces the whole text, so it must be the text seen here.
      const params = editParams(ctx, { kind: "setText", text: next });
      return { ...params, baseVersion: version };
    },
  });
}

async function writeTypedText(
  ctx: WriterContext,
  text: string,
  seq: number | null,
): Promise<void> {
  const { lifecycle, state } = ctx;
  // Nothing was typed if the document was read-only. A later write takes
  // everything typed until then along, or already did.
  const isCovered =
    state.textWriteSeq !== seq || state.typedText.status === "none";
  if (seq === null || isCovered) return;
  const fail = () => {
    changeTypedText(state, { reason: unsavedReason(state), type: "failed" });
    lifecycle.showUnconfirmed();
  };
  try {
    if (!(await storeTypedText(ctx, text))) fail();
  } catch (error) {
    fail();
    throw error;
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
    applyEdit: (edit, options) => {
      const digests = new Map<Uint8Array, Promise<string>>();
      return writeToSession(ctx, {
        ...(options?.onBeforeApplySnapshot
          ? { onStored: options.onBeforeApplySnapshot }
          : {}),
        prepare: (session, retried) => {
          if (retried || options?.mayAlreadyBeStored) {
            return remainingDocumentEdit(edit, session, digests).then(
              (left) => left && editParams(ctx, left, options?.commitMode),
            );
          }
          return editParams(ctx, edit, options?.commitMode);
        },
        stillCurrent: options?.stillCurrent,
      });
    },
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
