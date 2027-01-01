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

type AttemptInput = Parameters<typeof acquireStripeCheckoutAttempt>[0];

/** A new organization's admin, whose checkout attempts `acquire` starts. */
async function registerBuyer() {
  const { organizationId, user: admin } = await registerBillingOrg();
  const acquire = (
    mode: AttemptInput["mode"],
    plan: AttemptInput["plan"],
    token: string,
    now = START,
  ) =>
    acquireStripeCheckoutAttempt({
      mode,
      now,
      organizationId,
      plan,
      token,
      userId: admin.userId,
    });
  return { acquire, admin, organizationId };
}

test("another buyer's checkout conflicts, and one of two racing buyers wins", async () => {
  const { acquire, admin, organizationId } = await registerBuyer();
  const peer = createTestUser();
  await registerUser(peer);
  // Admins are Members too, so the roster is two.
  await addUserToAdminGroup({ actor: admin, member: peer, organizationId });
  const attempts = await Promise.allSettled([
    acquire("inline", TEAM_5, "inline-token"),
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
  const { acquire } = await registerBuyer();
  // The buyer leaves the form for Stripe's page, then comes back to it.
  expect((await acquire("inline", SOLO, "inline-1")).attemptId).toBe(
    "inline-1",
  );
  expect((await acquire("hosted", SOLO, "hosted-1")).attemptId).toBe(
    "hosted-1",
  );
  expect((await acquire("inline", SOLO, "inline-2")).attemptId).toBe(
    "inline-2",
  );
});

test("same-mode concurrent retries reuse one durable token", async () => {
  const { acquire } = await registerBuyer();
  const [first, second] = await Promise.all([
    acquire("inline", SOLO, "first-token"),
    acquire("inline", SOLO, "second-token"),
  ]);
  expect(first.attemptId).toBe(second.attemptId);
  expect(first.seatQuantity).toBe(1);
  expect(second.seatQuantity).toBe(1);
});

test("choosing another plan rotates the buyer's inline attempt once", async () => {
  const { acquire } = await registerBuyer();
  const first = await acquire("inline", SOLO, "solo-token");

  expect(first.seatQuantity).toBe(1);
  const [left, right] = await Promise.all([
    acquire("inline", TEAM_5, "left-token", ONE_MINUTE_LATER),
    acquire("inline", TEAM_5, "right-token", ONE_MINUTE_LATER),
  ]);
  expect(left).toEqual(right);
  expect(left.seatQuantity).toBe(5);
  expect(["left-token", "right-token"]).toContain(left.attemptId);
});

test("a roster that grows within the chosen plan keeps the attempt", async () => {
  const { acquire, admin, organizationId } = await registerBuyer();
  const first = await acquire("hosted", TEAM_5, "team-token");
  await addMember(admin, organizationId);

  const retry = await acquire("hosted", TEAM_5, "unused", ONE_MINUTE_LATER);
  expect(retry.attemptId).toBe(first.attemptId);
});

test("a hosted attempt for another plan rotates", async () => {
  const { acquire } = await registerBuyer();
  await acquire("hosted", SOLO, "hosted-solo");

  const rotated = await acquire(
    "hosted",
    TEAM_5,
    "hosted-team",
    ONE_MINUTE_LATER,
  );
  expect(rotated).toMatchObject({ attemptId: "hosted-team", seatQuantity: 5 });
});

test("a plan the roster has outgrown is refused and reserves nothing", async () => {
  const { acquire, admin, organizationId } = await registerBuyer();
  await addMember(admin, organizationId);

  await expect(acquire("inline", SOLO, "unused")).rejects.toMatchObject({
    code: "billing_checkout_plan_unavailable",
    status: 409,
  });
  expect(
    (await readOrganizationBillingColumns(organizationId))?.checkoutAttemptId,
  ).toBeNull();
});

test("checkout rejects an effective roster above the largest tier", async () => {
  const { acquire, admin, organizationId } = await registerBuyer();
  await addSyntheticEffectiveOrganizationMembers({
    actor: admin,
    count: 10,
    organizationId,
  });

  await expect(
    acquire("inline", SOLO, "oversized-roster-token"),
  ).rejects.toMatchObject({
    code: "billing_roster_over_capacity",
    message:
      "The organization exceeds the maximum subscription tier of 10 members",
    status: 409,
  });
});

test("hosted retries reuse the Session until Stripe's minimum expiry, then rotate", async () => {
  const { acquire } = await registerBuyer();
  const first = await acquire("hosted", SOLO, "hosted-first");
  const retry = await acquire(
    "hosted",
    SOLO,
    "unused",
    new Date("2030-01-01T00:13:59.000Z"),
  );
  expect(retry.attemptId).toBe(first.attemptId);
  expect(retry.providerExpiresAt).toEqual(new Date("2030-01-01T00:45:00.000Z"));

  // Too little of the Session is left (inside the 31m safety margin) to finish paying on: a new one.
  const rotated = await acquire(
    "hosted",
    SOLO,
    "hosted-next",
    new Date("2030-01-01T00:14:00.000Z"),
  );
  expect(rotated.attemptId).toBe("hosted-next");
  expect(rotated.providerExpiresAt).toEqual(
    new Date("2030-01-01T00:59:00.000Z"),
  );
});
