import { expect, spyOn, test } from "bun:test";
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
  completeAccountDeletion,
  confirmDeleteAccountDialog,
  NATIVE_SUBSCRIPTION_BILLING,
  openAndSubmitAccountDeletion,
  renderDeleteAccountHarness,
  stubNativeManagementUrl,
} from "../../../../test/helpers/identity/deleteAccountTestHarness";
import { isolateIdentityRuntime } from "../../../../test/helpers/identity/renderInIdentityRuntime";
import type { BackgroundSyncController } from "../../../host/AppHostConfig";
import * as deviceReset from "../../../providers/device-reset/deviceReset";

const restores = isolateIdentityRuntime();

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

  const { identityState, tearleads, view } = await renderDeleteAccountHarness(
    restores,
    {
      host: {
        backgroundSyncController,
        clearNativeCache: async () => {
          clearNativeCacheCalls += 1;
        },
        createPurchases: () => purchases,
      },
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
          personalBilling: NATIVE_SUBSCRIPTION_BILLING,
          requiresTwoFactor: true,
        }),
      },
    },
  );
  stubNativeManagementUrl(restores, tearleads);

  await view.findByText("Active App Store or Google Play subscription");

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
  await within(dialog).findByText(
    /That two-factor code did not match or was already used/u,
  );

  const clearProfileBeforeDelete = clearProfileCalls;
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Use a recovery code" }),
  );
  fireEvent.change(within(dialog).getByLabelText("Recovery code"), {
    target: { value: "abcde-12345" },
  });
  fireEvent.click(submitButton);

  await view.findByText("Account permanently deleted");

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
  const resetSpy = spyOn(deviceReset, "requestDeviceReset")
    .mockImplementation(() => {})
    .mockImplementationOnce(() => {
      throw new Error("quota exceeded");
    });
  restores.push(resetSpy);
  fireEvent.click(view.getByRole("button", { name: "Start fresh" }));
  expect(view.getByText(/Could not start the reset/u)).toBeTruthy();
  expect(view.getByText("Account permanently deleted")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Start fresh" }));
  expect(resetSpy).toHaveBeenCalledTimes(2);
});

test("Retry local cleanup locks identity sections and switcher, never calls server delete twice, resets purchases, and skips clearNativeCache when another live identity exists", async () => {
  let deleteServerCalls = 0;
  let clearNativeCacheCalls = 0;
  let purchasesResetCalls = 0;

  const { tearleads, view } = await renderDeleteAccountHarness(restores, {
    host: {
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
    },
    renderChrome: true,
    workflows: {
      deleteAccount: async (sdk) => {
        deleteServerCalls += 1;
        return completeAccountDeletion(sdk);
      },
      getAccountDeletionStatus: async () => BASE_ACCOUNT_DELETION_STATUS,
    },
  });
  const destroy = spyOn(tearleads.identity, "destroy");
  restores.push(destroy);
  destroy.mockImplementationOnce(() => {
    throw new Error("Simulated local wipe failure");
  });

  await openAndSubmitAccountDeletion(view);

  await view.findByText("Account deleted — finish local cleanup");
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
  expect(view.getByText("Account deleted — finish local cleanup")).toBeTruthy();

  const secondFingerprint = "b".repeat(64);
  await act(async () => {
    await tearleads.identity.setKeyPairs({
      encapsulationKeyPair: null,
      signingFingerprint: secondFingerprint,
      signingKeyPair: generateSigningSeedAndKeyPair(),
    });
  });

  fireEvent.click(view.getByRole("button", { name: "Retry local cleanup" }));
  await view.findByText("Account permanently deleted");
  expect(deleteServerCalls).toBe(1);
  expect(purchasesResetCalls).toBe(1);
  expect(clearNativeCacheCalls).toBe(0);
  expect(tearleads.identity.signingFingerprint).toBe(secondFingerprint);
  expect(view.queryByRole("button", { name: "Start fresh" })).toBeNull();
});

test("Outcome check locks logout/sessions, refuses to wipe while another identity is active, and recovers via Switch back to account", async () => {
  let loginCalls = 0;
  let clearNativeCacheCalls = 0;

  const { identityState, tearleads, view } = await renderDeleteAccountHarness(
    restores,
    {
      host: {
        clearNativeCache: async () => {
          clearNativeCacheCalls += 1;
        },
        localIdentityNamespace: "delete-account-outcome-switch-back-test",
      },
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
    },
  );
  const targetFingerprint = tearleads.identity.signingFingerprint;

  await openAndSubmitAccountDeletion(view);

  await view.findByText("Account deletion status unknown");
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
  await view.findByText(/Switch back to the account being deleted/u);
  expect(loginCalls).toBe(0);
  expect(clearNativeCacheCalls).toBe(0);

  fireEvent.click(view.getByRole("button", { name: "Switch back to account" }));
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
  await view.findByText("Account permanently deleted");
  expect(
    view.getByText(
      /Personal organization cleanup and any Tearleads-managed billing cancellation were processed on the server/u,
    ),
  ).toBeTruthy();
  expect(view.queryByText(/has been permanently purged/u)).toBeNull();
  expect(loginCalls).toBe(1);
  expect(identityState.identityDestroyed).toBe(true);
  expect(clearNativeCacheCalls).toBe(1);
});

test("Outcome check handles TwoFactorLoginError without stranding on spinner and reloads status with notice when session stays active", async () => {
  let statusCalls = 0;
  const { view } = await renderDeleteAccountHarness(restores, {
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

  await view.findByText("Account deletion status unknown");

  fireEvent.click(view.getByRole("button", { name: "Check account status" }));
  await waitFor(() => {
    expect(statusCalls).toBeGreaterThanOrEqual(2);
    expect(
      view.getByText(/Your account was not deleted\. Review details/u),
    ).toBeTruthy();
  });
  expect(view.queryByText(/Loading account deletion details/u)).toBeNull();
});
