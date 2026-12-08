import { getRustSliceViewModelClient } from "@tearleads/app-domain/utils/rustViewModels";
import { ContactAddressEventKind, ContactAddressStatus } from "@tearleads/core";

type Fields = Readonly<Record<string, string>>;

export type ContactAddressCreationState =
  | { status: "creating" }
  | { status: "refused" }
  | { status: "unconfirmed"; id: string; fields: Fields }
  | { status: "identified"; id: string; fields: Fields }
  | { status: "updating"; id: string; fields: Fields; patch: Fields };

type Event =
  | { type: "refused" }
  | { type: "retry" }
  | { type: "returned"; id: string; fields: Fields }
  | { type: "reconciled"; exists: boolean }
  | { type: "edit"; fields: Fields }
  | { type: "saved" };

function toEntries(fields: Fields): Array<{ key: string; value: string }> {
  return Object.entries(fields).map(([key, value]) => ({ key, value }));
}

function fromEntries(
  entries: ReadonlyArray<{ readonly key: string; readonly value: string }>,
): Fields {
  return Object.fromEntries(entries.map(({ key, value }) => [key, value]));
}

function encodeAddressState(state: ContactAddressCreationState): {
  currentFields: Array<{ key: string; value: string }>;
  currentId: string;
  currentPatch: Array<{ key: string; value: string }>;
  status: ContactAddressStatus;
} {
  switch (state.status) {
    case "creating":
      return {
        currentFields: [],
        currentId: "",
        currentPatch: [],
        status: ContactAddressStatus.CREATING,
      };
    case "refused":
      return {
        currentFields: [],
        currentId: "",
        currentPatch: [],
        status: ContactAddressStatus.REFUSED,
      };
    case "unconfirmed":
      return {
        currentFields: toEntries(state.fields),
        currentId: state.id,
        currentPatch: [],
        status: ContactAddressStatus.UNCONFIRMED,
      };
    case "identified":
      return {
        currentFields: toEntries(state.fields),
        currentId: state.id,
        currentPatch: [],
        status: ContactAddressStatus.IDENTIFIED,
      };
    case "updating":
      return {
        currentFields: toEntries(state.fields),
        currentId: state.id,
        currentPatch: toEntries(state.patch),
        status: ContactAddressStatus.UPDATING,
      };
  }
}

function encodeAddressEvent(event: Event): {
  eventExists: boolean;
  eventFields: Array<{ key: string; value: string }>;
  eventId: string;
  eventKind: ContactAddressEventKind;
} {
  switch (event.type) {
    case "refused":
      return {
        eventExists: false,
        eventFields: [],
        eventId: "",
        eventKind: ContactAddressEventKind.REFUSED,
      };
    case "retry":
      return {
        eventExists: false,
        eventFields: [],
        eventId: "",
        eventKind: ContactAddressEventKind.RETRY,
      };
    case "returned":
      return {
        eventExists: false,
        eventFields: toEntries(event.fields),
        eventId: event.id,
        eventKind: ContactAddressEventKind.RETURNED,
      };
    case "reconciled":
      return {
        eventExists: event.exists,
        eventFields: [],
        eventId: "",
        eventKind: ContactAddressEventKind.RECONCILED,
      };
    case "edit":
      return {
        eventExists: false,
        eventFields: toEntries(event.fields),
        eventId: "",
        eventKind: ContactAddressEventKind.EDIT,
      };
    case "saved":
      return {
        eventExists: false,
        eventFields: [],
        eventId: "",
        eventKind: ContactAddressEventKind.SAVED,
      };
  }
}

// A thrown SDK call with no returned id stays "creating": there is no safe
// identity to recover and guessing a replacement could duplicate a live row.
// A null return proves no row was mutated, so the intent moves to "refused"
// while keeping its store, lifetime, and author bindings for a later retry.
export function transitionContactAddressCreation(
  state: ContactAddressCreationState,
  event: Event,
): ContactAddressCreationState {
  const response =
    getRustSliceViewModelClient().transitionContactAddressCreation({
      ...encodeAddressState(state),
      ...encodeAddressEvent(event),
    });
  if (!response.changed) {
    return state;
  }
  switch (response.status) {
    case ContactAddressStatus.CREATING:
      return { status: "creating" };
    case ContactAddressStatus.REFUSED:
      return { status: "refused" };
    case ContactAddressStatus.UNCONFIRMED:
      return {
        fields: fromEntries(response.fields),
        id: response.id,
        status: "unconfirmed",
      };
    case ContactAddressStatus.IDENTIFIED:
      return {
        fields: fromEntries(response.fields),
        id: response.id,
        status: "identified",
      };
    case ContactAddressStatus.UPDATING:
      return {
        fields: fromEntries(response.fields),
        id: response.id,
        patch: fromEntries(response.patch),
        status: "updating",
      };
    default:
      throw new Error(`Unexpected contact address status: ${response.status}`);
  }
}
