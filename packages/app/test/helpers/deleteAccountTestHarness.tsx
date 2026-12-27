import { expect, spyOn } from "bun:test";
import type {
  AccountDeletionStatus,
  DeleteAccountResult,
  PurchasesCapability,
  Tearleads,
} from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { WindowMenuProvider } from "@tearleads/windowing";
import {
  fireEvent,
  type RenderResult,
  render,
  waitFor,
} from "@testing-library/react";
import type {
  AppHostConfig,
  BackgroundSyncController,
  OpenSubscriptionManagementFn,
} from "../../src/host/AppHostConfig";
import { IdentityManager } from "../../src/mini-apps/identity-manager/IdentityManager";
import { useIdentity } from "../../src/providers/identity/IdentityProvider";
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
    readonly identityDestroyed: boolean;
    readonly signingFingerprint: string | null;
  }) => void;
}) {
  const { identityDestroyed, signingFingerprint } = useIdentity();
  onUpdate({ identityDestroyed, signingFingerprint });
  return null;
}

export interface DeleteAccountHarnessOptions {
  readonly authenticated?: boolean;
  readonly backgroundSyncController?: BackgroundSyncController;
  readonly clearNativeCache?: () => Promise<void>;
  readonly createPurchases?: () => PurchasesCapability;
  readonly localIdentityNamespace?: string;
  readonly openSubscriptionManagement?: OpenSubscriptionManagementFn;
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
  const identityState = {
    identityDestroyed: false,
    signingFingerprint: null as string | null,
  };

  const view = render(
    <IdentityManagerTestRuntime
      hostConfig={hostConfig}
      onTearleadsReady={(sdk) => {
        tearleadsRef.current = sdk;
      }}
    >
      <IdentityStateProbe
        onUpdate={(next) => {
          identityState.identityDestroyed = next.identityDestroyed;
          identityState.signingFingerprint = next.signingFingerprint;
        }}
      />
      <WindowMenuProvider>
        <IdentityManager />
      </WindowMenuProvider>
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
  ).mockResolvedValue([]);
  const wsTicketSpy = spyOn(
    tearleads,
    "requestWebSocketTicket",
  ).mockResolvedValue(null);

  if (options.authenticated !== false) {
    await seedAuthenticatedIdentity(tearleads);
  }

  fireEvent.click(view.getByRole("button", { name: "Delete Account" }));

  return {
    identityState,
    restore: () => {
      listSessionsSpy.mockRestore();
      wsTicketSpy.mockRestore();
      Reflect.set(globalThis, "WebSocket", originalWebSocket);
    },
    tearleads,
    view,
  };
}
