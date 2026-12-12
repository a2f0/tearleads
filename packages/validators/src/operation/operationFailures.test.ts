import { expect, test } from "bun:test";
import { z } from "zod";
import { SessionFailureResponseSchema } from "../response/auth/sessionFailure";
import { ErrorResponseSchema } from "../response/error";
import { PaymentRequiredErrorResponseSchema } from "../response/organizationBilling";
import { operationFailures } from "./definition";

test("maps each listed status to its conventional failure body", () => {
  const failures = operationFailures([400, 401, 402, 404, 500]);

  expect(failures.failureResponses[400]).toBe(ErrorResponseSchema);
  expect(failures.failureResponses[401]).toBe(SessionFailureResponseSchema);
  expect(failures.failureResponses[402]).toBe(
    PaymentRequiredErrorResponseSchema,
  );
  expect(failures.failureResponses[404]).toBe(ErrorResponseSchema);
  expect(failures.failureResponses[500]).toBe(ErrorResponseSchema);
  expect(Object.keys(failures.failureResponses)).toEqual([
    "400",
    "401",
    "402",
    "404",
    "500",
  ]);
});

test("lets an override replace a status's conventional body", () => {
  const ChallengeSchema = z.strictObject({ challenge: z.string() });
  const failures = operationFailures([401, 409, 500], {
    401: ChallengeSchema,
    409: ChallengeSchema,
  });

  expect(failures.failureResponses[401]).toBe(ChallengeSchema);
  expect(failures.failureResponses[409]).toBe(ChallengeSchema);
  expect(failures.failureResponses[500]).toBe(ErrorResponseSchema);
});

type IsEqual<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <
    Value,
  >() => Value extends Right ? 1 : 2
    ? true
    : false;

function assertType<Condition extends true>(_condition?: Condition): void {}

test("keeps each status's exact schema type", () => {
  const ChallengeSchema = z.strictObject({ challenge: z.string() });
  const failures = operationFailures([401, 402, 409, 500], {
    409: ChallengeSchema,
  });
  type Responses = typeof failures.failureResponses;

  assertType<IsEqual<Responses[401], typeof SessionFailureResponseSchema>>();
  assertType<
    IsEqual<Responses[402], typeof PaymentRequiredErrorResponseSchema>
  >();
  assertType<IsEqual<Responses[409], typeof ChallengeSchema>>();
  assertType<IsEqual<Responses[500], typeof ErrorResponseSchema>>();
  assertType<
    IsEqual<typeof failures.failureStatuses, readonly [401, 402, 409, 500]>
  >();
});

test("refuses an override for a status the list does not name", () => {
  const overrides: Readonly<Record<number, z.ZodType>> = {
    490: ErrorResponseSchema,
  };
  expect(() => operationFailures([400, 500], overrides)).toThrow(
    "An override names failure status 490, which is not listed",
  );
});

test("returns the status list it was given, in order", () => {
  const statuses = [500, 400, 401] as const;
  const failures = operationFailures(statuses);

  expect(failures.failureStatuses).toBe(statuses);
  expect(failures.failureStatuses).toEqual([500, 400, 401]);
});
