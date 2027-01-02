import { expect, spyOn } from "bun:test";
import type {
  AccountDeletionStatus,
  DeleteAccountResult,
  Tearleads,
  UserSession,
  WrappingKeyKeystore,
} from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import {
  useWindowSidebar,
  useWindowTitleBarActions,
  WindowMenuProvider,
  WindowSidebarProvider,
} from "@tearleads/windowing";
import {
  act,
  fireEvent,
  type RenderResult,
  waitFor,
  within,
} from "@testing-library/react";
import { useEffect, useState } from "react";
import type { AppHostConfig } from "../../../src/host/AppHostConfig";
import { DELETE_ACCOUNT_CONFIRMATION_PHRASE } from "../../../src/mini-apps/identity-manager/delete-account/DeleteAccountConfirmationDialog";
import { IdentityManager } from "../../../src/mini-apps/identity-manager/IdentityManager";
import { useIdentity } from "../../../src/providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../../src/providers/local-keyring/LocalKeyringLockProvider";
import type { RestoreList } from "../undoAfterEach";
import {
  createIdentityManagerHostConfig,
  seedAuthenticatedIdentity,
} from "./identityManagerTestRuntime";
import { renderInIdentityRuntime } from "./renderInIdentityRuntime";

export const BASE_ACCOUNT_DELETION_STATUS: AccountDeletionStatus = {
  blockingSharedOrganizations: [],
  canDelete: true,
  defaultOrganizationId: "org-personal-1",
  isRootOperator: false,
  leavingSharedOrganizationIds: [],
  personalBilling: {
    canCancelDirectly: false,
    currentPeriodEndsAt: null,
    hasActiveNativeSubscription: false,
    status: "local",
    subscriptionSource: null,
  },
  requiresTwoFactor: false,
};

export const BASE_DELETE_ACCOUNT_RESULT: DeleteAccountResult = {
  deleted: true,
  deletedAt: "2026-12-27T05:00:00.000Z",
  disabledSharedOrganizationIds: [],
  personalOrganizationId: "org-personal-1",
  personalOrganizationPurged: true,
  stripeSubscriptionCancelled: false,
};

/** What a personal organization with a store subscription reports. */
export const NATIVE_SUBSCRIPTION_BILLING: AccountDeletionStatus["personalBilling"] =
  {
    canCancelDirectly: true,
    currentPeriodEndsAt: "2027-02-01T00:00:00.000Z",
    hasActiveNativeSubscription: true,
    status: "active",
    subscriptionSource: "native",
  };

/** The server deletes the account, which ends its session. */
export async function completeAccountDeletion(
  tearleads: Pick<Tearleads, "session">,
): Promise<DeleteAccountResult> {
  tearleads.session.setContext({ authToken: null, isAuthenticated: false });
  return BASE_DELETE_ACCOUNT_RESULT;
}

function IdentityStateProbe({
  onUpdate,
}: {
  readonly onUpdate: (snapshot: {
    readonly generateKey: () => Promise<boolean>;
    readonly identityDestroyed: boolean;
    readonly signingFingerprint: string | null;
  }) => void;
}) {
  const { generateKey, identityDestroyed, signingFingerprint } = useIdentity();
  onUpdate({ generateKey, identityDestroyed, signingFingerprint });
  return null;
}

function TestWindowChrome() {
  const { sidebar } = useWindowSidebar();
  const titleBarActions = useWindowTitleBarActions();
  return (
    <>
      <div aria-label="Window actions" role="toolbar">
        {titleBarActions.map((action) => (
          <button
            disabled={action.disabled}
            key={action.id}
            onClick={action.onClick}
            type="button"
          >
            {action.label}
          </button>
        ))}
      </div>
      <nav aria-label="Identity sections">{sidebar}</nav>
    </>
  );
}

export interface DeleteAccountWorkflowMocks {
  readonly deleteAccount?: typeof engineWorkflows.deleteAccount;
  readonly getAccountDeletionStatus?: typeof engineWorkflows.getAccountDeletionStatus;
  readonly loginViaEngine?: typeof engineWorkflows.loginViaEngine;
}

export interface DeleteAccountHarnessOptions {
  readonly authenticated?: boolean;
  readonly host?: Partial<AppHostConfig>;
  readonly persistIdentity?: boolean;
  readonly renderChrome?: boolean;
  readonly sessions?: readonly UserSession[];
  readonly workflows?: DeleteAccountWorkflowMocks;
}

export interface DeleteAccountHarnessResult {
  readonly identityState: {
    identityDestroyed: boolean;
    signingFingerprint: string | null;
  };
  readonly tearleads: Tearleads;
  readonly view: RenderResult;
}

export function stubNativeManagementUrl(
  restores: RestoreList,
  tearleads: Tearleads,
): void {
  const managementUrl = "https://apps.apple.com/account/subscriptions";
  restores.push(
    spyOn(engineWorkflows, "loadEngineBillingManagementUrl").mockResolvedValue({
      managementUrl,
    }),
    spyOn(
      tearleads.organizations,
      "loadBillingManagementUrl",
    ).mockResolvedValue({ managementUrl }),
  );
}

function DeleteAccountRuntimeProbes({
  onIdentity,
  onLock,
}: {
  readonly onIdentity: (identity: ReturnType<typeof useIdentity>) => void;
  readonly onLock: (lock: ReturnType<typeof useLocalKeyringLock>) => void;
}) {
  const identity = useIdentity();
  const lock = useLocalKeyringLock();
  useEffect(() => {
    onIdentity(identity);
    onLock(lock);
  }, [identity, lock, onIdentity, onLock]);
  return null;
}

function ToggleableIdentityManager({
  extraWindow = false,
}: {
  readonly extraWindow?: boolean;
}) {
  const [mounted, setMounted] = useState(true);
  const [secondMounted, setSecondMounted] = useState(extraWindow);
  return (
    <>
      <button onClick={() => setMounted((open) => !open)} type="button">
        Toggle Manager
      </button>
      {extraWindow && (
        <button onClick={() => setSecondMounted((open) => !open)} type="button">
          Toggle Second Manager
        </button>
      )}
      {mounted && (
        <div data-testid="window-a">
          <WindowMenuProvider>
            <IdentityManager />
          </WindowMenuProvider>
        </div>
      )}
      {secondMounted && (
        <div data-testid="window-b">
          <WindowMenuProvider>
            <IdentityManager />
          </WindowMenuProvider>
        </div>
      )}
    </>
  );
}

/** Answers the requests of these tests in place of the server. */
function stubWorkflows(
  restores: RestoreList,
  {
    deleteAccount,
    getAccountDeletionStatus,
    loginViaEngine,
  }: DeleteAccountWorkflowMocks = {},
  sessions: readonly UserSession[] = [],
): void {
  restores.push(
    spyOn(engineWorkflows, "listEngineSessions").mockResolvedValue([
      ...sessions,
    ]),
  );
  if (getAccountDeletionStatus) {
    restores.push(
      spyOn(engineWorkflows, "getAccountDeletionStatus").mockImplementation(
        getAccountDeletionStatus,
      ),
    );
  }
  if (deleteAccount) {
    restores.push(
      spyOn(engineWorkflows, "deleteAccount").mockImplementation(deleteAccount),
    );
  }
  if (loginViaEngine) {
    restores.push(
      spyOn(engineWorkflows, "loginViaEngine").mockImplementation(
        loginViaEngine,
      ),
    );
  }
}

export interface ToggleableDeleteAccountRuntimeResult {
  readonly identityRef: { current: ReturnType<typeof useIdentity> | null };
  readonly lockRef: { current: ReturnType<typeof useLocalKeyringLock> | null };
  readonly tearleads: Tearleads;
  readonly view: RenderResult;
}

export async function renderToggleableDeleteAccountRuntime(
  restores: RestoreList,
  options: {
    readonly browserManagedKeyring?: boolean;
    readonly extraWindow?: boolean;
    readonly host?: Partial<AppHostConfig>;
    readonly waitOptions?: { readonly timeout?: number };
    readonly workflows?: DeleteAccountWorkflowMocks;
  },
): Promise<ToggleableDeleteAccountRuntimeResult> {
  const hostConfig = createIdentityManagerHostConfig({
    browserManagedKeyring: options.browserManagedKeyring ?? false,
  }).withOverrides(options.host ?? {});
  const identityRef: { current: ReturnType<typeof useIdentity> | null } = {
    current: null,
  };
  const lockRef: { current: ReturnType<typeof useLocalKeyringLock> | null } = {
    current: null,
  };
  stubWorkflows(restores, options.workflows);

  const { tearleads, view } = await renderInIdentityRuntime(
    <>
      <DeleteAccountRuntimeProbes
        onIdentity={(next) => {
          identityRef.current = next;
        }}
        onLock={(next) => {
          lockRef.current = next;
        }}
      />
      <ToggleableIdentityManager extraWindow={options.extraWindow ?? false} />
    </>,
    { hostConfig },
  );
  if (options.browserManagedKeyring) {
    await waitFor(() => {
      expect(lockRef.current?.canManagePinCode).toBe(true);
    }, options.waitOptions);
  }
  restores.push(
    spyOn(tearleads, "requestWebSocketTicket").mockResolvedValue(null),
  );
  return {
    identityRef,
    lockRef,
    tearleads,
    view,
  };
}

export function authenticateDeleteAccountSession(tearleads: Tearleads): void {
  act(() => {
    tearleads.session.setContext({
      authToken: "test-auth-token",
      containerId: "container-1",
      isAuthenticated: true,
      organizationId: "org-personal-1",
      userId: "user-1",
    });
  });
}

export function createLiveKeystoreProxy(
  getTarget: () => WrappingKeyKeystore,
): WrappingKeyKeystore {
  return {
    deleteWrappingKey: (scope) => getTarget().deleteWrappingKey(scope),
    getOrCreateWrappingKey: (scope) =>
      getTarget().getOrCreateWrappingKey(scope),
    get provider() {
      return getTarget().provider;
    },
    unwrapSecret: (input) => getTarget().unwrapSecret(input),
    wrapSecret: (input) => getTarget().wrapSecret(input),
  };
}

export function confirmDeleteAccountDialog(
  view: Pick<RenderResult, "getByRole">,
): HTMLElement {
  const dialog = view.getByRole("dialog");
  fireEvent.change(
    within(dialog).getByLabelText(
      new RegExp(`Type ${DELETE_ACCOUNT_CONFIRMATION_PHRASE} to continue`, "u"),
    ),
    { target: { value: DELETE_ACCOUNT_CONFIRMATION_PHRASE } },
  );
  return dialog;
}

export async function openAndSubmitAccountDeletion(
  view: Pick<RenderResult, "getByRole">,
  waitOptions?: { readonly timeout?: number },
): Promise<void> {
  let deleteButton: HTMLElement | null = null;
  await waitFor(() => {
    const section = view
      .getByRole("heading", { name: "Delete Account" })
      .closest("section");
    expect(section).toBeTruthy();
    if (!section) return;
    deleteButton = within(section).getByRole("button", {
      name: "Delete Account",
    });
    expect(deleteButton).toBeTruthy();
  }, waitOptions);
  if (!deleteButton) {
    throw new Error("Expected Delete Account action button.");
  }
  fireEvent.click(deleteButton);
  const dialog = confirmDeleteAccountDialog(view);
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Delete Account Permanently" }),
  );
}

export async function renderDeleteAccountHarness(
  restores: RestoreList,
  options: DeleteAccountHarnessOptions = {},
): Promise<DeleteAccountHarnessResult> {
  const hostConfig = createIdentityManagerHostConfig().withOverrides(
    options.host ?? {},
  );

  const generateKeyRef: { current: (() => Promise<boolean>) | null } = {
    current: null,
  };
  const identityState = {
    identityDestroyed: false,
    signingFingerprint: null as string | null,
  };

  const inner = (
    <WindowMenuProvider>
      {options.renderChrome && <TestWindowChrome />}
      <IdentityManager />
    </WindowMenuProvider>
  );

  const { tearleads, view } = await renderInIdentityRuntime(
    <>
      <IdentityStateProbe
        onUpdate={(next) => {
          generateKeyRef.current = next.generateKey;
          identityState.identityDestroyed = next.identityDestroyed;
          identityState.signingFingerprint = next.signingFingerprint;
        }}
      />
      {options.renderChrome ? (
        <WindowSidebarProvider>{inner}</WindowSidebarProvider>
      ) : (
        inner
      )}
    </>,
    { hostConfig },
  );

  restores.push(
    spyOn(tearleads, "requestWebSocketTicket").mockResolvedValue(null),
  );
  stubWorkflows(restores, options.workflows, options.sessions);

  if (options.authenticated !== false) {
    if (options.persistIdentity) {
      await act(async () => {
        expect(await generateKeyRef.current?.()).toBe(true);
      });
      authenticateDeleteAccountSession(tearleads);
    } else {
      await seedAuthenticatedIdentity(tearleads);
    }
  }

  const deleteNavButton = options.renderChrome
    ? within(
        view.getByRole("navigation", { name: "Identity sections" }),
      ).getByRole("button", { name: "Delete Account" })
    : view.getByRole("button", { name: "Delete Account" });
  fireEvent.click(deleteNavButton);

  return {
    identityState,
    tearleads,
    view,
  };
}
