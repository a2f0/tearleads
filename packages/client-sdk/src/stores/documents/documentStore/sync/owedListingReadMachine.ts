import {
  CoreOwedListingReadStatus,
  OwedListingReadEventKind,
} from "@tearleads/core";
import { getRustSubsystemsClient } from "../../../../data/shared/rustClient";
import type { DocumentListingRevalidation } from "../../../../workflows/documents";

/**
 * What a store knows of the read its document is owed beyond its own probes;
 * `null` when it knows of none. Backed by `tearleads-client`.
 */
export type OwedListingReadState =
  | { readonly read: DocumentListingRevalidation; readonly status: "owed" }
  | { readonly read: DocumentListingRevalidation; readonly status: "retried" }
  | { readonly status: "withheld" };

export type OwedListingReadEvent =
  | {
      readonly read: DocumentListingRevalidation | null;
      readonly type: "observed";
    }
  | { readonly read: DocumentListingRevalidation; readonly type: "paid" }
  | { readonly read: DocumentListingRevalidation; readonly type: "unpaid" }
  | { readonly type: "cursorRead"; readonly withheld: boolean };

function toProtoStatus(
  state: OwedListingReadState | null,
): CoreOwedListingReadStatus {
  if (!state) return CoreOwedListingReadStatus.NONE;
  switch (state.status) {
    case "owed":
      return CoreOwedListingReadStatus.OWED;
    case "retried":
      return CoreOwedListingReadStatus.RETRIED;
    case "withheld":
      return CoreOwedListingReadStatus.WITHHELD;
  }
}

function toProtoEvent(event: OwedListingReadEvent): OwedListingReadEventKind {
  switch (event.type) {
    case "observed":
      return OwedListingReadEventKind.OBSERVED;
    case "paid":
      return OwedListingReadEventKind.PAID;
    case "unpaid":
      return OwedListingReadEventKind.UNPAID;
    case "cursorRead":
      return OwedListingReadEventKind.CURSOR_READ;
  }
}

function resolveOwedRead(
  useEventRead: boolean,
  state: OwedListingReadState | null,
  event: OwedListingReadEvent,
): DocumentListingRevalidation | null {
  if (useEventRead && event.type !== "cursorRead" && event.read !== null) {
    return event.read;
  }
  return state !== null && state.status !== "withheld" ? state.read : null;
}

function decodeOwedListingRead(
  status: CoreOwedListingReadStatus,
  read: DocumentListingRevalidation | null,
): OwedListingReadState | null {
  switch (status) {
    case CoreOwedListingReadStatus.NONE:
      return null;
    case CoreOwedListingReadStatus.WITHHELD:
      return { status: "withheld" };
    case CoreOwedListingReadStatus.OWED:
      if (!read) {
        throw new Error("Missing DocumentListingRevalidation for owed");
      }
      return { read, status: "owed" };
    case CoreOwedListingReadStatus.RETRIED:
      if (!read) {
        throw new Error("Missing DocumentListingRevalidation for retried");
      }
      return { read, status: "retried" };
    default:
      throw new Error(
        `@tearleads/core returned unexpected OwedListingReadStatus: ${String(status)}`,
      );
  }
}

export function transitionOwedListingRead(
  state: OwedListingReadState | null,
  event: OwedListingReadEvent,
): OwedListingReadState | null {
  const currentRevision =
    state !== null && state.status !== "withheld"
      ? state.read.revision
      : undefined;
  const eventRevision =
    event.type !== "cursorRead" && event.read !== null
      ? event.read.revision
      : undefined;
  const response = getRustSubsystemsClient().transitionOwedListingRead({
    currentRevision,
    cursorWithheld: event.type === "cursorRead" ? event.withheld : false,
    eventKind: toProtoEvent(event),
    eventRevision,
    status: toProtoStatus(state),
  });
  if (!response.changed) return state;
  return decodeOwedListingRead(
    response.status,
    resolveOwedRead(response.useEventRead, state, event),
  );
}
