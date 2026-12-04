import { expect, test } from "bun:test";
import { createMockRequestFailure } from "@tearleads/test-utils";
import type { CreateOrganizationRequest } from "@tearleads/validators/request";
import { transitionOrganizationCreation } from "./organizationCreationState";

const dummyRequest = {
  organizationId: "org-1",
  userId: "user-1",
} as unknown as CreateOrganizationRequest;

test("409 user_key_epoch_stale transitions to stale_user_key_epoch so the attempt is rebuilt after refresh", () => {
  const next = transitionOrganizationCreation(
    { request: dummyRequest, status: "pending" },
    {
      request: dummyRequest,
      result: createMockRequestFailure({
        code: "user_key_epoch_stale",
        message:
          "initialAdminGroup member envelope targets a stale user key epoch",
        status: 409,
      }),
      type: "result",
    },
  );
  expect(next).toEqual({
    request: dummyRequest,
    status: "stale_user_key_epoch",
  });
});

test("generic 409 without user_key_epoch_stale stays pending", () => {
  const initial = { request: dummyRequest, status: "pending" as const };
  const next = transitionOrganizationCreation(initial, {
    request: dummyRequest,
    result: createMockRequestFailure({
      code: "state_conflict",
      message: "conflict",
      status: 409,
    }),
    type: "result",
  });
  expect(next).toBe(initial);
});
