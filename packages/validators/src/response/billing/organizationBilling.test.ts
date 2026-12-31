import { expect, test } from "bun:test";
import { createOrganizationBillingResponseFixture } from "../response.testFixtures";
import {
  isOrganizationBillingResponse,
  isPaymentRequiredErrorResponse,
} from "./organizationBilling";

const BILLING_RESPONSE = createOrganizationBillingResponseFixture();

test("isOrganizationBillingResponse accepts the seat billing shape", () => {
  expect(isOrganizationBillingResponse(BILLING_RESPONSE)).toBe(true);
  expect(
    isOrganizationBillingResponse({
      ...BILLING_RESPONSE,
      canCancelDirectly: true,
    }),
  ).toBe(true);
  const { canCancelDirectly: _canCancelDirectly, ...missingCancellation } =
    BILLING_RESPONSE;
  expect(isOrganizationBillingResponse(missingCancellation)).toBe(false);
  expect(
    isOrganizationBillingResponse({ ...BILLING_RESPONSE, status: "past_due" }),
  ).toBe(false);
  expect(
    isOrganizationBillingResponse({
      ...BILLING_RESPONSE,
      subscriptionSource: "stripe",
    }),
  ).toBe(true);
  expect(
    isOrganizationBillingResponse({
      ...BILLING_RESPONSE,
      subscriptionSource: "paypal",
    }),
  ).toBe(false);
});

test("isOrganizationBillingResponse requires a non-negative integer seat count", () => {
  for (const seatCount of [null, 1.5, -1]) {
    expect(
      isOrganizationBillingResponse({ ...BILLING_RESPONSE, seatCount }),
    ).toBe(false);
  }
});

test("isOrganizationBillingResponse validates a pending native tier", () => {
  expect(
    isOrganizationBillingResponse({ ...BILLING_RESPONSE, pendingSeatCount: 5 }),
  ).toBe(true);
  expect(
    isOrganizationBillingResponse({ ...BILLING_RESPONSE, pendingSeatCount: 0 }),
  ).toBe(false);
});

test("isOrganizationBillingResponse requires an active member count", () => {
  expect(
    isOrganizationBillingResponse({
      ...BILLING_RESPONSE,
      activeMemberCount: -1,
    }),
  ).toBe(false);
  const { activeMemberCount: _activeMemberCount, ...missing } =
    BILLING_RESPONSE;
  expect(isOrganizationBillingResponse(missing)).toBe(false);
});

test("isOrganizationBillingResponse validates assigned seat usage", () => {
  for (const invalid of [
    { assignedSeatCount: 1 },
    { assignedUserIds: ["user-1", 2] },
    { currentUserHasSyncSeat: null },
  ]) {
    expect(
      isOrganizationBillingResponse({ ...BILLING_RESPONSE, ...invalid }),
    ).toBe(false);
  }
});

test("isPaymentRequiredErrorResponse accepts a 402 body with error and org id", () => {
  for (const body of [
    {
      error: "Organization cannot sync",
      organizationId: "org-1",
      reason: "billing_inactive",
    },
    {
      error: "No sync seat is assigned to this user",
      organizationId: "org-1",
      reason: "sync_seat_unassigned",
    },
  ]) {
    expect(isPaymentRequiredErrorResponse(body)).toBe(true);
  }
});

test("isPaymentRequiredErrorResponse rejects a body missing organizationId", () => {
  for (const invalid of [
    { error: "nope" },
    { error: "nope", organizationId: "", reason: "billing_inactive" },
  ]) {
    expect(isPaymentRequiredErrorResponse(invalid)).toBe(false);
  }
});

test("isPaymentRequiredErrorResponse requires an error and known reason", () => {
  for (const invalid of [
    { organizationId: "org-1", reason: "billing_inactive" },
    { error: "nope", organizationId: "org-1" },
    { error: "nope", organizationId: "org-1", reason: "unknown" },
  ]) {
    expect(isPaymentRequiredErrorResponse(invalid)).toBe(false);
  }
});

test("isPaymentRequiredErrorResponse rejects non-string fields and non-objects", () => {
  for (const invalid of [
    { error: 1, organizationId: "org-1", reason: "billing_inactive" },
    { error: "x", organizationId: 2, reason: "billing_inactive" },
    null,
    "nope",
  ]) {
    expect(isPaymentRequiredErrorResponse(invalid)).toBe(false);
  }
});
