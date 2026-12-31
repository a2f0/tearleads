import { afterEach, expect, test } from "bun:test";
import { act, cleanup } from "@testing-library/react";
import { purchaseTraceEntries } from "../../../../test/helpers/billing/billingActionsTestKit";
import { startPresentedPurchaseAndSwitchUser } from "../../../../test/helpers/org-manager/billingTestHarness";

afterEach(cleanup);

test("a scope switch keeps a presented native purchase running", async () => {
  const { resolvers, result } = await startPresentedPurchaseAndSwitchUser();
  await act(async () => Promise.resolve());
  expect(purchaseTraceEntries(result.current.logEntries)).not.toContainEqual({
    level: "info",
    message: "billing purchase stage=cancelled",
  });

  await act(async () => {
    resolvers[0]?.({ syncEntitlementActive: false });
  });
  expect(purchaseTraceEntries(result.current.logEntries)).toContainEqual({
    level: "info",
    message: "billing purchase stage=succeeded entitlement=inactive",
  });
});
