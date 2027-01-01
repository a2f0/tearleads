import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createBillingViewProps } from "../../../../test/helpers/org-manager/billingFixtures";
import { ORG_MANAGER_LABELS } from "../labels";
import { BillingView, type BillingViewProps } from "./BillingView";

afterEach(() => cleanup());

function renderRetryView(overrides: Partial<BillingViewProps> = {}) {
  return render(
    <BillingView
      {...createBillingViewProps({
        purchaseAvailable: true,
        actionError: ORG_MANAGER_LABELS.billingIdentityPending,
        actionErrorIsOptionsError: true,
        optionsRetryAvailable: true,
        ...overrides,
      })}
    />,
  );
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
