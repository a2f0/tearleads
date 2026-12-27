import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createUnavailablePurchases,
  type DeleteAccountInput,
  type PurchasesCapability,
} from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { AccountDeletionRequestError } from "@tearleads/client-sdk/engine-workflows";
import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  BASE_ACCOUNT_DELETION_STATUS,
  BASE_DELETE_ACCOUNT_RESULT,
  renderDeleteAccountHarness,
} from "../../../../test/helpers/deleteAccountTestHarness";
import { cleanupIdentityManagerTestEnvironment } from "../../../../test/helpers/identityManagerTestRuntime";
import "../../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import type { BackgroundSyncController } from "../../../host/AppHostConfig";
import { DELETE_ACCOUNT_CONFIRMATION_PHRASE } from "./DeleteAccountConfirmationDialog";

afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test("Delete Account requires phrase and 2FA, recovers from invalid code, wipes local/native state, and renders receipt without re-provisioning", async () => {
  const statusSpy = spyOn(
    engineWorkflows,
    "getAccountDeletionStatus",
  ).mockResolvedValue({
    ...BASE_ACCOUNT_DELETION_STATUS,
    personalBilling: {
      canCancelDirectly: true,
      currentPeriodEndsAt: "2027-02-01T00:00:00.000Z",
      hasActiveNativeSubscription: true,
      status: "active",
      subscriptionSource: "native",
    },
    requiresTwoFactor: true,
  });
  const managementUrlSpy = spyOn(
    engineWorkflows,
    "loadEngineBillingManagementUrl",
  ).mockResolvedValue({
    managementUrl: "https://apps.apple.com/account/subscriptions",
  });

  const deleteCalls: Array<DeleteAccountInput | undefined> = [];
  const deleteSpy = spyOn(engineWorkflows, "deleteAccount").mockImplementation(
    async (tearleads, input) => {
      deleteCalls.push(input);
      if (input?.twoFactor?.code === "000000") {
        throw new AccountDeletionRequestError(
          "Invalid code",
          ACCOUNT_DELETE_ERROR_CODES.twoFactorInvalid,
          401,
        );
      }
      tearleads.session.setContext({
        authToken: null,
        isAuthenticated: false,
      });
      return {
        ...BASE_DELETE_ACCOUNT_RESULT,
        disabledSharedOrganizationIds: ["org-shared-1"],
        stripeSubscriptionCancelled: true,
      };
    },
  );

  let clearProfileCalls = 0;
  let clearNativeCacheCalls = 0;
  let purchasesResetCalls = 0;

  const backgroundSyncController: BackgroundSyncController = {
    clearProfile: async () => {
      clearProfileCalls += 1;
    },
    isEnabled: () => false,
    publishProfile: async () => {},
    refresh: () => {},
    setEnabled: async () => {},
    setPendingWriteCount: () => {},
    subscribe: () => () => {},
  };
  const purchases: PurchasesCapability = {
    ...createUnavailablePurchases(),
    reset: async () => {
      purchasesResetCalls += 1;
    },
  };

  const { identityState, restore, tearleads, view } =
    await renderDeleteAccountHarness({
      backgroundSyncController,
      clearNativeCache: async () => {
        clearNativeCacheCalls += 1;
      },
      createPurchases: () => purchases,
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

    fireEvent.click(
      view.getByRole("checkbox", {
        name: /I understand I must cancel my App Store or Google Play subscription separately/u,
      }),
    );
    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));

    const dialog = view.getByRole("dialog");
    const submitButton = within(dialog).getByRole("button", {
      name: "Delete Account Permanently",
    }) as HTMLButtonElement;
    expect(submitButton.disabled).toBe(true);

    fireEvent.change(
      within(dialog).getByLabelText(
        new RegExp(
          `Type ${DELETE_ACCOUNT_CONFIRMATION_PHRASE} to continue`,
          "u",
        ),
      ),
      { target: { value: DELETE_ACCOUNT_CONFIRMATION_PHRASE } },
    );
    expect(submitButton.disabled).toBe(true);

    fireEvent.change(within(dialog).getByLabelText("Authenticator code"), {
      target: { value: "000000" },
    });
    expect(submitButton.disabled).toBe(false);

    fireEvent.click(submitButton);
    await waitFor(() => {
      expect(
        within(dialog).getByText(
          /That two-factor code did not match or was already used/u,
        ),
      ).toBeTruthy();
    });

    const clearProfileBeforeDelete = clearProfileCalls;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Use a recovery code" }),
    );
    fireEvent.change(within(dialog).getByLabelText("Recovery code"), {
      target: { value: "abcde-12345" },
    });
    fireEvent.click(submitButton);

    await waitFor(() => {
      expect(view.getByText("Account permanently deleted")).toBeTruthy();
    });

    expect(deleteCalls).toEqual([
      {
        acknowledgeActiveNativeSubscription: true,
        twoFactor: { code: "000000", method: "totp" },
      },
      {
        acknowledgeActiveNativeSubscription: true,
        twoFactor: { code: "abcde-12345", method: "recovery_code" },
      },
    ]);
    expect(clearProfileCalls).toBeGreaterThan(clearProfileBeforeDelete);
    expect(purchasesResetCalls).toBe(1);
    expect(clearNativeCacheCalls).toBe(1);
    expect(identityState.identityDestroyed).toBe(true);
    expect(identityState.signingFingerprint).toBeNull();
    expect(
      view.getByText(/scheduled to cancel at the end of the current billing/u),
    ).toBeTruthy();
    expect(view.getByText(/removed from 1 shared organization/u)).toBeTruthy();
    expect(view.getByRole("button", { name: "Start fresh" })).toBeTruthy();
  } finally {
    tearleads.organizations.loadBillingManagementUrl = originalLoadBillingUrl;
    managementUrlSpy.mockRestore();
    deleteSpy.mockRestore();
    statusSpy.mockRestore();
    restore();
  }
});

test("Delete Account retries failed local cleanup without calling server delete twice", async () => {
  const statusSpy = spyOn(
    engineWorkflows,
    "getAccountDeletionStatus",
  ).mockResolvedValue(BASE_ACCOUNT_DELETION_STATUS);
  let deleteServerCalls = 0;
  const deleteSpy = spyOn(engineWorkflows, "deleteAccount").mockImplementation(
    async (tearleads) => {
      deleteServerCalls += 1;
      tearleads.session.setContext({
        authToken: null,
        isAuthenticated: false,
      });
      return BASE_DELETE_ACCOUNT_RESULT;
    },
  );

  const { restore, tearleads, view } = await renderDeleteAccountHarness();
  const originalDestroy = tearleads.identity.destroy;
  let failOnce = true;
  tearleads.identity.destroy = () => {
    if (failOnce) {
      failOnce = false;
      throw new Error("Simulated local wipe failure");
    }
    return originalDestroy.call(tearleads.identity);
  };

  try {
    await waitFor(() => {
      expect(view.getByRole("button", { name: "Delete Account" })).toBeTruthy();
    });

    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
    const dialog = view.getByRole("dialog");
    fireEvent.change(
      within(dialog).getByLabelText(
        new RegExp(
          `Type ${DELETE_ACCOUNT_CONFIRMATION_PHRASE} to continue`,
          "u",
        ),
      ),
      { target: { value: DELETE_ACCOUNT_CONFIRMATION_PHRASE } },
    );
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Delete Account Permanently",
      }),
    );

    await waitFor(() => {
      expect(
        view.getByText("Account deleted — finish local cleanup"),
      ).toBeTruthy();
    });
    expect(deleteServerCalls).toBe(1);

    fireEvent.click(view.getByRole("button", { name: "Retry local cleanup" }));
    await waitFor(() => {
      expect(view.getByText("Account permanently deleted")).toBeTruthy();
    });
    expect(deleteServerCalls).toBe(1);
  } finally {
    tearleads.identity.destroy = originalDestroy;
    deleteSpy.mockRestore();
    statusSpy.mockRestore();
    restore();
  }
});
