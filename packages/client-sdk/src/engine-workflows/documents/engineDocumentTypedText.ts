import { mergeText, textDistance } from "./textMerge";

/** Why typed text could not be stored. */
export type UnsavedReason = "deleted" | "read-only" | "refused";

/**
 * A text the engine may hold, with what the editor showed when it got there.
 * Later typing builds on the latter.
 */
interface StoredTextVersion {
  readonly engineText: string;
  readonly editorText: string;
  /** The document's version that it was sent for, while nobody knows more. */
  readonly sentFor?: string;
}

/**
 * Text typed here that the engine has not confirmed yet. While a write is on
 * its way nobody knows whether it was stored, so every version the engine may
 * hold is kept until one is confirmed. There is none yet for text that was typed
 * before the document was open.
 */
export type EngineDocumentTypedText =
  | { readonly status: "none" }
  | {
      readonly status: "typed";
      readonly text: string;
      readonly versions: ReadonlyArray<StoredTextVersion>;
    }
  | {
      readonly reason: UnsavedReason;
      readonly status: "unsaved";
      readonly text: string;
      readonly versions: ReadonlyArray<StoredTextVersion>;
    };

export type EngineDocumentTypedTextEvent =
  /** `engineText` is null while nobody knows what the document holds. */
  | {
      readonly engineText: string | null;
      readonly text: string;
      readonly type: "typed";
    }
  /** The engine holds no such document, so nothing of the text was stored. */
  | { readonly type: "unstored" }
  /** The document is at `version`, so nothing sent for it was stored. */
  | { readonly type: "still-at"; readonly version: string }
  /**
   * `engineText` goes to the engine, for what the editor shows as `text`. It is
   * stored only if the document is still at `version`.
   */
  | {
      readonly engineText: string;
      readonly text: string;
      readonly type: "sent";
      readonly version: string;
    }
  /** The engine answered that it did not take what was sent last. */
  | { readonly type: "not-taken" }
  | {
      readonly engineText: string;
      readonly text: string;
      readonly type: "stored";
    }
  | { readonly reason: UnsavedReason; readonly type: "failed" };

export const NO_TYPED_TEXT: EngineDocumentTypedText = { status: "none" };

/** A write that fails on every key press must not make the next one slower. */
const MAX_TEXT_VERSIONS = 16;

/** Adds a version. The first one, which the engine surely held, always stays. */
function withVersion(
  versions: ReadonlyArray<StoredTextVersion>,
  version: StoredTextVersion,
): ReadonlyArray<StoredTextVersion> {
  return versions.length < MAX_TEXT_VERSIONS
    ? [...versions, version]
    : [...versions.slice(0, 1), ...versions.slice(2), version];
}

export function transitionEngineDocumentTypedText(
  state: EngineDocumentTypedText,
  event: EngineDocumentTypedTextEvent,
): EngineDocumentTypedText {
  if (event.type === "typed") {
    const { engineText, text } = event;
    const versions = state.status === "none" ? [] : state.versions;
    return {
      status: "typed",
      text,
      versions:
        versions.length === 0 && engineText !== null
          ? [{ editorText: engineText, engineText }]
          : versions,
    };
  }
  if (state.status === "none") return state;
  switch (event.type) {
    case "unstored":
      return { ...state, versions: [{ editorText: "", engineText: "" }] };
    case "still-at":
      return {
        ...state,
        versions: state.versions.filter(
          ({ sentFor }) => sentFor !== event.version,
        ),
      };
    case "sent":
      return {
        ...state,
        versions: withVersion(state.versions, {
          editorText: event.text,
          engineText: event.engineText,
          sentFor: event.version,
        }),
      };
    case "not-taken":
      return { ...state, versions: state.versions.slice(0, -1) };
    case "stored":
      return state.text === event.text
        ? NO_TYPED_TEXT
        : {
            ...state,
            versions: [
              { editorText: event.text, engineText: event.engineText },
            ],
          };
    case "failed":
      // Nobody could ever type in a document that opened as read-only.
      if (event.reason === "read-only" && state.versions.length === 0) {
        return NO_TYPED_TEXT;
      }
      return {
        reason: event.reason,
        status: "unsaved",
        text: state.text,
        versions: state.versions,
      };
  }
}

/**
 * The text to store now that the engine holds `engineText`: what was typed here
 * together with what others changed. The typing is taken to build on the version
 * nearest to the engine's text, and on the older one of two that are equally
 * near, which can repeat a change but never loses one.
 */
export function resolveTypedText(
  state: Exclude<EngineDocumentTypedText, { readonly status: "none" }>,
  engineText: string,
): string {
  let nearest = state.versions[0];
  let distance = nearest ? textDistance(nearest.engineText, engineText) : 0;
  for (const version of state.versions.slice(1)) {
    const next = textDistance(version.engineText, engineText);
    if (next < distance) {
      nearest = version;
      distance = next;
    }
  }
  return nearest
    ? mergeText(nearest.editorText, state.text, engineText)
    : state.text;
}
