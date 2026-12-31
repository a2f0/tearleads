import { getRustDocumentProjectorClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  StructuredEditingEventKind,
  StructuredEditingStatus,
} from "@tearleads/core";

/**
 * A structured document's edit mode, together with the write access it
 * depends on.
 *
 * - `locked`: the document cannot be written, and no edit is waiting.
 * - `waiting-for-write-access`: the host asked to open in edit mode (a new
 *   document) before write access arrived; editing starts when it does.
 * - `viewing`: writable, showing the read view.
 * - `editing`: writable, showing the edit fields.
 *
 * Replaces the `isEditing` + `pendingInitialEditing` pair and two effects,
 * which could hold editing without write access (a toggle while read-only)
 * and re-applied the initial edit request on every write-access change.
 */
export type StructuredDocumentEditingState =
  | { readonly status: "editing" }
  | { readonly status: "locked" }
  | { readonly status: "viewing" }
  | { readonly status: "waiting-for-write-access" };

type StructuredDocumentEditingEvent =
  | { readonly type: "edit-entered" }
  | { readonly type: "initial-edit-requested" }
  | { readonly type: "toggled" }
  | { readonly canWrite: boolean; readonly type: "write-access-changed" };

const EDITING: StructuredDocumentEditingState = { status: "editing" };
const LOCKED: StructuredDocumentEditingState = { status: "locked" };
const VIEWING: StructuredDocumentEditingState = { status: "viewing" };
const WAITING: StructuredDocumentEditingState = {
  status: "waiting-for-write-access",
};

export function initialStructuredDocumentEditingState(input: {
  canWrite: boolean;
  initialEditing: boolean;
}): StructuredDocumentEditingState {
  if (input.canWrite) {
    return input.initialEditing ? EDITING : VIEWING;
  }

  return input.initialEditing ? WAITING : LOCKED;
}

function encodeEditingStatus(
  state: StructuredDocumentEditingState,
): StructuredEditingStatus {
  switch (state.status) {
    case "editing":
      return StructuredEditingStatus.EDITING;
    case "locked":
      return StructuredEditingStatus.LOCKED;
    case "viewing":
      return StructuredEditingStatus.VIEWING;
    case "waiting-for-write-access":
      return StructuredEditingStatus.WAITING_FOR_WRITE_ACCESS;
    default:
      return assertNever(state);
  }
}

function decodeEditingStatus(
  status: StructuredEditingStatus,
): StructuredDocumentEditingState {
  switch (status) {
    case StructuredEditingStatus.EDITING:
      return EDITING;
    case StructuredEditingStatus.LOCKED:
      return LOCKED;
    case StructuredEditingStatus.VIEWING:
      return VIEWING;
    case StructuredEditingStatus.WAITING_FOR_WRITE_ACCESS:
      return WAITING;
    default:
      throw new Error(`Unexpected structured editing status: ${status}`);
  }
}

function encodeEditingEvent(event: StructuredDocumentEditingEvent): {
  canWrite: boolean;
  eventKind: StructuredEditingEventKind;
} {
  switch (event.type) {
    case "edit-entered":
      return {
        canWrite: false,
        eventKind: StructuredEditingEventKind.EDIT_ENTERED,
      };
    case "initial-edit-requested":
      return {
        canWrite: false,
        eventKind: StructuredEditingEventKind.INITIAL_EDIT_REQUESTED,
      };
    case "toggled":
      return {
        canWrite: false,
        eventKind: StructuredEditingEventKind.TOGGLED,
      };
    case "write-access-changed":
      return {
        canWrite: event.canWrite,
        eventKind: StructuredEditingEventKind.WRITE_ACCESS_CHANGED,
      };
    default:
      return assertNever(event);
  }
}

/**
 * Pure transition backed by `tearleads-viewmodels`; returns the same reference
 * for events that change nothing so React skips the re-render.
 *
 * | state \ event | initial-edit-requested | toggled | edit-entered | write access gained | write access lost |
 * | ------------- | ---------------------- | ------- | ------------ | ------------------- | ----------------- |
 * | locked        | waiting                | (same)  | (same)       | viewing             | (same)            |
 * | waiting       | (same)                 | (same)  | (same)       | editing             | (same)            |
 * | viewing       | editing                | editing | editing      | (same)              | locked            |
 * | editing       | (same)                 | viewing | (same)       | (same)              | locked            |
 */
export function transitionStructuredDocumentEditing(
  state: StructuredDocumentEditingState,
  event: StructuredDocumentEditingEvent,
): StructuredDocumentEditingState {
  const { canWrite, eventKind } = encodeEditingEvent(event);
  const response =
    getRustDocumentProjectorClient().transitionStructuredDocumentEditing({
      canWrite,
      eventKind,
      status: encodeEditingStatus(state),
    });
  if (!response.changed) {
    return state;
  }
  return decodeEditingStatus(response.status);
}

function assertNever(value: never): never {
  throw new Error(
    `Unhandled structured document editing value: ${JSON.stringify(value)}`,
  );
}
