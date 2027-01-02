import type {
  EngineDocumentSessionSnapshot,
  EngineOpenDocumentSessionInput,
} from "@tearleads/core/engine-wasm";
import type { EngineUnstoredDocument } from "../engineDocumentWritesRegistry";
import {
  type EngineDocumentStoreState,
  unsavedReasonOf,
} from "./engineDocumentStoreState";
import {
  type EngineDocumentTypedTextEvent,
  transitionEngineDocumentTypedText,
} from "./engineDocumentTypedText";

/** Stands for the version of a document that is not stored. */
const UNSTORED_VERSION = "unstored";

function changeTypedText(
  state: EngineDocumentStoreState,
  event: EngineDocumentTypedTextEvent,
): void {
  state.typedText = transitionEngineDocumentTypedText(state.typedText, event);
}

/** The document, if something was written into it before it is stored. */
export function unstoredDocumentOf(
  localId: string,
  state: EngineDocumentStoreState,
): EngineUnstoredDocument | null {
  const { config, engineSession, queuedWriteCount, typedText } = state;
  const isWritten =
    queuedWriteCount > 0 ||
    typedText.status !== "none" ||
    unsavedReasonOf(state) !== null;
  if (config.creation !== "on-first-write" || engineSession || !isWritten) {
    return null;
  }
  const { containerId, documentId, initialDocumentKind } = config;
  return {
    containerId,
    documentId,
    documentKind: initialDocumentKind,
    localId,
  };
}

/** Shows a document that the engine does not hold as empty and writable. */
export function showUnstoredDocument(state: EngineDocumentStoreState): void {
  state.snapshot = {
    ...state.snapshot,
    canAttach: true,
    canWrite: true,
    effectiveAccessLevel: "admin",
    ready: true,
  };
  changeTypedText(state, { type: "unstored" });
}

/**
 * Lets the text typed so far go along with the request that creates its
 * document, so that no second one is needed to store it.
 */
export function takeTypedTextAlong(
  state: EngineDocumentStoreState,
  params: EngineOpenDocumentSessionInput,
): {
  readonly onOpened: (session: EngineDocumentSessionSnapshot) => void;
  /** The engine answered, and did not create the document. */
  readonly onRefused: () => void;
  readonly params: EngineOpenDocumentSessionInput;
} {
  const { sessionState, typedText } = state;
  const isCreating = sessionState.status === "opening" && sessionState.creating;
  if (!isCreating || typedText.status === "none") {
    return { onOpened: () => undefined, onRefused: () => undefined, params };
  }
  const { text } = typedText;
  // An engine that was lost may have created the document with this text.
  const mayBeStored = typedText.versions.some(
    ({ sentFor }) => sentFor === UNSTORED_VERSION,
  );
  changeTypedText(state, {
    engineText: text,
    text,
    type: "sent",
    version: UNSTORED_VERSION,
  });
  return {
    onOpened(session) {
      if (session.created === true) {
        changeTypedText(state, {
          engineText: session.text,
          text,
          type: "stored",
        });
      } else if (!mayBeStored) {
        // Somebody else created it, so it holds nothing of this text.
        changeTypedText(state, { type: "not-taken" });
      }
    },
    onRefused: () => changeTypedText(state, { type: "not-taken" }),
    params: { ...params, initialText: text },
  };
}
