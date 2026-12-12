export type DocumentFindState =
  | {
      readonly lastQuery: string;
      readonly matchCase: boolean;
      readonly status: "closed";
    }
  | {
      readonly activeIndex: number;
      readonly focusRevision: number;
      readonly matchCase: boolean;
      readonly matchCount: number;
      readonly pending: boolean;
      readonly query: string;
      readonly scrollRevision: number;
      readonly status: "open";
      readonly truncated: boolean;
    };

type OpenDocumentFindState = Extract<DocumentFindState, { status: "open" }>;

/** How an open request treats the Find input. */
export interface DocumentFindOpenOptions {
  /**
   * False when the Find input already has focus and the caret where typing
   * left it, as when typing into the header box opens Find: the open is then
   * not a request to focus and select the query.
   */
  readonly focus?: boolean | undefined;
}

export type DocumentFindEvent =
  | {
      readonly activeIndex?: number | undefined;
      readonly focus?: DocumentFindOpenOptions["focus"];
      readonly initialQuery?: string | undefined;
      readonly matchCount?: number | undefined;
      readonly pending?: boolean | undefined;
      readonly truncated?: boolean | undefined;
      readonly type: "opened";
    }
  | { readonly type: "closed" }
  | {
      readonly activeIndex?: number | undefined;
      readonly matchCount?: number | undefined;
      readonly pending?: boolean | undefined;
      readonly query: string;
      readonly truncated?: boolean | undefined;
      readonly type: "query-changed";
    }
  | {
      readonly activeIndex?: number | undefined;
      readonly matchCount?: number | undefined;
      readonly pending?: boolean | undefined;
      readonly truncated?: boolean | undefined;
      readonly type: "match-case-toggled";
    }
  | {
      readonly matchCount?: number | undefined;
      readonly type: "next-requested";
    }
  | {
      readonly matchCount?: number | undefined;
      readonly type: "previous-requested";
    }
  | {
      readonly activeIndex?: number | undefined;
      readonly matchCount: number;
      readonly pending?: boolean | undefined;
      readonly scroll?: boolean | undefined;
      readonly truncated?: boolean | undefined;
      readonly type: "matches-synced";
    }
  | { readonly type: "document-switched" };

export const INITIAL_DOCUMENT_FIND_STATE: DocumentFindState = {
  lastQuery: "",
  matchCase: false,
  status: "closed",
};

export function clampFindMatchIndex(
  requestedIndex: number | undefined,
  matchCount: number,
): number {
  if (matchCount <= 0) {
    return -1;
  }
  if (requestedIndex === undefined || requestedIndex < 0) {
    return 0;
  }
  return Math.min(requestedIndex, matchCount - 1);
}

type OpenedDocumentFindEvent = Extract<DocumentFindEvent, { type: "opened" }>;

function openFromClosed(
  state: Extract<DocumentFindState, { status: "closed" }>,
  event: OpenedDocumentFindEvent,
): OpenDocumentFindState {
  const query =
    event.initialQuery && event.initialQuery.length > 0
      ? event.initialQuery
      : state.lastQuery;
  const matchCount = Math.max(0, event.matchCount ?? 0);
  return {
    activeIndex: clampFindMatchIndex(event.activeIndex, matchCount),
    focusRevision: event.focus === false ? 0 : 1,
    matchCase: state.matchCase,
    matchCount,
    pending: query.length > 0 && event.pending === true,
    query,
    scrollRevision: matchCount > 0 ? 1 : 0,
    status: "open",
    truncated: matchCount > 0 && event.truncated === true,
  };
}

function reopenWhileOpen(
  state: OpenDocumentFindState,
  event: OpenedDocumentFindEvent,
): OpenDocumentFindState {
  const nextInitial = event.initialQuery;
  const replaceQuery = Boolean(nextInitial) && nextInitial !== state.query;
  const query = replaceQuery ? (nextInitial ?? state.query) : state.query;
  const matchCount = resolveReopenMatchCount(state, event, replaceQuery);
  const activeIndex = resolveReopenActiveIndex(
    state,
    event,
    replaceQuery,
    matchCount,
  );
  const shouldScroll =
    (replaceQuery || event.activeIndex !== undefined) && matchCount > 0;
  const truncated = resolveReopenTruncated(
    state,
    event,
    replaceQuery,
    matchCount,
  );
  const pending =
    query.length > 0 &&
    (event.pending !== undefined ? event.pending : state.pending);

  return {
    ...state,
    activeIndex,
    focusRevision: state.focusRevision + (event.focus === false ? 0 : 1),
    matchCount,
    pending,
    query,
    scrollRevision: state.scrollRevision + (shouldScroll ? 1 : 0),
    truncated,
  };
}

function resolveReopenMatchCount(
  state: OpenDocumentFindState,
  event: OpenedDocumentFindEvent,
  replaceQuery: boolean,
): number {
  if (event.matchCount !== undefined) {
    return Math.max(0, event.matchCount);
  }
  return replaceQuery ? 0 : state.matchCount;
}

function resolveReopenActiveIndex(
  state: OpenDocumentFindState,
  event: OpenedDocumentFindEvent,
  replaceQuery: boolean,
  matchCount: number,
): number {
  const candidate =
    event.matchCount !== undefined || replaceQuery
      ? event.activeIndex
      : state.activeIndex;
  return clampFindMatchIndex(candidate, matchCount);
}

function resolveReopenTruncated(
  state: OpenDocumentFindState,
  event: OpenedDocumentFindEvent,
  replaceQuery: boolean,
  matchCount: number,
): boolean {
  if (matchCount <= 0) {
    return false;
  }
  if (event.truncated !== undefined) {
    return event.truncated;
  }
  return replaceQuery ? false : state.truncated;
}

function transitionOpened(
  state: DocumentFindState,
  event: OpenedDocumentFindEvent,
): OpenDocumentFindState {
  return state.status === "closed"
    ? openFromClosed(state, event)
    : reopenWhileOpen(state, event);
}

function transitionStep(
  state: DocumentFindState,
  direction: 1 | -1,
  overrideMatchCount?: number | undefined,
): DocumentFindState {
  if (state.status === "closed") {
    return state;
  }
  const matchCount = Math.max(0, overrideMatchCount ?? state.matchCount);
  if (matchCount <= 0) {
    return state.matchCount === 0 && state.activeIndex === -1
      ? state
      : { ...state, activeIndex: -1, matchCount: 0, truncated: false };
  }
  const currentIndex = clampFindMatchIndex(state.activeIndex, matchCount);
  const activeIndex =
    direction === 1
      ? (currentIndex + 1) % matchCount
      : currentIndex <= 0
        ? matchCount - 1
        : currentIndex - 1;
  return {
    ...state,
    activeIndex,
    matchCount,
    scrollRevision: state.scrollRevision + 1,
  };
}

function transitionMatchesSynced(
  state: DocumentFindState,
  event: Extract<DocumentFindEvent, { type: "matches-synced" }>,
): DocumentFindState {
  if (state.status === "closed") {
    return state;
  }
  const matchCount = Math.max(0, event.matchCount);
  const activeIndex = clampFindMatchIndex(
    event.activeIndex ?? (state.activeIndex >= 0 ? state.activeIndex : 0),
    matchCount,
  );
  const pending = state.query.length > 0 && event.pending === true;
  const truncated = matchCount > 0 && event.truncated === true;
  const shouldScroll = event.scroll === true && matchCount > 0;
  if (
    state.matchCount === matchCount &&
    state.activeIndex === activeIndex &&
    state.pending === pending &&
    state.truncated === truncated &&
    !shouldScroll
  ) {
    return state;
  }
  return {
    ...state,
    activeIndex,
    matchCount,
    pending,
    scrollRevision: state.scrollRevision + (shouldScroll ? 1 : 0),
    truncated,
  };
}

function transitionQueryChanged(
  state: DocumentFindState,
  event: Extract<DocumentFindEvent, { type: "query-changed" }>,
): DocumentFindState {
  if (state.status === "closed") {
    return state;
  }
  const matchCount = Math.max(0, event.matchCount ?? 0);
  return {
    ...state,
    activeIndex: clampFindMatchIndex(event.activeIndex, matchCount),
    matchCount,
    pending: event.query.length > 0 && event.pending === true,
    query: event.query,
    scrollRevision: state.scrollRevision + (matchCount > 0 ? 1 : 0),
    truncated: matchCount > 0 && event.truncated === true,
  };
}

function transitionMatchCaseToggled(
  state: DocumentFindState,
  event: Extract<DocumentFindEvent, { type: "match-case-toggled" }>,
): DocumentFindState {
  if (state.status === "closed") {
    return { ...state, matchCase: !state.matchCase };
  }
  const matchCount = Math.max(0, event.matchCount ?? 0);
  return {
    ...state,
    activeIndex: clampFindMatchIndex(event.activeIndex, matchCount),
    matchCase: !state.matchCase,
    matchCount,
    pending: state.query.length > 0 && event.pending === true,
    scrollRevision: state.scrollRevision + (matchCount > 0 ? 1 : 0),
    truncated: matchCount > 0 && event.truncated === true,
  };
}

/**
 * Pure transition function for in-document Find.
 *
 * State invariants:
 * - `closed` retains `lastQuery` and `matchCase` so reopening restores the
 *   user's prior query and case preference.
 * - `open` always enforces `matchCount >= 0`, `activeIndex === -1` when
 *   `matchCount === 0`, and `0 <= activeIndex < matchCount` otherwise.
 * - `focusRevision` increments whenever the user explicitly opens/refocuses
 *   Find, except for an open with `focus: false` (typing into the Find input
 *   itself); `scrollRevision` increments whenever navigation or query edits
 *   should scroll the active match into view.
 */
export function transitionDocumentFind(
  state: DocumentFindState,
  event: DocumentFindEvent,
): DocumentFindState {
  switch (event.type) {
    case "opened":
      return transitionOpened(state, event);
    case "closed":
    case "document-switched":
      return state.status === "closed"
        ? state
        : {
            lastQuery: state.query,
            matchCase: state.matchCase,
            status: "closed",
          };
    case "query-changed":
      return transitionQueryChanged(state, event);
    case "match-case-toggled":
      return transitionMatchCaseToggled(state, event);
    case "next-requested":
      return transitionStep(state, 1, event.matchCount);
    case "previous-requested":
      return transitionStep(state, -1, event.matchCount);
    case "matches-synced":
      return transitionMatchesSynced(state, event);
  }
}
