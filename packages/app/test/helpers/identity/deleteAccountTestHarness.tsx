import { expect, spyOn } from "bun:test";
import type {
  AccountDeletionStatus,
  DeleteAccountResult,
  PurchasesCapability,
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
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { useEffect, useState } from "react";
import type {
  AppHostConfig,
  BackgroundSyncController,
  OpenSubscriptionManagementFn,
} from "../../../src/host/AppHostConfig";
import { DELETE_ACCOUNT_CONFIRMATION_PHRASE } from "../../../src/mini-apps/identity-manager/delete-account/DeleteAccountConfirmationDialog";
import { IdentityManager } from "../../../src/mini-apps/identity-manager/IdentityManager";
import { useIdentity } from "../../../src/providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../../src/providers/local-keyring/LocalKeyringLockProvider";
import {
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  seedAuthenticatedIdentity,
  TestWebSocket,
} from "./identityManagerTestRuntime";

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
  readonly backgroundSyncController?: BackgroundSyncController;
  readonly clearNativeCache?: () => Promise<void>;
  readonly createPurchases?: () => PurchasesCapability;
  readonly localIdentityNamespace?: string;
  readonly openSubscriptionManagement?: OpenSubscriptionManagementFn;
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
  readonly restore: () => void;
  readonly tearleads: Tearleads;
  readonly view: RenderResult;
}

export function stubNativeManagementUrl(
  tearleads: Tearleads,
  managementUrl = "https://apps.apple.com/account/subscriptions",
): () => void {
  const spy = spyOn(
    engineWorkflows,
    "loadEngineBillingManagementUrl",
  ).mockResolvedValue({ managementUrl });
  const original = tearleads.organizations.loadBillingManagementUrl;
  tearleads.organizations.loadBillingManagementUrl = async () => ({
    managementUrl,
  });
  return () => {
    tearleads.organizations.loadBillingManagementUrl = original;
    spy.mockRestore();
  };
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

function installWorkflowSpies(
  workflows: DeleteAccountWorkflowMocks | undefined,
): Array<{ mockRestore(): void }> {
  const spies: Array<{ mockRestore(): void }> = [];
  if (workflows?.getAccountDeletionStatus) {
    spies.push(
      spyOn(engineWorkflows, "getAccountDeletionStatus").mockImplementation(
        workflows.getAccountDeletionStatus,
      ),
    );
  }
  if (workflows?.deleteAccount) {
    spies.push(
      spyOn(engineWorkflows, "deleteAccount").mockImplementation(
        workflows.deleteAccount,
      ),
    );
  }
  if (workflows?.loginViaEngine) {
    spies.push(
      spyOn(engineWorkflows, "loginViaEngine").mockImplementation(
        workflows.loginViaEngine,
      ),
    );
  }
  return spies;
}

export interface ToggleableDeleteAccountRuntimeResult {
  readonly identityRef: { current: ReturnType<typeof useIdentity> | null };
  readonly lockRef: { current: ReturnType<typeof useLocalKeyringLock> | null };
  readonly restore: () => void;
  readonly tearleads: Tearleads;
  readonly view: RenderResult;
}

export async function renderToggleableDeleteAccountRuntime(options: {
  readonly browserManagedKeyring?: boolean;
  readonly clearNativeCache?: () => Promise<void>;
  readonly extraWindow?: boolean;
  readonly hostOverrides?: Partial<AppHostConfig>;
  readonly localIdentityNamespace?: string;
  readonly waitOptions?: { readonly timeout?: number };
  readonly workflows?: DeleteAccountWorkflowMocks;
}): Promise<ToggleableDeleteAccountRuntimeResult> {
  const originalWebSocket = globalThis.WebSocket;
  Reflect.set(globalThis, "WebSocket", TestWebSocket);
  const hostConfig = createIdentityManagerHostConfig({
    ...(options.browserManagedKeyring ? { browserManagedKeyring: true } : {}),
  }).withOverrides({
    ...(options.clearNativeCache
      ? { clearNativeCache: options.clearNativeCache }
      : {}),
    ...(options.localIdentityNamespace
      ? { localIdentityNamespace: options.localIdentityNamespace }
      : {}),
    ...options.hostOverrides,
  });
  const tearleadsRef: { current: Tearleads | null } = { current: null };
  const identityRef: { current: ReturnType<typeof useIdentity> | null } = {
    current: null,
  };
  const lockRef: { current: ReturnType<typeof useLocalKeyringLock> | null } = {
    current: null,
  };
  const spies: Array<{ mockRestore(): void }> = [
    spyOn(engineWorkflows, "listEngineSessions").mockResolvedValue([]),
    ...installWorkflowSpies(options.workflows),
  ];

  const view = render(
    <IdentityManagerTestRuntime
      hostConfig={hostConfig}
      onTearleadsReady={(sdk) => {
        tearleadsRef.current = sdk;
      }}
    >
      <DeleteAccountRuntimeProbes
        onIdentity={(next) => {
          identityRef.current = next;
        }}
        onLock={(next) => {
          lockRef.current = next;
        }}
      />
      <ToggleableIdentityManager extraWindow={options.extraWindow ?? false} />
    </IdentityManagerTestRuntime>,
  );

  await waitFor(() => {
    expect(tearleadsRef.current).toBeTruthy();
    if (options.browserManagedKeyring) {
      expect(lockRef.current?.canManagePinCode).toBe(true);
    }
  }, options.waitOptions);
  const tearleads = tearleadsRef.current;
  if (!tearleads) throw new Error("Expected Tearleads SDK to be ready.");
  spies.push(
    spyOn(tearleads, "requestWebSocketTicket").mockResolvedValue(null),
  );
  return {
    identityRef,
    lockRef,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
      Reflect.set(globalThis, "WebSocket", originalWebSocket);
    },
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
  options: DeleteAccountHarnessOptions = {},
): Promise<DeleteAccountHarnessResult> {
  const originalWebSocket = globalThis.WebSocket;
  Reflect.set(globalThis, "WebSocket", TestWebSocket);

  const hostConfig: AppHostConfig =
    createIdentityManagerHostConfig().withOverrides({
      ...(options.backgroundSyncController
        ? { backgroundSyncController: options.backgroundSyncController }
        : {}),
      ...(options.clearNativeCache
        ? { clearNativeCache: options.clearNativeCache }
        : {}),
      ...(options.createPurchases
        ? { createPurchases: options.createPurchases }
        : {}),
      ...(options.localIdentityNamespace
        ? { localIdentityNamespace: options.localIdentityNamespace }
        : {}),
      ...(options.openSubscriptionManagement
        ? { openSubscriptionManagement: options.openSubscriptionManagement }
        : {}),
    });

  const tearleadsRef: { current: Tearleads | null } = { current: null };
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

  const view = render(
    <IdentityManagerTestRuntime
      hostConfig={hostConfig}
      onTearleadsReady={(sdk) => {
        tearleadsRef.current = sdk;
      }}
    >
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
    </IdentityManagerTestRuntime>,
  );

  await waitFor(() => {
    expect(tearleadsRef.current).toBeTruthy();
  });

  const tearleads = tearleadsRef.current;
  if (!tearleads) {
    throw new Error("Expected Tearleads SDK to be ready.");
  }

  const listSessionsSpy = spyOn(
    engineWorkflows,
    "listEngineSessions",
  ).mockResolvedValue([...(options.sessions ?? [])]);
  const wsTicketSpy = spyOn(
    tearleads,
    "requestWebSocketTicket",
  ).mockResolvedValue(null);
  const workflowSpies = installWorkflowSpies(options.workflows);

  if (options.authenticated !== false) {
    if (options.persistIdentity) {
      await act(async () => {
        const created = await generateKeyRef.current?.();
        expect(created).toBe(true);
        tearleads.session.setContext({
          authToken: "test-auth-token",
          containerId: "container-1",
          isAuthenticated: true,
          organizationId: "org-personal-1",
          userId: "user-1",
        });
      });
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
    restore: () => {
      for (const spy of workflowSpies) {
        spy.mockRestore();
      }
      listSessionsSpy.mockRestore();
      wsTicketSpy.mockRestore();
      Reflect.set(globalThis, "WebSocket", originalWebSocket);
    },
    tearleads,
    view,
  };
}
