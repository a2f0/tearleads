import { expect, mock, test } from "bun:test";
import { createRevenueCatPurchases, type RevenueCatBackend } from "./purchases";
import {
  RevenueCatCheckoutIdentityPendingError,
  RevenueCatOperationTimeoutError,
} from "./revenueCatErrors";
import { createRevenueCatIdentityCoordinator } from "./revenueCatIdentity";
import { RevenueCatTimeoutCoordinator } from "./revenueCatTimeoutCoordinator";

test("runCheckout rejects mismatched expectedAppUserId without switching identity", async () => {
  const events: string[] = [];
  const coordinator = createRevenueCatIdentityCoordinator({
    apiKey: "key",
    backend: {
      configure: mock(async ({ appUserId }) => {
        events.push(`configure:${String(appUserId)}`);
      }),
      logIn: mock(async ({ appUserId }: { readonly appUserId: string }) => {
        events.push(`logIn:${appUserId}`);
      }),
      logOut: mock(async () => {
        events.push("logOut");
      }),
    },
    checkoutSettlementTimeoutMs: 5_000,
    timeoutMs: 5_000,
  });

  await coordinator.identify("user-1");
  await expect(
    coordinator.runCheckout({
      expectedAppUserId: "user-2",
      operation: async () => {
        events.push("checkout-ran");
        return "ok";
      },
    }),
  ).rejects.toBeInstanceOf(RevenueCatCheckoutIdentityPendingError);
  expect(events).toEqual(["configure:user-1"]);

  // Current identity remains user-1 without needing any login recovery.
  await coordinator.identify("user-1");
  expect(events).toEqual(["configure:user-1"]);
});

test("transitionIdentity queues behind a pending provider enqueue instead of taking the fast path", async () => {
  const checkoutGate = Promise.withResolvers<void>();
  const restoreGate = Promise.withResolvers<void>();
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
    expectedAppUserId: "user-1",
    operation: async () => {
      events.push("checkout-start");
      await checkoutGate.promise;
      events.push("checkout-end");
      return "ok";
    },
  });
  await Promise.resolve();
  await Promise.resolve();

  // Queue a restore targeting user-2 behind checkout (holds a pendingProviderEnqueue).
  const restore = coordinator.runProviderOperation({
    expectedAppUserId: "user-2",
    operation: async () => {
      events.push("restore-start");
      await restoreGate.promise;
      events.push("restore-end");
      return "restored";
    },
    operationName: "restore",
    waitForCheckout: true,
  });

  // Calling identify("user-1") while restore(user-2) is pending must NOT take
  // the fast path; it must wait and restore user-1 after restore finishes.
  let identifyDone = false;
  const queued = coordinator.identify("user-1").then(() => {
    identifyDone = true;
    events.push("identify-done");
  });
  await Promise.resolve();
  expect(identifyDone).toBe(false);

  checkoutGate.resolve();
  restoreGate.resolve();
  expect(await checkout).toBe("ok");
  expect(await restore).toBe("restored");
  await queued;
  expect(identifyDone).toBe(true);
  expect(events).toEqual([
    "checkout-start",
    "checkout-end",
    "logIn:user-2",
    "restore-start",
    "restore-end",
    "logIn:user-1",
    "identify-done",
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

test("late identity mutation still arms its own wedge even when pending timeout is already restartRequired", async () => {
  const coordinator = new RevenueCatTimeoutCoordinator(15, 50);
  const firstPending = coordinator.withIdentityChangeTimeout(
    new Promise<void>(() => {}),
    "first-identify",
  );
  const firstError = await firstPending.catch((err: unknown) => err);
  expect(firstError).toBeInstanceOf(RevenueCatOperationTimeoutError);
  if (firstError instanceof RevenueCatOperationTimeoutError) {
    firstError.markRestartRequired();
    coordinator.markWedged(firstError);
  }

  // A second late identity mutation must still arm its own independent timeout
  // and keep blocking until both its own wedge and the first wedge clear.
  const secondGate = Promise.withResolvers<void>();
  const secondMutation = coordinator.runIdentityMutation(
    () => secondGate.promise,
  );
  await new Promise((resolve) => setTimeout(resolve, 35));
  if (firstError instanceof RevenueCatOperationTimeoutError) {
    coordinator.clearWedge(firstError);
  }
  const secondWedged = coordinator.rejectIfWedged();
  expect(secondWedged).toBeDefined();
  await expect(secondWedged).rejects.toBeInstanceOf(
    RevenueCatOperationTimeoutError,
  );

  secondGate.resolve();
  await secondMutation;
  expect(coordinator.rejectIfWedged()).toBeUndefined();
});
