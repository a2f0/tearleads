import "pdfjs-dist/legacy/web/pdf_viewer.css";
import "./PdfInlineViewer.css";
import { type KeyboardEvent, useRef } from "react";
import {
  MagnifyingGlassIcon,
  MinusIcon,
  PlusIcon,
} from "../../../components/icons/themedIcons";
import {
  MiniAppButton,
  MiniAppInput,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import { DocumentFind } from "../find/DocumentFind";
import { useDocumentFindHeaderSlot } from "../find/DocumentFindScope";
import { DOCUMENT_FIND_LABELS } from "../find/documentFindLabels";
import type { PdfFindMatchesUpdate } from "./pdfFindBridge";
import {
  type PdfDocumentFindModel,
  usePdfDocumentFind,
} from "./usePdfDocumentFind";
import { usePdfInlineViewer } from "./usePdfInlineViewer";

interface PdfInlineViewerProps {
  bytes: Uint8Array<ArrayBuffer>;
  fileName: string;
  onOpenExternal: (() => void) | null;
}

type PdfInlineViewerState = ReturnType<typeof usePdfInlineViewer>;

function PdfInlineToolbar(params: {
  readonly canFind: boolean;
  readonly find: PdfDocumentFindModel;
  readonly onOpenExternal: (() => void) | null;
  readonly viewer: PdfInlineViewerState;
}) {
  const { canFind, find, onOpenExternal, viewer } = params;
  // A host header that holds the Find box makes this toggle redundant.
  const findInHeader = useDocumentFindHeaderSlot() !== null;
  const statusLabel = viewer.pageCount
    ? `${viewer.pageNumber} / ${viewer.pageCount}`
    : viewer.error
      ? "PDF preview unavailable"
      : viewer.passwordPrompt
        ? "Password required"
        : "Loading PDF...";

  return (
    <div className="file-document-pdf-toolbar">
      <span className="file-document-pdf-page-count">{statusLabel}</span>
      {findInHeader ? null : (
        <MiniAppButton
          aria-label={DOCUMENT_FIND_LABELS.toolbarAction}
          aria-pressed={find.isOpen}
          className="icon-button"
          disabled={!canFind}
          onClick={find.toggle}
          title={DOCUMENT_FIND_LABELS.toolbarAction}
        >
          <MagnifyingGlassIcon aria-hidden size={18} />
        </MiniAppButton>
      )}
      <MiniAppButton
        aria-label="Zoom out"
        className="icon-button"
        disabled={!viewer.pageCount}
        title="Zoom out"
        onClick={() => viewer.zoom(0.8)}
      >
        <MinusIcon aria-hidden size={18} />
      </MiniAppButton>
      <MiniAppButton disabled={!viewer.pageCount} onClick={viewer.fitWidth}>
        Fit width
      </MiniAppButton>
      <MiniAppButton
        aria-label="Zoom in"
        className="icon-button"
        disabled={!viewer.pageCount}
        title="Zoom in"
        onClick={() => viewer.zoom(1.25)}
      >
        <PlusIcon aria-hidden size={18} />
      </MiniAppButton>
      {onOpenExternal ? (
        <MiniAppButton onClick={onOpenExternal}>Open externally</MiniAppButton>
      ) : null}
    </div>
  );
}

function PdfPasswordForm({
  viewer,
}: {
  readonly viewer: PdfInlineViewerState;
}) {
  const prompt = viewer.passwordPrompt;
  if (!prompt) {
    return null;
  }
  return (
    <form
      className="file-document-pdf-password"
      onSubmit={(event) => {
        event.preventDefault();
        const value = viewer.password;
        viewer.setPassword("");
        prompt.submit(value);
      }}
    >
      <span className="file-document-pdf-password-message">
        {prompt.incorrect
          ? "Incorrect PDF password. Try again."
          : "This PDF requires a password."}
      </span>
      <MiniAppInput
        aria-label="PDF password"
        autoComplete="off"
        onChange={(event) => viewer.setPassword(event.target.value)}
        required
        type="password"
        value={viewer.password}
      />
      <MiniAppButton type="submit">Unlock</MiniAppButton>
      <MiniAppButton onClick={prompt.cancel}>Cancel</MiniAppButton>
    </form>
  );
}

function handlePdfWidgetEscape(
  event: KeyboardEvent<HTMLElement>,
  find: PdfDocumentFindModel,
): void {
  if (
    !find.isOpen ||
    event.nativeEvent.isComposing ||
    event.defaultPrevented ||
    event.key !== "Escape" ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  ) {
    return;
  }
  // Close PDF Find before any enclosing preview modal's document-level Escape
  // listener (`useModalEscapeAndFocusRestore`) dismisses the whole modal.
  event.preventDefault();
  event.stopPropagation();
  find.close("editor-escape");
}

export default function PdfInlineViewer({
  bytes,
  fileName,
  onOpenExternal,
}: PdfInlineViewerProps) {
  const widgetRef = useRef<HTMLElement>(null);
  const onFindMatchesUpdateRef = useRef<
    ((update: PdfFindMatchesUpdate) => void) | undefined
  >(undefined);
  const viewer = usePdfInlineViewer(bytes, {
    onFindMatchesUpdate: (update) => onFindMatchesUpdateRef.current?.(update),
  });
  const canFind = viewer.pageCount > 0 && viewer.passwordPrompt === null;
  const { find, handleFindMatchesUpdate } = usePdfDocumentFind({
    containerRef: widgetRef,
    disabled: !canFind,
    documentKey: bytes,
    eventBusRef: viewer.eventBusRef,
    pagesRef: viewer.pagesRef,
    viewportRef: viewer.containerRef,
  });
  onFindMatchesUpdateRef.current = handleFindMatchesUpdate;

  return (
    <section
      aria-label={fileName}
      className="file-document-pdf-widget"
      onKeyDown={(event) => handlePdfWidgetEscape(event, find)}
      ref={widgetRef}
    >
      <PdfInlineToolbar
        canFind={canFind}
        find={find}
        onOpenExternal={onOpenExternal}
        viewer={viewer}
      />
      <DocumentFind find={find} />
      <PdfPasswordForm viewer={viewer} />
      <div className="file-document-pdf-viewport">
        <div
          className="file-document-pdf-pages"
          ref={viewer.containerRef}
          tabIndex={-1}
        >
          <div className="pdfViewer" ref={viewer.pagesRef} />
          {viewer.error ? (
            <MiniAppStatus tone="error">{viewer.error}</MiniAppStatus>
          ) : null}
        </div>
      </div>
    </section>
  );
}
