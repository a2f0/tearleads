import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import {
  type AccountDeletionStatus,
  loadEngineBillingManagementUrl,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  MiniAppButton,
  MiniAppCheckbox,
  MiniAppNoticeBanner,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import { capacitorNativePlatform } from "../../../host/isCapacitor";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useLog } from "../../../providers/logging/LogProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { isSafeHttpsUrl } from "../../../utils/safeHttpsUrl";
import { useOptionalMiniAppBusActions } from "../../shared/bus/bus";
import { compactIdentifier } from "../sessions/IdentityManagerSessionDisplay";
import { canProceedWithAccountDeletion } from "./deleteAccountMachine";

const APPLE_SUBSCRIPTION_MANAGEMENT_URL =
  "https://apps.apple.com/account/subscriptions";
const GOOGLE_PLAY_SUBSCRIPTION_MANAGEMENT_URL =
  "https://play.google.com/store/account/subscriptions";

function resolveNativeSubscriptionManagementFallbackUrl(): string | null {
  const platform = capacitorNativePlatform();
  if (platform === "ios") return APPLE_SUBSCRIPTION_MANAGEMENT_URL;
  if (platform === "android") return GOOGLE_PLAY_SUBSCRIPTION_MANAGEMENT_URL;
  return null;
}

async function loadNativeManagementUrl(input: {
  readonly defaultOrganizationId: string;
  readonly engineClient: EngineClient | null;
  readonly tearleads: Pick<Tearleads, "organizations">;
}): Promise<string | null> {
  try {
    const result = input.engineClient
      ? await loadEngineBillingManagementUrl(
          input.engineClient,
          input.defaultOrganizationId,
        )
      : await input.tearleads.organizations.loadBillingManagementUrl(
          input.defaultOrganizationId,
        );
    const url = result?.managementUrl ?? null;
    if (url && isSafeHttpsUrl(url)) return url;
  } catch {
    // Fall back to the platform store subscription management URL when available.
  }
  return resolveNativeSubscriptionManagementFallbackUrl();
}

function useNativeSubscriptionManagement(input: {
  readonly deletionStatus: AccountDeletionStatus;
  readonly onNativeClosed: () => void;
}) {
  const { deletionStatus, onNativeClosed } = input;
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const hostConfig = useOptionalAppHostConfig();
  const { logError } = useLog();
  const mountedRef = useRef(true);
  const [managementUrl, setManagementUrl] = useState<string | null>(null);
  const [managementError, setManagementError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!deletionStatus.personalBilling.hasActiveNativeSubscription) {
      setManagementUrl(null);
      setManagementError(null);
      return;
    }
    let cancelled = false;
    setManagementUrl(resolveNativeSubscriptionManagementFallbackUrl());
    void loadNativeManagementUrl({
      defaultOrganizationId: deletionStatus.defaultOrganizationId,
      engineClient,
      tearleads,
    }).then((resolved) => {
      if (!cancelled) setManagementUrl(resolved);
    });
    return () => {
      cancelled = true;
    };
  }, [deletionStatus, engineClient, tearleads]);

  const openManageSubscription = useCallback(() => {
    if (!managementUrl || !isSafeHttpsUrl(managementUrl)) return;
    setManagementError(null);
    if (!hostConfig?.openSubscriptionManagement) {
      window.open(managementUrl, "_blank", "noopener,noreferrer");
      return;
    }
    void hostConfig.openSubscriptionManagement(managementUrl).then(
      (outcome) => {
        if (outcome === "native-closed" && mountedRef.current) {
          onNativeClosed();
        }
      },
      (error: unknown) => {
        logError("Failed to open subscription management", error);
        if (mountedRef.current) {
          setManagementError(
            "Could not open subscription management. Open your store subscription settings directly.",
          );
        }
      },
    );
  }, [hostConfig, logError, managementUrl, onNativeClosed]);

  return { managementError, managementUrl, openManageSubscription };
}

function formatBillingEndDate(iso: string | null): string | null {
  if (!iso) {
    return null;
  }
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function formatMemberCount(count: number): string {
  return `${count} active ${count === 1 ? "member" : "members"}`;
}

function BlockingOrganizationsNotice({
  deletionStatus,
  onOpenOrgManager,
}: {
  readonly deletionStatus: AccountDeletionStatus;
  readonly onOpenOrgManager: (() => void) | null;
}) {
  if (
    !deletionStatus.isRootOperator &&
    deletionStatus.blockingSharedOrganizations.length === 0
  ) {
    return null;
  }

  return (
    <div className="delete-account-blockers" role="alert">
      {deletionStatus.isRootOperator && (
        <MiniAppNoticeBanner
          description="Platform operators cannot self-delete while assigned to the operator administration group. Revoke operator administration first."
          title="Operator account cannot self-delete"
          tone="error"
        />
      )}
      {deletionStatus.blockingSharedOrganizations.length > 0 && (
        <>
          <MiniAppNoticeBanner
            actions={
              onOpenOrgManager ? (
                <MiniAppButton onClick={onOpenOrgManager} type="button">
                  Open Org Manager
                </MiniAppButton>
              ) : undefined
            }
            description="Before deleting your account, transfer administration or remove other active members from the organizations below."
            title="Action required before deleting"
            tone="error"
          />
          <ul className="delete-account-list">
            {deletionStatus.blockingSharedOrganizations.map((org) => {
              const isPersonal =
                org.organizationId === deletionStatus.defaultOrganizationId;
              return (
                <li key={org.organizationId}>
                  <strong>
                    {isPersonal
                      ? "Personal organization"
                      : "Shared organization"}
                  </strong>{" "}
                  ({compactIdentifier(org.organizationId)}) —{" "}
                  {formatMemberCount(org.memberCount)}
                  {org.hasActiveBilling ? ", active billing" : ""}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

function BillingNotices({
  acknowledgedNativeSubscription,
  deletionStatus,
  onRefresh,
  onToggleNativeAcknowledgement,
}: {
  readonly acknowledgedNativeSubscription: boolean;
  readonly deletionStatus: AccountDeletionStatus;
  readonly onRefresh: () => void;
  readonly onToggleNativeAcknowledgement: (acknowledged: boolean) => void;
}) {
  const checkboxId = useId();
  const { managementError, managementUrl, openManageSubscription } =
    useNativeSubscriptionManagement({
      deletionStatus,
      onNativeClosed: onRefresh,
    });
  const { personalBilling } = deletionStatus;
  const periodEnd = formatBillingEndDate(personalBilling.currentPeriodEndsAt);

  if (
    !personalBilling.canCancelDirectly &&
    !personalBilling.hasActiveNativeSubscription
  ) {
    return null;
  }

  return (
    <div className="delete-account-billing-notice">
      {personalBilling.canCancelDirectly && (
        <MiniAppNoticeBanner
          description={
            periodEnd
              ? `Your active subscription will be automatically cancelled at the end of the current billing period (${periodEnd}) before deletion completes.`
              : "Your active subscription will be automatically cancelled at the end of the current billing period before deletion completes."
          }
          title="Subscription will be cancelled"
          tone="info"
        />
      )}
      {personalBilling.hasActiveNativeSubscription && (
        <>
          <MiniAppNoticeBanner
            actions={
              managementUrl ? (
                <MiniAppButton onClick={openManageSubscription} type="button">
                  Manage subscription
                </MiniAppButton>
              ) : undefined
            }
            description="App Store and Google Play subscriptions are billed by Apple or Google. Deleting your Tearleads account does not cancel store billing — cancel your subscription in your store settings to stop renewals."
            title="Active App Store or Google Play subscription"
            tone="warning"
          />
          {managementError && (
            <MiniAppStatus role="alert" tone="error">
              {managementError}
            </MiniAppStatus>
          )}
          <label className="delete-account-checkbox-label" htmlFor={checkboxId}>
            <MiniAppCheckbox
              checked={acknowledgedNativeSubscription}
              id={checkboxId}
              onChange={(event) =>
                onToggleNativeAcknowledgement(event.currentTarget.checked)
              }
            />
            <span>
              I understand I must cancel my App Store or Google Play
              subscription separately to stop renewals.
            </span>
          </label>
        </>
      )}
    </div>
  );
}

export function DeleteAccountReadyView({
  acknowledgedNativeSubscription,
  actionError,
  deletionStatus,
  onOpenConfirmation,
  onRefresh,
  onToggleNativeAcknowledgement,
}: {
  readonly acknowledgedNativeSubscription: boolean;
  readonly actionError: string | null;
  readonly deletionStatus: AccountDeletionStatus;
  readonly onOpenConfirmation: () => void;
  readonly onRefresh: () => void;
  readonly onToggleNativeAcknowledgement: (acknowledged: boolean) => void;
}) {
  const busActions = useOptionalMiniAppBusActions();
  const canProceed = canProceedWithAccountDeletion(
    deletionStatus,
    acknowledgedNativeSubscription,
  );
  const leavingCount = deletionStatus.leavingSharedOrganizationIds.length;

  return (
    <div className="delete-account-section">
      <BlockingOrganizationsNotice
        deletionStatus={deletionStatus}
        onOpenOrgManager={
          busActions
            ? () => busActions.openMiniApp({ appId: "org-manager" })
            : null
        }
      />

      {leavingCount > 0 && (
        <MiniAppNoticeBanner
          description={
            leavingCount === 1
              ? "Deleting your account will automatically remove you from 1 shared organization. If you are its only remaining member with no active billing, that organization will be purged."
              : `Deleting your account will automatically remove you from ${leavingCount} shared organizations. Any unbilled shared organization where you are the only remaining member will be purged.`
          }
          title="Shared organizations you will leave"
          tone="info"
        />
      )}

      <BillingNotices
        acknowledgedNativeSubscription={acknowledgedNativeSubscription}
        deletionStatus={deletionStatus}
        onRefresh={onRefresh}
        onToggleNativeAcknowledgement={onToggleNativeAcknowledgement}
      />

      <div className="delete-account-group">
        <h3>What will be permanently deleted</h3>
        <ul className="delete-account-list">
          <li>
            Your personal organization’s synced folders, documents, and
            encrypted files.
          </li>
          <li>
            Your active sessions, two-factor authentication settings, recovery
            codes, and encrypted device key envelopes.
          </li>
          <li>
            This identity’s local keys, database, and stored files on this
            device.
          </li>
        </ul>
      </div>

      <div className="delete-account-group">
        <h3>What is retained and why</h3>
        <ul className="delete-account-list">
          <li>
            A deleted-account tombstone and public signing key fingerprints
            remain so shared organizations can verify historical signatures and
            your fingerprint cannot be reused.
          </li>
          <li>
            A deletion audit record and any billing or financial records
            required by law remain.
          </li>
          <li>
            Purged encrypted files are removed from storage after the normal
            cleanup grace period.
          </li>
        </ul>
      </div>

      {actionError && (
        <MiniAppStatus role="alert" tone="error">
          {actionError}
        </MiniAppStatus>
      )}

      <div className="identity-manager-danger-zone">
        <div className="identity-manager-danger-zone-copy">
          <strong>Permanently delete this account</strong>
          <MiniAppStatus as="span">
            {deletionStatus.requiresTwoFactor
              ? "Requires typing a confirmation phrase and verifying your two-factor code."
              : "Requires typing a confirmation phrase. This cannot be undone."}
          </MiniAppStatus>
        </div>
        <MiniAppToolbar wrap>
          <MiniAppButton onClick={onRefresh} type="button">
            Refresh status
          </MiniAppButton>
          <MiniAppButton
            disabled={!canProceed}
            onClick={onOpenConfirmation}
            type="button"
            variant="danger"
          >
            Delete Account
          </MiniAppButton>
        </MiniAppToolbar>
      </div>
    </div>
  );
}
