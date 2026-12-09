/**
 * Explicit state of what the Search mini-app's query box has committed:
 * - `idle`: box is blank (or typing has not settled from idle); empty prompt shows.
 * - `all`: user pressed Enter on a blank box; list all results in the active scope/filters.
 * - `query`: a non-blank text search is active.
 *
 * Typing a character while `all` is active keeps `status: "all"` until the
 * debounce settles into `status: "query"`, avoiding an empty-prompt flash.
 */
export type SearchSubmissionState =
  | {
      readonly query: string;
      readonly status: "idle";
    }
  | {
      readonly query: string;
      readonly status: "all";
    }
  | {
      readonly effectiveQuery: string;
      readonly query: string;
      readonly status: "query";
    };

export type SearchSubmissionEvent =
  | { readonly type: "change"; readonly value: string }
  | { readonly type: "debounce-settle" }
  | { readonly type: "submit" }
  | { readonly type: "clear" }
  | { readonly type: "set-immediate"; readonly value: string };

export function createInitialSearchSubmissionState(input: {
  readonly allowEmptyQuery?: boolean | undefined;
  readonly query: string;
}): SearchSubmissionState {
  if (input.query.trim().length > 0) {
    return {
      effectiveQuery: input.query,
      query: input.query,
      status: "query",
    };
  }
  if (input.allowEmptyQuery === true) {
    return { query: "", status: "all" };
  }
  return { query: input.query, status: "idle" };
}

function toIdle(
  state: SearchSubmissionState,
  query: string,
): SearchSubmissionState {
  return state.status === "idle" && state.query === query
    ? state
    : { query, status: "idle" };
}

function toCommittedQuery(
  state: SearchSubmissionState,
  query: string,
): SearchSubmissionState {
  return state.status === "query" &&
    state.query === query &&
    state.effectiveQuery === query
    ? state
    : { effectiveQuery: query, query, status: "query" };
}

function applySearchQueryChange(
  state: SearchSubmissionState,
  value: string,
): SearchSubmissionState {
  if (value.trim().length === 0) {
    return toIdle(state, value);
  }
  if (state.query === value) {
    return state;
  }
  return state.status === "query"
    ? { effectiveQuery: state.effectiveQuery, query: value, status: "query" }
    : { query: value, status: state.status };
}

function applySearchSubmit(
  state: SearchSubmissionState,
): SearchSubmissionState {
  if (state.query.trim().length === 0) {
    return state.status === "all" && state.query === ""
      ? state
      : { query: "", status: "all" };
  }
  return toCommittedQuery(state, state.query);
}

export function transitionSearchSubmissionState(
  state: SearchSubmissionState,
  event: SearchSubmissionEvent,
): SearchSubmissionState {
  switch (event.type) {
    case "change":
      return applySearchQueryChange(state, event.value);
    case "debounce-settle":
      return state.query.trim().length === 0
        ? state
        : toCommittedQuery(state, state.query);
    case "submit":
      return applySearchSubmit(state);
    case "clear":
      return toIdle(state, "");
    case "set-immediate":
      return event.value.trim().length === 0
        ? toIdle(state, event.value)
        : toCommittedQuery(state, event.value);
  }
}

export function readEffectiveSearchQuery(state: SearchSubmissionState): string {
  return state.status === "query" ? state.effectiveQuery : "";
}

export function isSearchSubmissionAllResults(
  state: SearchSubmissionState,
): boolean {
  return state.status === "all";
}

export function hasActiveSearchSubmission(
  state: SearchSubmissionState,
): boolean {
  return state.status !== "idle";
}

export function canClearSearchSubmission(
  state: SearchSubmissionState,
): boolean {
  return state.status !== "idle" || state.query.length > 0;
}

export function needsSearchSubmissionDebounce(
  state: SearchSubmissionState,
): boolean {
  return (
    state.query.trim().length > 0 &&
    (state.status !== "query" || state.effectiveQuery !== state.query)
  );
}
