import { createPortal } from "react-dom";
import {
  DocumentFindBar,
  type DocumentFindCloseReason,
} from "./DocumentFindBar";
import { useDocumentFindHeaderSlot } from "./DocumentFindScope";

/** The part of a document's Find controller its bar draws and drives. */
export interface DocumentFindBarModel {
  readonly activeIndex: number;
  /** Find can open here now: enabled, not suppressed, and its content ready. */
  readonly available: boolean;
  readonly close: (reason?: DocumentFindCloseReason) => void;
  readonly focusRevision: number;
  readonly isOpen: boolean;
  readonly matchCase: boolean;
  readonly matchCount: number;
  readonly next: () => void;
  readonly open: (initialQuery?: string) => void;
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

/**
 * Draws a document's Find bar where its host wants it: in the host header's
 * slot for as long as Find is available there, or atop the document body while
 * Find is open. `className` styles only the body bar.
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
  if (!find.available || headerSlot.target === null) {
    return null;
  }
  return createPortal(
    <DocumentFindBar
      {...documentFindBarProps(find)}
      isOpen={find.isOpen}
      onActivate={() => find.open()}
      placement="header"
    />,
    headerSlot.target,
  );
}
