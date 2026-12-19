import type { UnsavedReason } from "./engineDocumentTypedText";

/** Values by field. Null removes the field. */
export type EngineDocumentFieldPatch = Readonly<Record<string, string | null>>;

/**
 * A value typed here that the engine has not confirmed, with the number of the
 * edit that brought it.
 */
type TypedField =
  /** Not shown: nobody knows yet whether the document can be written. */
  | {
      readonly edit: number;
      readonly status: "unopened";
      readonly value: string | null;
    }
  /** Not shown: the document opened for writing, maybe as another kind. */
  | {
      readonly edit: number;
      readonly status: "waiting";
      readonly value: string | null;
    }
  | {
      readonly edit: number;
      readonly status: "typed";
      readonly value: string | null;
    }
  | {
      readonly edit: number;
      readonly reason: UnsavedReason;
      readonly status: "unsaved";
      readonly value: string | null;
    };

/** The unconfirmed values by field. Every other field shows the engine's. */
export type EngineDocumentTypedFields = ReadonlyMap<string, TypedField>;

export type EngineDocumentTypedFieldsEvent =
  | {
      readonly edit: number;
      readonly patch: EngineDocumentFieldPatch;
      readonly status: "typed" | "unopened" | "waiting";
      readonly type: "typed";
    }
  /** The document is open and can be written. */
  | { readonly type: "opened" }
  /** The engine took this edit, which carried what was left of older ones. */
  | { readonly edit: number; readonly type: "stored" }
  /** The edit could not be stored. Its values go along with the next one. */
  | {
      readonly edit: number;
      readonly reason: UnsavedReason;
      readonly type: "failed";
    }
  /** Nobody wants the edit any more. */
  | { readonly edit: number; readonly type: "withdrawn" };

export const NO_TYPED_FIELDS: EngineDocumentTypedFields = new Map();

/** What becomes of one value after an event. Null: the engine's value shows again. */
function endField(
  field: TypedField,
  event: Exclude<EngineDocumentTypedFieldsEvent, { readonly type: "typed" }>,
): TypedField | null {
  const { edit, value } = field;
  switch (event.type) {
    case "opened":
      return field.status === "unopened"
        ? { edit, status: "waiting", value }
        : field;
    case "stored":
      return edit <= event.edit ? null : field;
    case "failed":
      if (edit > event.edit) return field;
      // Nobody could ever type in a document that opened as read-only.
      if (event.reason === "read-only" && field.status === "unopened") {
        return null;
      }
      return { edit, reason: event.reason, status: "unsaved", value };
    case "withdrawn":
      return edit === event.edit ? null : field;
  }
}

export function transitionEngineDocumentTypedFields(
  state: EngineDocumentTypedFields,
  event: EngineDocumentTypedFieldsEvent,
): EngineDocumentTypedFields {
  const next = new Map(state);
  if (event.type === "typed") {
    const { edit, status } = event;
    for (const [key, value] of Object.entries(event.patch)) {
      next.set(key, { edit, status, value });
    }
    return next;
  }
  for (const [key, field] of state) {
    const left = endField(field, event);
    if (left) next.set(key, left);
    else next.delete(key);
  }
  return next;
}

/** The engine's values with what was typed here in their place. */
export function showTypedFields(
  state: EngineDocumentTypedFields,
  engineFields: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  if (state.size === 0) return engineFields;
  const fields = { ...engineFields };
  for (const [key, { status, value }] of state) {
    if (status === "unopened" || status === "waiting") continue;
    if (value === null) delete fields[key];
    else fields[key] = value;
  }
  return fields;
}

/** What could not be stored so far. */
export function unsavedFieldPatch(
  state: EngineDocumentTypedFields,
): EngineDocumentFieldPatch {
  const patch: Record<string, string | null> = {};
  for (const [key, field] of state) {
    if (field.status === "unsaved") patch[key] = field.value;
  }
  return patch;
}

export function unsavedFieldsReason(
  state: EngineDocumentTypedFields,
): UnsavedReason | null {
  for (const field of state.values()) {
    if (field.status === "unsaved") return field.reason;
  }
  return null;
}
