import { type KeyboardEvent, type RefObject, useEffect, useRef } from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  MagnifyingGlassIcon,
  XIcon,
} from "../../../components/icons/themedIcons";
import { MiniAppInput } from "../../../components/mini-app/MiniAppLayout";
import { classNames } from "../../../components/shared/classNames";
import {
  DOCUMENT_FIND_LABELS,
  formatDocumentFindMatchCount,
} from "./documentFindLabels";
import "./DocumentFindBar.css";
import type { DocumentFindOpenOptions } from "./documentFindMachine";

export type DocumentFindCloseReason =
  "bar-close" | "bar-escape" | "editor-escape" | "toolbar-toggle";

/**
 * A bar in a host pane's header: a search box that stays while Find is closed
 * and opens it when clicked (on the last query) or typed into (on the text).
 */
export interface DocumentFindHeaderPlacement {
  readonly isOpen: boolean;
  readonly onOpen: (
    initialQuery?: string,
    options?: DocumentFindOpenOptions,
  ) => void;
}

export interface DocumentFindBarProps {
  readonly activeIndex: number;
  readonly ariaLabel?: string | undefined;
  readonly className?: string | undefined;
  readonly focusRevision: number;
  /** Absent for a bar atop the document body, drawn only while Find is open. */
  readonly header?: DocumentFindHeaderPlacement | undefined;
  readonly matchCase: boolean;
  readonly matchCount: number;
  readonly onClose: (reason?: DocumentFindCloseReason) => void;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
  readonly onQueryChange: (query: string) => void;
  readonly onToggleMatchCase: () => void;
  readonly pending?: boolean | undefined;
  readonly query: string;
  readonly showMatchCase?: boolean | undefined;
  readonly truncated?: boolean | undefined;
}

function handleFindInputKeyDown(
  event: KeyboardEvent<HTMLInputElement>,
  handlers: {
    readonly onClose: (reason?: DocumentFindCloseReason) => void;
    readonly onNext: () => void;
    readonly onPrevious: () => void;
  },
): void {
  if (event.nativeEvent.isComposing || event.defaultPrevented) {
    return;
  }
  if (
    event.key === "Enter" &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey
  ) {
    event.preventDefault();
    if (event.shiftKey) {
      handlers.onPrevious();
    } else {
      handlers.onNext();
    }
    return;
  }
  if (
    event.key === "Escape" &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey
  ) {
    event.preventDefault();
    event.stopPropagation();
    handlers.onClose("bar-escape");
  }
}

function handleFindBarKeyDown(
  event: KeyboardEvent<HTMLElement>,
  onClose: (reason?: DocumentFindCloseReason) => void,
): void {
  if (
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
  // Stop Escape at the React root bubble before document-level modal Escape
  // listeners (`useModalEscapeAndFocusRestore`) see it.
  event.preventDefault();
  event.stopPropagation();
  onClose("bar-escape");
}

function DocumentFindBarActions(params: {
  readonly hasMatches: boolean;
  readonly matchCase: boolean;
  readonly onClose: (reason?: DocumentFindCloseReason) => void;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
  readonly onToggleMatchCase: () => void;
  readonly showMatchCase: boolean;
}) {
  const {
    hasMatches,
    matchCase,
    onClose,
    onNext,
    onPrevious,
    onToggleMatchCase,
    showMatchCase,
  } = params;

  return (
    <div className="document-find-actions">
      {showMatchCase ? (
        <button
          aria-label={DOCUMENT_FIND_LABELS.matchCaseAction}
          aria-pressed={matchCase}
          className={classNames(
            "icon-button",
            "document-find-button",
            "document-find-button--case",
            matchCase && "document-find-button--pressed",
          )}
          onClick={onToggleMatchCase}
          title={DOCUMENT_FIND_LABELS.matchCaseAction}
          type="button"
        >
          {DOCUMENT_FIND_LABELS.matchCaseButtonText}
        </button>
      ) : null}
      <button
        aria-label={DOCUMENT_FIND_LABELS.previousAction}
        className="icon-button document-find-button"
        disabled={!hasMatches}
        onClick={onPrevious}
        title={DOCUMENT_FIND_LABELS.previousAction}
        type="button"
      >
        <ArrowUpIcon aria-hidden size={18} />
      </button>
      <button
        aria-label={DOCUMENT_FIND_LABELS.nextAction}
        className="icon-button document-find-button"
        disabled={!hasMatches}
        onClick={onNext}
        title={DOCUMENT_FIND_LABELS.nextAction}
        type="button"
      >
        <ArrowDownIcon aria-hidden size={18} />
      </button>
      <button
        aria-label={DOCUMENT_FIND_LABELS.closeAction}
        className="icon-button document-find-button"
        onClick={() => onClose("bar-close")}
        title={DOCUMENT_FIND_LABELS.closeAction}
        type="button"
      >
        <XIcon aria-hidden size={18} />
      </button>
    </div>
  );
}

// Enter in the closed header box opens Find on the last query, as a click does.
function handleClosedHeaderKeyDown(
  event: KeyboardEvent<HTMLInputElement>,
  header: DocumentFindHeaderPlacement,
): void {
  if (
    event.key !== "Enter" ||
    event.nativeEvent.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  ) {
    return;
  }
  event.preventDefault();
  header.onOpen();
}

function DocumentFindQueryInput(params: {
  readonly header: DocumentFindHeaderPlacement | undefined;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onClose: (reason?: DocumentFindCloseReason) => void;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
  readonly onQueryChange: (query: string) => void;
  readonly query: string;
}) {
  const { header } = params;
  // Only a closed header box: tabbing past it leaves Find closed.
  const closedHeader = header !== undefined && !header.isOpen ? header : null;
  const input = (
    <MiniAppInput
      aria-label={DOCUMENT_FIND_LABELS.inputAriaLabel}
      className="document-find-input"
      onChange={(event) => {
        if (closedHeader) {
          // Typing opens Find on the text, the caret staying where it is.
          closedHeader.onOpen(event.target.value, { focus: false });
          return;
        }
        params.onQueryChange(event.target.value);
      }}
      onClick={closedHeader ? () => closedHeader.onOpen() : undefined}
      onKeyDown={(event) => {
        if (closedHeader) {
          handleClosedHeaderKeyDown(event, closedHeader);
          return;
        }
        handleFindInputKeyDown(event, params);
      }}
      placeholder={DOCUMENT_FIND_LABELS.inputPlaceholder}
      ref={params.inputRef}
      spellCheck={false}
      type="search"
      value={params.query}
    />
  );
  if (header === undefined) {
    return input;
  }
  return (
    <span className="document-find-field">
      <MagnifyingGlassIcon
        aria-hidden="true"
        className="document-find-glyph"
        focusable="false"
        size={16}
      />
      {input}
    </span>
  );
}

// Focus and select the query whenever Find is opened or re-requested.
function useDocumentFindInputFocus(
  inputRef: RefObject<HTMLInputElement | null>,
  focusRevision: number,
): void {
  useEffect(() => {
    if (focusRevision <= 0) {
      return;
    }
    const input = inputRef.current;
    if (!input) {
      return;
    }
    input.focus();
    input.select();
  }, [focusRevision, inputRef]);
}

/**
 * Compact in-document Find bar shared across document surfaces (Notes, plain-
 * text files, PDFs, structured documents). Focuses and selects its query input
 * whenever `focusRevision` advances, steps matches on Enter / Shift+Enter, and
 * closes on Escape. In a host header it stays as a search box while Find is
 * closed.
 */
export function DocumentFindBar(props: DocumentFindBarProps) {
  const {
    activeIndex,
    ariaLabel = DOCUMENT_FIND_LABELS.barAriaLabel,
    className,
    focusRevision,
    header,
    matchCase,
    matchCount,
    onClose,
    onNext,
    onPrevious,
    onToggleMatchCase,
    pending = false,
    query,
    showMatchCase = true,
    truncated = false,
  } = props;
  const inputRef = useRef<HTMLInputElement>(null);
  useDocumentFindInputFocus(inputRef, focusRevision);
  const isOpen = header?.isOpen ?? true;

  const countLabel = formatDocumentFindMatchCount({
    activeIndex,
    matchCount,
    pending,
    query,
    truncated,
  });
  const hasMatches = matchCount > 0;
  const noMatches = query.length > 0 && !hasMatches && !pending;

  return (
    <search
      aria-label={ariaLabel}
      className={classNames(
        "document-find-bar",
        header !== undefined && "document-find-bar--header",
        className,
      )}
      onKeyDown={
        isOpen ? (event) => handleFindBarKeyDown(event, onClose) : undefined
      }
    >
      <DocumentFindQueryInput
        header={header}
        inputRef={inputRef}
        onClose={onClose}
        onNext={onNext}
        onPrevious={onPrevious}
        onQueryChange={props.onQueryChange}
        query={query}
      />
      {isOpen ? (
        <span
          aria-atomic="true"
          aria-live="polite"
          className={classNames(
            "document-find-count",
            noMatches && "document-find-count--empty",
          )}
        >
          {countLabel}
        </span>
      ) : null}
      {isOpen ? (
        <DocumentFindBarActions
          hasMatches={hasMatches}
          matchCase={matchCase}
          onClose={onClose}
          onNext={onNext}
          onPrevious={onPrevious}
          onToggleMatchCase={onToggleMatchCase}
          showMatchCase={showMatchCase}
        />
      ) : null}
    </search>
  );
}
