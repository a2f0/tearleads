import { expect, test } from "bun:test";
import {
  createGate,
  createRecordingBackend,
  createTestPurchases,
} from "../../../test/helpers/client/revenueCatFakes";
import { PurchaseIdentityPendingError } from "./purchases";

function createFixture() {
  const attributes: Record<string, string | null> = {};
  const calls: string[] = [];
  const purchaseInputs: Array<{ packageId: string }> = [];
  const checkout = createGate();
  const backend = createRecordingBackend();
  backend.configure = async () => {
    calls.push("configure");
  };
  backend.logIn = async ({ appUserId }) => {
    calls.push(`logIn:${appUserId}`);
  };
  backend.setAttributes = async (next) => {
    Object.assign(attributes, next);
    const { orgId } = next;
    calls.push(`setAttributes:${String(orgId)}`);
  };
  backend.purchasePackage = async (input) => {
    purchaseInputs.push(input);
    await checkout.wait();
    return { activeEntitlementIds: ["sync"] };
  };
  backend.restorePurchases = async () => {
    calls.push("restorePurchases");
    return { activeEntitlementIds: ["sync"] };
  };
  const purchases = createTestPurchases(backend, {
    nativeStore: "test_store",
    restorePurchasesUsesCheckoutTimeout: false,
  });
  return {
    attributes,
    calls,
    checkout,
    purchaseInputs,
    purchases,
    async startOrg1Checkout() {
      await purchases.identify({ userId: "user-1" });
      const active = purchases.purchaseSync({
        organizationId: "org-1",
        packageId: "monthly",
      });
      await checkout.started.promise;
      return { active };
    },
  };
}

test("an overlapping checkout cannot overwrite the active organization", async () => {
  const fixture = createFixture();
  const { active: first } = await fixture.startOrg1Checkout();

  await expect(
    fixture.purchases.purchaseSync({
      organizationId: "org-2",
      packageId: "monthly",
    }),
  ).rejects.toBeInstanceOf(PurchaseIdentityPendingError);
  expect(fixture.attributes).toEqual({ orgId: "org-1" });
  expect(fixture.purchaseInputs).toHaveLength(1);

  fixture.checkout.release.resolve();
  await first;
});

test("organization binding waits for the active checkout", async () => {
  const fixture = createFixture();
  const { active } = await fixture.startOrg1Checkout();

  const binding = fixture.purchases.bindOrganization({
    organizationId: "org-2",
  });
  await Promise.resolve();
  expect(fixture.attributes).toEqual({ orgId: "org-1" });

  fixture.checkout.release.resolve();
  await Promise.all([active, binding]);
  expect(fixture.attributes).toEqual({ orgId: "org-2" });
});

test("organization binding stays ahead of a later identity change", async () => {
  const fixture = createFixture();
  const { active } = await fixture.startOrg1Checkout();

  const binding = fixture.purchases.bindOrganization({
    organizationId: "org-2",
  });
  const identifying = fixture.purchases.identify({ userId: "user-2" });
  fixture.checkout.release.resolve();
  await Promise.all([active, binding, identifying]);

  expect(fixture.calls.indexOf("setAttributes:org-2")).toBeLessThan(
    fixture.calls.indexOf("logIn:user-2"),
  );
});

test("native move holds its buyer through claim and binding", async () => {
  const fixture = createFixture();
  const claim = createGate();
  await fixture.purchases.identify({ userId: "user-1" });

  const moving = fixture.purchases.moveNativeSubscription({
    claim: async () => {
      fixture.calls.push("claim");
      await claim.wait();
      return true;
    },
    prepareClaim: async () => "org-1",
    userId: "user-1",
  });
  await claim.started.promise;
  const identifying = fixture.purchases.identify({ userId: "user-2" });
  await Promise.resolve();
  expect(fixture.calls).not.toContain("logIn:user-2");

  claim.release.resolve();
  await Promise.all([moving, identifying]);
  expect(fixture.calls.indexOf("claim")).toBeLessThan(
    fixture.calls.indexOf("setAttributes:org-1"),
  );
  expect(fixture.calls.indexOf("setAttributes:org-1")).toBeLessThan(
    fixture.calls.indexOf("logIn:user-2"),
  );
});
