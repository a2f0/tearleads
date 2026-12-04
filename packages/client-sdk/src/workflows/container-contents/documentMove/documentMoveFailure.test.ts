import { expect, test } from "bun:test";
import {
  DOCUMENT_MUTATION_ERROR_CODES,
  ORGANIZATION_TWO_FACTOR_ERROR_CODES,
} from "@tearleads/validators/response";
import { describeDocumentSyncSubmitFailure } from "../../documents/syncFailures/syncFailureClassification";
import {
  createDocumentMoveFailureState,
  describeRejectedDocumentMove,
  recordDocumentMoveFailure,
} from "./documentMoveFailure";

const twoFactorRefusal = {
  code: ORGANIZATION_TWO_FACTOR_ERROR_CODES.required,
  message: "Two-factor authentication required",
  status: 403,
};

test("a second-factor refusal leaves a move pending, unlike a denial", () => {
  const refused = createDocumentMoveFailureState();
  recordDocumentMoveFailure(refused, twoFactorRefusal);
  expect(refused.sawPermissionDenial).toBe(false);

  const denied = createDocumentMoveFailureState();
  recordDocumentMoveFailure(denied, { message: "Forbidden", status: 403 });
  expect(denied.sawPermissionDenial).toBe(true);

  // A denial later in the same pass still parks the move.
  recordDocumentMoveFailure(refused, { message: "Forbidden", status: 403 });
  expect(refused.sawPermissionDenial).toBe(true);
});

test("a carried-rekey cap refusal is classified separately with a distinct description", () => {
  const state = createDocumentMoveFailureState();
  recordDocumentMoveFailure(state, {
    code: DOCUMENT_MUTATION_ERROR_CODES.carriedRekeyLimitReached,
    message: "Organization carried descendant rekey limit reached",
    status: 409,
  });
  expect(state.sawCarriedRekeyLimit).toBe(true);
  expect(state.sawPermissionDenial).toBe(false);
  expect(state.sawVanishedContainer).toBe(false);
  expect(describeRejectedDocumentMove(state)).toBe(
    "Remote document move reached the organization carried-rekey limit: Organization carried descendant rekey limit reached (409)",
  );
});

test("a write a second factor held names that, not a denial", () => {
  expect(describeDocumentSyncSubmitFailure(twoFactorRefusal)).toBe(
    "The organization requires two-factor sign-in (403)",
  );
  expect(
    describeDocumentSyncSubmitFailure({ message: "Forbidden", status: 403 }),
  ).toBe("Write access denied by the server (403)");
});
