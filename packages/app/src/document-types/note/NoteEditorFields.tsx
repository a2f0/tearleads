import type { DocumentAttachment } from "@tearleads/client-sdk";
import { useCompactRoutedMode } from "@tearleads/windowing";
import {
  type ChangeEvent,
  type DragEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { classNames } from "../../components/shared/classNames";
import { DocumentContext } from "../../stores/documents/DocumentsProvider";
import type { AttachmentPreviewNoticeSource } from "../shared/AttachmentPreviewNotice";
import { DocumentFind } from "../shared/find/DocumentFind";
import type { DocumentFindCloseReason } from "../shared/find/DocumentFindBar";
import { readElementSelectionText } from "../shared/find/HighlightedTextContent";
import type { TextMatchRange } from "../shared/find/textMatchRanges";
import { useTextDocumentFind } from "../shared/find/useTextDocumentFind";
import { NoteAttachmentOverlay } from "./NoteAttachmentPreview";
import {
  type NoteAttachmentImageUrlBySlotId,
  type NoteAttachmentStatusBySlotId,
  NoteAttachmentsPanel,
  type NoteDropzoneElement,
} from "./NoteAttachmentsPanel";
import { NoteBody } from "./NoteBody";
import "./NoteDocument.css";
import {
  INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE,
  transitionNoteAttachmentsDrawer,
} from "./noteAttachmentsDrawerMachine";
import { RemoveAttachmentConfirmationDialog } from "./RemoveAttachmentConfirmationDialog";

type NoteHandleSelectedFiles = (fileList: FileList | null) => void;

// Gates attachment removal behind a confirm dialog: the trash buttons only
// stage a pending slot, and the destructive store edit runs on confirm. The
// pending attachment is derived from the live list so a remote merge that drops
// the file also dismisses the prompt (never confirming a missing attachment).
function useRemoveAttachmentConfirmation(
  attachments: readonly DocumentAttachment[],
  removeAttachment: (slotId: string) => void,
) {
  const [pendingRemovalSlotId, setPendingRemovalSlotId] = useState<
    string | null
  >(null);

  const pendingRemovalAttachment =
    pendingRemovalSlotId === null
      ? null
      : (attachments.find(
          (attachment) => attachment.slotId === pendingRemovalSlotId,
        ) ?? null);

  // Adjust state during render (React's recommended pattern over an effect) so
  // the prompt drops in the same commit its attachment vanishes — no extra
  // paint, no flash of an empty dialog.
  if (pendingRemovalSlotId !== null && pendingRemovalAttachment === null) {
    setPendingRemovalSlotId(null);
  }

  const requestRemoveAttachment = useCallback((slotId: string) => {
    setPendingRemovalSlotId(slotId);
  }, []);

  const cancelRemoveAttachment = useCallback(() => {
    setPendingRemovalSlotId(null);
  }, []);

  const confirmRemoveAttachment = useCallback(() => {
    if (pendingRemovalSlotId !== null) {
      removeAttachment(pendingRemovalSlotId);
    }
    setPendingRemovalSlotId(null);
  }, [removeAttachment, pendingRemovalSlotId]);

  return {
    pendingRemovalAttachment,
    requestRemoveAttachment,
    cancelRemoveAttachment,
    confirmRemoveAttachment,
  };
}

// The shared hidden file input that the panel's Upload button clicks (via
// fileInputRef). Kept multiple/unfiltered so a note can gather several files of
// any type at once. Clearing the value after each change lets re-selecting the
// same file fire onChange again; a read-only note just resets without attaching.
function NoteAttachmentFileInput({
  canAttach,
  fileInputId,
  fileInputRef,
  handleSelectedFiles,
  ready,
  readOnly,
}: {
  canAttach: boolean;
  fileInputId: string;
  fileInputRef: RefObject<HTMLInputElement | null>;
  handleSelectedFiles: NoteHandleSelectedFiles;
  ready: boolean;
  readOnly: boolean;
}) {
  function handleInputChange(event: ChangeEvent<HTMLInputElement>) {
    if (readOnly) {
      event.currentTarget.value = "";
      return;
    }

    handleSelectedFiles(event.currentTarget.files);
    event.currentTarget.value = "";
  }

  return (
    <input
      id={fileInputId}
      ref={fileInputRef}
      className="note-document-file-input"
      type="file"
      multiple
      disabled={!ready || !canAttach || readOnly}
      onChange={handleInputChange}
    />
  );
}

function useNoteFindController(params: {
  readonly editorRef: RefObject<HTMLTextAreaElement | null>;
  readonly readOnly: boolean;
  readonly readOnlyBodyRef: RefObject<HTMLElement | null>;
  readonly ready: boolean;
  readonly surfaceRef: RefObject<HTMLDivElement | null>;
  readonly text: string;
}) {
  const { editorRef, readOnly, readOnlyBodyRef, ready, surfaceRef, text } =
    params;
  const activeDocument = useContext(DocumentContext);

  const getSelectedNoteText = useCallback((): string | null => {
    if (readOnly) {
      return readElementSelectionText(readOnlyBodyRef.current);
    }
    const editor = editorRef.current;
    if (!editor || document.activeElement !== editor) {
      return null;
    }
    const start = editor.selectionStart ?? 0;
    const end = editor.selectionEnd ?? 0;
    return end > start ? editor.value.slice(start, end) : null;
  }, [editorRef, readOnly, readOnlyBodyRef]);

  const handleFindClose = useCallback(
    (closingMatch: TextMatchRange | null, reason: DocumentFindCloseReason) => {
      // Closing from inside the editor or via the toolbar toggle leaves the
      // user's existing cursor and selection untouched.
      if (reason === "editor-escape" || reason === "toolbar-toggle") {
        return;
      }
      if (readOnly) {
        readOnlyBodyRef.current?.focus();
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
    [editorRef, readOnly, readOnlyBodyRef],
  );

  const find = useTextDocumentFind({
    containerRef: surfaceRef,
    disabled: !ready,
    documentKey: activeDocument,
    getSelectedText: getSelectedNoteText,
    onClose: handleFindClose,
    text,
    toolbarActionId: "note-document-find",
  });
  const bodyFind = useMemo(
    () => ({
      activeIndex: find.activeIndex,
      isOpen: find.isOpen,
      matches: find.matches,
      scrollRevision: find.scrollRevision,
    }),
    [find.activeIndex, find.isOpen, find.matches, find.scrollRevision],
  );

  return { bodyFind, find };
}

interface NoteEditorFieldsProps {
  attachments: ReadonlyArray<DocumentAttachment>;
  attachmentsAddedRevision?: number | undefined;
  attachmentStatusBySlotId: NoteAttachmentStatusBySlotId;
  attachmentStorageKeyBySlotId: Readonly<Record<string, string>>;
  canAttach: boolean;
  compactLayout?: boolean | undefined;
  dragActive: boolean;
  fileInputId: string;
  fileInputRef: RefObject<HTMLInputElement | null>;
  handleDownloadAttachment: (slotId: string) => void;
  handleDragEnter: (event: DragEvent<NoteDropzoneElement>) => void;
  handleDragLeave: (event: DragEvent<NoteDropzoneElement>) => void;
  handleDragOver: (event: DragEvent<NoteDropzoneElement>) => void;
  handleDrop: (event: DragEvent<NoteDropzoneElement>) => void;
  handleRemoveAttachment: (slotId: string) => void;
  handleSelectBlob?: (() => void) | undefined;
  handleSelectedFiles: NoteHandleSelectedFiles;
  imageUrlBySlotId: NoteAttachmentImageUrlBySlotId;
  previewNotice?: AttachmentPreviewNoticeSource | undefined;
  ready: boolean;
  readOnly: boolean;
  setText: (text: string) => void;
  syncing: boolean;
  text: string;
  toolbar?: ReactNode | undefined;
}

function useNoteAttachmentPreview(
  attachments: ReadonlyArray<DocumentAttachment>,
) {
  const [previewSlotId, setPreviewSlotId] = useState<string | null>(null);
  const previewAttachment =
    previewSlotId === null
      ? null
      : (attachments.find(
          (attachment) => attachment.slotId === previewSlotId,
        ) ?? null);

  // Close the preview if its attachment disappears (removed here or via a
  // remote merge) so the overlay never lingers over a missing file.
  useEffect(() => {
    if (previewSlotId !== null && previewAttachment === null) {
      setPreviewSlotId(null);
    }
  }, [previewSlotId, previewAttachment]);

  const closePreview = useCallback(() => setPreviewSlotId(null), []);
  return { closePreview, openPreview: setPreviewSlotId, previewAttachment };
}

function NoteEditorOverlays(params: {
  readonly attachmentStorageKeyBySlotId: Readonly<Record<string, string>>;
  readonly cancelRemoveAttachment: () => void;
  readonly confirmRemoveAttachment: () => void;
  readonly handleDownloadAttachment: (slotId: string) => void;
  readonly imageUrlBySlotId: NoteAttachmentImageUrlBySlotId;
  readonly interactive: boolean;
  readonly onClosePreview: () => void;
  readonly pendingRemovalAttachment: DocumentAttachment | null;
  readonly previewAttachment: DocumentAttachment | null;
  readonly requestRemoveAttachment: (slotId: string) => void;
}) {
  const {
    attachmentStorageKeyBySlotId,
    cancelRemoveAttachment,
    confirmRemoveAttachment,
    handleDownloadAttachment,
    imageUrlBySlotId,
    interactive,
    onClosePreview,
    pendingRemovalAttachment,
    previewAttachment,
    requestRemoveAttachment,
  } = params;

  return (
    <>
      {previewAttachment ? (
        <NoteAttachmentOverlay
          attachment={previewAttachment}
          canRemove={interactive}
          imageUrl={imageUrlBySlotId[previewAttachment.slotId]}
          storageKey={attachmentStorageKeyBySlotId[previewAttachment.slotId]}
          onClose={onClosePreview}
          onDownload={handleDownloadAttachment}
          onRemove={requestRemoveAttachment}
        />
      ) : null}
      {pendingRemovalAttachment ? (
        <RemoveAttachmentConfirmationDialog
          attachment={pendingRemovalAttachment}
          onCancel={cancelRemoveAttachment}
          onConfirm={confirmRemoveAttachment}
        />
      ) : null}
    </>
  );
}

function useNoteAttachmentsDrawer(params: {
  readonly attachmentCount: number;
  readonly attachmentsAddedRevision: number;
}) {
  const { attachmentCount, attachmentsAddedRevision } = params;
  const activeDocument = useContext(DocumentContext);
  const [state, dispatch] = useReducer(
    transitionNoteAttachmentsDrawer,
    INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE,
  );
  const [tracked, setTracked] = useState({
    addedRevision: attachmentsAddedRevision,
    count: attachmentCount,
    document: activeDocument,
  });

  if (!Object.is(tracked.document, activeDocument)) {
    setTracked({
      addedRevision: attachmentsAddedRevision,
      count: attachmentCount,
      document: activeDocument,
    });
    dispatch({ type: "document-switched" });
  } else if (
    tracked.addedRevision !== attachmentsAddedRevision ||
    tracked.count !== attachmentCount
  ) {
    const added = attachmentsAddedRevision > tracked.addedRevision;
    const cleared = tracked.count > 0 && attachmentCount === 0;
    setTracked({
      addedRevision: attachmentsAddedRevision,
      count: attachmentCount,
      document: activeDocument,
    });
    if (added) dispatch({ type: "attachments-added" });
    if (cleared) dispatch({ type: "attachments-cleared" });
  }

  const toggleExpanded = useCallback(() => {
    dispatch({ hasAttachments: attachmentCount > 0, type: "toggled" });
  }, [attachmentCount]);

  return { expanded: state.status === "expanded", toggleExpanded };
}

function useNoteEditorSurfaceState(props: NoteEditorFieldsProps) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const readOnlyBodyRef = useRef<HTMLElement>(null);
  const compactRoutedMode = useCompactRoutedMode();
  const compact = props.compactLayout ?? compactRoutedMode;
  const interactive = props.canAttach && !props.readOnly;
  const dropzoneClassName = classNames(
    "note-document-dropzone",
    compact && "note-document-dropzone--compact",
    props.dragActive && "note-document-dropzone--active",
    !interactive && "note-document-dropzone--disabled",
  );
  const { bodyFind, find } = useNoteFindController({
    editorRef,
    readOnly: props.readOnly,
    readOnlyBodyRef,
    ready: props.ready,
    surfaceRef,
    text: props.text,
  });
  const drawer = useNoteAttachmentsDrawer({
    attachmentCount: props.attachments.length,
    attachmentsAddedRevision: props.attachmentsAddedRevision ?? 0,
  });
  const handleUploadAttachment = useCallback(() => {
    props.fileInputRef.current?.click();
  }, [props.fileInputRef]);
  const preview = useNoteAttachmentPreview(props.attachments);
  const removal = useRemoveAttachmentConfirmation(
    props.attachments,
    props.handleRemoveAttachment,
  );
  return {
    bodyFind,
    compact,
    drawer,
    dropzoneClassName,
    editorRef,
    find,
    handleUploadAttachment,
    interactive,
    preview,
    readOnlyBodyRef,
    removal,
    surfaceRef,
  };
}

// Shared note editor + attachments presentation used by both the notes
// mini-app and the explorer's note document renderer. It is intentionally
// unaware of how a note is stored: callers pass the editor text plus an
// attachment value map and the drag/drop + file-input handlers, mapping their
// own model into this shape. The hidden file input lives here so the dropzone
// label can trigger it; an optional `toolbar` slot lets a caller render an
// explicit attach control wired to the same `fileInputId`. The note body is the
// primary surface (top); attachments are gathered into a panel beneath it, and
// a tile opens an enlarged preview overlay.
export function NoteEditorFields(props: NoteEditorFieldsProps) {
  const {
    bodyFind,
    compact,
    drawer,
    dropzoneClassName,
    editorRef,
    find,
    handleUploadAttachment,
    interactive,
    preview,
    readOnlyBodyRef,
    removal,
    surfaceRef,
  } = useNoteEditorSurfaceState(props);

  return (
    <>
      <div className="note-document-surface" ref={surfaceRef}>
        {props.toolbar}
        <DocumentFind find={find} />
        <div className="note-document-scroll">
          <NoteBody
            editorRef={editorRef}
            find={bodyFind}
            readOnly={props.readOnly}
            readOnlyBodyRef={readOnlyBodyRef}
            ready={props.ready}
            setText={props.setText}
            syncing={props.syncing}
            text={props.text}
          />
          <NoteAttachmentsPanel
            attachments={props.attachments}
            attachmentStatusBySlotId={props.attachmentStatusBySlotId}
            attachmentStorageKeyBySlotId={props.attachmentStorageKeyBySlotId}
            canAttach={props.canAttach}
            compact={compact}
            dropzoneClassName={dropzoneClassName}
            expanded={drawer.expanded}
            handleDragEnter={props.handleDragEnter}
            handleDragLeave={props.handleDragLeave}
            handleDragOver={props.handleDragOver}
            handleDrop={props.handleDrop}
            handleDownloadAttachment={props.handleDownloadAttachment}
            handleRemoveAttachment={removal.requestRemoveAttachment}
            imageUrlBySlotId={props.imageUrlBySlotId}
            interactive={interactive}
            onOpenAttachment={preview.openPreview}
            onSelectBlob={props.handleSelectBlob}
            onToggleExpanded={drawer.toggleExpanded}
            onUploadAttachment={handleUploadAttachment}
            previewNotice={props.previewNotice}
          />
        </div>
        <NoteAttachmentFileInput
          canAttach={props.canAttach}
          fileInputId={props.fileInputId}
          fileInputRef={props.fileInputRef}
          handleSelectedFiles={props.handleSelectedFiles}
          ready={props.ready}
          readOnly={props.readOnly}
        />
      </div>
      <NoteEditorOverlays
        attachmentStorageKeyBySlotId={props.attachmentStorageKeyBySlotId}
        cancelRemoveAttachment={removal.cancelRemoveAttachment}
        confirmRemoveAttachment={removal.confirmRemoveAttachment}
        handleDownloadAttachment={props.handleDownloadAttachment}
        imageUrlBySlotId={props.imageUrlBySlotId}
        interactive={interactive}
        onClosePreview={preview.closePreview}
        pendingRemovalAttachment={removal.pendingRemovalAttachment}
        previewAttachment={preview.previewAttachment}
        requestRemoveAttachment={removal.requestRemoveAttachment}
      />
    </>
  );
}
