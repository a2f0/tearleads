import { afterEach, expect, test } from "bun:test";
import {
  AccountDeletedError,
  createUnavailablePurchases,
  type DeleteAccountInput,
  type PurchasesCapability,
  TwoFactorLoginError,
} from "@tearleads/client-sdk";
import { AccountDeletionRequestError } from "@tearleads/client-sdk/engine-workflows";
import {
  createIdentitySeedPhraseFromEntropy,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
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
  confirmDeleteAccountDialog,
  openAndSubmitAccountDeletion,
  renderDeleteAccountHarness,
  stubNativeManagementUrl,
} from "../../../../test/helpers/deleteAccountTestHarness";
import { cleanupIdentityManagerTestEnvironment } from "../../../../test/helpers/identityManagerTestRuntime";
import "../../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import type { BackgroundSyncController } from "../../../host/AppHostConfig";

afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function clickSidebarSection(
  view: Pick<RenderResult, "getByRole">,
  name: string,
) {
  fireEvent.click(
    within(
      view.getByRole("navigation", { name: "Identity sections" }),
    ).getByRole("button", { name }),
  );
}

test("Delete Account requires phrase and 2FA, recovers from invalid code, wipes local/native state, and renders receipt without re-provisioning", async () => {
  const deleteCalls: Array<DeleteAccountInput | undefined> = [];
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
      workflows: {
        deleteAccount: async (sdk, input) => {
          deleteCalls.push(input);
          if (input?.twoFactor?.code === "000000") {
            throw new AccountDeletionRequestError(
              "Invalid code",
              ACCOUNT_DELETE_ERROR_CODES.twoFactorInvalid,
              401,
            );
          }
          sdk.session.setContext({ authToken: null, isAuthenticated: false });
          return {
            ...BASE_DELETE_ACCOUNT_RESULT,
            disabledSharedOrganizationIds: ["org-shared-1"],
            stripeSubscriptionCancelled: true,
          };
        },
        getAccountDeletionStatus: async () => ({
          ...BASE_ACCOUNT_DELETION_STATUS,
          personalBilling: {
            canCancelDirectly: true,
            currentPeriodEndsAt: "2027-02-01T00:00:00.000Z",
            hasActiveNativeSubscription: true,
            status: "active",
            subscriptionSource: "native",
          },
          requiresTwoFactor: true,
        }),
      },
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

    const dialog = confirmDeleteAccountDialog(view);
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
    restore();
  }
});

test("Retry local cleanup locks identity sections and switcher, never calls server delete twice, resets purchases, and skips clearNativeCache when another live identity exists", async () => {
  let deleteServerCalls = 0;
  let clearNativeCacheCalls = 0;
  let purchasesResetCalls = 0;

  const { restore, tearleads, view } = await renderDeleteAccountHarness({
    clearNativeCache: async () => {
      clearNativeCacheCalls += 1;
    },
    createPurchases: () => ({
      ...createUnavailablePurchases(),
      reset: async () => {
        purchasesResetCalls += 1;
      },
    }),
    localIdentityNamespace: "delete-account-switcher-lock-test",
    renderChrome: true,
    workflows: {
      deleteAccount: async (sdk) => {
        deleteServerCalls += 1;
        sdk.session.setContext({ authToken: null, isAuthenticated: false });
        return BASE_DELETE_ACCOUNT_RESULT;
      },
      getAccountDeletionStatus: async () => BASE_ACCOUNT_DELETION_STATUS,
    },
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
    await openAndSubmitAccountDeletion(view);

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

    // Other Identity Manager sections must stay locked while cleanup is pending.
    clickSidebarSection(view, "General");
    expect(
      (
        view.getByRole("button", {
          name: "Destroy Key Pair",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    clickSidebarSection(view, "Recovery Key");
    fireEvent.click(view.getByRole("tab", { name: "Recovery" }));
    expect(
      (
        view.getByRole("button", {
          name: "Restore from Passphrase",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    clickSidebarSection(view, "Delete Account");
    expect(
      view.getByText("Account deleted — finish local cleanup"),
    ).toBeTruthy();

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
    expect(purchasesResetCalls).toBe(1);
    expect(clearNativeCacheCalls).toBe(0);
    expect(tearleads.identity.signingFingerprint).toBe(secondFingerprint);
    expect(view.queryByRole("button", { name: "Start fresh" })).toBeNull();
  } finally {
    tearleads.identity.destroy = originalDestroy;
    restore();
  }
});

test("Outcome check locks logout/sessions, refuses to wipe while another identity is active, and recovers via Switch back to account", async () => {
  let loginCalls = 0;
  let clearNativeCacheCalls = 0;

  const { identityState, restore, tearleads, view } =
    await renderDeleteAccountHarness({
      clearNativeCache: async () => {
        clearNativeCacheCalls += 1;
      },
      localIdentityNamespace: "delete-account-outcome-switch-back-test",
      persistIdentity: true,
      renderChrome: true,
      sessions: [
        {
          createdAt: "2026-12-27T00:00:00.000Z",
          deviceId: "device-1",
          id: "session-current-1",
          ipAddresses: ["203.0.113.10"],
          isCurrent: true,
          lastActiveAt: "2026-12-27T01:00:00.000Z",
          lastActiveIp: "203.0.113.10",
          signingKeyFingerprint: "a".repeat(64),
        },
      ],
      workflows: {
        deleteAccount: async () => {
          throw new AccountDeletionRequestError(
            "DELETE /auth/account: network error",
            null,
            null,
          );
        },
        getAccountDeletionStatus: async () => BASE_ACCOUNT_DELETION_STATUS,
        loginViaEngine: async () => {
          loginCalls += 1;
          throw new AccountDeletedError("Account permanently deleted");
        },
      },
    });
  const targetFingerprint = tearleads.identity.signingFingerprint;

  try {
    await openAndSubmitAccountDeletion(view);

    await waitFor(() => {
      expect(view.getByText("Account deletion status unknown")).toBeTruthy();
    });
    expect(view.queryByText(/DELETE \/auth\/account/u)).toBeNull();

    // Logout toolbar button and Active Sessions end-session stay disabled while locked.
    expect(
      (
        within(view.getByRole("toolbar", { name: "Window actions" })).getByRole(
          "button",
          { name: "Log Out" },
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    clickSidebarSection(view, "Active Sessions");
    fireEvent.click(await view.findByText("203.0.113.10"));
    expect(
      (view.getByRole("button", { name: "Working..." }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    clickSidebarSection(view, "Delete Account");

    // Switch active identity to B before checking outcome: must NOT call login
    // against B or wipe A, and must offer a UI button to switch back to A.
    const otherSeed = createIdentitySeedPhraseFromEntropy(
      new Uint8Array(32).fill(0x42),
    );
    await act(async () => {
      await tearleads.identity.importSeedPhrase(otherSeed);
    });
    fireEvent.click(view.getByRole("button", { name: "Check account status" }));
    await waitFor(() => {
      expect(
        view.getByText(/Switch back to the account being deleted/u),
      ).toBeTruthy();
    });
    expect(loginCalls).toBe(0);
    expect(clearNativeCacheCalls).toBe(0);

    fireEvent.click(
      view.getByRole("button", { name: "Switch back to account" }),
    );
    await waitFor(() => {
      expect(tearleads.identity.signingFingerprint).toBe(targetFingerprint);
      expect(
        view.queryByRole("button", { name: "Switch back to account" }),
      ).toBeNull();
      const checkBtn = view.getByRole("button", {
        name: "Check account status",
      }) as HTMLButtonElement;
      expect(checkBtn.disabled).toBe(false);
    });
    fireEvent.click(view.getByRole("button", { name: "Check account status" }));
    await waitFor(() => {
      expect(view.getByText("Account permanently deleted")).toBeTruthy();
    });
    expect(
      view.getByText(
        /Personal organization cleanup and any Tearleads-managed billing cancellation were processed on the server/u,
      ),
    ).toBeTruthy();
    expect(view.queryByText(/has been permanently purged/u)).toBeNull();
    expect(loginCalls).toBe(1);
    expect(identityState.identityDestroyed).toBe(true);
    expect(clearNativeCacheCalls).toBe(1);
  } finally {
    restore();
  }
});

test("Outcome check handles TwoFactorLoginError without stranding on spinner and reloads status with notice when session stays active", async () => {
  let statusCalls = 0;
  const { restore, view } = await renderDeleteAccountHarness({
    workflows: {
      deleteAccount: async () => {
        throw new AccountDeletionRequestError("Dropped", null, null);
      },
      getAccountDeletionStatus: async () => {
        statusCalls += 1;
        return { ...BASE_ACCOUNT_DELETION_STATUS, requiresTwoFactor: true };
      },
      loginViaEngine: async () => {
        throw new TwoFactorLoginError("two_factor_required");
      },
    },
  });
  try {
    await waitFor(() => {
      expect(view.getByRole("button", { name: "Delete Account" })).toBeTruthy();
    });
    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
    const dialog = confirmDeleteAccountDialog(view);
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
    restore();
  }
});

test("Refresh-triggering refusal preserves its error message after reloading preflight status", async () => {
  let statusCalls = 0;
  const { restore, view } = await renderDeleteAccountHarness({
    workflows: {
      deleteAccount: async () => {
        throw new AccountDeletionRequestError(
          "Sole admin",
          ACCOUNT_DELETE_ERROR_CODES.soleAdminSharedOrganization,
          409,
        );
      },
      getAccountDeletionStatus: async () => {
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
      },
    },
  });
  try {
    await openAndSubmitAccountDeletion(view);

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
    restore();
  }
});
