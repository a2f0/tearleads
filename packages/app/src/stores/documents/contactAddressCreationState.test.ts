import { expect, test } from "bun:test";
import {
  type ContactAddressCreationState,
  transitionContactAddressCreation as transition,
} from "./contactAddressCreationState";

const CREATING: ContactAddressCreationState = { status: "creating" };
const FIELDS = { postalCode: "00123", street: "Original" };

// Exhaustive transition and guard coverage lives in `cargo test -p tearleads-viewmodels`
// (`slices/tests_documents.rs`). This test exercises all 5 statuses and all 6
// event variants end-to-end through the TS ↔ proto ↔ Rust ViewModel adapter.
test("contactAddressCreationState adapter covers every status, event, and field-record patch", () => {
  // creating -> refused -> retry -> creating
  const refused = transition(CREATING, { type: "refused" });
  expect(refused).toEqual({ status: "refused" });
  expect(transition(refused, { type: "retry" })).toEqual({
    status: "creating",
  });

  // creating -> unconfirmed -> reconciled(false) -> creating
  const unconfirmed = transition(CREATING, {
    fields: FIELDS,
    id: "original-id",
    type: "returned",
  });
  expect(unconfirmed).toEqual({
    fields: FIELDS,
    id: "original-id",
    status: "unconfirmed",
  });
  expect(
    transition(unconfirmed, { exists: false, type: "reconciled" }),
  ).toEqual({ status: "creating" });

  // unconfirmed -> reconciled(true) -> identified -> edit -> edit (accumulates) -> saved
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

  const updating1 = transition(identified, {
    fields: { ...FIELDS, street: "Edited" },
    type: "edit",
  });
  const updating2 = transition(updating1, {
    fields: { postalCode: "99999", street: "Edited" },
    type: "edit",
  });
  expect(updating2).toEqual({
    fields: { postalCode: "99999", street: "Edited" },
    id: "original-id",
    patch: { postalCode: "99999", street: "Edited" },
    status: "updating",
  });
  expect(transition(updating2, { type: "saved" })).toEqual({
    fields: { postalCode: "99999", street: "Edited" },
    id: "original-id",
    status: "identified",
  });
});
