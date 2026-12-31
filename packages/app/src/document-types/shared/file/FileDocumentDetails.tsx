import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useReducer,
  useRef,
  useState,
} from "react";
import { MiniAppInput } from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppRow,
  MiniAppRowStack,
  MiniAppRowText,
} from "../../../components/mini-app/rows/MiniAppRow";
import { classNames } from "../../../components/shared/classNames";
import { DocumentContext } from "../../../stores/documents/DocumentsProvider";
import { getAttachmentFileType } from "../attachmentFileType";
import { CompactDrawerToggle } from "../CompactDrawerToggle";
import {
  initialFileDocumentDetailsDrawerState,
  transitionFileDocumentDetailsDrawer,
} from "./fileDocumentDetailsDrawerMachine";
import type { FileDocumentField } from "./fileDocumentReadFields";
import "./FileDocumentCompact.css";

const FILE_DOCUMENT_EMPTY_VALUE = "—";

// A metadata field is rendered, never an input: size, MIME type, and the like
// are derived from the uploaded bytes and are not user-editable.
function FileDocumentReadRow(
  params: FileDocumentField & { readonly compact?: boolean | undefined },
) {
  const trimmed = params.value.trim();
  return (
    <MiniAppRow density={params.compact ? "compact" : "roomy"}>
      <MiniAppRowStack>
        <strong>{params.label}</strong>
        <MiniAppRowText muted title={trimmed.length > 0 ? trimmed : undefined}>
          {trimmed.length > 0 ? params.value : FILE_DOCUMENT_EMPTY_VALUE}
        </MiniAppRowText>
      </MiniAppRowStack>
    </MiniAppRow>
  );
}

interface FileNameDraft {
  readonly onChange: (value: string) => void;
  readonly onCommit: () => void;
  readonly value: string;
}

// Holds the in-progress rename in FileDocumentDetailsSection so rotating a
// phone (flipping `compact`) or receiving preview bytes mid-edit (flipping
// `hasPreview`) does not lose an uncommitted draft when the row moves between
// the compact drawer and the inline layout. Also commits a dirty draft when
// exiting edit mode so tapping Done after an unfocused remount never drops it,
// while tracking the last committed value to prevent double commits.
function useFileNameDraft(params: {
  readonly disabled: boolean;
  readonly isEditing: boolean;
  readonly onCommit: (value: string) => void;
  readonly value: string;
}): FileNameDraft {
  const { disabled, isEditing, onCommit, value } = params;
  const activeDocument = useContext(DocumentContext);
  const [localValue, setLocalValue] = useState(value);
  const draftRef = useRef(value);
  const committedRef = useRef(value);
  const disabledRef = useRef(disabled);
  const onCommitRef = useRef(onCommit);
  const prevDocumentRef = useRef(activeDocument);
  const prevIsEditingRef = useRef(isEditing);
  const prevValueRef = useRef(value);

  disabledRef.current = disabled;
  onCommitRef.current = onCommit;

  const updateLocal = useCallback((next: string) => {
    draftRef.current = next;
    setLocalValue(next);
  }, []);

  const commitDraft = useCallback(() => {
    const trimmed = draftRef.current.trim();
    // A file must keep a name: an empty/whitespace rename reverts rather than
    // wiping the title to the "Untitled file" fallback.
    if (
      !disabledRef.current &&
      trimmed !== "" &&
      trimmed !== committedRef.current
    ) {
      committedRef.current = trimmed;
      updateLocal(trimmed);
      onCommitRef.current(trimmed);
      return;
    }
    updateLocal(committedRef.current);
  }, [updateLocal]);

  useEffect(() => {
    const documentChanged = !Object.is(prevDocumentRef.current, activeDocument);
    const exitedEditing = prevIsEditingRef.current && !isEditing;
    const enteredEditing = !prevIsEditingRef.current && isEditing;
    const valueChanged = prevValueRef.current !== value;

    prevDocumentRef.current = activeDocument;
    prevIsEditingRef.current = isEditing;
    prevValueRef.current = value;

    if (documentChanged) {
      committedRef.current = value;
      updateLocal(value);
      return;
    }
    if (exitedEditing) {
      commitDraft();
      return;
    }
    if (valueChanged || enteredEditing) {
      committedRef.current = value;
      updateLocal(value);
    }
  }, [activeDocument, commitDraft, isEditing, updateLocal, value]);

  return {
    onChange: updateLocal,
    onCommit: commitDraft,
    value: localValue,
  };
}

// The file name is the one editable field — renaming a file is renaming its
// document. In view mode it renders like every other row; in edit mode the row
// swaps its value text for an input that commits the rename on blur.
function FileDocumentNameRow(params: {
  compact?: boolean | undefined;
  disabled: boolean;
  draft: FileNameDraft;
  isEditing: boolean;
  label: string;
  value: string;
}) {
  const { compact = false, disabled, draft, isEditing, label, value } = params;
  const inputId = useId();

  if (!isEditing) {
    return (
      <FileDocumentReadRow compact={compact} label={label} value={value} />
    );
  }

  return (
    <MiniAppRow density={compact ? "compact" : "roomy"}>
      <MiniAppRowStack>
        <label htmlFor={inputId}>
          <strong>{label}</strong>
        </label>
        <MiniAppInput
          id={inputId}
          aria-label={label}
          disabled={disabled}
          value={draft.value}
          onChange={(event) => draft.onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
          onBlur={draft.onCommit}
        />
      </MiniAppRowStack>
    </MiniAppRow>
  );
}

function readFieldValue(
  readFields: ReadonlyArray<FileDocumentField>,
  label: string,
): string {
  return readFields.find((field) => field.label === label)?.value.trim() ?? "";
}

function formatPagesSummary(raw: string): string | null {
  if (raw.length === 0) return null;
  const count = Number(raw);
  if (Number.isFinite(count) && count > 0) {
    return count === 1 ? "1 page" : `${count} pages`;
  }
  return raw;
}

/**
 * Concise single-line summary for the collapsed mobile details bar, e.g.
 * "PDF · 1.2 MB · 12 pages", "Image · 420 kB · 1536 × 1024", or "Audio · 3:07".
 */
export function formatFileDetailsSummary(params: {
  readonly fallbackMimeType?: string | null | undefined;
  readonly fileName: string;
  readonly readFields: ReadonlyArray<FileDocumentField>;
}): string | null {
  const { fallbackMimeType, fileName, readFields } = params;
  const mimeType =
    readFieldValue(readFields, "File Type") || (fallbackMimeType?.trim() ?? "");
  const size = readFieldValue(readFields, "Size");
  const pages = formatPagesSummary(readFieldValue(readFields, "Pages"));
  const duration = readFieldValue(readFields, "Duration");
  const dimensions = readFieldValue(readFields, "Dimensions");
  const primaryMetric = pages ?? (duration || dimensions || null);
  const parts: string[] = [];

  if (mimeType.length > 0 || fileName.trim().length > 0) {
    parts.push(getAttachmentFileType({ mimeType, name: fileName }).kind);
  }
  if (size.length > 0) {
    parts.push(size);
  }
  if (primaryMetric) {
    parts.push(primaryMetric);
  }

  return parts.length > 0 ? parts.join(" · ") : null;
}

function useFileDocumentDetailsDrawer(isEditing: boolean) {
  const activeDocument = useContext(DocumentContext);
  const [state, dispatch] = useReducer(
    transitionFileDocumentDetailsDrawer,
    isEditing,
    initialFileDocumentDetailsDrawerState,
  );
  const [tracked, setTracked] = useState({
    document: activeDocument,
    isEditing,
  });

  if (!Object.is(tracked.document, activeDocument)) {
    setTracked({ document: activeDocument, isEditing });
    dispatch({ type: "document-switched" });
    if (isEditing) {
      dispatch({ type: "editing-started" });
    }
  } else if (tracked.isEditing !== isEditing) {
    setTracked({ document: activeDocument, isEditing });
    dispatch({ type: isEditing ? "editing-started" : "editing-ended" });
  }

  const toggle = useCallback(() => {
    dispatch({ type: "toggled" });
  }, []);

  return { expanded: state.status === "expanded", toggle };
}

function FileDocumentMetadataGrid(params: {
  readonly compact: boolean;
  readonly readFields: ReadonlyArray<FileDocumentField>;
}) {
  return (
    <div
      className={classNames(
        "file-document-metadata",
        params.compact && "file-document-metadata--compact",
      )}
    >
      {params.readFields.map((field) => (
        <FileDocumentReadRow
          key={field.label}
          compact={params.compact}
          label={field.label}
          value={field.value}
        />
      ))}
    </div>
  );
}

function FileDocumentCompactDetailsDrawer(params: {
  readonly canWrite: boolean;
  readonly draft: FileNameDraft;
  readonly fallbackMimeType?: string | null | undefined;
  readonly fileName: string;
  readonly isEditing: boolean;
  readonly readFields: ReadonlyArray<FileDocumentField>;
}) {
  const { canWrite, draft, fallbackMimeType, fileName, isEditing, readFields } =
    params;
  const bodyId = useId();
  const drawer = useFileDocumentDetailsDrawer(isEditing);
  const summary = formatFileDetailsSummary({
    fallbackMimeType,
    fileName,
    readFields,
  });

  return (
    <section
      aria-label="File details"
      className={classNames(
        "file-document-details",
        drawer.expanded && "file-document-details--expanded",
      )}
    >
      <div className="file-document-details-header">
        <CompactDrawerToggle
          className="file-document-details-toggle"
          controlsId={bodyId}
          expanded={drawer.expanded}
          onToggle={drawer.toggle}
        >
          <span className="file-document-details-title">Details</span>
          {!drawer.expanded && summary ? (
            <span className="file-document-details-summary">{summary}</span>
          ) : null}
        </CompactDrawerToggle>
      </div>
      {drawer.expanded ? (
        <div className="file-document-details-body" id={bodyId}>
          <FileDocumentNameRow
            compact
            disabled={!canWrite}
            draft={draft}
            isEditing={isEditing}
            label="File Name"
            value={fileName}
          />
          <FileDocumentMetadataGrid compact readFields={readFields} />
        </div>
      ) : null}
    </section>
  );
}

/**
 * Renders the file's renameable name and derived metadata.
 *
 * On desktop and tablet, rows sit directly under the preview. On compact
 * mobile with a preview, they collapse into a single-row footer bar so the
 * PDF, photo, video, audio player, or text file owns the screen; files with no
 * preview render compact inline rows directly so the pane stays informative.
 */
export function FileDocumentDetailsSection(params: {
  readonly canWrite: boolean;
  readonly compact: boolean;
  readonly fallbackMimeType?: string | null | undefined;
  readonly fileName: string;
  readonly hasPreview: boolean;
  readonly isEditing: boolean;
  readonly onCommitFileName: (value: string) => void;
  readonly readFields: ReadonlyArray<FileDocumentField>;
}) {
  const draft = useFileNameDraft({
    disabled: !params.canWrite,
    isEditing: params.isEditing,
    onCommit: params.onCommitFileName,
    value: params.fileName,
  });

  if (params.compact && params.hasPreview) {
    return (
      <FileDocumentCompactDetailsDrawer
        canWrite={params.canWrite}
        draft={draft}
        fallbackMimeType={params.fallbackMimeType}
        fileName={params.fileName}
        isEditing={params.isEditing}
        readFields={params.readFields}
      />
    );
  }

  return (
    <>
      <FileDocumentNameRow
        compact={params.compact}
        disabled={!params.canWrite}
        draft={draft}
        isEditing={params.isEditing}
        label="File Name"
        value={params.fileName}
      />
      <FileDocumentMetadataGrid
        compact={params.compact}
        readFields={params.readFields}
      />
    </>
  );
}
