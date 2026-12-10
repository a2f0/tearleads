import { type KeyboardEvent, useEffect, useRef } from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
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

/**
 * Compact in-document Find bar shared across document surfaces (Notes, plain-
 * text files, PDFs, structured documents). Focuses and selects its query input
 * whenever `focusRevision` advances, steps matches on Enter / Shift+Enter, and
 * closes on Escape.
 */
export function DocumentFindBar(props: DocumentFindBarProps) {
  const {
    activeIndex,
    ariaLabel = DOCUMENT_FIND_LABELS.barAriaLabel,
    className,
    focusRevision,
    matchCase,
    matchCount,
    onClose,
    onNext,
    onPrevious,
    onQueryChange,
    onToggleMatchCase,
    pending = false,
    query,
    showMatchCase = true,
    truncated = false,
  } = props;
  const inputRef = useRef<HTMLInputElement>(null);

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
  }, [focusRevision]);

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
      className={classNames("document-find-bar", className)}
      onKeyDown={(event) => handleFindBarKeyDown(event, onClose)}
    >
      <MiniAppInput
        aria-label={DOCUMENT_FIND_LABELS.inputAriaLabel}
        className="document-find-input"
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) =>
          handleFindInputKeyDown(event, { onClose, onNext, onPrevious })
        }
        placeholder={DOCUMENT_FIND_LABELS.inputPlaceholder}
        ref={inputRef}
        spellCheck={false}
        type="search"
        value={query}
      />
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
      <DocumentFindBarActions
        hasMatches={hasMatches}
        matchCase={matchCase}
        onClose={onClose}
        onNext={onNext}
        onPrevious={onPrevious}
        onToggleMatchCase={onToggleMatchCase}
        showMatchCase={showMatchCase}
      />
    </search>
  );
}
