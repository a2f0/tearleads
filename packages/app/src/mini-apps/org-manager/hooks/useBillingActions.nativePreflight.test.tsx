import { afterEach, expect, mock, test } from "bun:test";
import {
  PurchaseAbortedError,
  type PurchasesCapability,
  type SyncPurchaseResult,
} from "@tearleads/client-sdk";
import { act, cleanup, waitFor } from "@testing-library/react";
import {
  createPurchases,
  OPTION,
  renderBillingActions,
} from "../../../../test/helpers/billing/billingActionsTestKit";
import { NON_ADMIN_BILLING_SCOPE } from "../../../../test/helpers/org-manager/billingFixtures";

afterEach(() => cleanup());

async function subscribeThenRevokeAdmin(
  rendered: ReturnType<typeof renderBillingActions>,
): Promise<void> {
  await waitFor(() =>
    expect(rendered.result.current.options).toEqual([OPTION]),
  );
  act(() => rendered.result.current.subscribe(OPTION));
  await waitFor(() =>
    expect(rendered.result.current.busy).toBe(`subscribe:${OPTION.packageId}`),
  );
  rendered.rerender(NON_ADMIN_BILLING_SCOPE);
  await waitFor(() => expect(rendered.result.current.busy).toBe(null));
}

test("embedded web checkout skips native purchase preflight", async () => {
  const checkNativePurchaseEligibility = mock(() =>
    Promise.resolve({ eligible: true as const, reason: null }),
  );
  const purchases: PurchasesCapability = {
    ...createPurchases({ syncEntitlementActive: true }),
    nativeStore: null,
  };
  const { result } = renderBillingActions({
    checkNativePurchaseEligibility,
    purchases,
  });
  await waitFor(() => expect(result.current.options).toEqual([OPTION]));

  act(() => result.current.subscribe(OPTION));

  await waitFor(() => expect(purchases.purchaseSync).toHaveBeenCalledTimes(1));
  expect(checkNativePurchaseEligibility).not.toHaveBeenCalled();
});

test("losing eligibility cancels a stalled native preflight", async () => {
  let resolveEligibility:
    | ((value: { eligible: true; reason: null }) => void)
    | undefined;
  const purchases: PurchasesCapability = {
    ...createPurchases({ syncEntitlementActive: true }),
  };
  const rendered = renderBillingActions({
    checkNativePurchaseEligibility: () =>
      new Promise((resolve) => {
        resolveEligibility = resolve;
      }),
    purchases,
  });

  await subscribeThenRevokeAdmin(rendered);
  await act(async () => {
    resolveEligibility?.({ eligible: true, reason: null });
  });
  expect(purchases.purchaseSync).not.toHaveBeenCalled();
});

test("losing eligibility aborts native preparation before the store sheet", async () => {
  let resolvePreparation: (() => void) | undefined;
  let presented = 0;
  const preparation = new Promise<void>((resolve) => {
    resolvePreparation = resolve;
  });
  const purchases: PurchasesCapability = {
    ...createPurchases({ syncEntitlementActive: true }),
    purchaseSync: async (input): Promise<SyncPurchaseResult> => {
      await preparation;
      if (input.abortSignal?.aborted) throw new PurchaseAbortedError();
      input.onProviderPresented?.();
      presented += 1;
      return { syncEntitlementActive: true };
    },
  };
  const rendered = renderBillingActions({ purchases });

  await subscribeThenRevokeAdmin(rendered);
  await act(async () => resolvePreparation?.());
  expect(presented).toBe(0);
});
