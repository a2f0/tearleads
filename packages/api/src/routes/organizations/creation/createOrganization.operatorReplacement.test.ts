import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  operatorOrganization,
  organizationBilling,
  users,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../../../../test/helpers/api";
import { testOperatorOrganization } from "../../../../test/helpers/auth/rootOperator";
import { authenticate } from "../../../../test/helpers/authenticate";
import { registerUser } from "../../../../test/helpers/registerUser";

async function defaultOrganizationIdOf(userId: string): Promise<string> {
  const [user] = await db
    .select({ defaultOrganizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, userId));
  invariant(user, "expected the user");
  return user.defaultOrganizationId;
}

test("a replacement designated as the operator organization cannot be finalized as its owner's personal one", async () => {
  const designated = await testOperatorOrganization();
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const purgedOrganizationId = await defaultOrganizationIdOf(owner.userId);
  await db
    .update(organizationBilling)
    .set({ purgedAt: new Date(), status: "purged" })
    .where(eq(organizationBilling.organizationId, purgedOrganizationId));
  const replacement = await createOrganizationRequestBody(owner, {
    replacesOrganizationId: purgedOrganizationId,
  });
  expect((await submitCreateOrganization(owner, replacement)).status).toBe(200);

  // Designated before its owner finalized it, with the entitlement
  // designation gives, which would otherwise make it eligible.
  await db
    .update(operatorOrganization)
    .set({ organizationId: replacement.organizationId });
  await db
    .update(organizationBilling)
    .set({ currentPeriodEndsAt: null, status: "active", trialEndsAt: null })
    .where(eq(organizationBilling.organizationId, replacement.organizationId));
  try {
    const response = await submitCreateOrganization(owner, {
      ...replacement,
      finalizeReplacement: true,
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "The operator organization cannot become a personal organization",
    });
    expect(await defaultOrganizationIdOf(owner.userId)).toBe(
      purgedOrganizationId,
    );
  } finally {
    await db
      .update(operatorOrganization)
      .set({ organizationId: designated.organizationId });
    await db
      .update(organizationBilling)
      .set({ status: "local" })
      .where(
        eq(organizationBilling.organizationId, replacement.organizationId),
      );
  }
});
