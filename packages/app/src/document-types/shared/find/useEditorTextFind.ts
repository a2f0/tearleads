import { type RefObject, useCallback, useContext } from "react";
import { DocumentContext } from "../../../stores/documents/DocumentsProvider";
import type { DocumentFindCloseReason } from "./DocumentFindBar";
import { readElementSelectionText } from "./HighlightedTextContent";
import type { TextMatchRange } from "./textMatchRanges";
import {
  type TextDocumentFindModel,
  useTextDocumentFind,
} from "./useTextDocumentFind";

/** The text selected in a focused editor: empty when nothing is selected. */
function readEditorSelectionText(
  editor: HTMLTextAreaElement | null,
): string | null {
  if (!editor || document.activeElement !== editor) {
    return null;
  }
  const { selectionEnd, selectionStart, value } = editor;
  return value.slice(selectionStart, selectionEnd);
}

/**
 * Find for the current document, whose text is in an editor while `isEditing`
 * and in `readTextRef` otherwise. It opens on the text selected in either.
 * Closing its bar returns to the text, and Escape also selects the match.
 */
export function useEditorTextFind(params: {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly editorRef: RefObject<HTMLTextAreaElement | null>;
  readonly enabled?: boolean | undefined;
  readonly isEditing: boolean;
  readonly readTextRef: RefObject<HTMLElement | null>;
  readonly ready: boolean;
  readonly text: string;
  readonly toolbarActionId: string;
}): TextDocumentFindModel {
  const { containerRef, editorRef, isEditing, readTextRef } = params;
  const getSelectedText = useCallback(
    () =>
      isEditing
        ? readEditorSelectionText(editorRef.current)
        : readElementSelectionText(readTextRef.current),
    [editorRef, isEditing, readTextRef],
  );

  const handleClose = useCallback(
    (closingMatch: TextMatchRange | null, reason: DocumentFindCloseReason) => {
      // Closing from inside the editor or via the toolbar toggle leaves the
      // user's existing cursor and selection untouched.
      if (reason === "editor-escape" || reason === "toolbar-toggle") {
        return;
      }
      if (!isEditing) {
        (readTextRef.current ?? containerRef.current)?.focus();
        return;
      }
      const editor = editorRef.current;
      if (!editor || editor.disabled) {
        return;
      }
      editor.focus();
      if (
        reason === "bar-escape" &&
        closingMatch &&
        closingMatch.start >= 0 &&
        closingMatch.end <= editor.value.length
      ) {
        editor.setSelectionRange(closingMatch.start, closingMatch.end);
      }
    },
    [containerRef, editorRef, isEditing, readTextRef],
  );

  return useTextDocumentFind({
    containerRef,
    disabled: !params.ready,
    documentKey: useContext(DocumentContext),
    enabled: params.enabled,
    getSelectedText,
    onClose: handleClose,
    text: params.text,
    toolbarActionId: params.toolbarActionId,
  });
}
