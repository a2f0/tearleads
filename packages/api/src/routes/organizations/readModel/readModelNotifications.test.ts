import { expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationRosterEntries } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import type { MiddlewareHandler } from "hono";
import invariant from "invariant";
import {
  createOrganizationGroupAndAssert,
  postOrganizationGroup,
  putOrganizationProfile,
} from "../../../../test/helpers/organizations/groupRouteFixtures";
import { createGroupRequest } from "../../../../test/helpers/organizations/organizationGroup";
import { registerAndAuthenticateWithOrganization } from "../../../../test/helpers/registerUser";
import type { SessionEnv } from "../../../middleware/session";
import { createRouteApp } from "../../../routeApp";

async function registeredActor() {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  return { actor, organizationId };
}

function organizationReadModelEvents(
  events: ReadonlyArray<Record<string, unknown>>,
) {
  return events.filter(
    (event) => Reflect.get(event, "type") === "organization_read_model_changed",
  );
}

test("publishes one committed hint to the active roster audience", async () => {
  const { actor, organizationId } = await registeredActor();
  const activeRecipientUserId = crypto.randomUUID();
  const disabledRecipientUserId = crypto.randomUUID();
  await db.insert(organizationRosterEntries).values([
    {
      organizationId,
      status: "active",
      userId: activeRecipientUserId,
    },
    {
      disabledAt: new Date("2026-07-17T12:00:00.000Z"),
      disabledByUserId: actor.userId,
      organizationId,
      status: "disabled",
      userId: disabledRecipientUserId,
    },
  ]);
  const publishedEvents: Array<Record<string, unknown>> = [];
  const app = createRouteApp({
    publish: async (event) => {
      publishedEvents.push(event);
    },
  });
  await createOrganizationGroupAndAssert({
    actor,
    app,
    name: "Realtime Readers",
    organizationId,
  });

  const hints = organizationReadModelEvents(publishedEvents);
  expect(hints).toHaveLength(1);
  expect(Reflect.get(hints[0] ?? {}, "organizationId")).toBe(organizationId);
  expect(Reflect.has(hints[0] ?? {}, "origin")).toBe(false);
  // The hint names the committed cursor a read returns as `nextCursor`.
  const readModel = await app.request(
    `/organizations/${organizationId}/read-model`,
    { headers: { Authorization: `Bearer ${actor.token}` } },
  );
  expect(readModel.status).toBe(200);
  const body: unknown = await readModel.json();
  invariant(typeof body === "object" && body !== null, "expected read model");
  expect(Reflect.get(hints[0] ?? {}, "cursor")).toBe(
    Reflect.get(body, "nextCursor"),
  );
  expect(Reflect.get(hints[0] ?? {}, "recipientUserIds")).toEqual(
    [actor.userId, activeRecipientUserId].sort(),
  );
});

test("does not publish a hint for a successful no-op mutation", async () => {
  const { actor, organizationId } = await registeredActor();
  const publishedEvents: Array<Record<string, unknown>> = [];
  const app = createRouteApp({
    publish: async (event) => {
      publishedEvents.push(event);
    },
  });

  const response = await putOrganizationProfile({
    actor,
    app,
    organizationId,
    profileDocumentId: null,
  });

  expect(response.status).toBe(200);
  expect(organizationReadModelEvents(publishedEvents)).toEqual([]);
});

test("a hint transport failure does not fail the committed mutation", async () => {
  const { actor, organizationId } = await registeredActor();
  const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  const app = createRouteApp({
    publish: async () => {
      throw new Error("notification transport unavailable");
    },
  });

  try {
    await createOrganizationGroupAndAssert({
      actor,
      app,
      name: "Offline Notification",
      organizationId,
    });
    expect(errorSpy).toHaveBeenCalledTimes(1);
  } finally {
    errorSpy.mockRestore();
  }
});

test("publishes a committed hint after a downstream post-commit error", async () => {
  const { actor, organizationId } = await registeredActor();
  const publishedEvents: Array<Record<string, unknown>> = [];
  const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  const requireAuth: MiddlewareHandler<SessionEnv> = async (c, next) => {
    const now = Date.now();
    c.set("session", {
      id: "post-commit-error-session",
      userId: actor.userId,
      deviceId: null,
      fingerprint: actor.fingerprint,
      createdAt: now,
      ipAddresses: [],
      lastActiveAt: now,
      lastActiveIp: null,
      twoFactorRequiredOrganizationIds: [],
      twoFactorVerified: false,
    });
    await next();
    throw new Error("downstream post-commit failure");
  };
  const app = createRouteApp({
    publish: async (event) => {
      publishedEvents.push(event);
    },
    requireAuth,
  });
  const request = await createGroupRequest({
    actor,
    groupId: crypto.randomUUID(),
    name: "Committed Before Failure",
  });

  try {
    const response = await postOrganizationGroup({
      app,
      body: request,
      organizationId,
    });

    expect(response.status).toBe(500);
    const hints = organizationReadModelEvents(publishedEvents);
    expect(hints).toHaveLength(1);
    expect(Reflect.get(hints[0] ?? {}, "organizationId")).toBe(organizationId);
  } finally {
    errorSpy.mockRestore();
  }
});
