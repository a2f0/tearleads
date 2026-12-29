import { expect, test } from "bun:test";
import {
  ChallengeRequestSchema,
  RegistrationRequestSchema,
  VerifyRequestSchema,
} from "../request";
import {
  ChallengeErrorResponseSchema,
  ChallengeResponseSchema,
  DestroySessionResponseSchema,
  ErrorResponseSchema,
  ListSessionsResponseSchema,
  RegistrationConflictResponseSchema,
  RegistrationResponseSchema,
  UserIdentityResponseSchema,
  VerifyFailureResponseSchema,
  VerifySuccessResponseSchema,
  WebSocketTicketResponseSchema,
} from "../response";
import {
  challengeOperation,
  destroySessionOperation,
  listSessionsOperation,
  logoutOperation,
  registerOperation,
  userIdentityOperation,
  verifyOperation,
  webSocketTicketOperation,
} from "./auth";
import { operationRequestPath, operationRoutePath } from "./definition";
import {
  expectPublicContracts,
  expectSessionContract,
} from "./operationContract.testUtils";

test("auth operations own their HTTP contract metadata", () => {
  expectPublicContracts([
    [
      challengeOperation,
      "auth.challenge",
      "POST",
      [400, 404, 500, 503],
      {
        body: ChallengeRequestSchema,
        path: "/auth/challenge",
        responses: { 200: ChallengeResponseSchema },
      },
      { 400: ChallengeErrorResponseSchema, 404: ChallengeErrorResponseSchema },
    ],
    [
      verifyOperation,
      "auth.verify",
      "POST",
      [400, 401, 403, 404, 429, 500, 503],
      {
        body: VerifyRequestSchema,
        path: "/auth/verify",
        responses: { 200: VerifySuccessResponseSchema },
      },
      {
        400: ChallengeErrorResponseSchema,
        401: VerifyFailureResponseSchema,
        403: VerifyFailureResponseSchema,
        404: VerifyFailureResponseSchema,
        429: VerifyFailureResponseSchema,
      },
    ],
    [
      registerOperation,
      "auth.register",
      "POST",
      [400, 403, 404, 409, 500, 503],
      {
        body: RegistrationRequestSchema,
        path: "/auth/register",
        responses: { 200: RegistrationResponseSchema },
      },
      { 409: RegistrationConflictResponseSchema },
    ],
  ]);
});

test("session and identity operations own their HTTP contract metadata", () => {
  const sessionContracts = [
    [
      logoutOperation,
      "auth.logout",
      "POST",
      [401, 500, 503],
      "/auth/logout",
      DestroySessionResponseSchema,
    ],
    [
      webSocketTicketOperation,
      "auth.webSocketTicket",
      "POST",
      [401, 500, 503],
      "/auth/ws-ticket",
      WebSocketTicketResponseSchema,
    ],
    [
      listSessionsOperation,
      "auth.sessions.list",
      "GET",
      [401, 500, 503],
      "/auth/sessions",
      ListSessionsResponseSchema,
    ],
    [
      destroySessionOperation,
      "auth.sessions.destroy",
      "DELETE",
      [400, 401, 404, 500, 503],
      "/auth/sessions/{sessionId}",
      DestroySessionResponseSchema,
    ],
    [
      userIdentityOperation,
      "auth.userIdentity",
      "GET",
      [400, 401, 404, 409, 500, 503],
      "/auth/user-identity/{userId}",
      UserIdentityResponseSchema,
    ],
  ] as const;

  for (const [
    operation,
    id,
    method,
    failureStatuses,
    path,
    responseSchema,
  ] of sessionContracts) {
    expectSessionContract(operation, id, method, failureStatuses, {
      path,
      responses: { 200: responseSchema },
    });
    expect("body" in operation ? operation.body : undefined).toBeUndefined();
    expect(Object.values(operation.failureResponses)).toContain(
      ErrorResponseSchema,
    );
  }
});

test("auth operation paths are shared with validated parameters", () => {
  expect(operationRoutePath(challengeOperation)).toBe("/auth/challenge");
  expect(operationRequestPath(challengeOperation, {})).toBe("/auth/challenge");
  expect(operationRoutePath(verifyOperation)).toBe("/auth/verify");
  expect(operationRequestPath(verifyOperation, {})).toBe("/auth/verify");
  expect(operationRequestPath(registerOperation, {})).toBe("/auth/register");
  expect(operationRequestPath(logoutOperation, {})).toBe("/auth/logout");
  expect(operationRequestPath(listSessionsOperation, {})).toBe(
    "/auth/sessions",
  );
  expect(
    operationRequestPath(destroySessionOperation, {
      sessionId: "a".repeat(64),
    }),
  ).toBe(`/auth/sessions/${"a".repeat(64)}`);
  expect(() =>
    operationRequestPath(destroySessionOperation, { sessionId: "invalid" }),
  ).toThrow("Invalid path parameters for auth.sessions.destroy");
  expect(
    operationRequestPath(userIdentityOperation, { userId: "user/id" }),
  ).toBe("/auth/user-identity/user%2Fid");
  expect(operationRequestPath(webSocketTicketOperation, {})).toBe(
    "/auth/ws-ticket",
  );
});
