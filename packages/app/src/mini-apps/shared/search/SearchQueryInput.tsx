import { type KeyboardEvent, useRef } from "react";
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
 * hands focus to the results when the host can take it; Escape clears a
 * non-empty query and stops there, so it never also closes the host.
 */
export function SearchQueryInput(props: {
  readonly ariaLabel: string;
  readonly autoFocus?: boolean | undefined;
  readonly className?: string | undefined;
  readonly onChangeQuery: (value: string) => void;
  readonly onFocusResults?: (() => boolean) | undefined;
  readonly placeholder: string;
  readonly query: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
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

    if (event.key === "Escape" && props.query.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      props.onChangeQuery("");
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
        onChange={(event) => props.onChangeQuery(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={props.placeholder}
        ref={inputRef}
        type="search"
        value={props.query}
      />
      {props.query.length > 0 ? (
        <button
          aria-label={SEARCH_RESULT_LABELS.clearQueryAction}
          className="search-query-clear"
          onClick={() => {
            props.onChangeQuery("");
            inputRef.current?.focus();
          }}
          title={SEARCH_RESULT_LABELS.clearQueryAction}
          type="button"
        >
          <XIcon aria-hidden="true" focusable="false" size={14} />
        </button>
      ) : null}
    </div>
  );
}
