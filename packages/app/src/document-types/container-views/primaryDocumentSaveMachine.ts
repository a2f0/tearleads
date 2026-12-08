import {
  PrimaryDocumentSaveEventKind,
  PrimaryDocumentSaveStatus,
} from "@tearleads/core";
import { getRustDocumentProjectorClient } from "../../utils/rustViewModels";

export type PrimaryDocumentSaveState =
  | { status: "idle" }
  | { status: "saving"; request: object }
  | { status: "failed"; error: string };
export type PrimaryDocumentSaveEvent =
  | { type: "save"; request: object }
  | { type: "saved"; request: object }
  | { type: "failed"; request: object; error: string };

function encodeSaveStatus(
  state: PrimaryDocumentSaveState,
): PrimaryDocumentSaveStatus {
  switch (state.status) {
    case "idle":
      return PrimaryDocumentSaveStatus.IDLE;
    case "saving":
      return PrimaryDocumentSaveStatus.SAVING;
    case "failed":
      return PrimaryDocumentSaveStatus.FAILED;
  }
}

function encodeSaveEventKind(
  event: PrimaryDocumentSaveEvent,
): PrimaryDocumentSaveEventKind {
  switch (event.type) {
    case "save":
      return PrimaryDocumentSaveEventKind.SAVE;
    case "saved":
      return PrimaryDocumentSaveEventKind.SAVED;
    case "failed":
      return PrimaryDocumentSaveEventKind.FAILED;
  }
}

export function transitionPrimaryDocumentSave(
  state: PrimaryDocumentSaveState,
  event: PrimaryDocumentSaveEvent,
): PrimaryDocumentSaveState {
  const response =
    getRustDocumentProjectorClient().transitionPrimaryDocumentSave({
      currentError: state.status === "failed" ? state.error : "",
      eventError: event.type === "failed" ? event.error : "",
      eventKind: encodeSaveEventKind(event),
      sameRequest: state.status === "saving" && state.request === event.request,
      status: encodeSaveStatus(state),
    });
  if (!response.changed) {
    return state;
  }
  switch (response.status) {
    case PrimaryDocumentSaveStatus.IDLE:
      return { status: "idle" };
    case PrimaryDocumentSaveStatus.SAVING:
      if (response.useEventRequest && event.type === "save") {
        return { request: event.request, status: "saving" };
      }
      if (state.status === "saving") {
        return { request: state.request, status: "saving" };
      }
      throw new Error(
        "Primary document save transitioned to saving without request",
      );
    case PrimaryDocumentSaveStatus.FAILED:
      return { error: response.error, status: "failed" };
    default:
      throw new Error(
        `Unexpected primary document save status: ${response.status}`,
      );
  }
}
