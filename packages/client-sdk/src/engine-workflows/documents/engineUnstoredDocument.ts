import type {
  EngineDocumentSessionSnapshot,
  EngineOpenDocumentSessionInput,
} from "@tearleads/core/engine-wasm";
import type { EngineDocumentStoreState } from "./engineDocumentStoreState";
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

/** Shows a document that the engine does not hold as empty and writable. */
export function showUnstoredDocument(state: EngineDocumentStoreState): void {
  state.snapshot = {
    ...state.snapshot,
    canAttach: true,
    canWrite: true,
    effectiveAccessLevel: "admin",
    ready: true,
  };
  // It was typed before anybody knew that the document holds nothing.
  const { typedText } = state;
  if (typedText.status === "typed" && typedText.versions.length === 0) {
    const { text } = typedText;
    changeTypedText(state, { engineText: "", text, type: "typed" });
  }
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
  readonly params: EngineOpenDocumentSessionInput;
} {
  const { sessionState, typedText } = state;
  const isCreating = sessionState.status === "opening" && sessionState.creating;
  if (!isCreating || typedText.status === "none") {
    return { onOpened: () => undefined, params };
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
    params: { ...params, initialText: text },
  };
}
