import { afterEach, expect, spyOn, test } from "bun:test";
import { TwoFactorLoginError } from "@tearleads/client-sdk";
import { AccountDeletionRequestError } from "@tearleads/client-sdk/engine-workflows";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import {
  BASE_ACCOUNT_DELETION_STATUS,
  openAndSubmitAccountDeletion,
  renderDeleteAccountHarness,
  renderToggleableDeleteAccountRuntime,
  stubNativeManagementUrl,
} from "../../../../test/helpers/identity/deleteAccountTestHarness";
import {
  cleanupIdentityManagerTestEnvironment,
  seedAuthenticatedIdentity,
} from "../../../../test/helpers/identity/identityManagerTestRuntime";
import "../../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import type { OpenSubscriptionManagementFn } from "../../../host/AppHostConfig";
import { SignInDatabaseUnavailableError } from "../../../providers/crypto/CryptoSessionProvider";
import * as MiniAppBus from "../../shared/bus/bus";
import {
  classifyAccountDeletionError,
  describeAccountDeletionLoadError,
} from "./deleteAccountErrors";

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

test("transport, truncated 2xx, and uncoded 4xx AccountDeletionRequestErrors map safely without leaking raw transport text", () => {
  const transportError = new AccountDeletionRequestError(
    "DELETE /auth/account: Failed to fetch",
    null,
    null,
  );
  expect(describeAccountDeletionLoadError(transportError)).not.toContain(
    "DELETE /auth/account",
  );
  expect(classifyAccountDeletionError(transportError).kind).toBe(
    "outcome-unknown",
  );
  const truncated200 = new AccountDeletionRequestError(
    "DELETE /auth/account: 200 Unexpected end of JSON input",
    null,
    200,
  );
  expect(classifyAccountDeletionError(truncated200).kind).toBe(
    "outcome-unknown",
  );
  const rateLimited = new AccountDeletionRequestError(
    "DELETE /auth/account: 429 Too Many Requests",
    null,
    429,
  );
  expect(describeAccountDeletionLoadError(rateLimited)).toContain("Too many");
  expect(classifyAccountDeletionError(rateLimited)).toMatchObject({
    kind: "refused",
    message: "Too many requests. Wait a moment and try again.",
  });
  const uncoded400 = new AccountDeletionRequestError(
    "DELETE /auth/account: 400 Bad Request",
    null,
    400,
  );
  expect(classifyAccountDeletionError(uncoded400).message).not.toContain(
    "DELETE /auth/account",
  );
});

test("Two Identity Manager windows on one runtime fetch deletion status once and closing the non-delete window keeps the confirmation dialog open", async () => {
  let statusCalls = 0;
  const { restore, tearleads, view } =
    await renderToggleableDeleteAccountRuntime({
      extraWindow: true,
      workflows: {
        getAccountDeletionStatus: async () => {
          statusCalls += 1;
          return BASE_ACCOUNT_DELETION_STATUS;
        },
      },
    });
  try {
    await seedAuthenticatedIdentity(tearleads);
    const winA = view.getByTestId("window-a");
    const winB = view.getByTestId("window-b");
    fireEvent.click(within(winB).getByRole("button", { name: "General" }));
    fireEvent.click(
      within(winA).getByRole("button", { name: "Delete Account" }),
    );
    await waitFor(() =>
      expect(
        within(winA).getByText("Permanently delete this account"),
      ).toBeTruthy(),
    );
    // Let effects settle — window B must not trigger a refetch loop.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(statusCalls).toBe(1);

    fireEvent.click(
      within(winA).getByRole("button", { name: "Delete Account" }),
    );
    expect(view.getByRole("dialog")).toBeTruthy();

    fireEvent.click(
      view.getByRole("button", { name: "Toggle Second Manager" }),
    );
    expect(view.getByRole("dialog")).toBeTruthy();
    expect(statusCalls).toBe(1);
  } finally {
    restore();
  }
});
