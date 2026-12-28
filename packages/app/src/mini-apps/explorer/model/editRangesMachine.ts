import type { DocumentAttributionRangesPage } from "@tearleads/client-sdk";

type EditRange = DocumentAttributionRangesPage["items"][number];

/** The pages read so far, all of one attribution revision. */
interface LoadedEditRanges {
  readonly attributionRevision: number;
  readonly items: ReadonlyArray<EditRange>;
  /** Where the next page starts; null after the last. */
  readonly nextCursor: string | null;
}

/**
 * A document's edit ranges, read a page at a time. While a page loads, and
 * after one fails, the pages before it stay on screen.
 */
export type EditRangesState =
  | { readonly status: "idle" }
  | {
      /** Where the page starts; null reads the list from its start again. */
      readonly cursor: string | null;
      readonly loaded: LoadedEditRanges | null;
      /** Only this request's result counts. */
      readonly requestId: number;
      readonly status: "loading";
    }
  | { readonly loaded: LoadedEditRanges; readonly status: "loaded" }
  | {
      readonly error: string;
      readonly loaded: LoadedEditRanges | null;
      readonly status: "failed";
    };

export type EditRangesEvent =
  /** Another document or revision of it: nothing read so far applies. */
  | { readonly type: "reset" }
  | {
      readonly cursor: string | null;
      readonly requestId: number;
      readonly type: "request";
    }
  | {
      readonly page: DocumentAttributionRangesPage;
      readonly requestId: number;
      readonly type: "succeed";
    }
  | {
      readonly error: string;
      readonly requestId: number;
      readonly type: "fail";
    };

export const INITIAL_EDIT_RANGES_STATE: EditRangesState = { status: "idle" };

const NO_EDIT_RANGES: ReadonlyArray<EditRange> = [];

export function getLoadedEditRanges(
  state: EditRangesState,
): LoadedEditRanges | null {
  return state.status === "idle" ? null : state.loaded;
}

export function getEditRangeItems(
  state: EditRangesState,
): ReadonlyArray<EditRange> {
  return getLoadedEditRanges(state)?.items ?? NO_EDIT_RANGES;
}

/** Whether showing the list has to read it first. */
export function needsEditRanges(state: EditRangesState): boolean {
  return state.status !== "loading" && getEditRangeItems(state).length === 0;
}

function appendPage(
  { cursor, loaded }: Extract<EditRangesState, { status: "loading" }>,
  { attributionRevision, items, nextCursor }: DocumentAttributionRangesPage,
): LoadedEditRanges {
  return {
    attributionRevision,
    items:
      cursor === null
        ? items
        : [...(loaded?.items ?? NO_EDIT_RANGES), ...items],
    nextCursor,
  };
}

export function editRangesTransition(
  state: EditRangesState,
  event: EditRangesEvent,
): EditRangesState {
  switch (event.type) {
    case "reset":
      return INITIAL_EDIT_RANGES_STATE;
    case "request":
      return {
        cursor: event.cursor,
        loaded: getLoadedEditRanges(state),
        requestId: event.requestId,
        status: "loading",
      };
    case "succeed":
      return state.status === "loading" && state.requestId === event.requestId
        ? { loaded: appendPage(state, event.page), status: "loaded" }
        : state;
    case "fail":
      return state.status === "loading" && state.requestId === event.requestId
        ? { error: event.error, loaded: state.loaded, status: "failed" }
        : state;
    default:
      return event satisfies never;
  }
}
