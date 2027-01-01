import { expect, test } from "bun:test";
import {
  expectOkBillingSnapshot,
  registerBillingOrg,
  requestBillingRoute,
  updateOrganizationBillingRow,
} from "../../../test/helpers/billing/billingRouteFixtures";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { routeApp } from "../../routeApp";
import { runOrganizationPurgeMaintenance } from "../../services/billing/organizationPurge";

test("a retained roster member can observe purged after access-plane deletion", async () => {
  const { organizationId, user: owner } = await registerBillingOrg();
  const { user: outsider } = await registerBillingOrg();
  const now = new Date("2099-08-29T12:00:00.000Z");
  await updateOrganizationBillingRow(organizationId, {
    disabledAt: new Date(now.getTime() - 2_000),
    purgeAfter: new Date(now.getTime() - 1_000),
    status: "disabled",
  });

  expect(
    await runOrganizationPurgeMaintenance(createServiceTestRuntime(), {
      now,
      organizationIds: [organizationId],
    }),
  ).toEqual({ claimed: 1, failed: 0, purged: 1 });

  const billing = await expectOkBillingSnapshot(
    await requestBillingRoute(
      routeApp,
      `/organizations/${organizationId}/billing`,
      { user: owner },
    ),
  );
  expect(billing.status).toBe("purged");

  const denied = await requestBillingRoute(
    routeApp,
    `/organizations/${organizationId}/billing`,
    { user: outsider },
  );
  expect(denied.status).toBe(403);
});
