import {
  JSON_FILE_DOCUMENT_KIND,
  readJsonFileFields,
} from "@tearleads/app-domain/document-types/json-file/jsonFileDocumentDefinition";
import {
  type ChangeEvent,
  type RefObject,
  type UIEvent,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  DocumentContext,
  useDocument,
} from "../../stores/documents/DocumentsProvider";
import {
  DocumentFindBar,
  type DocumentFindCloseReason,
} from "../shared/find/DocumentFindBar";
import {
  HighlightedTextSpans,
  readElementSelectionText,
  useScrollToActiveFindMatch,
} from "../shared/find/HighlightedTextContent";
import type { TextMatchRange } from "../shared/find/textMatchRanges";
import {
  type TextDocumentFindModel,
  useTextDocumentFind,
} from "../shared/find/useTextDocumentFind";
import {
  StructuredDocument,
  StructuredDocumentField,
  StructuredDocumentFields,
  StructuredDocumentReadFields,
  useStructuredDocumentEditAction,
  useStructuredDocumentEditing,
} from "../shared/StructuredDocument";
import "./JsonFileDocument.css";

type JsonFilePatch = Record<string, string>;
const JSON_TEXT_COMMIT_DEBOUNCE_MS = 250;

function useDebouncedJsonText(params: {
  controlsDisabled: boolean;
  isEditing: boolean;
  onChangeText: (value: string) => void;
  text: string;
}) {
  const { controlsDisabled, isEditing, onChangeText, text } = params;
  const [draftText, setDraftText] = useState(text);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestDraftRef = useRef(text);
  const committedTextRef = useRef(text);
  const onChangeTextRef = useRef(onChangeText);
  const canCommitRef = useRef(!controlsDisabled);

  onChangeTextRef.current = onChangeText;
  canCommitRef.current = !controlsDisabled;

  const clearPendingCommit = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const commitDraft = useCallback(
    (value: string) => {
      clearPendingCommit();
      if (!canCommitRef.current || value === committedTextRef.current) {
        return;
      }

      committedTextRef.current = value;
      onChangeTextRef.current(value);
    },
    [clearPendingCommit],
  );

  const handleChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      const nextText = event.currentTarget.value;
      latestDraftRef.current = nextText;
      setDraftText(nextText);
      clearPendingCommit();
      timeoutRef.current = setTimeout(() => {
        commitDraft(nextText);
      }, JSON_TEXT_COMMIT_DEBOUNCE_MS);
    },
    [clearPendingCommit, commitDraft],
  );

  const handleBlur = useCallback(() => {
    commitDraft(latestDraftRef.current);
  }, [commitDraft]);

  useEffect(() => {
    if (!isEditing) {
      commitDraft(latestDraftRef.current);
    }
  }, [commitDraft, isEditing]);

  useEffect(() => {
    if (text === committedTextRef.current) {
      return;
    }

    clearPendingCommit();
    committedTextRef.current = text;
    latestDraftRef.current = text;
    setDraftText(text);
  }, [clearPendingCommit, text]);

  useEffect(
    () => () => {
      clearPendingCommit();
      if (
        canCommitRef.current &&
        latestDraftRef.current !== committedTextRef.current
      ) {
        onChangeTextRef.current(latestDraftRef.current);
      }
    },
    [clearPendingCommit],
  );

  return { draftText, handleBlur, handleChange };
}

function JsonFileFindBar({ find }: { find: TextDocumentFindModel }) {
  if (!find.isOpen) {
    return null;
  }
  return (
    <DocumentFindBar
      activeIndex={find.activeIndex}
      className="json-file-find-bar"
      focusRevision={find.focusRevision}
      matchCase={find.matchCase}
      matchCount={find.matchCount}
      onClose={find.close}
      onNext={find.next}
      onPrevious={find.previous}
      onQueryChange={find.setQuery}
      onToggleMatchCase={find.toggleMatchCase}
      query={find.query}
      truncated={find.truncated}
    />
  );
}

function JsonFileReadFields(params: {
  fields: ReturnType<typeof readJsonFileFields>;
  find: TextDocumentFindModel;
  preRef: RefObject<HTMLPreElement | null>;
  text: string;
}) {
  const { fields, find, preRef, text } = params;
  const fileName = fields.fileName ?? "";
  const showHighlights = find.isOpen && find.matches.length > 0;

  useScrollToActiveFindMatch({
    isOpen: find.isOpen,
    matchHostRef: preRef,
    scrollContainerRef: preRef,
    scrollRevision: find.scrollRevision,
    showHighlights,
  });

  return (
    <div className="json-file-document-fields">
      <StructuredDocumentReadFields
        fields={[{ label: "File Name", value: fileName }]}
      />
      <section className="json-file-content-section">
        <strong>Content</strong>
        <JsonFileFindBar find={find} />
        {text.trim().length === 0 ? (
          <div className="json-file-empty-state">No JSON content</div>
        ) : (
          <pre className="json-file-content-view" ref={preRef} tabIndex={-1}>
            {showHighlights ? (
              <HighlightedTextSpans
                activeIndex={find.activeIndex}
                matches={find.matches}
                text={text}
              />
            ) : (
              text
            )}
          </pre>
        )}
      </section>
    </div>
  );
}

function JsonFileEditFields(params: {
  contentInputId: string;
  controlsDisabled: boolean;
  draftText: string;
  editorRef: RefObject<HTMLTextAreaElement | null>;
  fields: ReturnType<typeof readJsonFileFields>;
  fileNameInputId: string;
  find: TextDocumentFindModel;
  handleBlur: () => void;
  handleChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  onChangeFields: (patch: JsonFilePatch) => void;
  ready: boolean;
}) {
  const {
    contentInputId,
    controlsDisabled,
    draftText,
    editorRef,
    fields,
    fileNameInputId,
    find,
    handleBlur,
    handleChange,
    onChangeFields,
    ready,
  } = params;
  const fileName = fields.fileName ?? "";
  const backdropRef = useRef<HTMLDivElement>(null);
  const showBackdrop = find.isOpen && find.matches.length > 0;

  const handleScroll = useCallback((event: UIEvent<HTMLTextAreaElement>) => {
    const backdrop = backdropRef.current;
    if (!backdrop) {
      return;
    }
    backdrop.scrollTop = event.currentTarget.scrollTop;
    backdrop.scrollLeft = event.currentTarget.scrollLeft;
  }, []);

  useScrollToActiveFindMatch({
    isOpen: find.isOpen,
    matchHostRef: backdropRef,
    mirrorContainerRef: backdropRef,
    scrollContainerRef: editorRef,
    scrollRevision: find.scrollRevision,
    showHighlights: showBackdrop,
    syncKey: draftText,
  });

  return (
    <div className="json-file-document-fields">
      <StructuredDocumentFields>
        <StructuredDocumentField inputId={fileNameInputId} label="File Name">
          <input
            id={fileNameInputId}
            aria-label="JSON file name"
            value={fileName}
            onChange={(event) =>
              onChangeFields({ fileName: event.target.value })
            }
            placeholder={ready ? "data.json" : "Loading..."}
            disabled={controlsDisabled}
            autoComplete="off"
          />
        </StructuredDocumentField>
      </StructuredDocumentFields>
      <div className="json-file-content-section">
        <label className="json-file-content-field" htmlFor={contentInputId}>
          Content
        </label>
        <JsonFileFindBar find={find} />
        <div className="json-file-content-stage">
          {showBackdrop ? (
            <div
              aria-hidden="true"
              className="json-file-content-backdrop document-find-backdrop"
              ref={backdropRef}
            >
              <HighlightedTextSpans
                activeIndex={find.activeIndex}
                matches={find.matches}
                text={draftText}
                trailingNewlineSentinel
              />
            </div>
          ) : null}
          <textarea
            id={contentInputId}
            aria-label="JSON content"
            className="json-file-content-textarea"
            ref={editorRef}
            value={draftText}
            onChange={handleChange}
            onBlur={handleBlur}
            onScroll={handleScroll}
            placeholder={ready ? "{}" : "Loading..."}
            disabled={controlsDisabled}
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
          />
        </div>
      </div>
    </div>
  );
}

function useJsonFileFindController(params: {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly editorRef: RefObject<HTMLTextAreaElement | null>;
  readonly isEditing: boolean;
  readonly preRef: RefObject<HTMLPreElement | null>;
  readonly ready: boolean;
  readonly searchableText: string;
}): TextDocumentFindModel {
  const { containerRef, editorRef, isEditing, preRef, ready, searchableText } =
    params;
  const activeDocument = useContext(DocumentContext);

  const getSelectedText = useCallback((): string | null => {
    if (!isEditing) {
      return readElementSelectionText(preRef.current);
    }
    const editor = editorRef.current;
    if (!editor || document.activeElement !== editor) {
      return null;
    }
    const start = editor.selectionStart ?? 0;
    const end = editor.selectionEnd ?? 0;
    return end > start ? editor.value.slice(start, end) : null;
  }, [editorRef, isEditing, preRef]);

  const handleClose = useCallback(
    (closingMatch: TextMatchRange | null, reason: DocumentFindCloseReason) => {
      if (reason === "editor-escape" || reason === "toolbar-toggle") {
        return;
      }
      if (!isEditing) {
        (preRef.current ?? containerRef.current)?.focus();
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
    [containerRef, editorRef, isEditing, preRef],
  );

  return useTextDocumentFind({
    containerRef,
    disabled: !ready,
    documentKey: activeDocument,
    getSelectedText,
    onClose: handleClose,
    text: searchableText,
    toolbarActionId: "json-file-document-find",
  });
}

export function JsonFileFields(params: {
  contentInputId: string;
  disabled?: boolean | undefined;
  fields: ReturnType<typeof readJsonFileFields>;
  fileNameInputId: string;
  isEditing?: boolean | undefined;
  onChangeFields: (patch: JsonFilePatch) => void;
  onChangeText: (value: string) => void;
  onToggleEditing: () => void;
  ready: boolean;
  text: string | null | undefined;
}) {
  const {
    contentInputId,
    disabled = false,
    fields,
    fileNameInputId,
    isEditing = false,
    onChangeFields,
    onChangeText,
    onToggleEditing,
    ready,
    text,
  } = params;
  const controlsDisabled = disabled || !ready;
  useStructuredDocumentEditAction({
    disabled: controlsDisabled,
    id: "json-file-document-toggle-edit",
    isEditing,
    onToggleEditing,
  });
  const safeText = text ?? "";
  const containerRef = useRef<HTMLDivElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const { draftText, handleBlur, handleChange } = useDebouncedJsonText({
    controlsDisabled,
    isEditing,
    onChangeText,
    text: safeText,
  });
  const find = useJsonFileFindController({
    containerRef,
    editorRef,
    isEditing,
    preRef,
    ready,
    searchableText: isEditing ? draftText : safeText,
  });

  return (
    <div ref={containerRef} tabIndex={-1}>
      {isEditing ? (
        <JsonFileEditFields
          contentInputId={contentInputId}
          controlsDisabled={controlsDisabled}
          draftText={draftText}
          editorRef={editorRef}
          fields={fields}
          fileNameInputId={fileNameInputId}
          find={find}
          handleBlur={handleBlur}
          handleChange={handleChange}
          onChangeFields={onChangeFields}
          ready={ready}
        />
      ) : (
        <JsonFileReadFields
          fields={fields}
          find={find}
          preRef={preRef}
          text={safeText}
        />
      )}
    </div>
  );
}

export function JsonFileDocument(params: {
  initialEditing?: boolean | undefined;
}) {
  const {
    canWrite,
    ready,
    setStructuredFields,
    setText,
    structuredFields,
    text,
  } = useDocument();
  const fields = useMemo(
    () => readJsonFileFields(structuredFields),
    [structuredFields],
  );
  const fileNameInputId = useId();
  const contentInputId = useId();
  const [isEditing, , toggleEditing] = useStructuredDocumentEditing(
    canWrite,
    params.initialEditing,
  );
  return (
    <StructuredDocument
      findEnabled={false}
      fields={
        <JsonFileFields
          contentInputId={contentInputId}
          disabled={!ready || !canWrite}
          fields={fields}
          fileNameInputId={fileNameInputId}
          isEditing={isEditing && canWrite}
          onToggleEditing={toggleEditing}
          onChangeFields={(patch) => {
            if (canWrite) {
              void setStructuredFields(JSON_FILE_DOCUMENT_KIND, patch);
            }
          }}
          onChangeText={(value) => {
            if (canWrite) {
              void setText(value);
            }
          }}
          ready={ready}
          text={text}
        />
      }
    />
  );
}
