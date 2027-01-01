import { expect, test } from "bun:test";
import { registerTrialOrganization } from "../../../test/helpers/billing/billingWorkflowFixtures";
import { readOrganizationBillingStatus } from "../../../test/helpers/organizationPurge";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { expireOrganizationTrials } from "./organizationTrialExpiry";

test("trial expiry service treats a non-positive batch limit as a no-op", async () => {
  const { expiredAt, organizationId } = await registerTrialOrganization();

  expect(
    await expireOrganizationTrials(createServiceTestRuntime(), {
      limit: 0,
      now: expiredAt,
      organizationIds: [organizationId],
    }),
  ).toEqual({
    attentionRequired: 0,
    examined: 0,
    expired: 0,
    failed: 0,
  });
});

test("trial expiry service persists an expired trial", async () => {
  const { expiredAt, organizationId } = await registerTrialOrganization();

  expect(
    await expireOrganizationTrials(createServiceTestRuntime(), {
      now: expiredAt,
      organizationIds: [organizationId],
    }),
  ).toEqual({
    attentionRequired: 0,
    examined: 1,
    expired: 1,
    failed: 0,
  });

  expect(await readOrganizationBillingStatus(organizationId)).toBe("disabled");
});
