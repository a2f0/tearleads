import {
  JSON_FILE_DOCUMENT_KIND,
  readJsonFileFields,
} from "@tearleads/app-domain/document-types/json-file/jsonFileDocumentDefinition";
import { useCompactRoutedMode } from "@tearleads/windowing";
import {
  type ChangeEvent,
  type RefObject,
  type UIEvent,
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
} from "react";
import { classNames } from "../../components/shared/classNames";
import {
  DocumentContext,
  useDocument,
} from "../../stores/documents/DocumentsProvider";
import { DocumentFind } from "../shared/find/DocumentFind";
import type { DocumentFindCloseReason } from "../shared/find/DocumentFindBar";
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
} from "../shared/structured/StructuredDocument";
import "./JsonFileCompact.css";
import "./JsonFileDocument.css";
import { useDebouncedJsonText } from "./useDebouncedJsonText";

type JsonFilePatch = Record<string, string>;

function JsonFileReadFields(params: {
  compact: boolean;
  fields: ReturnType<typeof readJsonFileFields>;
  find: TextDocumentFindModel;
  preRef: RefObject<HTMLPreElement | null>;
  text: string;
}) {
  const { compact, fields, find, preRef, text } = params;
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
      {compact ? null : (
        <StructuredDocumentReadFields
          fields={[
            { fieldKey: "fileName", label: "File Name", value: fileName },
          ]}
        />
      )}
      <section className="json-file-content-section">
        {compact ? null : <strong>Content</strong>}
        <DocumentFind className="json-file-find-bar" find={find} />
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
  compact: boolean;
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
    compact,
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
      {/* Always render the wrapper so rotating across the compact breakpoint
          never remounts the File Name input and drops focus/keyboard. */}
      <div className="json-file-compact-name">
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
      </div>
      <div className="json-file-content-section">
        {compact ? null : (
          <label className="json-file-content-field" htmlFor={contentInputId}>
            Content
          </label>
        )}
        <DocumentFind className="json-file-find-bar" find={find} />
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
  compactLayout?: boolean | undefined;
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
    compactLayout,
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
  const compactRoutedMode = useCompactRoutedMode();
  const compact = compactLayout ?? compactRoutedMode;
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
    <div
      className={classNames(
        "json-file-document",
        compact && "json-file-document--compact",
      )}
      ref={containerRef}
      tabIndex={-1}
    >
      {isEditing ? (
        <JsonFileEditFields
          compact={compact}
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
          compact={compact}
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
