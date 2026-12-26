import { afterEach, expect, test } from "bun:test";
import { STORE_REPLACEMENT_MODE } from "@revenuecat/purchases-capacitor";
import {
  PurchaseAbortedError,
  PurchaseAlreadyOwnedError,
  PurchaseCancelledError,
} from "@tearleads/client-sdk";
import {
  expectBridgeInvalidRejection,
  expectTimedOutPurchase,
  fixture,
  nativePackage,
  purchaseSync,
  resetFixture,
  setupPlatformPurchases,
} from "../../tests/billing/capacitorPurchasesTestKit";

afterEach(resetFixture);

test("purchases Android packages through the bounded native bridge", async () => {
  setupPlatformPurchases("android", [
    nativePackage("monthly", "sync_solo_monthly"),
  ]);

  await purchaseSync();

  expect(fixture.nativePrepareCalls).toEqual([
    { identifier: "monthly", productId: "sync_solo_monthly" },
  ]);
  expect(fixture.nativePurchaseCalls).toEqual([
    { identifier: "monthly", productId: "sync_solo_monthly" },
  ]);
  expect(fixture.purchaseCalls).toEqual([]);
});

test("rejects a package whose identity changes after preparation", async () => {
  const aPackage = nativePackage("monthly", "sync_solo_monthly");
  setupPlatformPurchases("android", [aPackage]);
  fixture.onNativePrepare = () => {
    Object.assign(aPackage, { identifier: "changed" });
  };

  await expectBridgeInvalidRejection({
    code: "bridge-invalid",
    message: "Purchase package was not prepared: monthly",
  });
  expect(fixture.nativePrepareCalls).toHaveLength(1);
  expect(fixture.nativePurchaseCalls).toEqual([]);
});

test("rejects an incomplete Play product change before preparation", async () => {
  setupPlatformPurchases(
    "android",
    [nativePackage("team_5", "sync_team_5_monthly:monthly")],
    { productIdentifier: "sync_solo_monthly:monthly", store: "PLAY_STORE" },
  );
  const replacementMode = STORE_REPLACEMENT_MODE.CHARGE_PRORATED_PRICE;
  Reflect.set(STORE_REPLACEMENT_MODE, "CHARGE_PRORATED_PRICE", undefined);
  try {
    await expect(purchaseSync("team_5")).rejects.toThrow(
      "Android product changes require both store fields",
    );
  } finally {
    Reflect.set(
      STORE_REPLACEMENT_MODE,
      "CHARGE_PRORATED_PRICE",
      replacementMode,
    );
  }
  expect(fixture.nativePrepareCalls).toEqual([]);
  expect(fixture.nativePurchaseCalls).toEqual([]);
});

test("bounds Android native preparation before opening Play", async () => {
  setupPlatformPurchases("android", [
    nativePackage("monthly", "sync_solo_monthly"),
  ]);
  fixture.nativePreparePromise = new Promise(() => {});

  await expectTimedOutPurchase();
  expect(fixture.nativePrepareCalls).toEqual([
    { identifier: "monthly", productId: "sync_solo_monthly" },
  ]);
  expect(fixture.purchaseCalls).toEqual([]);
  expect(fixture.nativePurchaseCalls).toEqual([]);
});

test("aborts after product-change lookup without preparing Play", async () => {
  setupPlatformPurchases("android", [
    nativePackage("monthly", "sync_solo_monthly:monthly"),
  ]);
  const controller = new AbortController();
  fixture.onGetCustomerInfo = () => controller.abort();

  await expect(
    purchaseSync("monthly", controller.signal),
  ).rejects.toBeInstanceOf(PurchaseAbortedError);

  expect(fixture.nativePrepareCalls).toEqual([]);
  expect(fixture.nativePurchaseCalls).toEqual([]);
});

test("fails closed when Android package preparation cannot validate", async () => {
  setupPlatformPurchases("android", [
    nativePackage("monthly", "sync_solo_monthly:monthly"),
  ]);
  const bridgeError = {
    code: "bridge-invalid",
    message: "RevenueCat purchase failed",
    data: { userCancelled: false },
  };
  fixture.nativePrepareRejection = bridgeError;

  await expectBridgeInvalidRejection(bridgeError);
  expect(fixture.nativePrepareCalls).toEqual([
    { identifier: "monthly", productId: "sync_solo_monthly:monthly" },
  ]);
  expect(fixture.nativePurchaseCalls).toEqual([]);
  expect(fixture.purchaseCalls).toEqual([]);
});

test.each(["1", "6", "7", "13"])(
  "does not treat preparation error %s as a purchase outcome",
  async (code) => {
    setupPlatformPurchases("android", [
      nativePackage("monthly", "sync_solo_monthly:monthly"),
    ]);
    const providerError = { code, message: "Preparation failed" };
    fixture.nativePrepareRejection = providerError;

    const error = await purchaseSync().then(
      () => null,
      (rejection: unknown) => rejection,
    );

    expect(error).toBe(providerError);
    expect(error).not.toBeInstanceOf(PurchaseCancelledError);
    expect(error).not.toBeInstanceOf(PurchaseAlreadyOwnedError);
    expect(fixture.nativePurchaseCalls).toEqual([]);
  },
);

test("normalizes an aborted preparation failure before checkout", async () => {
  setupPlatformPurchases("android", [
    nativePackage("monthly", "sync_solo_monthly:monthly"),
  ]);
  const controller = new AbortController();
  fixture.nativePrepareRejection = { code: "2" };
  fixture.onNativePrepare = () => controller.abort();

  await expect(
    purchaseSync("monthly", controller.signal),
  ).rejects.toBeInstanceOf(PurchaseAbortedError);
  expect(fixture.nativePurchaseCalls).toEqual([]);
});

test("invalidates customer info cache before reading Play product-change info", async () => {
  setupPlatformPurchases(
    "android",
    [nativePackage("team_5", "sync_team_5_monthly:monthly")],
    { productIdentifier: "sync_solo_monthly:monthly", store: "PLAY_STORE" },
  );
  let invalidationsAtCustomerRead = -1;
  fixture.onGetCustomerInfo = () => {
    invalidationsAtCustomerRead = fixture.invalidateCustomerInfoCacheCalls;
  };

  await purchaseSync("team_5");

  expect(invalidationsAtCustomerRead).toBe(1);
  expect(fixture.invalidateCustomerInfoCacheCalls).toBe(1);
});
