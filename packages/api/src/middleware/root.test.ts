import { expect, test } from "bun:test";
import { ORGANIZATION_TWO_FACTOR_ERROR_CODES } from "@tearleads/validators/response";
import { Hono } from "hono";
import { createApiErrorHandler } from "../diagnostics/errorHandler";
import { withRequestTwoFactorStanding } from "../utils/requestTwoFactorStanding";
import { createRequireRoot } from "./root";
import type { SessionEnv } from "./session";

const ROOT_USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "22222222-2222-4222-8222-222222222222";
const OPERATOR_ORGANIZATION_ID = "33333333-3333-4333-8333-333333333333";

function rootApp(
  sessionUserId: string | null,
  twoFactor: {
    readonly requiredOrganizationIds?: readonly string[];
    readonly verified?: boolean;
  } = {},
) {
  const app = new Hono<SessionEnv>();
  app.onError(createApiErrorHandler(() => undefined));
  app.use("*", async (c, next) => {
    if (sessionUserId === null) {
      return next();
    }
    const session = {
      createdAt: 0,
      deviceId: null,
      fingerprint: "a".repeat(64),
      id: "b".repeat(64),
      ipAddresses: [],
      lastActiveAt: 0,
      lastActiveIp: null,
      twoFactorRequiredOrganizationIds: [
        ...(twoFactor.requiredOrganizationIds ?? []),
      ],
      twoFactorVerified: twoFactor.verified ?? false,
      userId: sessionUserId,
    };
    c.set("session", session);
    return withRequestTwoFactorStanding(session, next);
  });
  app.use(
    "*",
    createRequireRoot(async (userId) =>
      userId === ROOT_USER_ID ? OPERATOR_ORGANIZATION_ID : null,
    ),
  );
  app.get("/", (c) => c.json({ ok: true }));
  return app;
}

test("requireRoot rejects requests that carry no session", async () => {
  const response = await rootApp(null).request("/");

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "Unauthorized" });
});

test("requireRoot forbids identities outside the operator organization", async () => {
  const response = await rootApp(OTHER_USER_ID).request("/");

  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "Forbidden" });
});

test("requireRoot admits administrators of the operator organization", async () => {
  const response = await rootApp(ROOT_USER_ID, {
    requiredOrganizationIds: ["44444444-4444-4444-8444-444444444444"],
  }).request("/");

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
});

test("requireRoot applies the operator organization's two-factor requirement", async () => {
  const refused = await rootApp(ROOT_USER_ID, {
    requiredOrganizationIds: [OPERATOR_ORGANIZATION_ID],
  }).request("/");

  expect(refused.status).toBe(403);
  expect(await refused.json()).toEqual({
    code: ORGANIZATION_TWO_FACTOR_ERROR_CODES.required,
    error:
      "This organization requires two-factor authentication. Turn it on, then sign in again.",
    organizationId: OPERATOR_ORGANIZATION_ID,
  });

  const admitted = await rootApp(ROOT_USER_ID, {
    requiredOrganizationIds: [OPERATOR_ORGANIZATION_ID],
    verified: true,
  }).request("/");
  expect(admitted.status).toBe(200);
});
