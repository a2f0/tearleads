import { expect, test } from "bun:test";
import {
  type ContactAddressCreationState,
  transitionContactAddressCreation as transition,
} from "./contactAddressCreationState";

const CREATING: ContactAddressCreationState = { status: "creating" };
const FIELDS = { postalCode: "00123", street: "Original" };

// Exhaustive transition and guard coverage lives in `cargo test -p tearleads-viewmodels`
// (`slices/tests_documents.rs`). This test checks the TS field-record adapter.
test("contactAddressCreationState adapter converts field records, accumulates patches, and preserves no-op identity", () => {
  const unconfirmed = transition(CREATING, {
    fields: FIELDS,
    id: "original-id",
    type: "returned",
  });
  const identified = transition(unconfirmed, {
    exists: true,
    type: "reconciled",
  });
  expect(identified).toEqual({
    fields: FIELDS,
    id: "original-id",
    status: "identified",
  });
  expect(
    transition(identified, { fields: FIELDS, id: "dup", type: "returned" }),
  ).toBe(identified);

  const updating = transition(identified, {
    fields: { ...FIELDS, street: "Edited" },
    type: "edit",
  });
  expect(updating).toEqual({
    fields: { ...FIELDS, street: "Edited" },
    id: "original-id",
    patch: { street: "Edited" },
    status: "updating",
  });
  expect(transition(updating, { type: "saved" })).toEqual({
    fields: { ...FIELDS, street: "Edited" },
    id: "original-id",
    status: "identified",
  });
});
