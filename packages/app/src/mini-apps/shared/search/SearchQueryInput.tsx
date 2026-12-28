import { type KeyboardEvent, type RefObject, useRef } from "react";
import {
  MagnifyingGlassIcon,
  XIcon,
} from "../../../components/icons/themedIcons";
import { MiniAppInput } from "../../../components/mini-app/controls/MiniAppFormControls";
import { classNames } from "../../../components/shared/classNames";
import { SEARCH_RESULT_LABELS } from "./searchResultLabels";
import "./SearchQueryInput.css";

/**
 * A search box: the query field with its glyph and a clear button. ArrowDown
 * hands focus to the results when the host can take it; Enter invokes
 * `onSubmit` when provided; Escape clears a non-empty (or clearable) query and
 * stops there, so it never also closes the host. A host that moves focus back
 * to the box passes `inputRef`.
 */
export function SearchQueryInput(props: {
  readonly ariaLabel: string;
  readonly autoFocus?: boolean | undefined;
  readonly canClear?: boolean | undefined;
  readonly className?: string | undefined;
  readonly inputRef?: RefObject<HTMLInputElement | null> | undefined;
  readonly onChangeQuery: (value: string) => void;
  readonly onClear?: (() => void) | undefined;
  readonly onFocusResults?: (() => boolean) | undefined;
  readonly onSubmit?: (() => void) | undefined;
  readonly placeholder: string;
  readonly query: string;
}) {
  const ownInputRef = useRef<HTMLInputElement>(null);
  const inputRef = props.inputRef ?? ownInputRef;
  const isClearable = props.query.length > 0 || props.canClear === true;

  function clearQuery() {
    if (props.onClear) {
      props.onClear();
    } else {
      props.onChangeQuery("");
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (
      event.key === "Enter" &&
      props.onSubmit &&
      !event.defaultPrevented &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      props.onSubmit();
      return;
    }

    if (
      event.key === "ArrowDown" &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      if (props.onFocusResults?.()) {
        event.preventDefault();
      }
      return;
    }

    if (event.key === "Escape" && isClearable) {
      event.preventDefault();
      event.stopPropagation();
      clearQuery();
    }
  }

  return (
    <div className={classNames("search-query-input-wrap", props.className)}>
      <MagnifyingGlassIcon
        aria-hidden="true"
        className="search-query-icon"
        focusable="false"
        size={16}
      />
      <MiniAppInput
        aria-label={props.ariaLabel}
        autoFocus={props.autoFocus}
        className="search-query-input"
        enterKeyHint={props.onSubmit ? "search" : undefined}
        onChange={(event) => props.onChangeQuery(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={props.placeholder}
        ref={inputRef}
        type="search"
        value={props.query}
      />
      {isClearable ? (
        <button
          aria-label={SEARCH_RESULT_LABELS.clearQueryAction}
          className="icon-button search-query-clear"
          onClick={() => {
            clearQuery();
            inputRef.current?.focus();
          }}
          title={SEARCH_RESULT_LABELS.clearQueryAction}
          type="button"
        >
          <XIcon aria-hidden="true" focusable="false" size={18} />
        </button>
      ) : null}
    </div>
  );
}
