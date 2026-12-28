import { createPortal } from "react-dom";
import { MagnifyingGlassIcon } from "../../../components/icons/themedIcons";
import { MiniAppButton } from "../../../components/mini-app/MiniAppLayout";
import {
  DocumentFindBar,
  type DocumentFindCloseReason,
} from "./DocumentFindBar";
import { useDocumentFindHeaderSlot } from "./DocumentFindScope";
import { DOCUMENT_FIND_LABELS } from "./documentFindLabels";
import type { DocumentFindOpenOptions } from "./documentFindMachine";

/** The part of a document's Find controller its bar draws and drives. */
export interface DocumentFindBarModel {
  readonly activeIndex: number;
  /** Find can open here now: its host enables it and nothing suppresses it. */
  readonly available: boolean;
  readonly close: (reason?: DocumentFindCloseReason) => void;
  readonly focusRevision: number;
  readonly isOpen: boolean;
  readonly matchCase: boolean;
  readonly matchCount: number;
  readonly next: () => void;
  readonly open: (
    initialQuery?: string,
    options?: DocumentFindOpenOptions,
  ) => void;
  readonly pending?: boolean | undefined;
  readonly previous: () => void;
  readonly query: string;
  readonly setQuery: (query: string) => void;
  readonly toggleMatchCase: () => void;
  readonly truncated?: boolean | undefined;
}

function documentFindBarProps(find: DocumentFindBarModel) {
  return {
    activeIndex: find.activeIndex,
    focusRevision: find.focusRevision,
    matchCase: find.matchCase,
    matchCount: find.matchCount,
    onClose: find.close,
    onNext: find.next,
    onPrevious: find.previous,
    onQueryChange: find.setQuery,
    onToggleMatchCase: find.toggleMatchCase,
    pending: find.pending,
    query: find.query,
    truncated: find.truncated,
  };
}

function DocumentFindHeaderToggle({
  isOpen,
  onToggle,
}: {
  readonly isOpen: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <MiniAppButton
      aria-label={DOCUMENT_FIND_LABELS.toolbarAction}
      aria-pressed={isOpen}
      className="mini-app-icon-button document-find-header-toggle"
      onClick={onToggle}
      title={DOCUMENT_FIND_LABELS.toolbarAction}
      variant="ghost"
    >
      <MagnifyingGlassIcon aria-hidden size={18} />
    </MiniAppButton>
  );
}

/**
 * Draws a document's Find bar where its host wants it: in the host header's
 * slot while Find is available or open there, or atop the document body while
 * Find is open. In a compact (mobile) header slot, the header holds a single
 * toggle button beside the menu and the bar opens atop the document body only
 * while active. `className` styles only the body bar.
 */
export function DocumentFind(props: {
  readonly className?: string | undefined;
  readonly find: DocumentFindBarModel;
}) {
  const { find } = props;
  const headerSlot = useDocumentFindHeaderSlot();
  if (headerSlot === null) {
    return find.isOpen ? (
      <DocumentFindBar
        {...documentFindBarProps(find)}
        className={props.className}
      />
    ) : null;
  }
  // An open Find keeps its controls even if it stops being available, so its
  // marks never outlive the controls that clear them.
  if (!find.available && !find.isOpen) {
    return null;
  }
  if (headerSlot.compact) {
    return (
      <>
        {headerSlot.target !== null
          ? createPortal(
              <DocumentFindHeaderToggle
                isOpen={find.isOpen}
                onToggle={() =>
                  find.isOpen ? find.close("toolbar-toggle") : find.open()
                }
              />,
              headerSlot.target,
            )
          : null}
        {find.isOpen ? (
          <DocumentFindBar
            {...documentFindBarProps(find)}
            className={props.className}
          />
        ) : null}
      </>
    );
  }
  if (headerSlot.target === null) {
    return null;
  }
  return createPortal(
    <DocumentFindBar
      {...documentFindBarProps(find)}
      header={{ isOpen: find.isOpen, onOpen: find.open }}
    />,
    headerSlot.target,
  );
}
