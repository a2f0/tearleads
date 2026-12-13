import {
  type EngineSliceId,
  type EngineSliceSnapshot,
  expandEngineSliceInvalidationKeys,
  initialLoadingEngineSliceView,
} from "@tearleads/core/engine-wasm";
import type { EngineSliceView } from "./engineClientTypes";

export type EngineSliceMachineState<K extends EngineSliceId = EngineSliceId> =
  | {
      readonly status: "idle";
      readonly slice: K;
      readonly view: EngineSliceView<K>;
      readonly lastRequestId: number;
    }
  | {
      readonly status: "fetching";
      readonly slice: K;
      readonly view: EngineSliceView<K>;
      readonly activeRequestId: number;
      readonly staleWhileFetching: boolean;
    }
  | {
      readonly status: "ready";
      readonly slice: K;
      readonly view: Extract<EngineSliceView<K>, { readonly status: "ready" }>;
      readonly lastRequestId: number;
    }
  | {
      readonly status: "error";
      readonly slice: K;
      readonly view: Extract<EngineSliceView<K>, { readonly status: "error" }>;
      readonly lastRequestId: number;
    };

export type EngineSliceMachineEvent<K extends EngineSliceId = EngineSliceId> =
  | { readonly type: "START_FETCH"; readonly requestId: number }
  | { readonly type: "INVALIDATED" }
  | {
      readonly type: "FETCH_SUCCEEDED";
      readonly requestId: number;
      readonly snapshot: EngineSliceSnapshot<K>;
    }
  | {
      readonly type: "FETCH_FAILED";
      readonly requestId: number;
      readonly error: string;
    };

export type EngineSliceMachineEffect = { readonly type: "SCHEDULE_REFETCH" };

export interface EngineSliceMachineTransition<
  K extends EngineSliceId = EngineSliceId,
> {
  readonly state: EngineSliceMachineState<K>;
  readonly viewChanged: boolean;
  readonly effect: EngineSliceMachineEffect | null;
}

export function initialLoadingSliceView<K extends EngineSliceId>(
  slice: K,
): EngineSliceView<K> {
  return initialLoadingEngineSliceView(slice);
}

export function createInitialSliceMachineState<K extends EngineSliceId>(
  slice: K,
): EngineSliceMachineState<K> {
  return {
    lastRequestId: 0,
    slice,
    status: "idle",
    view: initialLoadingSliceView(slice),
  };
}

function areJsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (
    typeof left !== "object" ||
    left === null ||
    typeof right !== "object" ||
    right === null
  ) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      return false;
    }
    return (
      left.length === right.length &&
      left.every((item, idx) => areJsonValuesEqual(item, right[idx]))
    );
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  return leftKeys.every(
    (key) =>
      Object.hasOwn(right, key) &&
      areJsonValuesEqual(Reflect.get(left, key), Reflect.get(right, key)),
  );
}

function handleFetchSucceeded<K extends EngineSliceId>(
  state: EngineSliceMachineState<K>,
  requestId: number,
  snapshot: EngineSliceSnapshot<K>,
): EngineSliceMachineTransition<K> {
  if (state.status !== "fetching" || state.activeRequestId !== requestId) {
    return { effect: null, state, viewChanged: false };
  }
  const sameReady =
    state.view.status === "ready" &&
    state.view.revision === snapshot.revision &&
    areJsonValuesEqual(state.view.state, snapshot.state);
  const nextView: Extract<
    EngineSliceView<K>,
    { readonly status: "ready" }
  > = sameReady
    ? state.view
    : {
        error: null,
        revision: snapshot.revision,
        slice: state.slice,
        state: snapshot.state,
        status: "ready",
      };
  return {
    effect: state.staleWhileFetching ? { type: "SCHEDULE_REFETCH" } : null,
    state: {
      lastRequestId: requestId,
      slice: state.slice,
      status: "ready",
      view: nextView,
    },
    viewChanged: !sameReady,
  };
}

function handleFetchFailed<K extends EngineSliceId>(
  state: EngineSliceMachineState<K>,
  requestId: number,
  error: string,
): EngineSliceMachineTransition<K> {
  if (state.status !== "fetching" || state.activeRequestId !== requestId) {
    return { effect: null, state, viewChanged: false };
  }
  const nextView: Extract<EngineSliceView<K>, { readonly status: "error" }> = {
    error,
    revision: state.view.revision,
    slice: state.slice,
    state: state.view.state,
    status: "error",
  };
  return {
    effect: state.staleWhileFetching ? { type: "SCHEDULE_REFETCH" } : null,
    state: {
      lastRequestId: requestId,
      slice: state.slice,
      status: "error",
      view: nextView,
    },
    viewChanged: true,
  };
}

export function transitionEngineSliceMachine<K extends EngineSliceId>(
  state: EngineSliceMachineState<K>,
  event: EngineSliceMachineEvent<K>,
): EngineSliceMachineTransition<K> {
  switch (event.type) {
    case "START_FETCH": {
      const nextView: EngineSliceView<K> =
        state.view.status === "error"
          ? {
              error: null,
              revision: state.view.revision,
              slice: state.slice,
              state: state.view.state,
              status: "loading",
            }
          : state.view;
      return {
        effect: null,
        state: {
          activeRequestId: event.requestId,
          slice: state.slice,
          staleWhileFetching: false,
          status: "fetching",
          view: nextView,
        },
        viewChanged: nextView !== state.view,
      };
    }
    case "INVALIDATED":
      if (state.status !== "fetching") {
        return {
          effect: { type: "SCHEDULE_REFETCH" },
          state,
          viewChanged: false,
        };
      }
      return {
        effect: null,
        state: state.staleWhileFetching
          ? state
          : { ...state, staleWhileFetching: true },
        viewChanged: false,
      };
    case "FETCH_SUCCEEDED":
      return handleFetchSucceeded(state, event.requestId, event.snapshot);
    case "FETCH_FAILED":
      return handleFetchFailed(state, event.requestId, event.error);
  }
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function serializeCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : serializeCanonicalJson(item))).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((key) => Reflect.get(value, key) !== undefined)
    .sort(compareCodeUnits);
  const parts = keys.map(
    (key) =>
      `${JSON.stringify(key)}:${serializeCanonicalJson(Reflect.get(value, key))}`,
  );
  return `{${parts.join(",")}}`;
}

/**
 * Produces a canonical, insertion-order-independent cache key for a
 * `(slice, params)` subscription. Omitting `params` or passing `{}` (or an
 * object with only `undefined` fields) yields the identical base key.
 */
export function canonicalizeSliceKey(
  slice: EngineSliceId,
  params: unknown,
): string {
  if (params === undefined || params === null) {
    return slice;
  }
  const serialized = serializeCanonicalJson(params);
  return serialized === "{}" ? slice : `${slice}:${serialized}`;
}

export type EngineClientLifecycleState =
  | { readonly status: "open" }
  | { readonly status: "deleting"; readonly promise: Promise<void> }
  | { readonly status: "closing"; readonly promise: Promise<void> }
  | { readonly status: "closed"; readonly promise: Promise<void> };

export type EngineClientLifecycleEvent =
  | { readonly type: "BEGIN_DELETE"; readonly promise: Promise<void> }
  | { readonly type: "DELETE_ABORTED" }
  | { readonly type: "BEGIN_CLOSE"; readonly promise: Promise<void> }
  | { readonly type: "CLOSE_SETTLED" };

export const INITIAL_ENGINE_CLIENT_LIFECYCLE_STATE: EngineClientLifecycleState =
  { status: "open" };

export function transitionEngineClientLifecycle(
  state: EngineClientLifecycleState,
  event: EngineClientLifecycleEvent,
): EngineClientLifecycleState {
  switch (event.type) {
    case "BEGIN_DELETE":
      return state.status === "open"
        ? { promise: event.promise, status: "deleting" }
        : state;
    case "DELETE_ABORTED":
      return state.status === "deleting" ? { status: "open" } : state;
    case "BEGIN_CLOSE":
      return state.status === "open" || state.status === "deleting"
        ? { promise: event.promise, status: "closing" }
        : state;
    case "CLOSE_SETTLED":
      return state.status === "closing"
        ? { promise: state.promise, status: "closed" }
        : state;
  }
}

/**
 * Normalizes both canonical {@link EngineSliceId} keys and legacy coarse
 * invalidation tokens (`"containers"`, `"documents"`, `"blobs"`) into a
 * deduplicated list of canonical slice IDs.
 */
export function normalizeInvalidatedSlices(
  rawKeys: ReadonlyArray<string>,
): ReadonlyArray<EngineSliceId> {
  return expandEngineSliceInvalidationKeys(rawKeys);
}
