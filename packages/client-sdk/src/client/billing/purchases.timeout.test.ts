import { expect, test } from "bun:test";
import {
  captureRejection,
  createGate,
  createRecordingBackend,
  createTestPurchases,
  flushMacrotask,
  neverSettles,
} from "../../../test/helpers/client/revenueCatFakes";
import {
  PurchaseProviderStalledError,
  type RevenueCatBackend,
  type RevenueCatPurchasesConfig,
} from "./purchases";

const syncPurchaseInput = { organizationId: "org-1", packageId: "monthly" };
const syncEntitlement = { activeEntitlementIds: ["sync"] };
const defaultMoveInput = {
  claim: async () => true,
  prepareClaim: async () => "org-1",
  userId: "user-1",
};

function createTimedPurchases(
  backend: RevenueCatBackend,
  overrides: Partial<RevenueCatPurchasesConfig> = {},
) {
  return createTestPurchases(backend, {
    operationTimeoutMs: 50,
    ...overrides,
  });
}

test("offerings expose a terminal error when the provider stalls", async () => {
  const backend = createRecordingBackend();
  backend.getCurrentPackages = neverSettles;

  await expect(
    createTimedPurchases(backend).listSyncOptions(),
  ).rejects.toBeInstanceOf(PurchaseProviderStalledError);
});

test("reset exposes a terminal error when logout stalls", async () => {
  const backend = createRecordingBackend();
  backend.logOut = neverSettles;

  await expect(createTimedPurchases(backend).reset()).rejects.toBeInstanceOf(
    PurchaseProviderStalledError,
  );
});

test("checkout preparation exposes a terminal provider timeout", async () => {
  const backend = createRecordingBackend();
  backend.setAttributes = neverSettles;

  await expect(
    createTimedPurchases(backend).purchaseSync(syncPurchaseInput),
  ).rejects.toBeInstanceOf(PurchaseProviderStalledError);
});

test("checkout bounds provider package resolution before the store sheet", async () => {
  const backend = createRecordingBackend();
  let purchaseStarts = 0;
  backend.preparePurchasePackage = neverSettles;
  backend.purchasePackage = async () => {
    purchaseStarts += 1;
    return { activeEntitlementIds: [] };
  };

  await expect(
    createTimedPurchases(backend).purchaseSync(syncPurchaseInput),
  ).rejects.toBeInstanceOf(PurchaseProviderStalledError);
  expect(purchaseStarts).toBe(0);
});

test("a lost native checkout callback surfaces restart guidance", async () => {
  const backend = createRecordingBackend();
  backend.purchasePackage = neverSettles;
  const capability = createTimedPurchases(backend, {
    checkoutSettlementTimeoutMs: 5,
    restorePurchasesUsesCheckoutTimeout: false,
  });

  await expect(
    capability.purchaseSync(syncPurchaseInput),
  ).rejects.toBeInstanceOf(PurchaseProviderStalledError);
});

test("a native checkout that settles after its deadline restores billing", async () => {
  const backend = createRecordingBackend();
  const purchaseGate = createGate();
  backend.purchasePackage = async () => {
    await purchaseGate.wait();
    return syncEntitlement;
  };
  const capability = createTimedPurchases(backend, {
    checkoutSettlementTimeoutMs: 5,
    restorePurchasesUsesCheckoutTimeout: false,
  });

  await expect(
    capability.purchaseSync(syncPurchaseInput),
  ).rejects.toBeInstanceOf(PurchaseProviderStalledError);
  await expect(capability.listSyncOptions()).rejects.toBeInstanceOf(
    PurchaseProviderStalledError,
  );

  purchaseGate.release.resolve();
  await flushMacrotask();

  expect(await capability.listSyncOptions()).toEqual([]);
  expect(await capability.hasActiveSyncEntitlement()).toBe(false);
});

test("checkout waiting on stalled configuration asks for restart", async () => {
  const backend = createRecordingBackend();
  backend.configure = neverSettles;

  await expect(
    createTimedPurchases(backend).purchaseSync(syncPurchaseInput),
  ).rejects.toBeInstanceOf(PurchaseProviderStalledError);
});

test("organization binding exposes a terminal provider timeout", async () => {
  const backend = createRecordingBackend();
  backend.setAttributes = neverSettles;

  await expect(
    createTimedPurchases(backend).bindOrganization({ organizationId: "org-1" }),
  ).rejects.toBeInstanceOf(PurchaseProviderStalledError);
});

test("an Android native move gives Play reconnect the checkout deadline", async () => {
  const backend = createRecordingBackend();
  backend.restorePurchases = async () => {
    await flushMacrotask(20);
    return syncEntitlement;
  };
  const capability = createTimedPurchases(backend, {
    checkoutSettlementTimeoutMs: 50,
    operationTimeoutMs: 5,
  });

  await expect(
    capability.moveNativeSubscription(defaultMoveInput),
  ).resolves.toEqual({ organizationId: "org-1" });
});

test("an Android native move bounds only the Play restore phase", async () => {
  const backend = createRecordingBackend();
  const restoreGate = createGate();
  backend.restorePurchases = async () => {
    await restoreGate.wait();
    return syncEntitlement;
  };
  let claimAttempts = 0;
  const capability = createTimedPurchases(backend, {
    checkoutSettlementTimeoutMs: 5,
  });

  await expect(
    capability.moveNativeSubscription({
      ...defaultMoveInput,
      claim: async () => {
        claimAttempts += 1;
        return true;
      },
    }),
  ).rejects.toBeInstanceOf(PurchaseProviderStalledError);
  expect(claimAttempts).toBe(0);
  await expect(capability.hasActiveSyncEntitlement()).rejects.toBeInstanceOf(
    PurchaseProviderStalledError,
  );

  restoreGate.release.resolve();
  await flushMacrotask();
  expect(await capability.hasActiveSyncEntitlement()).toBe(false);
  expect(claimAttempts).toBe(0);
});

test("destination preparation is outside the server claim deadline", async () => {
  const backend = createRecordingBackend();
  backend.restorePurchases = async () => syncEntitlement;
  const capability = createTimedPurchases(backend, {
    operationTimeoutMs: 5,
    restorePurchasesUsesCheckoutTimeout: false,
  });

  await expect(
    capability.moveNativeSubscription({
      ...defaultMoveInput,
      prepareClaim: async () => {
        await flushMacrotask(20);
        return "org-1";
      },
    }),
  ).resolves.toEqual({ organizationId: "org-1" });
});

test("a timed-out server claim reports its phase and releases the provider queue", async () => {
  const backend = createRecordingBackend();
  backend.restorePurchases = async () => syncEntitlement;
  const capability = createTimedPurchases(backend);

  await expect(
    capability.moveNativeSubscription({
      ...defaultMoveInput,
      claim: neverSettles,
    }),
  ).rejects.toMatchObject({
    code: "native-claim-timeout",
    name: "NativeSubscriptionClaimTimeoutError",
  });
  expect(await capability.hasActiveSyncEntitlement()).toBe(false);
});

test("a native move bounds RevenueCat binding after the server claim", async () => {
  const backend = createRecordingBackend();
  backend.restorePurchases = async () => syncEntitlement;
  const bindingGate = createGate();
  backend.setAttributes = () => bindingGate.wait();
  let claimAttempts = 0;
  const capability = createTimedPurchases(backend);

  await expect(
    capability.moveNativeSubscription({
      ...defaultMoveInput,
      claim: async () => {
        claimAttempts += 1;
        return true;
      },
    }),
  ).rejects.toBeInstanceOf(PurchaseProviderStalledError);
  expect(claimAttempts).toBe(1);

  bindingGate.release.resolve();
  await flushMacrotask();
  expect(await capability.hasActiveSyncEntitlement()).toBe(false);
});

test("an iOS native move leaves StoreKit restore buyer-paced", async () => {
  const backend = createRecordingBackend();
  const restoreGate = createGate();
  backend.restorePurchases = async () => {
    await restoreGate.wait();
    return syncEntitlement;
  };
  const capability = createTimedPurchases(backend, {
    nativeStore: "app_store",
  });
  let settled = false;
  const moving = capability
    .moveNativeSubscription(defaultMoveInput)
    .finally(() => {
      settled = true;
    });

  await restoreGate.started.promise;
  await flushMacrotask(60);
  expect(settled).toBe(false);
  restoreGate.release.resolve();
  await moving;
});

test("a lost iOS native move callback eventually requires restart", async () => {
  const backend = createRecordingBackend();
  backend.restorePurchases = neverSettles;
  const capability = createTimedPurchases(backend, {
    checkoutSettlementTimeoutMs: 5,
    nativeStore: "app_store",
  });

  await expect(
    capability.moveNativeSubscription(defaultMoveInput),
  ).rejects.toBeInstanceOf(PurchaseProviderStalledError);
  await expect(capability.hasActiveSyncEntitlement()).rejects.toBeInstanceOf(
    PurchaseProviderStalledError,
  );
});

test("plain configuration errors retain bounded diagnostics", async () => {
  const backend = createRecordingBackend();
  const providerError = { code: "2", message: "Configuration failed" };
  backend.configure = () => Promise.reject(providerError);

  const error = await captureRejection(
    createTimedPurchases(backend).identify({ userId: "user-1" }),
  );
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject(providerError);
  expect((error as Error).cause).toBe(providerError);
});
