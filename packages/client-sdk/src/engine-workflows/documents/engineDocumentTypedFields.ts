import type { UnsavedReason } from "./engineDocumentTypedText";

/** Values by field. Null removes the field. */
export type EngineDocumentFieldPatch = Readonly<Record<string, string | null>>;

/**
 * A value typed here that the engine has not confirmed, with the number of the
 * edit that brought it.
 */
type TypedField =
  /** Not shown: the document is not open yet, or is still of another kind. */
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
      readonly isShown: boolean;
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

/** What becomes of one value when an edit ends. Null: the engine's value shows again. */
function endField(
  field: TypedField,
  event: Exclude<EngineDocumentTypedFieldsEvent, { readonly type: "typed" }>,
): TypedField | null {
  switch (event.type) {
    case "stored":
      return field.edit <= event.edit ? null : field;
    case "failed":
      return field.edit <= event.edit
        ? {
            edit: field.edit,
            reason: event.reason,
            status: "unsaved",
            value: field.value,
          }
        : field;
    case "withdrawn":
      return field.edit === event.edit ? null : field;
  }
}

export function transitionEngineDocumentTypedFields(
  state: EngineDocumentTypedFields,
  event: EngineDocumentTypedFieldsEvent,
): EngineDocumentTypedFields {
  const next = new Map(state);
  if (event.type === "typed") {
    const status = event.isShown ? "typed" : "waiting";
    for (const [key, value] of Object.entries(event.patch)) {
      next.set(key, { edit: event.edit, status, value });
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
    if (status === "waiting") continue;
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
