import { afterEach, expect, test } from "bun:test";
import {
  createCapacitorPurchases,
  expectTimedOutPurchase,
  fixture,
  nativePackage,
  resetFixture,
  setupPlatformPurchases,
} from "../../tests/billing/capacitorPurchasesTestKit";

afterEach(resetFixture);

test("bounds iOS package preparation before opening StoreKit", async () => {
  setupPlatformPurchases("ios", [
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

test("reports presentation only after native preparation completes", async () => {
  setupPlatformPurchases("ios", [
    nativePackage("monthly", "sync_solo_monthly"),
  ]);
  const events: string[] = [];
  fixture.onNativePrepare = () => events.push("prepare");
  fixture.onNativePurchase = () => events.push("purchase");

  await createCapacitorPurchases().purchaseSync({
    organizationId: "org-1",
    packageId: "monthly",
    onProviderPresented: () => events.push("presented"),
  });

  expect(events).toEqual(["prepare", "presented", "purchase"]);
});
