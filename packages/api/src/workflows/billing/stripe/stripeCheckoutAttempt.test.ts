import { expect, test } from "bun:test";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { getSyncBillingTier } from "@tearleads/validators/billing";
import { registerBillingOrg } from "../../../../test/helpers/billing/billingRouteFixtures";
import {
  addEffectiveOrganizationMember,
  addSyntheticEffectiveOrganizationMembers,
} from "../../../../test/helpers/billing/revenuecatWebhook";
import { readOrganizationBillingColumns } from "../../../../test/helpers/billing/revenuecatWorkflowFixtures";
import { acquireStripeCheckoutAttempt } from "../../../../test/helpers/billing/stripeWorkflowFixtures";
import { addUserToAdminGroup } from "../../../../test/helpers/organizations/organizationAdmin";
import { registerUser } from "../../../../test/helpers/registerUser";

const START = new Date("2030-01-01T00:00:00.000Z");
const ONE_MINUTE_LATER = new Date("2030-01-01T00:01:00.000Z");
const SOLO = getSyncBillingTier("solo");
const TEAM_5 = getSyncBillingTier("team_5");

async function addMember(admin: TestUser, organizationId: string) {
  const member = createTestUser();
  await registerUser(member);
  await addEffectiveOrganizationMember({
    actor: admin,
    organizationId,
    userId: member.userId,
  });
}

test("another buyer's checkout conflicts, and one of two racing buyers wins", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const peer = createTestUser();
  await registerUser(peer);
  // Admins are Members too, so the roster is two.
  await addUserToAdminGroup({ actor: admin, member: peer, organizationId });
  const attempts = await Promise.allSettled([
    acquireStripeCheckoutAttempt({
      mode: "inline",
      now: START,
      organizationId,
      plan: TEAM_5,
      token: "inline-token",
      userId: admin.userId,
    }),
    acquireStripeCheckoutAttempt({
      mode: "hosted",
      now: START,
      organizationId,
      plan: TEAM_5,
      token: "hosted-token",
      userId: peer.userId,
    }),
  ]);
  const winners = attempts.filter((result) => result.status === "fulfilled");
  const conflicts = attempts.filter((result) => result.status === "rejected");
  expect(winners).toHaveLength(1);
  expect(conflicts).toHaveLength(1);
  expect(conflicts[0]?.reason).toMatchObject({
    message: "A checkout is already in progress for this organization",
    status: 409,
  });
});

test("the same buyer's other way to pay rotates the attempt", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const acquire = (mode: "hosted" | "inline", token: string) =>
    acquireStripeCheckoutAttempt({
      mode,
      now: START,
      organizationId,
      plan: SOLO,
      token,
      userId: admin.userId,
    });

  // The buyer leaves the form for Stripe's page, then comes back to it.
  expect((await acquire("inline", "inline-1")).attemptId).toBe("inline-1");
  expect((await acquire("hosted", "hosted-1")).attemptId).toBe("hosted-1");
  expect((await acquire("inline", "inline-2")).attemptId).toBe("inline-2");
});

test("same-mode concurrent retries reuse one durable token", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const [first, second] = await Promise.all([
    acquireStripeCheckoutAttempt({
      mode: "inline",
      now: START,
      organizationId,
      plan: SOLO,
      token: "first-token",
      userId: admin.userId,
    }),
    acquireStripeCheckoutAttempt({
      mode: "inline",
      now: START,
      organizationId,
      plan: SOLO,
      token: "second-token",
      userId: admin.userId,
    }),
  ]);
  expect(first.attemptId).toBe(second.attemptId);
  expect(first.seatQuantity).toBe(1);
  expect(second.seatQuantity).toBe(1);
});

test("choosing another plan rotates the buyer's inline attempt once", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const first = await acquireStripeCheckoutAttempt({
    mode: "inline",
    now: START,
    organizationId,
    plan: SOLO,
    token: "solo-token",
    userId: admin.userId,
  });
  const acquire = (token: string) =>
    acquireStripeCheckoutAttempt({
      mode: "inline",
      now: ONE_MINUTE_LATER,
      organizationId,
      plan: TEAM_5,
      token,
      userId: admin.userId,
    });

  expect(first.seatQuantity).toBe(1);
  const [left, right] = await Promise.all([
    acquire("left-token"),
    acquire("right-token"),
  ]);
  expect(left).toEqual(right);
  expect(left.seatQuantity).toBe(5);
  expect(["left-token", "right-token"]).toContain(left.attemptId);
});

test("a roster that grows within the chosen plan keeps the attempt", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const first = await acquireStripeCheckoutAttempt({
    mode: "hosted",
    now: START,
    organizationId,
    plan: TEAM_5,
    token: "team-token",
    userId: admin.userId,
  });
  await addMember(admin, organizationId);

  const retry = await acquireStripeCheckoutAttempt({
    mode: "hosted",
    now: ONE_MINUTE_LATER,
    organizationId,
    plan: TEAM_5,
    token: "unused",
    userId: admin.userId,
  });
  expect(retry.attemptId).toBe(first.attemptId);
});

test("a hosted attempt for another plan rotates", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  await acquireStripeCheckoutAttempt({
    mode: "hosted",
    now: START,
    organizationId,
    plan: SOLO,
    token: "hosted-solo",
    userId: admin.userId,
  });

  const rotated = await acquireStripeCheckoutAttempt({
    mode: "hosted",
    now: ONE_MINUTE_LATER,
    organizationId,
    plan: TEAM_5,
    token: "hosted-team",
    userId: admin.userId,
  });
  expect(rotated).toMatchObject({ attemptId: "hosted-team", seatQuantity: 5 });
});

test("a plan the roster has outgrown is refused and reserves nothing", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  await addMember(admin, organizationId);

  await expect(
    acquireStripeCheckoutAttempt({
      mode: "inline",
      now: START,
      organizationId,
      plan: SOLO,
      token: "unused",
      userId: admin.userId,
    }),
  ).rejects.toMatchObject({
    code: "billing_checkout_plan_unavailable",
    status: 409,
  });
  expect(
    (await readOrganizationBillingColumns(organizationId))?.checkoutAttemptId,
  ).toBeNull();
});

test("checkout rejects an effective roster above the largest tier", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  await addSyntheticEffectiveOrganizationMembers({
    actor: admin,
    count: 10,
    organizationId,
  });

  await expect(
    acquireStripeCheckoutAttempt({
      mode: "inline",
      now: START,
      organizationId,
      plan: SOLO,
      token: "oversized-roster-token",
      userId: admin.userId,
    }),
  ).rejects.toMatchObject({
    code: "billing_roster_over_capacity",
    message:
      "The organization exceeds the maximum subscription tier of 10 members",
    status: 409,
  });
});

test("hosted retries reuse the Session until Stripe's minimum expiry, then rotate", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const first = await acquireStripeCheckoutAttempt({
    mode: "hosted",
    now: START,
    organizationId,
    plan: SOLO,
    token: "hosted-first",
    userId: admin.userId,
  });
  const retry = await acquireStripeCheckoutAttempt({
    mode: "hosted",
    now: new Date("2030-01-01T00:13:59.000Z"),
    organizationId,
    plan: SOLO,
    token: "unused",
    userId: admin.userId,
  });
  expect(retry.attemptId).toBe(first.attemptId);
  expect(retry.providerExpiresAt).toEqual(new Date("2030-01-01T00:45:00.000Z"));

  // Too little of the Session is left (inside the 31m safety margin) to finish paying on: a new one.
  const rotated = await acquireStripeCheckoutAttempt({
    mode: "hosted",
    now: new Date("2030-01-01T00:14:00.000Z"),
    organizationId,
    plan: SOLO,
    token: "hosted-next",
    userId: admin.userId,
  });
  expect(rotated.attemptId).toBe("hosted-next");
  expect(rotated.providerExpiresAt).toEqual(
    new Date("2030-01-01T00:59:00.000Z"),
  );
});
