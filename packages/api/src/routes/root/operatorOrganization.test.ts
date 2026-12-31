import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationRosterEntries,
  rootAuditEvents,
} from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { ORGANIZATION_TWO_FACTOR_ERROR_CODES } from "@tearleads/validators/response";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  grantTestRootAccess,
  revokeTestRootAccess,
  testOperatorOrganization,
} from "../../../test/helpers/auth/rootOperator";
import { authenticate } from "../../../test/helpers/authenticate";
import { addUserToAdminGroup } from "../../../test/helpers/organizations/organizationAdmin";
import { joinOrg } from "../../../test/helpers/organizations/organizationMembership";
import {
  registerAndAuthenticate,
  registerAndAuthenticateWithOrganization,
} from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";
import {
  claimOrganizationForPurge,
  listOrganizationPurgeCandidates,
} from "../../workflows/billing/purge/organizationPurgeCandidates";

function rootRequest(user: TestUser): Promise<Response> {
  return Promise.resolve(
    routeApp.request("/root/jobs", {
      headers: { Authorization: `Bearer ${user.token}` },
    }),
  );
}

function rootAccessEvents(userId: string) {
  return db
    .select({
      action: rootAuditEvents.action,
      actorUserId: rootAuditEvents.actorUserId,
      targetOrganizationId: rootAuditEvents.targetOrganizationId,
    })
    .from(rootAuditEvents)
    .where(
      and(
        eq(rootAuditEvents.targetUserId, userId),
        inArray(rootAuditEvents.action, [
          "root.access.grant",
          "root.access.revoke",
        ]),
      ),
    )
    .orderBy(asc(rootAuditEvents.occurredAt), asc(rootAuditEvents.action));
}

test("root is administration of the operator organization, granted and revoked by signed Admins commits", async () => {
  const operator = createTestUser();
  await registerAndAuthenticate(operator);
  expect((await rootRequest(operator)).status).toBe(403);

  // Membership alone confers nothing.
  const { admin, organizationId } = await testOperatorOrganization();
  await joinOrg(organizationId, admin, operator);
  expect((await rootRequest(operator)).status).toBe(403);
  expect(await rootAccessEvents(operator.userId)).toEqual([]);

  await grantTestRootAccess(operator);
  expect((await rootRequest(operator)).status).toBe(200);
  const grant = {
    action: "root.access.grant" as const,
    actorUserId: admin.userId,
    targetOrganizationId: organizationId,
  };
  expect(await rootAccessEvents(operator.userId)).toEqual([grant]);

  await revokeTestRootAccess(operator);
  expect((await rootRequest(operator)).status).toBe(403);
  expect(await rootAccessEvents(operator.userId)).toEqual([
    grant,
    { ...grant, action: "root.access.revoke" as const },
  ]);
});

test("administering any other organization confers and records no root", async () => {
  const owner = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(owner);
  const guest = createTestUser();
  await registerAndAuthenticate(guest);

  await addUserToAdminGroup({ actor: owner, member: guest, organizationId });

  expect((await rootRequest(owner)).status).toBe(403);
  expect((await rootRequest(guest)).status).toBe(403);
  expect(await rootAccessEvents(guest.userId)).toEqual([]);
});

test("the operator organization's two-factor requirement gates the root routes", async () => {
  const operator = createTestUser();
  await registerAndAuthenticate(operator);
  const organizationId = await grantTestRootAccess(operator);
  await db
    .update(organizationRosterEntries)
    .set({ twoFactorRequired: true })
    .where(
      and(
        eq(organizationRosterEntries.organizationId, organizationId),
        eq(organizationRosterEntries.userId, operator.userId),
      ),
    );
  // A session records the requirements in force when it was opened.
  await authenticate(operator);

  const refused = await rootRequest(operator);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({
    code: ORGANIZATION_TWO_FACTOR_ERROR_CODES.required,
    organizationId,
  });
});

test("purge never claims the operator organization, even once its billing lapsed", async () => {
  const { organizationId } = await testOperatorOrganization();
  const owner = createTestUser();
  const lapsedOrganizationId =
    await registerAndAuthenticateWithOrganization(owner);
  const longAgo = new Date("2001-01-01T00:00:00.000Z");
  const lapse = {
    disabledAt: longAgo,
    purgeAfter: longAgo,
    status: "disabled" as const,
  };
  const [operatorBilling] = await db
    .select({
      disabledAt: organizationBilling.disabledAt,
      purgeAfter: organizationBilling.purgeAfter,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  const [lapsedBilling] = await db
    .select({
      disabledAt: organizationBilling.disabledAt,
      purgeAfter: organizationBilling.purgeAfter,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, lapsedOrganizationId));
  if (!operatorBilling || !lapsedBilling) {
    throw new Error("expected billing rows");
  }
  await db
    .update(organizationBilling)
    .set(lapse)
    .where(
      inArray(organizationBilling.organizationId, [
        organizationId,
        lapsedOrganizationId,
      ]),
    );
  try {
    const now = new Date();
    const candidates = await listOrganizationPurgeCandidates(db, {
      limit: 250,
      now,
    });
    // The same lapse makes any other organization a candidate.
    expect(candidates).toContain(lapsedOrganizationId);
    expect(candidates).not.toContain(organizationId);
    expect(
      await claimOrganizationForPurge(db, organizationId, now),
    ).toBeUndefined();
  } finally {
    await db
      .update(organizationBilling)
      .set(operatorBilling)
      .where(eq(organizationBilling.organizationId, organizationId));
    await db
      .update(organizationBilling)
      .set(lapsedBilling)
      .where(eq(organizationBilling.organizationId, lapsedOrganizationId));
  }
});
