import { afterEach, expect, spyOn, test } from "bun:test";
import {
  AccountDeletedError,
  createUnavailablePurchases,
  type DeleteAccountInput,
  type PurchasesCapability,
  TwoFactorLoginError,
} from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { AccountDeletionRequestError } from "@tearleads/client-sdk/engine-workflows";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import {
  act,
  fireEvent,
  type RenderResult,
  waitFor,
  within,
} from "@testing-library/react";
import {
  BASE_ACCOUNT_DELETION_STATUS,
  BASE_DELETE_ACCOUNT_RESULT,
  renderDeleteAccountHarness,
  stubNativeManagementUrl,
} from "../../../../test/helpers/deleteAccountTestHarness";
import { cleanupIdentityManagerTestEnvironment } from "../../../../test/helpers/identityManagerTestRuntime";
import "../../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import type { BackgroundSyncController } from "../../../host/AppHostConfig";
import { DELETE_ACCOUNT_CONFIRMATION_PHRASE } from "./DeleteAccountConfirmationDialog";

afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function confirmDeletionDialog(view: Pick<RenderResult, "getByRole">) {
  const dialog = view.getByRole("dialog");
  fireEvent.change(
    within(dialog).getByLabelText(
      new RegExp(`Type ${DELETE_ACCOUNT_CONFIRMATION_PHRASE} to continue`, "u"),
    ),
    { target: { value: DELETE_ACCOUNT_CONFIRMATION_PHRASE } },
  );
  return dialog;
}

async function openAndSubmitDeletion(view: Pick<RenderResult, "getByRole">) {
  await waitFor(() => {
    expect(view.getByRole("button", { name: "Delete Account" })).toBeTruthy();
  });
  fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
  const dialog = confirmDeletionDialog(view);
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Delete Account Permanently" }),
  );
}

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
      tearleads.session.setContext({ authToken: null, isAuthenticated: false });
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
  const restoreManagementUrl = stubNativeManagementUrl(tearleads);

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

    const dialog = confirmDeletionDialog(view);
    const submitButton = within(dialog).getByRole("button", {
      name: "Delete Account Permanently",
    }) as HTMLButtonElement;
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
    expect(view.getByRole("button", { name: "Start fresh" })).toBeTruthy();
  } finally {
    restoreManagementUrl();
    deleteSpy.mockRestore();
    statusSpy.mockRestore();
    restore();
  }
});

test("Retry local cleanup locks switcher unconditionally, never calls server delete twice, and skips clearNativeCache if another live identity exists", async () => {
  const statusSpy = spyOn(
    engineWorkflows,
    "getAccountDeletionStatus",
  ).mockResolvedValue(BASE_ACCOUNT_DELETION_STATUS);
  let deleteServerCalls = 0;
  const deleteSpy = spyOn(engineWorkflows, "deleteAccount").mockImplementation(
    async (tearleads) => {
      deleteServerCalls += 1;
      tearleads.session.setContext({ authToken: null, isAuthenticated: false });
      return BASE_DELETE_ACCOUNT_RESULT;
    },
  );
  let clearNativeCacheCalls = 0;

  const { restore, tearleads, view } = await renderDeleteAccountHarness({
    clearNativeCache: async () => {
      clearNativeCacheCalls += 1;
    },
    localIdentityNamespace: "delete-account-switcher-lock-test",
  });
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
    await openAndSubmitDeletion(view);

    await waitFor(() => {
      expect(
        view.getByText("Account deleted — finish local cleanup"),
      ).toBeTruthy();
    });
    expect(deleteServerCalls).toBe(1);

    const switcher = view.getByRole("combobox", {
      name: "Identities",
    }) as HTMLButtonElement;
    expect(switcher.disabled).toBe(true);

    const secondFingerprint = "b".repeat(64);
    await act(async () => {
      await tearleads.identity.setKeyPairs({
        encapsulationKeyPair: null,
        signingFingerprint: secondFingerprint,
        signingKeyPair: generateSigningSeedAndKeyPair(),
      });
    });

    fireEvent.click(view.getByRole("button", { name: "Retry local cleanup" }));
    await waitFor(() => {
      expect(view.getByText("Account permanently deleted")).toBeTruthy();
    });
    expect(deleteServerCalls).toBe(1);
    expect(clearNativeCacheCalls).toBe(0);
    expect(tearleads.identity.signingFingerprint).toBe(secondFingerprint);
    expect(view.queryByRole("button", { name: "Start fresh" })).toBeNull();
  } finally {
    tearleads.identity.destroy = originalDestroy;
    deleteSpy.mockRestore();
    statusSpy.mockRestore();
    restore();
  }
});

test("Outcome check refuses to verify or wipe when another identity is active, then wipes once target identity returns", async () => {
  const statusSpy = spyOn(
    engineWorkflows,
    "getAccountDeletionStatus",
  ).mockResolvedValue(BASE_ACCOUNT_DELETION_STATUS);
  const deleteSpy = spyOn(engineWorkflows, "deleteAccount").mockRejectedValue(
    new AccountDeletionRequestError(
      "DELETE /auth/account: network error",
      null,
      null,
    ),
  );
  let loginCalls = 0;
  const loginSpy = spyOn(engineWorkflows, "loginViaEngine").mockImplementation(
    async () => {
      loginCalls += 1;
      throw new AccountDeletedError("Account permanently deleted");
    },
  );
  let clearNativeCacheCalls = 0;

  const { identityState, restore, tearleads, view } =
    await renderDeleteAccountHarness({
      clearNativeCache: async () => {
        clearNativeCacheCalls += 1;
      },
    });
  const targetFingerprint = tearleads.identity.signingFingerprint;
  const targetKeyPair = tearleads.identity.signingKeyPair;

  try {
    await openAndSubmitDeletion(view);

    await waitFor(() => {
      expect(view.getByText("Account deletion status unknown")).toBeTruthy();
    });
    expect(view.queryByText(/DELETE \/auth\/account/u)).toBeNull();

    // Switch active identity to B before checking outcome: must NOT call login
    // against B or wipe A!
    await act(async () => {
      await tearleads.identity.setKeyPairs({
        encapsulationKeyPair: null,
        signingFingerprint: "c".repeat(64),
        signingKeyPair: generateSigningSeedAndKeyPair(),
      });
    });
    fireEvent.click(view.getByRole("button", { name: "Check account status" }));
    await waitFor(() => {
      expect(
        view.getByText(/Switch back to the account being deleted/u),
      ).toBeTruthy();
    });
    expect(loginCalls).toBe(0);
    expect(clearNativeCacheCalls).toBe(0);

    // Switch back to A -> AccountDeletedError now confirms deletion and wipes A.
    await act(async () => {
      await tearleads.identity.setKeyPairs({
        encapsulationKeyPair: null,
        signingFingerprint: targetFingerprint ?? undefined,
        signingKeyPair: targetKeyPair,
      });
    });
    fireEvent.click(view.getByRole("button", { name: "Check account status" }));
    await waitFor(() => {
      expect(view.getByText("Account permanently deleted")).toBeTruthy();
    });
    expect(loginCalls).toBe(1);
    expect(identityState.identityDestroyed).toBe(true);
    expect(clearNativeCacheCalls).toBe(1);
  } finally {
    loginSpy.mockRestore();
    deleteSpy.mockRestore();
    statusSpy.mockRestore();
    restore();
  }
});

test("Outcome check handles TwoFactorLoginError without stranding on spinner and reloads status with notice when session stays active", async () => {
  let statusCalls = 0;
  const statusSpy = spyOn(
    engineWorkflows,
    "getAccountDeletionStatus",
  ).mockImplementation(async () => {
    statusCalls += 1;
    return { ...BASE_ACCOUNT_DELETION_STATUS, requiresTwoFactor: true };
  });
  const deleteSpy = spyOn(engineWorkflows, "deleteAccount").mockRejectedValue(
    new AccountDeletionRequestError("Dropped", null, null),
  );
  const loginSpy = spyOn(engineWorkflows, "loginViaEngine").mockRejectedValue(
    new TwoFactorLoginError("two_factor_required"),
  );

  const { restore, view } = await renderDeleteAccountHarness();
  try {
    await waitFor(() => {
      expect(view.getByRole("button", { name: "Delete Account" })).toBeTruthy();
    });
    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
    const dialog = confirmDeletionDialog(view);
    fireEvent.change(within(dialog).getByLabelText("Authenticator code"), {
      target: { value: "123456" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Delete Account Permanently",
      }),
    );

    await waitFor(() => {
      expect(view.getByText("Account deletion status unknown")).toBeTruthy();
    });

    fireEvent.click(view.getByRole("button", { name: "Check account status" }));
    await waitFor(() => {
      expect(statusCalls).toBeGreaterThanOrEqual(2);
      expect(
        view.getByText(/Your account was not deleted\. Review details/u),
      ).toBeTruthy();
    });
    expect(view.queryByText(/Loading account deletion details/u)).toBeNull();
  } finally {
    loginSpy.mockRestore();
    deleteSpy.mockRestore();
    statusSpy.mockRestore();
    restore();
  }
});

test("Refresh-triggering refusal preserves its error message after reloading preflight status", async () => {
  let statusCalls = 0;
  const statusSpy = spyOn(
    engineWorkflows,
    "getAccountDeletionStatus",
  ).mockImplementation(async () => {
    statusCalls += 1;
    return statusCalls === 1
      ? BASE_ACCOUNT_DELETION_STATUS
      : {
          ...BASE_ACCOUNT_DELETION_STATUS,
          blockingSharedOrganizations: [
            {
              hasActiveBilling: true,
              memberCount: 2,
              organizationId: "org-shared-new-blocker",
            },
          ],
          canDelete: false,
        };
  });
  const deleteSpy = spyOn(engineWorkflows, "deleteAccount").mockRejectedValue(
    new AccountDeletionRequestError(
      "Sole admin",
      ACCOUNT_DELETE_ERROR_CODES.soleAdminSharedOrganization,
      409,
    ),
  );

  const { restore, view } = await renderDeleteAccountHarness();
  try {
    await openAndSubmitDeletion(view);

    await waitFor(() => {
      expect(statusCalls).toBeGreaterThanOrEqual(2);
      expect(view.getByText("Action required before deleting")).toBeTruthy();
      expect(
        view.getByText(
          /Transfer administration or remove other members from blocking organizations/u,
        ),
      ).toBeTruthy();
    });
  } finally {
    deleteSpy.mockRestore();
    statusSpy.mockRestore();
    restore();
  }
});
