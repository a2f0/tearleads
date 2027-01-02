import { afterEach, expect, test } from "bun:test";
import type { SyncSubscriptionOption } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  createBillingViewFixture as billingView,
  createBillingViewProps,
} from "../../../../test/helpers/org-manager/billingFixtures";
import { IOS_BILLING_NOTICES, ORG_MANAGER_LABELS } from "../labels";
import { allowsNativePurchase } from "./BillingPanel";
import { BillingView, type BillingViewProps } from "./BillingView";
import { BILLING_STATUS_COPY } from "./checkoutCopy";

afterEach(() => cleanup());

const OPTION: SyncSubscriptionOption = {
  tierId: "solo",
  seatLimit: 1,
  packageId: "monthly",
  productId: "sync_solo_monthly",
  title: "Sync",
  description: "Cloud sync",
  priceLabel: "$4.99",
};

const TEAM_OPTION: SyncSubscriptionOption = {
  ...OPTION,
  tierId: "team_5",
  seatLimit: 5,
  packageId: "team_5",
  productId: "sync_team_5_monthly",
  title: "Team (up to 5)",
  priceLabel: "$9.99",
};

function renderBillingView(overrides: Partial<BillingViewProps> = {}) {
  return render(<BillingView {...createBillingViewProps(overrides)} />);
}

function disabledBillingView() {
  return billingView({ status: "disabled", isLocal: false });
}

test("shows a loading hint before billing resolves", () => {
  const view = renderBillingView({ view: null, loading: true });
  expect(view.getByText(ORG_MANAGER_LABELS.loadingBilling)).toBeDefined();
});

test("shows an unavailable hint when billing failed to load", () => {
  const view = renderBillingView({ view: null, loading: false });
  expect(view.getByText(ORG_MANAGER_LABELS.billingUnavailable)).toBeDefined();
});

test("an admin can start the free trial from a local organization", () => {
  let started = 0;
  const view = renderBillingView({
    view: billingView({ status: "local" }),
    onStartTrial: () => {
      started += 1;
    },
  });
  expect(view.getByText(ORG_MANAGER_LABELS.billingSyncOff)).toBeDefined();
  fireEvent.click(
    view.getByRole("button", { name: ORG_MANAGER_LABELS.billingStartTrial }),
  );
  expect(started).toBe(1);
});

test("a trialing organization shows the days remaining and can sync", () => {
  const view = renderBillingView({
    view: billingView({
      status: "trialing",
      canSync: true,
      isLocal: false,
      isTrialing: true,
      trialDaysRemaining: 3,
    }),
  });
  expect(view.getByText(ORG_MANAGER_LABELS.billingSyncOn)).toBeDefined();
  expect(view.getByText("3 days left")).toBeDefined();
  // No trial button once the trial is already running.
  expect(
    view.queryByRole("button", { name: ORG_MANAGER_LABELS.billingStartTrial }),
  ).toBeNull();
});

test("non-admins see a read-only notice and no actions", () => {
  const view = renderBillingView({ isOrgAdmin: false });
  expect(view.getByText(ORG_MANAGER_LABELS.billingAdminOnly)).toBeDefined();
  expect(
    view.queryByRole("button", { name: ORG_MANAGER_LABELS.billingStartTrial }),
  ).toBeNull();
});

test("subscribe options invoke onSubscribe with the chosen package", () => {
  const chosen: string[] = [];
  const view = renderBillingView({
    view: disabledBillingView(),
    purchaseAvailable: true,
    canSubscribe: true,
    options: [OPTION],
    onSubscribe: (option) => chosen.push(option.packageId),
  });
  fireEvent.click(
    view.getByRole("button", { name: ORG_MANAGER_LABELS.billingSubscribe }),
  );
  expect(chosen).toEqual(["monthly"]);
});

test("native purchase options exclude tiers below the active roster", () => {
  const view = renderBillingView({
    view: billingView({ status: "trialing", isLocal: false }),
    purchaseAvailable: true,
    canSubscribe: true,
    minimumSeatCount: 2,
    options: [OPTION, TEAM_OPTION],
  });

  expect(view.queryByText(OPTION.title)).toBeNull();
  expect(view.getByText(TEAM_OPTION.title)).toBeDefined();
});

test("native options wait for the authoritative roster count", () => {
  const view = renderBillingView({
    view: billingView({ status: "trialing", isLocal: false }),
    purchaseAvailable: true,
    canSubscribe: true,
    minimumSeatCount: null,
    options: [OPTION],
  });

  expect(view.getByText(ORG_MANAGER_LABELS.loadingBilling)).toBeDefined();
  expect(view.queryByText(ORG_MANAGER_LABELS.billingNoOptions)).toBeNull();
});

test("subscription actions use the standard button styling", () => {
  const view = renderBillingView({
    view: disabledBillingView(),
    purchaseAvailable: true,
    canSubscribe: true,
    options: [OPTION],
    managementUrl: "https://billing.example/manage",
  });

  for (const button of view.getAllByRole("button")) {
    expect(button.classList.contains("mini-app-button")).toBe(true);
    expect(button.classList.contains("mini-app-row--button")).toBe(false);
  }
});

test("platforms without purchases show the unavailable-purchases hint", () => {
  const view = renderBillingView({
    view: disabledBillingView(),
    purchaseAvailable: false,
  });
  expect(
    view.getByText(ORG_MANAGER_LABELS.billingPurchaseUnavailable),
  ).toBeDefined();
});

test("native checkout directs custom organizations to the web", () => {
  const view = renderBillingView({
    view: disabledBillingView(),
    nativePurchaseRestricted: true,
    purchaseAvailable: false,
  });
  expect(
    view.getByText(ORG_MANAGER_LABELS.billingCustomOrganizationWebOnly),
  ).toBeDefined();
  expect(
    view.queryByText(ORG_MANAGER_LABELS.billingPurchaseUnavailable),
  ).toBeNull();
});

test("hides web and browser steering copy on iOS for custom orgs and unavailable purchases", () => {
  const customOrg = renderBillingView({
    view: disabledBillingView(),
    hideExternalPurchaseCopy: true,
    nativePurchaseRestricted: true,
    purchaseAvailable: false,
  });
  expect(customOrg.getByText(IOS_BILLING_NOTICES.customOrg)).toBeDefined();
  expect(customOrg.container.textContent).not.toMatch(/web|browser/i);
  customOrg.unmount();

  const unavailable = renderBillingView({
    view: disabledBillingView(),
    hideExternalPurchaseCopy: true,
    nativePurchaseRestricted: false,
    purchaseAvailable: false,
  });
  expect(unavailable.getByText(IOS_BILLING_NOTICES.unavailable)).toBeDefined();
  expect(unavailable.container.textContent).not.toMatch(/web|browser/i);
});

test("the direct-checkout path shows no subscribe list and no unavailable hint", () => {
  // `purchaseAvailable` is off (the container hides the RC list where the card
  // checkout is the path), but a purchase path DOES exist — the checkout mounts
  // below this view — so the "unavailable" hint must stay hidden.
  const view = renderBillingView({
    view: disabledBillingView(),
    purchaseAvailable: false,
    directCheckoutAvailable: true,
  });
  expect(
    view.queryByText(ORG_MANAGER_LABELS.billingPurchaseUnavailable),
  ).toBeNull();
  expect(view.queryByText(ORG_MANAGER_LABELS.billingSubscribe)).toBeNull();
});

test("subscription management delegates to the platform override", () => {
  const managed: string[] = [];
  const view = renderBillingView({
    view: billingView({ status: "active", isLocal: false, isActive: true }),
    managementUrl: "https://apps.apple.com/account/subscriptions",
    onManageSubscription: (url) => managed.push(url),
  });

  fireEvent.click(
    view.getByRole("button", {
      name: ORG_MANAGER_LABELS.billingManageSubscription,
    }),
  );

  expect(managed).toEqual(["https://apps.apple.com/account/subscriptions"]);
});

test("no manage button renders without a management URL", () => {
  const view = renderBillingView({
    view: billingView({ status: "active", isLocal: false, isActive: true }),
    managementUrl: null,
  });
  expect(
    view.queryByRole("button", {
      name: ORG_MANAGER_LABELS.billingManageSubscription,
    }),
  ).toBeNull();
});

test("Stripe billing awaiting renewal cannot be replaced by a native purchase", () => {
  const shared = { isPersonalOrganization: true } as const;
  expect(
    allowsNativePurchase({
      ...shared,
      isActive: false,
      status: "disabled",
      subscriptionSource: "stripe",
    }),
  ).toBe(false);
});

test.each(["deleting", "purged"] as const)(
  "%s billing cannot start a native purchase",
  (status) => {
    expect(
      allowsNativePurchase({
        isActive: false,
        isPersonalOrganization: true,
        status,
        subscriptionSource: null,
      }),
    ).toBe(false);
  },
);

test("shows error message and retry button when initial billing load failed", () => {
  let retries = 0;
  const view = renderBillingView({
    error: "Failed to load organization billing.",
    loading: false,
    onRetryBilling: () => {
      retries += 1;
    },
    view: null,
  });
  expect(view.getByText("Failed to load organization billing.")).toBeDefined();
  fireEvent.click(
    view.getByRole("button", { name: BILLING_STATUS_COPY.retryLoad }),
  );
  expect(retries).toBe(1);
});

test.each([
  ["disabled", BILLING_STATUS_COPY.syncDisabled, false],
  ["deleting", BILLING_STATUS_COPY.syncDeleting, true],
  ["purged", BILLING_STATUS_COPY.syncPurged, true],
  ["trialing", BILLING_STATUS_COPY.syncTrialEnded, false],
] as const)(
  "renders accurate non-sync copy for %s billing status",
  (status, expectedLabel, hidesPurchaseUnavailable) => {
    const view = renderBillingView({
      purchaseAvailable: false,
      view: billingView({ canSync: false, isLocal: false, status }),
    });
    expect(view.getByText(expectedLabel)).toBeDefined();
    expect(view.queryByText(ORG_MANAGER_LABELS.billingSyncOff)).toBeNull();
    if (hidesPurchaseUnavailable) {
      expect(
        view.queryByText(ORG_MANAGER_LABELS.billingPurchaseUnavailable),
      ).toBeNull();
    }
  },
);

function renderRetryView(overrides: Partial<BillingViewProps> = {}) {
  return renderBillingView({
    purchaseAvailable: true,
    actionError: ORG_MANAGER_LABELS.billingIdentityPending,
    actionErrorIsOptionsError: true,
    optionsRetryAvailable: true,
    ...overrides,
  });
}

test("billing option failures expose a retry action", () => {
  let retries = 0;
  const view = renderRetryView({
    onRetryOptions: () => {
      retries += 1;
    },
  });

  fireEvent.click(
    view.getByRole("button", {
      name: ORG_MANAGER_LABELS.billingRetryOptions,
    }),
  );
  expect(retries).toBe(1);
});

test("a running retry shows on its button, which cannot be pressed again", () => {
  const view = renderRetryView({ retryingOptions: true });
  const retry = view.getByRole("button", {
    name: ORG_MANAGER_LABELS.billingRetryOptions,
  }) as HTMLButtonElement;
  expect(retry.getAttribute("aria-busy")).toBe("true");
  expect(retry.disabled).toBe(true);
});

test("billing options without a retryable failure hide the retry action", () => {
  const view = renderRetryView({ optionsRetryAvailable: false });

  expect(
    view.queryByRole("button", {
      name: ORG_MANAGER_LABELS.billingRetryOptions,
    }),
  ).toBeNull();
});

test("hidden native options hide their orphaned retry guidance", () => {
  const view = renderRetryView({
    directCheckoutAvailable: true,
    purchaseAvailable: false,
  });

  expect(
    view.queryByText(ORG_MANAGER_LABELS.billingIdentityPending),
  ).toBeNull();
  expect(
    view.queryByRole("button", {
      name: ORG_MANAGER_LABELS.billingRetryOptions,
    }),
  ).toBeNull();
});

test("hidden native options retain unrelated action errors", () => {
  const view = renderRetryView({
    actionError: ORG_MANAGER_LABELS.billingManageSubscriptionFailed,
    actionErrorIsOptionsError: false,
    directCheckoutAvailable: true,
    purchaseAvailable: false,
  });

  expect(
    view.getByText(ORG_MANAGER_LABELS.billingManageSubscriptionFailed),
  ).toBeDefined();
});
