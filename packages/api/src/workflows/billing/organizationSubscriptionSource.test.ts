import { describe, expect, test } from "bun:test";
import { resolveOrganizationSubscriptionOwnership } from "./organizationSubscriptionSource";

const STRIPE = { env: { STRIPE_SYNC_SOLO_PRICE_ID: "price_solo" } };

type OwnershipInput = Parameters<
  typeof resolveOrganizationSubscriptionOwnership
>[0];

function ownership(overrides: Partial<OwnershipInput>) {
  return resolveOrganizationSubscriptionOwnership({
    provider: null,
    providerCustomerId: null,
    providerProductId: null,
    status: "local",
    stripe: STRIPE,
    stripeBinding: "none",
    ...overrides,
  });
}

describe("resolveOrganizationSubscriptionOwnership", () => {
  test("nothing bound owns nothing", () => {
    expect(ownership({})).toEqual({
      canCancelDirectly: false,
      subscriptionSource: null,
    });
  });

  test("a native product owns while no priced Stripe binding is live", () => {
    const nativeProduct = {
      provider: "revenuecat",
      providerCustomerId: "user-1",
      providerProductId: "sync_team_5_monthly",
    } as const;
    const cases: ReadonlyArray<
      readonly [
        OwnershipInput["status"],
        OwnershipInput["stripeBinding"] | undefined,
        boolean,
      ]
    > = [
      ["active", undefined, false],
      ["active", "quarantined_live", true],
      ["disabled", "quarantined_live", true],
      ["disabled", "quarantined_expired", false],
      ["deleting", "quarantined_live", false],
      ["purged", "quarantined_live", false],
    ];
    for (const [status, stripeBinding, canCancelDirectly] of cases) {
      expect(
        ownership({
          ...nativeProduct,
          status,
          ...(stripeBinding ? { stripeBinding } : {}),
        }),
      ).toEqual({ canCancelDirectly, subscriptionSource: "native" });
    }
  });

  test("a live priced Stripe binding wins over a native-looking product", () => {
    expect(
      ownership({
        provider: "revenuecat",
        providerCustomerId: "user-1",
        providerProductId: "sync_solo_monthly",
        status: "active",
        stripeBinding: "active",
      }),
    ).toEqual({ canCancelDirectly: true, subscriptionSource: "stripe" });
  });

  test.each(["active", "trialing"] as const)(
    "a configured Stripe Price owns a %s organization",
    (status) => {
      expect(
        ownership({
          provider: "revenuecat",
          providerProductId: "price_solo",
          status,
        }),
      ).toEqual({ canCancelDirectly: true, subscriptionSource: "stripe" });
    },
  );

  test("a lapsed Stripe identity frees the organization to enroll again", () => {
    expect(
      ownership({
        provider: "revenuecat",
        providerProductId: "price_solo",
        status: "disabled",
      }),
    ).toEqual({ canCancelDirectly: false, subscriptionSource: null });
  });

  test("a remaining RevenueCat customer without a live identity is native", () => {
    expect(
      ownership({
        provider: "revenuecat",
        providerCustomerId: "user-1",
        providerProductId: "promotional:sync_solo_monthly",
        status: "active",
      }),
    ).toEqual({ canCancelDirectly: false, subscriptionSource: "native" });
  });

  test("a disabled org with no provider still exposes cancel for a live quarantined Stripe row", () => {
    const cases: ReadonlyArray<
      readonly [
        OwnershipInput["status"],
        OwnershipInput["stripeBinding"],
        boolean,
        "stripe" | null,
      ]
    > = [
      ["disabled", "quarantined_live", true, "stripe"],
      ["disabled", "quarantined_expired", false, null],
      ["purged", "quarantined_live", false, null],
    ];
    for (const [status, stripeBinding, canCancelDirectly, source] of cases) {
      expect(ownership({ status, stripeBinding })).toEqual({
        canCancelDirectly,
        subscriptionSource: source,
      });
    }
  });
});
