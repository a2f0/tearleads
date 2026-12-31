import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containers, organizationBilling } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  createChild,
  test,
} from "../../../../test/helpers/containers/containerMutationRoutes";
import {
  arrangeOwnerRoot,
  type OwnerRootFixture,
  postCompositeCreate,
} from "../../../../test/helpers/containers/createFixtures";
import { expectLaneBaselineContains } from "../../../../test/helpers/containers/laneFixtures";
import {
  setTestOrganizationBillingExpiredTrial,
  setTestOrganizationBillingLocal,
} from "../../../../test/helpers/organizations/organizationBilling";

async function expectCreateBlockedWith402(
  fixture: OwnerRootFixture,
  expectedBody: {
    readonly error: string;
    readonly organizationId: string;
    readonly reason: string;
  },
): Promise<void> {
  const { containerId, response } = await postCompositeCreate({
    parent: fixture.root.bundle,
    parentKekState: fixture.root.kekState,
    signer: fixture.owner,
  });
  expect(response.status).toBe(402);
  await expect(response.json()).resolves.toEqual(expectedBody);

  // The mutation rolled back: no new container was persisted.
  const containerRows = await db
    .select({ id: containers.id })
    .from(containers)
    .where(eq(containers.id, containerId));
  expect(containerRows).toHaveLength(0);
}

test("POST /containers/with-metadata-document is rejected with 402 when the organization cannot sync", async () => {
  const fixture = await arrangeOwnerRoot();
  await setTestOrganizationBillingLocal(fixture.organizationId);

  await expectCreateBlockedWith402(fixture, {
    error: "Organization sync is not active",
    organizationId: fixture.organizationId,
    reason: "billing_inactive",
  });
});

test("POST /containers/with-metadata-document rejects an active organization user without a sync seat", async () => {
  const fixture = await arrangeOwnerRoot();
  await setTestOrganizationBillingLocal(fixture.organizationId);
  await db
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: new Date("2099-01-01T00:00:00.000Z"),
      currentPeriodStartsAt: new Date("2098-12-01T00:00:00.000Z"),
      seatCount: 1,
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, fixture.organizationId));

  await expectCreateBlockedWith402(fixture, {
    error: "No sync seat is assigned to this user",
    organizationId: fixture.organizationId,
    reason: "sync_seat_unassigned",
  });
});

test("batch reads work with sync disabled", async () => {
  const { organizationId, owner, root } = await arrangeOwnerRoot();
  const child = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });

  await expectLaneBaselineContains({
    containerId: child.containerId,
    parentId: owner.rootContainerId,
    token: owner.token,
  });

  await setTestOrganizationBillingLocal(organizationId);

  await expectLaneBaselineContains({
    containerId: child.containerId,
    parentId: owner.rootContainerId,
    token: owner.token,
  });
});

test("batch reads work before expired-trial disablement", async () => {
  const { organizationId, owner, root } = await arrangeOwnerRoot();
  const child = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });

  // Still `trialing` in the row, but past `trialEndsAt`: reads stay available
  // while writes/syncs use the billing gate.
  await setTestOrganizationBillingExpiredTrial(organizationId);

  await expectLaneBaselineContains({
    containerId: child.containerId,
    parentId: owner.rootContainerId,
    token: owner.token,
  });
});
