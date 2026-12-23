import { getRustSliceViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  AttributionPreviousSource,
  AttributionReadEventKind,
  AttributionReadStatus,
} from "@tearleads/core";

/** One attribution read's request: a document, and the scope it is read in. */
export interface AttributionReadRequest {
  readonly documentId: string;
  /**
   * The document and session the read belongs to. It outlives the refresh
   * after each sync, so a refresh of what is held can be told from a read for
   * another document or session.
   */
  readonly scope: object;
  /**
   * The peers on screen when the read started, if the server had all of their
   * changes then. Only of these can the read find that they have no signature:
   * the server may have got the changes of another one after it.
   */
  readonly coveredPeers: ReadonlySet<string>;
}

/** The request that a reader is at, and whether its document was syncing. */
export interface AttributionReadCursor {
  readonly request: AttributionReadRequest | null;
  readonly syncing: boolean;
}

/** What a reader sees while it renders. Its scope is null with nothing to read. */
export interface AttributionReadView {
  readonly coveredPeers: ReadonlySet<string>;
  readonly scope: { readonly documentId: string } | null;
  readonly syncing: boolean;
}

/** A new read of what the reader sees now. */
export function startAttributionRead({
  coveredPeers,
  scope,
  syncing,
}: AttributionReadView): AttributionReadCursor {
  return {
    request:
      scope === null
        ? null
        : { coveredPeers, documentId: scope.documentId, scope },
    syncing,
  };
}

/**
 * Starts another read in another scope, and after each completed sync: it can
 * bring rows of peers that the last read does not know, whose signatures the
 * server has by then. Otherwise the reader stays at its request.
 */
export function followAttributionRead(
  cursor: AttributionReadCursor,
  view: AttributionReadView,
): AttributionReadCursor {
  const synced = cursor.syncing && !view.syncing;
  if (synced || (cursor.request?.scope ?? null) !== view.scope) {
    return startAttributionRead(view);
  }
  return cursor.syncing === view.syncing
    ? cursor
    : { ...cursor, syncing: view.syncing };
}

/**
 * What a loading read follows in its scope. Another document or session never
 * carries anything over.
 *
 * - `first`: nothing in the scope has settled; this is the scope's first read.
 * - `settled`: a read in the scope has loaded or failed. `previous` is the
 *   latest result read, or null when none was (the first read failed).
 */
export type AttributionReadPrior<Result> =
  | { kind: "first" }
  | { kind: "settled"; previous: Result | null };

const FIRST_READ: AttributionReadPrior<never> = { kind: "first" };

/**
 * One attribution read for one request. `Result` is what the read yields: the
 * compact intervals, or the per-upload ranges. While a read loads, `prior`
 * says what it follows in its scope. After it fails, `previous` is the latest
 * result read in the scope, or null when there is none.
 */
export type AttributionReadState<Result> =
  | { status: "idle" }
  | {
      status: "loading";
      request: AttributionReadRequest;
      prior: AttributionReadPrior<Result>;
    }
  | {
      status: "unavailable";
      request: AttributionReadRequest;
      previous: Result | null;
    }
  | { status: "ready"; request: AttributionReadRequest; result: Result };

export type AttributionReadEvent<Result> =
  | { type: "request"; request: AttributionReadRequest | null }
  | { type: "failed"; request: AttributionReadRequest }
  | { type: "loaded"; request: AttributionReadRequest; result: Result };

/** Whether a read in `scope` has settled, loaded or failed. */
function hasSettledInScope<Result>(
  state: AttributionReadState<Result>,
  scope: object,
): boolean {
  switch (state.status) {
    case "idle":
      return false;
    case "loading":
      return state.request.scope === scope && state.prior.kind === "settled";
    default:
      return state.request.scope === scope;
  }
}

/** The latest result `state` holds for `scope`, if any. */
function latestResultInScope<Result>(
  state: AttributionReadState<Result>,
  scope: object,
): Result | null {
  switch (state.status) {
    case "idle":
      return null;
    case "ready":
      return state.request.scope === scope ? state.result : null;
    case "loading":
      return state.request.scope === scope && state.prior.kind === "settled"
        ? state.prior.previous
        : null;
    case "unavailable":
      return state.request.scope === scope ? state.previous : null;
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

function encodeAttributionStatus<Result>(
  state: AttributionReadState<Result>,
): AttributionReadStatus {
  switch (state.status) {
    case "idle":
      return AttributionReadStatus.IDLE;
    case "loading":
      return AttributionReadStatus.LOADING;
    case "unavailable":
      return AttributionReadStatus.UNAVAILABLE;
    case "ready":
      return AttributionReadStatus.READY;
  }
}

function encodeAttributionEventKind<Result>(
  event: AttributionReadEvent<Result>,
): AttributionReadEventKind {
  switch (event.type) {
    case "request":
      return AttributionReadEventKind.REQUEST;
    case "failed":
      return AttributionReadEventKind.FAILED;
    case "loaded":
      return AttributionReadEventKind.LOADED;
  }
}

function resolvePreviousResult<Result>(
  state: AttributionReadState<Result>,
  source: AttributionPreviousSource,
): Result | null {
  if (source === AttributionPreviousSource.STATE_RESULT) {
    return state.status === "ready" ? state.result : null;
  }
  if (source === AttributionPreviousSource.STATE_PREVIOUS) {
    if (state.status === "loading" && state.prior.kind === "settled") {
      return state.prior.previous;
    }
    if (state.status === "unavailable") {
      return state.previous;
    }
  }
  return null;
}

// Request identity, not just document id, rejects old completions after a
// refresh or an A -> B -> A scope switch. Completion outside loading is
// ignored. A request in a scope where a read has settled carries what it
// settled with; one in another scope, or no request, drops it.
export function transitionAttributionRead<Result>(
  state: AttributionReadState<Result>,
  event: AttributionReadEvent<Result>,
): AttributionReadState<Result> {
  const eventRequest = event.request;
  const response = getRustSliceViewModelClient().transitionAttributionRead({
    currentPriorSettled:
      state.status === "loading" && state.prior.kind === "settled",
    eventHasRequest: eventRequest !== null,
    eventKind: encodeAttributionEventKind(event),
    eventSameRequest:
      state.status !== "idle" &&
      eventRequest !== null &&
      state.request === eventRequest,
    eventSameScope:
      state.status !== "idle" &&
      eventRequest !== null &&
      state.request.scope === eventRequest.scope,
    status: encodeAttributionStatus(state),
  });
  if (!response.changed) {
    return state;
  }
  if (response.status === AttributionReadStatus.IDLE) {
    return { status: "idle" };
  }
  if (!response.useEventRequest || eventRequest === null) {
    throw new Error("Attribution read transition missing request");
  }
  const previous = resolvePreviousResult(state, response.previousSource);
  switch (response.status) {
    case AttributionReadStatus.LOADING:
      return {
        prior: response.nextPriorSettled
          ? { kind: "settled", previous }
          : FIRST_READ,
        request: eventRequest,
        status: "loading",
      };
    case AttributionReadStatus.UNAVAILABLE:
      return { previous, request: eventRequest, status: "unavailable" };
    case AttributionReadStatus.READY:
      if (!response.useEventResult || event.type !== "loaded") {
        throw new Error("Attribution read ready transition missing result");
      }
      return {
        request: eventRequest,
        result: event.result,
        status: "ready",
      };
    default:
      throw new Error(`Unexpected attribution read status: ${response.status}`);
  }
}

/**
 * What `request`'s own read yielded: its result once ready, else null.
 * Effects request after commit, so this already hides an old request's result
 * in the first render of a new one.
 */
export function currentAttributionResult<Result>(
  state: AttributionReadState<Result>,
  request: AttributionReadRequest | null,
): Result | null {
  return state.status === "ready" && state.request === request
    ? state.result
    : null;
}

/**
 * The latest result read in `request`'s scope: its own once ready, and until
 * then (while a refresh loads, after it fails, and in the render before it is
 * requested) the one it refreshes. Never another document's or session's.
 */
export function heldAttributionResult<Result>(
  state: AttributionReadState<Result>,
  request: AttributionReadRequest | null,
): Result | null {
  return request === null ? null : latestResultInScope(state, request.scope);
}

/**
 * Whether a read in `request`'s scope has settled, loaded or failed, so what
 * the scope holds (perhaps nothing) can be shown. False until the scope's
 * first read settles, and for no request.
 */
export function hasAttributionReadSettled<Result>(
  state: AttributionReadState<Result>,
  request: AttributionReadRequest | null,
): boolean {
  return request !== null && hasSettledInScope(state, request.scope);
}
