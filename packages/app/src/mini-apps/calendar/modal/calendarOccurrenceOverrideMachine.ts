/**
 * Explicit lifecycle state machine for a single-occurrence override row created
 * during a two-step save (create standalone override row -> exclude occurrence
 * date from series). Tracking `saving` separately from `dangling` prevents
 * unmount cleanup from removing an override row whose retry is still in flight,
 * while letting a post-unmount save failure clean up its own newly created row.
 *
 * | state \ event      | begin-save(opId)       | save-succeeded(opId) | save-failed(opId, rowId) | begin-cleanup   | cleanup-succeeded | cleanup-failed   |
 * | ------------------ | ---------------------- | -------------------- | ------------------------ | --------------- | ----------------- | ---------------- |
 * | none               | saving(opId, null)     | none                 | none                     | none            | none              | none             |
 * | saving(id, rowId)  | saving(id, rowId)      | none (if id matches) | dangling/none (if id)    | saving          | saving            | saving           |
 * | dangling(rowId)    | saving(opId, rowId)    | dangling(rowId)      | dangling(rowId)          | cleaning(rowId) | dangling(rowId)   | dangling(rowId)  |
 * | cleaning(rowId)    | cleaning(rowId)        | cleaning(rowId)      | cleaning(rowId)          | cleaning(rowId) | none              | dangling(rowId)  |
 */
export type OccurrenceOverrideLifecycleState =
  | { readonly status: "none" }
  | {
      readonly opId: number;
      readonly rowId: string | null;
      readonly status: "saving";
    }
  | { readonly rowId: string; readonly status: "dangling" }
  | { readonly rowId: string; readonly status: "cleaning" };

export type OccurrenceOverrideLifecycleEvent =
  | { readonly opId: number; readonly type: "begin-save" }
  | { readonly opId: number; readonly type: "save-succeeded" }
  | {
      readonly opId: number;
      readonly rowId: string | null;
      readonly type: "save-failed";
    }
  | { readonly type: "begin-cleanup" }
  | { readonly type: "cleanup-succeeded" }
  | { readonly type: "cleanup-failed" };

export const INITIAL_OCCURRENCE_OVERRIDE_STATE: OccurrenceOverrideLifecycleState =
  { status: "none" };

function transitionSaveEvent(
  state: OccurrenceOverrideLifecycleState,
  event: Extract<
    OccurrenceOverrideLifecycleEvent,
    { readonly type: "begin-save" | "save-failed" | "save-succeeded" }
  >,
): OccurrenceOverrideLifecycleState {
  if (event.type === "begin-save") {
    if (state.status === "none") {
      return { opId: event.opId, rowId: null, status: "saving" };
    }
    if (state.status === "dangling") {
      return { opId: event.opId, rowId: state.rowId, status: "saving" };
    }
    return state;
  }
  if (state.status !== "saving" || state.opId !== event.opId) return state;
  if (event.type === "save-succeeded") return INITIAL_OCCURRENCE_OVERRIDE_STATE;
  return event.rowId !== null
    ? { rowId: event.rowId, status: "dangling" }
    : INITIAL_OCCURRENCE_OVERRIDE_STATE;
}

export function transitionOccurrenceOverrideLifecycle(
  state: OccurrenceOverrideLifecycleState,
  event: OccurrenceOverrideLifecycleEvent,
): OccurrenceOverrideLifecycleState {
  switch (event.type) {
    case "begin-save":
    case "save-succeeded":
    case "save-failed":
      return transitionSaveEvent(state, event);
    case "begin-cleanup":
      return state.status === "dangling"
        ? { rowId: state.rowId, status: "cleaning" }
        : state;
    case "cleanup-succeeded":
      return state.status === "cleaning"
        ? INITIAL_OCCURRENCE_OVERRIDE_STATE
        : state;
    case "cleanup-failed":
      return state.status === "cleaning"
        ? { rowId: state.rowId, status: "dangling" }
        : state;
  }
}
