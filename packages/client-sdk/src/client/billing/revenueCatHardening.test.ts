import { expect, mock, test } from "bun:test";
import { createRevenueCatPurchases, type RevenueCatBackend } from "./purchases";
import { RevenueCatOperationTimeoutError } from "./revenueCatErrors";
import { createRevenueCatIdentityCoordinator } from "./revenueCatIdentity";
import { RevenueCatTimeoutCoordinator } from "./revenueCatTimeoutCoordinator";

test("transitionIdentity queues behind an active checkout targeting another user instead of taking the fast path", async () => {
  const checkoutGate = Promise.withResolvers<void>();
  const events: string[] = [];
  const backend = {
    configure: mock(async () => {
      events.push("configure");
    }),
    logIn: mock(async ({ appUserId }: { readonly appUserId: string }) => {
      events.push(`logIn:${appUserId}`);
    }),
    logOut: mock(async () => {
      events.push("logOut");
    }),
  };
  const coordinator = createRevenueCatIdentityCoordinator({
    apiKey: "key",
    backend,
    checkoutSettlementTimeoutMs: 5_000,
    timeoutMs: 5_000,
  });

  await coordinator.identify("user-1");
  let identifyDone = false;
  const checkout = coordinator.runCheckout({
    expectedAppUserId: "user-2",
    operation: async () => {
      events.push("checkout-start");
      await checkoutGate.promise;
      events.push("checkout-end");
      return "ok";
    },
  });

  // Calling identify("user-1") before the checkout finishes switching to user-2
  // must NOT take the fast path; it must wait for checkout and restore user-1.
  const queuedIdentify = coordinator.identify("user-1").then(() => {
    identifyDone = true;
    events.push("identify-done");
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(identifyDone).toBe(false);

  checkoutGate.resolve();
  expect(await checkout).toBe("ok");
  await queuedIdentify;
  expect(identifyDone).toBe(true);
  expect(events.indexOf("checkout-end")).toBeLessThan(
    events.indexOf("logIn:user-1"),
  );
  expect(events.indexOf("logIn:user-1")).toBeLessThan(
    events.indexOf("identify-done"),
  );
});

test("aborting a presented checkout still prevents identity fast-path until settlement", async () => {
  const checkoutStarted = Promise.withResolvers<void>();
  const checkoutGate = Promise.withResolvers<void>();
  const controller = new AbortController();
  const events: string[] = [];
  const coordinator = createRevenueCatIdentityCoordinator({
    apiKey: "key",
    backend: {
      configure: mock(async () => undefined),
      logIn: mock(async ({ appUserId }: { readonly appUserId: string }) => {
        events.push(`logIn:${appUserId}`);
      }),
      logOut: mock(async () => undefined),
    },
    checkoutSettlementTimeoutMs: 5_000,
    timeoutMs: 5_000,
  });

  await coordinator.identify("user-1");
  const checkout = coordinator.runCheckout({
    abortSignal: controller.signal,
    expectedAppUserId: "user-2",
    operation: async () => {
      events.push("checkout-start");
      checkoutStarted.resolve();
      await checkoutGate.promise;
      events.push("checkout-end");
      return "ok";
    },
  });
  await checkoutStarted.promise;
  // Abort after the store sheet started; its gate stays held until settlement.
  controller.abort();

  let identifyDone = false;
  const queued = coordinator.identify("user-1").then(() => {
    identifyDone = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(identifyDone).toBe(false);

  checkoutGate.resolve();
  expect(await checkout).toBe("ok");
  await queued;
  expect(identifyDone).toBe(true);
  expect(events).toEqual([
    "logIn:user-2",
    "checkout-start",
    "checkout-end",
    "logIn:user-1",
  ]);
});

test("purchaseSync forwards expectedAppUserId to backend.purchasePackage", async () => {
  const purchaseCalls: Array<{
    expectedAppUserId?: string;
    packageId: string;
  }> = [];
  const backend: RevenueCatBackend = {
    configure: mock(async () => undefined),
    getCurrentPackages: mock(async () => []),
    getCustomerInfo: mock(async () => ({ activeEntitlementIds: ["sync"] })),
    logIn: mock(async () => undefined),
    logOut: mock(async () => undefined),
    purchasePackage: mock(async (input) => {
      purchaseCalls.push({
        ...(input.expectedAppUserId !== undefined
          ? { expectedAppUserId: input.expectedAppUserId }
          : {}),
        packageId: input.packageId,
      });
      return { activeEntitlementIds: ["sync"] };
    }),
    restorePurchases: mock(async () => ({ activeEntitlementIds: ["sync"] })),
    setAttributes: mock(async () => undefined),
  };
  const purchases = createRevenueCatPurchases(backend, {
    apiKey: "key",
    nativeStore: "app_store",
    restorePurchasesUsesCheckoutTimeout: true,
    syncEntitlementId: "sync",
  });

  const result = await purchases.purchaseSync({
    expectedAppUserId: "user-42",
    organizationId: "org-1",
    packageId: "solo",
  });
  expect(result.syncEntitlementActive).toBe(true);
  expect(purchaseCalls).toEqual([
    { expectedAppUserId: "user-42", packageId: "solo" },
  ]);
});

test("RevenueCatTimeoutCoordinator tracks multiple wedges independently", async () => {
  const coordinator = new RevenueCatTimeoutCoordinator(50, 50);
  const first = new RevenueCatOperationTimeoutError("first", 50);
  const second = new RevenueCatOperationTimeoutError("second", 50);
  first.markRestartRequired();
  second.markRestartRequired();

  coordinator.markWedged(first);
  coordinator.markWedged(second);
  coordinator.clearWedge(first);

  const stillWedged = coordinator.rejectIfWedged();
  expect(stillWedged).toBeDefined();
  await expect(stillWedged).rejects.toThrow("second");

  coordinator.clearWedge(second);
  expect(coordinator.rejectIfWedged()).toBeUndefined();
});
