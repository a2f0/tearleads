import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
  TwoFactorLoginError,
} from "@tearleads/client-sdk";
import { AccountDeletionRequestError } from "@tearleads/client-sdk/engine-workflows";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { createDeferred } from "../../../../test/helpers/deferred";
import {
  authenticateDeleteAccountSession,
  BASE_ACCOUNT_DELETION_STATUS,
  BASE_DELETE_ACCOUNT_RESULT,
  createLiveKeystoreProxy,
  openAndSubmitAccountDeletion,
  renderDeleteAccountHarness,
  renderToggleableDeleteAccountRuntime,
  stubNativeManagementUrl,
} from "../../../../test/helpers/deleteAccountTestHarness";
import { createFakeIndexedDb } from "../../../../test/helpers/fakeIndexedDb";
import {
  cleanupIdentityManagerTestEnvironment,
  seedAuthenticatedIdentity,
} from "../../../../test/helpers/identityManagerTestRuntime";
import "../../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import type { OpenSubscriptionManagementFn } from "../../../host/AppHostConfig";
import { SignInDatabaseUnavailableError } from "../../../providers/crypto/CryptoSessionProvider";
import * as MiniAppBus from "../../shared/bus/bus";
import { getOrCreateDeleteAccountStore } from "./deleteAccountErrors";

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
  const { restore, view } = await renderDeleteAccountHarness({
    workflows: {
      getAccountDeletionStatus: async () => ({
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
      }),
    },
  });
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
    busSpy.mockRestore();
    restore();
  }
});

test("Delete Account gates native subscriptions behind acknowledgement and opens store management", async () => {
  let statusCalls = 0;
  const openedUrls: string[] = [];
  const openSubscriptionManagement: OpenSubscriptionManagementFn = async (
    url,
  ) => {
    openedUrls.push(url);
    return "native-closed";
  };

  const { restore, tearleads, view } = await renderDeleteAccountHarness({
    openSubscriptionManagement,
    workflows: {
      getAccountDeletionStatus: async () => {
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
      },
    },
  });
  const restoreManagementUrl = stubNativeManagementUrl(tearleads);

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
    restoreManagementUrl();
    restore();
  }
});

async function reachOutcomeUnknown(
  view: Awaited<ReturnType<typeof renderDeleteAccountHarness>>["view"],
) {
  await openAndSubmitAccountDeletion(view);
  await waitFor(() => {
    expect(view.getByText("Account deletion status unknown")).toBeTruthy();
  });
}

test("Outcome check handles AccountSuspendedError and SignInDatabaseUnavailableError without wiping", async () => {
  let checkCount = 0;
  const { identityState, restore, view } = await renderDeleteAccountHarness({
    workflows: {
      deleteAccount: async () => {
        throw new AccountDeletionRequestError("Dropped", null, null);
      },
      getAccountDeletionStatus: async () => BASE_ACCOUNT_DELETION_STATUS,
      loginViaEngine: async () => {
        checkCount += 1;
        if (checkCount === 1) {
          throw new SignInDatabaseUnavailableError("db unavailable");
        }
        throw Object.assign(new Error("Account suspended"), {
          name: "AccountSuspendedError",
        });
      },
    },
  });
  try {
    await reachOutcomeUnknown(view);

    fireEvent.click(view.getByRole("button", { name: "Check account status" }));
    await waitFor(() => {
      expect(view.getByText(/local database could not start/u)).toBeTruthy();
    });
    expect(identityState.identityDestroyed).toBe(false);

    fireEvent.click(view.getByRole("button", { name: "Check account status" }));
    await waitFor(() => {
      expect(
        view.getByText(/Your account was not deleted, but it is suspended/u),
      ).toBeTruthy();
    });
    expect(identityState.identityDestroyed).toBe(false);
  } finally {
    restore();
  }
});

test("Signed-out outcome check with TwoFactorLoginError shows scoped sign-in notice and clears on identity switch", async () => {
  const { restore, tearleads, view } = await renderDeleteAccountHarness({
    workflows: {
      deleteAccount: async (sdk) => {
        sdk.session.setContext({ authToken: null, isAuthenticated: false });
        throw new AccountDeletionRequestError("Dropped", null, null);
      },
      getAccountDeletionStatus: async () => BASE_ACCOUNT_DELETION_STATUS,
      loginViaEngine: async () => {
        throw new TwoFactorLoginError("two_factor_required");
      },
    },
  });
  try {
    await reachOutcomeUnknown(view);

    fireEvent.click(view.getByRole("button", { name: "Check account status" }));
    await waitFor(() => {
      expect(
        view.getByText("Your account was not deleted. Log in to try again."),
      ).toBeTruthy();
    });
    expect(view.queryByText(/Loading account deletion details/u)).toBeNull();

    // Switching to another signed-out identity must not leak the prior notice.
    await act(async () => {
      await tearleads.identity.setKeyPairs({
        encapsulationKeyPair: null,
        signingFingerprint: "d".repeat(64),
        signingKeyPair: generateSigningSeedAndKeyPair(),
      });
    });
    await waitFor(() => {
      expect(
        view.queryByText("Your account was not deleted. Log in to try again."),
      ).toBeNull();
    });
    expect(
      view.getByText(/Log in with your identity or recovery key/u),
    ).toBeTruthy();
  } finally {
    restore();
  }
});

test("Leaving Delete Account and returning refetches fresh preflight status", async () => {
  let statusCalls = 0;
  const { restore, view } = await renderDeleteAccountHarness({
    renderChrome: true,
    workflows: {
      getAccountDeletionStatus: async () => {
        statusCalls += 1;
        return statusCalls === 1
          ? { ...BASE_ACCOUNT_DELETION_STATUS, canDelete: false }
          : BASE_ACCOUNT_DELETION_STATUS;
      },
    },
  });
  try {
    await waitFor(() => {
      expect(statusCalls).toBe(1);
    });
    const nav = view.getByRole("navigation", { name: "Identity sections" });
    fireEvent.click(within(nav).getByRole("button", { name: "General" }));
    expect(view.getByRole("heading", { name: "Identity" })).toBeTruthy();

    fireEvent.click(
      within(nav).getByRole("button", { name: "Delete Account" }),
    );
    await waitFor(() => {
      expect(statusCalls).toBeGreaterThanOrEqual(2);
    });
  } finally {
    restore();
  }
});

test("Closing and reopening Identity Manager clears ready state, checkbox, and dialog while refetching status", async () => {
  let statusCalls = 0;
  const { restore, tearleads, view } =
    await renderToggleableDeleteAccountRuntime({
      workflows: {
        getAccountDeletionStatus: async () => {
          statusCalls += 1;
          return {
            ...BASE_ACCOUNT_DELETION_STATUS,
            personalBilling: {
              canCancelDirectly: false,
              currentPeriodEndsAt: "2027-02-01T00:00:00.000Z",
              hasActiveNativeSubscription: true,
              status: "active",
              subscriptionSource: "native",
            },
          };
        },
      },
    });
  const restoreManagementUrl = stubNativeManagementUrl(tearleads);

  try {
    await seedAuthenticatedIdentity(tearleads);
    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
    const checkbox = (await view.findByRole("checkbox", {
      name: /I understand I must cancel my App Store or Google Play subscription separately/u,
    })) as HTMLInputElement;
    fireEvent.click(checkbox);
    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
    expect(view.getByRole("dialog")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Toggle Manager" }));
    expect(view.queryByRole("dialog")).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Toggle Manager" }));
    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
    await waitFor(() => expect(statusCalls).toBeGreaterThanOrEqual(2));
    const reopenedCheckbox = (await view.findByRole("checkbox", {
      name: /I understand I must cancel my App Store or Google Play subscription separately/u,
    })) as HTMLInputElement;
    expect(reopenedCheckbox.checked).toBe(false);
    expect(view.queryByRole("dialog")).toBeNull();
  } finally {
    restoreManagementUrl();
    restore();
  }
});

test("Locking the keyring mid-delete while Identity Manager unmounts preserves other identities and skips clearNativeCache on retry", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const hadIndexedDB = "indexedDB" in globalThis;
  Reflect.set(globalThis, "indexedDB", createFakeIndexedDb());
  let clearNativeCacheCalls = 0;
  const deleteGate = createDeferred<typeof BASE_DELETE_ACCOUNT_RESULT>();
  const { identityRef, lockRef, restore, tearleads, view } =
    await renderToggleableDeleteAccountRuntime({
      browserManagedKeyring: true,
      clearNativeCache: async () => {
        clearNativeCacheCalls += 1;
      },
      localIdentityNamespace: "delete-account-mid-lock-test",
      workflows: {
        deleteAccount: async (sdk) => {
          const result = await deleteGate.promise;
          sdk.session.setContext({ authToken: null, isAuthenticated: false });
          return result;
        },
        getAccountDeletionStatus: async () => BASE_ACCOUNT_DELETION_STATUS,
      },
    });
  try {
    await act(async () => {
      expect(await identityRef.current?.generateKey()).toBe(true);
    });
    const fingerprintB = tearleads.identity.signingFingerprint;
    if (!fingerprintB) throw new Error("Expected fingerprintB.");
    await act(async () => {
      expect(await identityRef.current?.createIdentity()).toBe(true);
    });
    expect(tearleads.identity.signingFingerprint).not.toBe(fingerprintB);
    await waitFor(() =>
      expect(identityRef.current?.localIdentities).toHaveLength(2),
    );
    await act(async () => {
      expect(await lockRef.current?.setPinCode("824913")).toBe(true);
    });
    authenticateDeleteAccountSession(tearleads);
    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
    await openAndSubmitAccountDeletion(view);

    // Lock pane and unmount Identity Manager while DELETE /auth/account is in flight.
    act(() => {
      expect(lockRef.current?.lock()).toBe(true);
    });
    fireEvent.click(view.getByRole("button", { name: "Toggle Manager" }));
    await waitFor(() => expect(lockRef.current?.isLocked).toBe(true));

    deleteGate.resolve(BASE_DELETE_ACCOUNT_RESULT);
    await waitFor(() =>
      expect(getOrCreateDeleteAccountStore(tearleads).snapshot.status).toBe(
        "local-cleanup-failed",
      ),
    );
    expect(clearNativeCacheCalls).toBe(0);

    await act(async () => {
      expect(await lockRef.current?.unlock("824913")).toBe(true);
    });
    await waitFor(() => {
      expect(identityRef.current?.localIdentityRestoreSettled).toBe(true);
      expect(identityRef.current?.localIdentities).toHaveLength(2);
    });
    fireEvent.click(view.getByRole("button", { name: "Toggle Manager" }));
    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
    expect(
      await view.findByText("Account deleted — finish local cleanup"),
    ).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Retry local cleanup" }));
    await waitFor(() =>
      expect(view.getByText("Account permanently deleted")).toBeTruthy(),
    );
    expect(clearNativeCacheCalls).toBe(0);
    expect(view.queryByRole("button", { name: "Start fresh" })).toBeNull();
    expect(
      identityRef.current?.localIdentities.map((i) => i.signingFingerprint),
    ).toEqual([fingerprintB]);
  } finally {
    deleteGate.resolve(BASE_DELETE_ACCOUNT_RESULT);
    restore();
    if (hadIndexedDB) Reflect.set(globalThis, "indexedDB", originalIndexedDB);
    else Reflect.deleteProperty(globalThis, "indexedDB");
  }
});

test("Deleting last identity with native keystore wipe clears keyring manifests so a new identity can open SQLite", async () => {
  const manifestStore = createMemoryLocalKeyringManifestStore();
  let keystore = createMemoryWrappingKeyKeystore();
  const keystoreProxy = createLiveKeystoreProxy(() => keystore);
  let wipeCalls = 0;

  const { identityRef, lockRef, restore, tearleads, view } =
    await renderToggleableDeleteAccountRuntime({
      clearNativeCache: async () => {
        wipeCalls += 1;
        // Mirrors Electrobun wipeStorage(): wipes OS wrapping keys while
        // leaving WebView manifest storage untouched.
        keystore = createMemoryWrappingKeyKeystore();
      },
      hostOverrides: {
        createLocalKeyring: undefined,
        createLocalKeyringManifestStore: () => manifestStore,
        createWrappingKeyKeystore: () => keystoreProxy,
      },
      localIdentityNamespace: "delete-account-native-keystore-test",
      workflows: {
        deleteAccount: async (sdk) => {
          sdk.session.setContext({ authToken: null, isAuthenticated: false });
          return BASE_DELETE_ACCOUNT_RESULT;
        },
        getAccountDeletionStatus: async () => BASE_ACCOUNT_DELETION_STATUS,
      },
    });
  try {
    await act(async () => {
      expect(await identityRef.current?.generateKey()).toBe(true);
    });
    const sqliteScope = { namespace: "tearleads.sqlite" };
    const preSession = await lockRef.current
      ?.createLocalKeyring?.()
      .getOrCreateSession(sqliteScope);
    preSession?.dispose();
    expect(await manifestStore.loadManifest(sqliteScope)).not.toBeNull();
    authenticateDeleteAccountSession(tearleads);

    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
    await openAndSubmitAccountDeletion(view);
    await waitFor(() =>
      expect(view.getByText("Account permanently deleted")).toBeTruthy(),
    );
    expect(wipeCalls).toBe(1);
    expect(await manifestStore.loadManifest(sqliteScope)).toBeNull();

    const postSession = await lockRef.current
      ?.createLocalKeyring?.()
      .getOrCreateSession(sqliteScope);
    expect(postSession).toBeTruthy();
    postSession?.dispose();
    await act(async () => {
      expect(await identityRef.current?.generateKey()).toBe(true);
    });
    expect(tearleads.identity.signingFingerprint).toBeTruthy();
  } finally {
    restore();
  }
});
