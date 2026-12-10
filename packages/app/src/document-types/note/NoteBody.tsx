import type { DocumentStore } from "@tearleads/client-sdk";
import {
  type ChangeEvent,
  type RefObject,
  type SyntheticEvent,
  type UIEvent,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import { MiniAppEditor } from "../../components/mini-app/MiniAppLayout";
import { DocumentContext } from "../../stores/documents/DocumentsProvider";
import {
  HighlightedTextSpans,
  scrollContainerToActiveFindMatch,
} from "../shared/find/HighlightedTextContent";
import type { TextMatchRange } from "../shared/find/textMatchRanges";
import "./NoteDocument.css";
import "./NoteDocumentFind.css";
import { NOTE_DOCUMENT_LABELS } from "./noteDocumentLabels";

export interface NoteBodyFindProps {
  readonly activeIndex: number;
  readonly isOpen: boolean;
  readonly matches: ReadonlyArray<TextMatchRange>;
  readonly scrollRevision: number;
}

interface CaretSelection {
  start: number;
  end: number;
}

// Map a caret offset from `oldValue` coordinates into `newValue` coordinates by
// diffing the common prefix and suffix. A single-region edit (the overwhelmingly
// common case for a CRDT merge) maps exactly: a caret before the change stays
// put, a caret after it shifts by the length delta, and a caret inside the
// replaced span clamps to the end of the unchanged prefix. Never worse than the
// browser's default (snap-to-end).
function remapCaret(oldValue: string, newValue: string, caret: number): number {
  const maxPrefix = Math.min(oldValue.length, newValue.length);
  let prefix = 0;
  while (prefix < maxPrefix && oldValue[prefix] === newValue[prefix]) {
    prefix += 1;
  }
  if (caret <= prefix) {
    return caret;
  }

  let suffix = 0;
  const maxSuffix = Math.min(
    oldValue.length - prefix,
    newValue.length - prefix,
  );
  while (
    suffix < maxSuffix &&
    oldValue[oldValue.length - 1 - suffix] ===
      newValue[newValue.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  if (caret >= oldValue.length - suffix) {
    return caret + (newValue.length - oldValue.length);
  }

  return Math.min(prefix, newValue.length);
}

// Drives the note textarea: preserves the caret when the `text` value changes
// from a NON-local source (a remote CRDT merge or a sync republish). A
// controlled <textarea> whose value is rewritten by React snaps the caret to the
// end; for the user's own keystrokes that is invisible (the optimistic value
// already matches the DOM), but an external change mid-edit would otherwise
// jump the caret and scramble subsequent input. We distinguish the two by
// flagging local edits and only remapping the caret for external ones, skipping
// entirely during IME composition. The textarea fills its pane and scrolls its
// own text (NoteDocument.css); a rewritten value keeps its scroll position in
// every engine, so an external change never moves the view.
function useNoteEditorTextarea(
  text: string,
  setText: (value: string) => void,
  ready: boolean,
  externalRef?: RefObject<HTMLTextAreaElement | null> | undefined,
  suppressAutoFocus = false,
) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const setTextareaRef = useCallback(
    (node: HTMLTextAreaElement | null) => {
      ref.current = node;
      if (externalRef) {
        externalRef.current = node;
      }
    },
    [externalRef],
  );
  const lastValueRef = useRef(text);
  const selectionRef = useRef<CaretSelection>({
    start: text.length,
    end: text.length,
  });
  const localEditRef = useRef(false);
  const composingRef = useRef(false);

  const captureSelection = useCallback((target: HTMLTextAreaElement) => {
    selectionRef.current = {
      start: target.selectionStart ?? target.value.length,
      end: target.selectionEnd ?? target.value.length,
    };
  }, []);

  const handleChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      captureSelection(event.currentTarget);
      localEditRef.current = true;
      setText(event.currentTarget.value);
    },
    [captureSelection, setText],
  );

  const handleSelect = useCallback(
    (event: SyntheticEvent<HTMLTextAreaElement>) => {
      if (composingRef.current) {
        return;
      }
      captureSelection(event.currentTarget);
    },
    [captureSelection],
  );

  const handleCompositionStart = useCallback(() => {
    composingRef.current = true;
  }, []);

  const handleCompositionEnd = useCallback(
    (event: SyntheticEvent<HTMLTextAreaElement>) => {
      composingRef.current = false;
      captureSelection(event.currentTarget);
    },
    [captureSelection],
  );

  useLayoutEffect(() => {
    const editor = ref.current;
    if (!editor) {
      return;
    }

    if (
      !localEditRef.current &&
      !composingRef.current &&
      text !== lastValueRef.current &&
      document.activeElement === editor
    ) {
      const start = remapCaret(
        lastValueRef.current,
        text,
        selectionRef.current.start,
      );
      const end = remapCaret(
        lastValueRef.current,
        text,
        selectionRef.current.end,
      );
      editor.setSelectionRange(start, end);
      selectionRef.current = { start, end };
    }

    localEditRef.current = false;
    lastValueRef.current = text;
  }, [text]);

  useAutoFocusEditorOnReady(ref, ready, suppressAutoFocus);

  return {
    ref,
    setTextareaRef,
    handleChange,
    handleSelect,
    handleCompositionStart,
    handleCompositionEnd,
  };
}

// Move focus into the editor body the moment a note becomes editable — whether
// it was just created, loaded from storage, or had write access resolve in — so
// the user can start typing without first clicking it. The shared editor stays
// mounted while only the document store under it swaps, so it focuses once per
// note and ready spell: when a note becomes ready, and when it switches to
// another note. A note opened earlier keeps its store, already ready, so a
// switch back to it has no ready edge of its own. The caret lands at the end
// of any existing text — a no-op for an empty new note — matching the "keep
// writing" expectation of a notes editor, and the text scrolls to it:
// focusing an editor that already had focus, as after a switch, scrolls
// nothing, and setting the selection never scrolls. The editor only exists
// while the note is writable (a read-only note renders NoteReadOnlyBody
// instead), so a note that loads read-only and later becomes writable mounts
// this editor already ready and is focused then; a note that never becomes
// writable has no editor to focus.
function useAutoFocusEditorOnReady(
  ref: RefObject<HTMLTextAreaElement | null>,
  ready: boolean,
  suppressAutoFocus: boolean,
) {
  const note = useContext(DocumentContext);
  // The note whose current ready spell the editor was focused for; null
  // while no note is ready.
  const focusedRef = useRef<{ readonly note: DocumentStore | null } | null>(
    null,
  );

  useEffect(() => {
    if (!ready) {
      focusedRef.current = null;
      return;
    }
    if (focusedRef.current?.note === note) {
      return;
    }
    focusedRef.current = { note };
    if (suppressAutoFocus) {
      return;
    }

    const editor = ref.current;
    if (!editor) {
      return;
    }

    editor.focus();
    const caret = editor.value.length;
    editor.setSelectionRange(caret, caret);
    editor.scrollTop = editor.scrollHeight;
  }, [note, ready, ref, suppressAutoFocus]);
}

function useScrollToActiveFindMatch(params: {
  readonly isOpen: boolean;
  readonly matchHostRef: RefObject<HTMLElement | null>;
  readonly mirrorContainerRef?: RefObject<HTMLElement | null> | undefined;
  readonly scrollContainerRef: RefObject<HTMLElement | null>;
  readonly scrollRevision: number;
  readonly showHighlights: boolean;
  readonly syncKey?: string | undefined;
}): void {
  const {
    isOpen,
    matchHostRef,
    mirrorContainerRef,
    scrollContainerRef,
    scrollRevision,
    showHighlights,
    syncKey,
  } = params;
  const lastScrolledRevisionRef = useRef(0);

  useLayoutEffect(() => {
    void syncKey;
    const scrollContainer = scrollContainerRef.current;
    const matchHost = matchHostRef.current;
    const mirror = mirrorContainerRef?.current ?? null;
    if (!showHighlights || !scrollContainer || !matchHost) {
      if (!isOpen) {
        lastScrolledRevisionRef.current = 0;
      }
      return;
    }

    if (mirror) {
      mirror.scrollTop = scrollContainer.scrollTop;
      mirror.scrollLeft = scrollContainer.scrollLeft;
    }
    if (
      scrollRevision > 0 &&
      scrollRevision !== lastScrolledRevisionRef.current
    ) {
      scrollContainerToActiveFindMatch(scrollContainer, matchHost, mirror);
      lastScrolledRevisionRef.current = scrollRevision;
    }
  }, [
    isOpen,
    matchHostRef,
    mirrorContainerRef,
    scrollContainerRef,
    scrollRevision,
    showHighlights,
    syncKey,
  ]);
}

// The editable note body: a caret-preserving textarea that fills its pane. Owns
// its editor hook so NoteBody only threads the text/state props through.
function NoteEditorTextarea({
  editorRef,
  find,
  ready,
  setText,
  syncing,
  text,
}: {
  editorRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  find?: NoteBodyFindProps | undefined;
  ready: boolean;
  setText: (text: string) => void;
  syncing: boolean;
  text: string;
}) {
  const {
    ref,
    setTextareaRef,
    handleChange,
    handleSelect,
    handleCompositionStart,
    handleCompositionEnd,
  } = useNoteEditorTextarea(text, setText, ready, editorRef, find?.isOpen);
  const backdropRef = useRef<HTMLDivElement>(null);
  const showBackdrop = Boolean(find?.isOpen && find.matches.length > 0);

  const handleScroll = useCallback((event: UIEvent<HTMLTextAreaElement>) => {
    const backdrop = backdropRef.current;
    if (!backdrop) {
      return;
    }
    backdrop.scrollTop = event.currentTarget.scrollTop;
    backdrop.scrollLeft = event.currentTarget.scrollLeft;
  }, []);

  useScrollToActiveFindMatch({
    isOpen: find?.isOpen ?? false,
    matchHostRef: backdropRef,
    mirrorContainerRef: backdropRef,
    scrollContainerRef: ref,
    scrollRevision: find?.scrollRevision ?? 0,
    showHighlights: showBackdrop,
    syncKey: text,
  });

  return (
    <div className="note-document-editor-stage">
      {showBackdrop && find ? (
        <div
          aria-hidden="true"
          className="note-document-editor note-document-editor--backdrop document-find-backdrop"
          ref={backdropRef}
        >
          <HighlightedTextSpans
            activeIndex={find.activeIndex}
            matches={find.matches}
            text={text}
            trailingNewlineSentinel
          />
        </div>
      ) : null}
      <MiniAppEditor
        ref={setTextareaRef}
        className="note-document-editor"
        value={text}
        onChange={handleChange}
        onScroll={handleScroll}
        onSelect={handleSelect}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        placeholder={
          ready
            ? NOTE_DOCUMENT_LABELS.editorReadyPlaceholder
            : NOTE_DOCUMENT_LABELS.editorLoadingPlaceholder
        }
        disabled={!ready}
        aria-label={
          syncing
            ? NOTE_DOCUMENT_LABELS.editorSyncing
            : NOTE_DOCUMENT_LABELS.editor
        }
      />
    </div>
  );
}

// The body of a note that cannot be edited: one in the Trash, one shared with a
// read-only grant, or a past version. It is plain text, not a read-only
// <textarea>, because a read-only textarea still takes focus and shows a caret
// and so reads as an editor that ignores typing. The text stays selectable for
// copying. It shares the editor's box (`note-document-editor`), so the text sits
// exactly where the editor draws it and nothing shifts when a note changes
// between read-only and writable.
function NoteReadOnlyBody({
  find,
  readOnlyBodyRef,
  ready,
  text,
}: {
  find?: NoteBodyFindProps | undefined;
  readOnlyBodyRef?: RefObject<HTMLElement | null> | undefined;
  ready: boolean;
  text: string;
}) {
  const internalRef = useRef<HTMLElement>(null);
  const articleRef = readOnlyBodyRef ?? internalRef;
  const showHighlights = Boolean(find?.isOpen && find.matches.length > 0);

  useScrollToActiveFindMatch({
    isOpen: find?.isOpen ?? false,
    matchHostRef: articleRef,
    scrollContainerRef: articleRef,
    scrollRevision: find?.scrollRevision ?? 0,
    showHighlights,
  });

  const placeholder = ready
    ? text.length === 0
      ? NOTE_DOCUMENT_LABELS.readOnlyEmpty
      : null
    : NOTE_DOCUMENT_LABELS.editorLoadingPlaceholder;

  return (
    <article
      aria-label={NOTE_DOCUMENT_LABELS.readOnlyBody}
      className="note-document-editor note-document-editor--read-only"
      ref={articleRef}
      tabIndex={-1}
    >
      {placeholder === null ? (
        showHighlights && find ? (
          <HighlightedTextSpans
            activeIndex={find.activeIndex}
            matches={find.matches}
            text={text}
          />
        ) : (
          text
        )
      ) : (
        <span className="note-document-editor-placeholder">{placeholder}</span>
      )}
    </article>
  );
}

// The note's body: the editor while the note is writable, plain text while it
// is not. Shared by the notes mini-app and the explorer's note document renderer
// through NoteEditorFields.
export function NoteBody({
  editorRef,
  find,
  readOnly,
  readOnlyBodyRef,
  ready,
  setText,
  syncing,
  text,
}: {
  editorRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  find?: NoteBodyFindProps | undefined;
  readOnly: boolean;
  readOnlyBodyRef?: RefObject<HTMLElement | null> | undefined;
  ready: boolean;
  setText: (text: string) => void;
  syncing: boolean;
  text: string;
}) {
  return readOnly ? (
    <NoteReadOnlyBody
      find={find}
      readOnlyBodyRef={readOnlyBodyRef}
      ready={ready}
      text={text}
    />
  ) : (
    <NoteEditorTextarea
      editorRef={editorRef}
      find={find}
      ready={ready}
      setText={setText}
      syncing={syncing}
      text={text}
    />
  );
}
