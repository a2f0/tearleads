import type { UnsavedReason } from "./engineDocumentTypedText";

/** Values by field. Null removes the field. */
export type EngineDocumentFieldPatch = Readonly<Record<string, string | null>>;

/**
 * A value typed here that the engine has not confirmed, with the number of the
 * edit that brought it.
 */
type TypedField =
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
      readonly type: "typed";
    }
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

export function transitionEngineDocumentTypedFields(
  state: EngineDocumentTypedFields,
  event: EngineDocumentTypedFieldsEvent,
): EngineDocumentTypedFields {
  const next = new Map(state);
  if (event.type === "typed") {
    for (const [key, value] of Object.entries(event.patch)) {
      next.set(key, { edit: event.edit, status: "typed", value });
    }
    return next;
  }
  for (const [key, field] of state) {
    switch (event.type) {
      case "stored":
        if (field.edit <= event.edit) next.delete(key);
        break;
      case "failed":
        if (field.edit <= event.edit) {
          next.set(key, {
            edit: field.edit,
            reason: event.reason,
            status: "unsaved",
            value: field.value,
          });
        }
        break;
      case "withdrawn":
        if (field.edit === event.edit) next.delete(key);
        break;
    }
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
  for (const [key, { value }] of state) {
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
