import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useReducer,
  useState,
} from "react";
import {
  CaretDownIcon,
  CaretRightIcon,
} from "../../components/icons/themedIcons";
import { MiniAppInput } from "../../components/mini-app/MiniAppLayout";
import {
  MiniAppRow,
  MiniAppRowStack,
  MiniAppRowText,
} from "../../components/mini-app/rows/MiniAppRow";
import { classNames } from "../../components/shared/classNames";
import { DocumentContext } from "../../stores/documents/DocumentsProvider";
import { getAttachmentFileType } from "./attachmentFileType";
import {
  type FileDocumentDetailsDrawerState,
  INITIAL_FILE_DOCUMENT_DETAILS_DRAWER_STATE,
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

// The file name is the one editable field — renaming a file is renaming its
// document. In view mode it renders like every other row; in edit mode the row
// swaps its value text for an input that commits the rename on blur.
function FileDocumentNameRow(params: {
  compact?: boolean | undefined;
  disabled: boolean;
  isEditing: boolean;
  label: string;
  onCommit: (value: string) => void;
  value: string;
}) {
  const {
    compact = false,
    disabled,
    isEditing,
    label,
    onCommit,
    value,
  } = params;
  const inputId = useId();
  const [localValue, setLocalValue] = useState(value);
  // Re-sync on toggle too, so re-entering edit always opens on the canonical
  // name (and a reverted empty edit does not linger).
  useEffect(() => {
    setLocalValue(value);
  }, [value, isEditing]);

  if (!isEditing) {
    return (
      <FileDocumentReadRow compact={compact} label={label} value={value} />
    );
  }

  const commit = () => {
    const trimmed = localValue.trim();
    // A file must keep a name: an empty/whitespace rename reverts rather than
    // wiping the title to the "Untitled file" fallback.
    if (!disabled && trimmed !== "" && trimmed !== value) {
      onCommit(trimmed);
    } else {
      setLocalValue(value);
    }
  };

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
          value={localValue}
          onChange={(event) => setLocalValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
          onBlur={commit}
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

function initialDrawerState(
  isEditing: boolean,
): FileDocumentDetailsDrawerState {
  return isEditing
    ? { openedForEdit: true, status: "expanded" }
    : INITIAL_FILE_DOCUMENT_DETAILS_DRAWER_STATE;
}

function useFileDocumentDetailsDrawer(isEditing: boolean) {
  const activeDocument = useContext(DocumentContext);
  const [state, dispatch] = useReducer(
    transitionFileDocumentDetailsDrawer,
    isEditing,
    initialDrawerState,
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
  readonly fallbackMimeType?: string | null | undefined;
  readonly fileName: string;
  readonly isEditing: boolean;
  readonly onCommitFileName: (value: string) => void;
  readonly readFields: ReadonlyArray<FileDocumentField>;
}) {
  const {
    canWrite,
    fallbackMimeType,
    fileName,
    isEditing,
    onCommitFileName,
    readFields,
  } = params;
  const bodyId = useId();
  const drawer = useFileDocumentDetailsDrawer(isEditing);
  const summary = formatFileDetailsSummary({
    fallbackMimeType,
    fileName,
    readFields,
  });
  const CaretIcon = drawer.expanded ? CaretDownIcon : CaretRightIcon;

  return (
    <section
      aria-label="File details"
      className={classNames(
        "file-document-details",
        drawer.expanded && "file-document-details--expanded",
      )}
    >
      <div className="file-document-details-header">
        <button
          aria-controls={drawer.expanded ? bodyId : undefined}
          aria-expanded={drawer.expanded}
          className="file-document-details-toggle"
          onClick={drawer.toggle}
          type="button"
        >
          <CaretIcon
            aria-hidden
            className="file-document-details-toggle-caret"
            size={16}
          />
          <span className="file-document-details-title">Details</span>
          {!drawer.expanded && summary ? (
            <span className="file-document-details-summary">{summary}</span>
          ) : null}
        </button>
      </div>
      {drawer.expanded ? (
        <div className="file-document-details-body" id={bodyId}>
          <FileDocumentNameRow
            compact
            disabled={!canWrite}
            isEditing={isEditing}
            label="File Name"
            onCommit={onCommitFileName}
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
  if (params.compact && params.hasPreview) {
    return (
      <FileDocumentCompactDetailsDrawer
        canWrite={params.canWrite}
        fallbackMimeType={params.fallbackMimeType}
        fileName={params.fileName}
        isEditing={params.isEditing}
        onCommitFileName={params.onCommitFileName}
        readFields={params.readFields}
      />
    );
  }

  return (
    <>
      <FileDocumentNameRow
        compact={params.compact}
        disabled={!params.canWrite}
        isEditing={params.isEditing}
        label="File Name"
        onCommit={params.onCommitFileName}
        value={params.fileName}
      />
      <FileDocumentMetadataGrid
        compact={params.compact}
        readFields={params.readFields}
      />
    </>
  );
}
