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

export type DocumentFindCloseReason =
  | "bar-close"
  | "bar-escape"
  | "editor-escape"
  | "toolbar-toggle";

export interface DocumentFindBarProps {
  readonly activeIndex: number;
  readonly ariaLabel?: string | undefined;
  readonly className?: string | undefined;
  readonly focusRevision: number;
  /** False only in the header, where the box stays while Find is closed. */
  readonly isOpen?: boolean | undefined;
  readonly matchCase: boolean;
  readonly matchCount: number;
  /** Opens Find when the closed header box takes focus. */
  readonly onActivate?: (() => void) | undefined;
  readonly onClose: (reason?: DocumentFindCloseReason) => void;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
  readonly onQueryChange: (query: string) => void;
  readonly onToggleMatchCase: () => void;
  readonly pending?: boolean | undefined;
  /** `header` draws a search box with a glyph for a host pane's header row. */
  readonly placement?: "body" | "header" | undefined;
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
        className="document-find-button"
        disabled={!hasMatches}
        onClick={onPrevious}
        title={DOCUMENT_FIND_LABELS.previousAction}
        type="button"
      >
        <ArrowUpIcon aria-hidden size={14} />
      </button>
      <button
        aria-label={DOCUMENT_FIND_LABELS.nextAction}
        className="document-find-button"
        disabled={!hasMatches}
        onClick={onNext}
        title={DOCUMENT_FIND_LABELS.nextAction}
        type="button"
      >
        <ArrowDownIcon aria-hidden size={14} />
      </button>
      <button
        aria-label={DOCUMENT_FIND_LABELS.closeAction}
        className="document-find-button"
        onClick={() => onClose("bar-close")}
        title={DOCUMENT_FIND_LABELS.closeAction}
        type="button"
      >
        <XIcon aria-hidden size={14} />
      </button>
    </div>
  );
}

function DocumentFindQueryInput(params: {
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly isOpen: boolean;
  readonly onActivate?: (() => void) | undefined;
  readonly onClose: (reason?: DocumentFindCloseReason) => void;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
  readonly onQueryChange: (query: string) => void;
  readonly placement: "body" | "header";
  readonly query: string;
}) {
  const input = (
    <MiniAppInput
      aria-label={DOCUMENT_FIND_LABELS.inputAriaLabel}
      className="document-find-input"
      onChange={(event) => params.onQueryChange(event.target.value)}
      onFocus={params.isOpen ? undefined : params.onActivate}
      onKeyDown={
        params.isOpen
          ? (event) => handleFindInputKeyDown(event, params)
          : undefined
      }
      placeholder={DOCUMENT_FIND_LABELS.inputPlaceholder}
      ref={params.inputRef}
      spellCheck={false}
      type="search"
      value={params.query}
    />
  );
  if (params.placement === "body") {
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

// Focus and select the query whenever Find is opened or re-requested. A header
// box that outlives its Find lets go of focus on close, so the next focus on it
// opens Find again instead of typing into a closed one.
function useDocumentFindInputFocus(
  inputRef: RefObject<HTMLInputElement | null>,
  focusRevision: number,
  isOpen: boolean,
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

  useEffect(() => {
    const input = inputRef.current;
    if (!isOpen && input && input.ownerDocument.activeElement === input) {
      input.blur();
    }
  }, [inputRef, isOpen]);
}

/**
 * Compact in-document Find bar shared across document surfaces (Notes, plain-
 * text files, PDFs, structured documents). Focuses and selects its query input
 * whenever `focusRevision` advances, steps matches on Enter / Shift+Enter, and
 * closes on Escape. In a host header it stays as a closed search box that
 * opens Find when it takes focus.
 */
export function DocumentFindBar(props: DocumentFindBarProps) {
  const {
    activeIndex,
    ariaLabel = DOCUMENT_FIND_LABELS.barAriaLabel,
    className,
    focusRevision,
    isOpen = true,
    matchCase,
    matchCount,
    onClose,
    onNext,
    onPrevious,
    onToggleMatchCase,
    pending = false,
    placement = "body",
    query,
    showMatchCase = true,
    truncated = false,
  } = props;
  const inputRef = useRef<HTMLInputElement>(null);
  useDocumentFindInputFocus(inputRef, focusRevision, isOpen);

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
        placement === "header" && "document-find-bar--header",
        className,
      )}
      onKeyDown={
        isOpen ? (event) => handleFindBarKeyDown(event, onClose) : undefined
      }
    >
      <DocumentFindQueryInput
        inputRef={inputRef}
        isOpen={isOpen}
        onActivate={props.onActivate}
        onClose={onClose}
        onNext={onNext}
        onPrevious={onPrevious}
        onQueryChange={props.onQueryChange}
        placement={placement}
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
