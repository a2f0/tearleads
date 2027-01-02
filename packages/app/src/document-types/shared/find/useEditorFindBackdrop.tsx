import { type RefObject, type UIEvent, useCallback, useRef } from "react";
import {
  HighlightedTextSpans,
  useScrollToActiveFindMatch,
} from "./HighlightedTextContent";
import type { TextDocumentFindModel } from "./useTextDocumentFind";

/**
 * Marks Find's matches behind a text editor, which cannot draw them itself:
 * `backdrop` repeats the editor's text in its box, and `handleScroll` keeps
 * it at the editor's scroll position.
 */
export function useEditorFindBackdrop(params: {
  readonly className: string;
  readonly editorRef: RefObject<HTMLTextAreaElement | null>;
  readonly find: TextDocumentFindModel | undefined;
  readonly text: string;
}) {
  const { className, editorRef, find, text } = params;
  const backdropRef = useRef<HTMLDivElement>(null);
  const shown = find?.isOpen === true && find.matches.length > 0;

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
    scrollContainerRef: editorRef,
    scrollRevision: find?.scrollRevision ?? 0,
    showHighlights: shown,
    syncKey: text,
  });

  const backdrop = shown ? (
    <div
      aria-hidden="true"
      className={`${className} document-find-backdrop`}
      ref={backdropRef}
    >
      <HighlightedTextSpans
        activeIndex={find.activeIndex}
        matches={find.matches}
        text={text}
        trailingNewlineSentinel
      />
    </div>
  ) : null;
  return { backdrop, handleScroll };
}
