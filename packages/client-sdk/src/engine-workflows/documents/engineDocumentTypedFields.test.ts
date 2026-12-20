import { expect, test } from "bun:test";
import {
  type EngineDocumentTypedFieldsEvent,
  NO_TYPED_FIELDS,
  showTypedFields,
  transitionEngineDocumentTypedFields,
  unsavedFieldPatch,
  unsavedFieldsReason,
} from "./engineDocumentTypedFields";

const after = (...events: ReadonlyArray<EngineDocumentTypedFieldsEvent>) =>
  events.reduce(transitionEngineDocumentTypedFields, NO_TYPED_FIELDS);
const typed = (edit: number, patch: Readonly<Record<string, string | null>>) =>
  ({ edit, patch, status: "typed", type: "typed" }) as const;
const ENGINE = { city: "Bern", name: "Ada" };

test("a stored edit ends only what was typed until then", () => {
  const state = after(
    typed(1, { city: "Basel", name: "Eve" }),
    typed(2, { city: "Chur" }),
    { edit: 1, type: "stored" },
  );
  expect(showTypedFields(state, ENGINE)).toEqual({ city: "Chur", name: "Ada" });
});

test("an unsaved value is there again when a newer one is withdrawn", () => {
  const typedOver = after(
    typed(1, { city: "Basel" }),
    { edit: 1, reason: "refused", type: "failed" },
    typed(2, { city: "Chur" }),
  );
  expect(showTypedFields(typedOver, ENGINE)).toMatchObject({ city: "Chur" });
  // An edit that was sent in between takes the unsaved value along.
  expect(unsavedFieldPatch(typedOver)).toEqual({ city: "Basel" });

  const withdrawn = transitionEngineDocumentTypedFields(typedOver, {
    edit: 2,
    type: "withdrawn",
  });
  expect(showTypedFields(withdrawn, ENGINE)).toMatchObject({ city: "Basel" });
  expect(unsavedFieldPatch(withdrawn)).toEqual({ city: "Basel" });
  expect(unsavedFieldsReason(withdrawn)).toBe("refused");

  const failed = transitionEngineDocumentTypedFields(typedOver, {
    edit: 2,
    reason: "refused",
    type: "failed",
  });
  expect(unsavedFieldPatch(failed)).toEqual({ city: "Chur" });
  expect(failed.get("city")).toHaveLength(1);
});

test("a failed edit leaves newer values alone, and the next stored one ends it", () => {
  const failed = after(
    typed(1, { city: null, name: "Eve" }),
    typed(2, { city: "Chur" }),
    { edit: 1, reason: "refused", type: "failed" },
  );
  expect(showTypedFields(failed, ENGINE)).toEqual({
    city: "Chur",
    name: "Eve",
  });
  expect(unsavedFieldPatch(failed)).toEqual({ city: null, name: "Eve" });
  expect(unsavedFieldsReason(failed)).toBe("refused");
  const stored = transitionEngineDocumentTypedFields(failed, {
    edit: 2,
    type: "stored",
  });
  expect(showTypedFields(stored, ENGINE)).toEqual(ENGINE);
  expect(unsavedFieldsReason(stored)).toBeNull();
});

test("a withdrawn edit takes only its own values away", () => {
  const state = after(
    typed(1, { name: null }),
    { edit: 1, reason: "read-only", type: "failed" },
    typed(2, { city: "Chur" }),
    { edit: 2, type: "withdrawn" },
  );
  expect(showTypedFields(state, ENGINE)).toEqual({ city: "Bern" });
  expect(unsavedFieldsReason(state)).toBe("read-only");
});

test("a value for a document that is not open yet shows only once it failed", () => {
  const waiting = after({
    ...typed(1, { city: "Basel" }),
    status: "unopened",
  });
  expect(showTypedFields(waiting, ENGINE)).toEqual(ENGINE);
  expect(unsavedFieldsReason(waiting)).toBeNull();
  const failed = transitionEngineDocumentTypedFields(waiting, {
    edit: 1,
    reason: "refused",
    type: "failed",
  });
  expect(showTypedFields(failed, ENGINE)).toEqual({
    ...ENGINE,
    city: "Basel",
  });
  expect(unsavedFieldPatch(failed)).toEqual({ city: "Basel" });
});

test("only a document that never opened for writing drops what was typed", () => {
  const unopened = {
    ...typed(1, { city: "Basel" }),
    status: "unopened",
  } as const;
  const failed = { edit: 1, reason: "read-only", type: "failed" } as const;
  expect(after(unopened, failed).size).toBe(0);
  const opened = after(unopened, { type: "opened" }, failed);
  expect(unsavedFieldPatch(opened)).toEqual({ city: "Basel" });
});
