import { afterEach, expect, spyOn, test } from "bun:test";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { fireEvent, waitFor } from "@testing-library/react";
import {
  BASE_ACCOUNT_DELETION_STATUS,
  renderDeleteAccountHarness,
} from "../../../../test/helpers/deleteAccountTestHarness";
import { cleanupIdentityManagerTestEnvironment } from "../../../../test/helpers/identityManagerTestRuntime";
import "../../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import type { OpenSubscriptionManagementFn } from "../../../host/AppHostConfig";
import * as MiniAppBus from "../../shared/bus/bus";

afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test("Delete Account shows sign-in gate when signed out", async () => {
  const { restore, view } = await renderDeleteAccountHarness({
    authenticated: false,
  });
  try {
    expect(view.getByRole("heading", { name: "Delete Account" })).toBeTruthy();
    expect(
      view.getByText(/Log in with your identity or recovery key/u),
    ).toBeTruthy();
  } finally {
    restore();
  }
});

test("Delete Account shows root operator and blocking organization alerts with Org Manager navigation", async () => {
  const opened: unknown[] = [];
  const busSpy = spyOn(
    MiniAppBus,
    "useOptionalMiniAppBusActions",
  ).mockReturnValue({
    openMiniApp: (request) => {
      opened.push(request);
    },
    sendMiniAppMessage: () => {},
  });
  const statusSpy = spyOn(
    engineWorkflows,
    "getAccountDeletionStatus",
  ).mockResolvedValue({
    ...BASE_ACCOUNT_DELETION_STATUS,
    blockingSharedOrganizations: [
      {
        hasActiveBilling: true,
        memberCount: 4,
        organizationId: "org-shared-blocked-1234",
      },
      {
        hasActiveBilling: false,
        memberCount: 2,
        organizationId: BASE_ACCOUNT_DELETION_STATUS.defaultOrganizationId,
      },
    ],
    canDelete: false,
    isRootOperator: true,
  });

  const { restore, view } = await renderDeleteAccountHarness();
  try {
    await waitFor(() => {
      expect(
        view.getByText("Operator account cannot self-delete"),
      ).toBeTruthy();
    });
    expect(view.getByText("Action required before deleting")).toBeTruthy();
    expect(view.getByText(/Shared organization/u)).toBeTruthy();
    expect(view.getByText(/Personal organization/u)).toBeTruthy();

    const deleteButton = view.getByRole("button", {
      name: "Delete Account",
    }) as HTMLButtonElement;
    expect(deleteButton.disabled).toBe(true);

    fireEvent.click(view.getByRole("button", { name: "Open Org Manager" }));
    expect(opened).toEqual([{ appId: "org-manager" }]);
  } finally {
    statusSpy.mockRestore();
    busSpy.mockRestore();
    restore();
  }
});

test("Delete Account gates native subscriptions behind acknowledgement and opens store management", async () => {
  let statusCalls = 0;
  const statusSpy = spyOn(
    engineWorkflows,
    "getAccountDeletionStatus",
  ).mockImplementation(async () => {
    statusCalls += 1;
    return {
      ...BASE_ACCOUNT_DELETION_STATUS,
      leavingSharedOrganizationIds: ["org-shared-1"],
      personalBilling: {
        canCancelDirectly: true,
        currentPeriodEndsAt: "2027-02-01T00:00:00.000Z",
        hasActiveNativeSubscription: true,
        status: "active",
        subscriptionSource: "native",
      },
    };
  });
  const managementUrlSpy = spyOn(
    engineWorkflows,
    "loadEngineBillingManagementUrl",
  ).mockResolvedValue({
    managementUrl: "https://apps.apple.com/account/subscriptions",
  });
  const openedUrls: string[] = [];
  const openSubscriptionManagement: OpenSubscriptionManagementFn = async (
    url,
  ) => {
    openedUrls.push(url);
    return "native-closed";
  };

  const { restore, tearleads, view } = await renderDeleteAccountHarness({
    openSubscriptionManagement,
  });
  const originalLoadBillingUrl =
    tearleads.organizations.loadBillingManagementUrl;
  tearleads.organizations.loadBillingManagementUrl = async () => ({
    managementUrl: "https://apps.apple.com/account/subscriptions",
  });

  try {
    await waitFor(() => {
      expect(
        view.getByText("Active App Store or Google Play subscription"),
      ).toBeTruthy();
    });
    expect(view.getByText("Subscription will be cancelled")).toBeTruthy();
    expect(view.getByText("Shared organizations you will leave")).toBeTruthy();

    const deleteButton = view.getByRole("button", {
      name: "Delete Account",
    }) as HTMLButtonElement;
    expect(deleteButton.disabled).toBe(true);

    const manageButton = await view.findByRole("button", {
      name: "Manage subscription",
    });
    fireEvent.click(manageButton);
    await waitFor(() => {
      expect(openedUrls).toEqual([
        "https://apps.apple.com/account/subscriptions",
      ]);
      expect(statusCalls).toBeGreaterThanOrEqual(2);
    });

    const checkbox = await view.findByRole("checkbox", {
      name: /I understand I must cancel my App Store or Google Play subscription separately/u,
    });
    fireEvent.click(checkbox);
    const liveDeleteButton = view.getByRole("button", {
      name: "Delete Account",
    }) as HTMLButtonElement;
    expect(liveDeleteButton.disabled).toBe(false);
  } finally {
    tearleads.organizations.loadBillingManagementUrl = originalLoadBillingUrl;
    managementUrlSpy.mockRestore();
    statusSpy.mockRestore();
    restore();
  }
});
