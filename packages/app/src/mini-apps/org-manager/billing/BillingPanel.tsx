import type { OrganizationBillingView } from "@tearleads/client-sdk";
import type { NativeSubscriptionStore } from "@tearleads/validators/billing";
import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import { type FormEvent, useCallback, useId, useRef, useState } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalPanel,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
import { useOrganizationBilling } from "../../../providers/billing/BillingProvider";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useBillingActions } from "../hooks/useBillingActions";
import { usePurgedOrganizationRecovery } from "../hooks/usePurgedOrganizationRecovery";
import { ORG_MANAGER_LABELS } from "../labels";
import { BillingCancelSubscription } from "./BillingCancelSubscription";
import {
  BillingDirectCheckout,
  isCheckoutLoading,
  isCheckoutScreenOpen,
} from "./BillingDirectCheckout";
import { OptionalBillingHistory } from "./BillingHistory";
import { BillingStripePlanSwitcher } from "./BillingPlanSwitcher";
import { BillingRecoveryStatus, BillingView } from "./BillingView";
import { useBillingHistory } from "./useBillingHistory";
import {
  useBillingManagementUrl,
  useOpenSubscriptionManagement,
} from "./useBillingManagementUrl";
import { useCancelSubscription } from "./useCancelSubscription";
import { useDirectCheckoutFlow } from "./useDirectCheckout";

function allowsPurchaseForBillingStatus(
  status: OrganizationBillingView["status"],
): boolean {
  return status !== "deleting" && status !== "purged";
}

export function allowsNativePurchase(input: {
  readonly isActive: boolean;
  readonly isPersonalOrganization: boolean | null;
  readonly status: OrganizationBillingView["status"];
  readonly subscriptionSource: "native" | "stripe" | null;
}): boolean {
  return (
    input.isPersonalOrganization === true &&
    allowsPurchaseForBillingStatus(input.status) &&
    input.subscriptionSource !== "stripe" &&
    (!input.isActive || input.subscriptionSource === "native")
  );
}

function BillingSubscriptionMoveDialog({
  busy,
  onCancel,
  onConfirm,
}: {
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const titleId = useId();
  const messageId = useId();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  useModalEscapeAndFocusRestore(() => {
    if (!busy) onCancel();
  }, cancelRef);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!busy) onConfirm();
  };
  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        aria-describedby={messageId}
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        <MiniAppModalForm onSubmit={submit}>
          <h2 id={titleId}>
            {ORG_MANAGER_LABELS.billingSubscriptionMoveTitle}
          </h2>
          <p id={messageId}>
            {ORG_MANAGER_LABELS.billingSubscriptionMoveMessage}
          </p>
          <MiniAppActions>
            <MiniAppButton
              disabled={busy}
              onClick={onCancel}
              ref={cancelRef}
              type="button"
            >
              {ORG_MANAGER_LABELS.cancel}
            </MiniAppButton>
            <MiniAppButton disabled={busy} type="submit">
              {busy
                ? ORG_MANAGER_LABELS.billingRestoring
                : ORG_MANAGER_LABELS.billingSubscriptionMoveConfirm}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

/** Direct-checkout, cancel, and plan-change wiring for {@link BillingPanel}. */
function useDirectCheckoutWiring(input: {
  readonly isOrgAdmin: boolean;
  readonly organizationId: string;
  readonly userId: string | null;
  readonly view: OrganizationBillingView | null;
  readonly refresh: () => Promise<void>;
  readonly onPaid: () => void;
  readonly managementUrl: string | null;
  readonly recoveryActive: boolean;
}) {
  const { view } = input;
  const [planChanging, setPlanChanging] = useState(false);
  const cancel = useCancelSubscription({
    organizationId: input.organizationId,
    refresh: input.refresh,
    userId: input.userId,
  });
  // Ownership comes from persisted server billing, so a Stripe renewal that
  // arrives after the paid period ends never offers a competing checkout.
  const checkoutEnabled = Boolean(
    input.isOrgAdmin &&
      view !== null &&
      !view.isActive &&
      allowsPurchaseForBillingStatus(view.status) &&
      view.subscriptionSource !== "stripe",
  );
  const checkout = useDirectCheckoutFlow({
    canSubscribe: input.isOrgAdmin && input.userId !== null,
    enabled: checkoutEnabled,
    organizationId: input.organizationId,
    onPaid: input.onPaid,
  });
  const checkoutActive =
    checkout.phase.kind === "collecting" ||
    checkout.phase.kind === "confirming" ||
    checkout.phase.kind === "opening-stripe" ||
    checkout.phase.kind === "starting";
  const showInlineCancel =
    input.isOrgAdmin &&
    !input.recoveryActive &&
    (view?.canCancelDirectly ?? false);
  const checkoutScreenOpen = checkoutEnabled && isCheckoutScreenOpen(checkout);
  return {
    cancel,
    checkout,
    checkoutActive,
    checkoutEnabled,
    panelClassName:
      checkoutScreenOpen && isCheckoutLoading(checkout)
        ? "org-manager-billing--checkout-loading"
        : undefined,
    checkoutScreenOpen,
    managementUrl: input.managementUrl,
    planChanging,
    setPlanChanging,
    showInlineCancel,
  };
}

interface BillingPanelControlsInput {
  readonly actions: ReturnType<typeof useBillingActions>;
  readonly billing: ReturnType<typeof useOrganizationBilling>;
  readonly direct: ReturnType<typeof useDirectCheckoutWiring>;
  readonly isOrgAdmin: boolean;
  readonly isPersonalOrganization: boolean | null;
  readonly nativePurchaseAllowed: boolean;
  readonly onRetryBilling: () => void;
  readonly organizationId: string;
  readonly subscriptionManagement: ReturnType<
    typeof useOpenSubscriptionManagement
  >;
}

/** The billing summary and plan choices: the panel's default screen. */
function BillingPanelSummary(input: BillingPanelControlsInput) {
  const { actions, billing, direct } = input;
  const managementError = input.subscriptionManagement.error;
  const nativePurchaseAvailable =
    actions.purchaseAvailable &&
    input.nativePurchaseAllowed &&
    !direct.checkout.available;
  const purchaseSectionHidden =
    ((billing.view?.isActive ?? false) && !nativePurchaseAvailable) ||
    (billing.view !== null &&
      !allowsPurchaseForBillingStatus(billing.view.status));
  return (
    <BillingView
      actionError={managementError ?? actions.actionError}
      actionErrorIsOptionsError={
        managementError === null && actions.actionErrorIsOptionsError
      }
      activationPending={actions.activationPending}
      busy={direct.checkoutActive ? "checkout" : actions.busy}
      canSubscribe={actions.canSubscribe}
      directCheckoutAvailable={direct.checkout.available}
      error={billing.error}
      isOrgAdmin={input.isOrgAdmin}
      loading={billing.loading}
      managementUrl={direct.managementUrl}
      minimumSeatCount={
        billing.billing?.organizationId === input.organizationId
          ? billing.billing.activeMemberCount
          : null
      }
      nativePurchaseRestricted={
        actions.purchaseAvailable && input.isPersonalOrganization === false
      }
      onManageSubscription={input.subscriptionManagement.open}
      onRestore={actions.requestSubscriptionMove}
      onRetryBilling={input.onRetryBilling}
      onRetryOptions={actions.retryOptions}
      onStartTrial={actions.startTrial}
      onSubscribe={actions.subscribe}
      options={actions.options}
      optionsRetryAvailable={actions.optionsRetryAvailable}
      purchaseAvailable={nativePurchaseAvailable}
      purchaseSectionHidden={purchaseSectionHidden}
      restoreAvailable={
        input.isOrgAdmin &&
        actions.purchaseAvailable &&
        input.isPersonalOrganization === true &&
        input.nativePurchaseAllowed
      }
      view={billing.view}
    />
  );
}

function BillingPanelSubscriptionControls(input: BillingPanelControlsInput) {
  const { actions, direct } = input;
  // Siblings render `null` so `BillingDirectCheckout` keeps its host node.
  const screen = direct.checkoutScreenOpen;
  return (
    <>
      {screen ? null : <BillingPanelSummary {...input} />}
      {actions.subscriptionMoveOpen ? (
        <BillingSubscriptionMoveDialog
          busy={actions.busy === "restore"}
          onCancel={actions.dismissSubscriptionMove}
          onConfirm={actions.confirmSubscriptionMove}
        />
      ) : null}
      {direct.checkoutEnabled ? (
        <BillingDirectCheckout
          checkout={direct.checkout}
          disabled={actions.busy !== null || actions.activationPending}
        />
      ) : null}
      {direct.showInlineCancel && !screen ? (
        <BillingCancelSubscription
          cancel={direct.cancel}
          disabled={actions.busy !== null || direct.planChanging}
        />
      ) : null}
      {direct.showInlineCancel && direct.checkout.available && !screen ? (
        <BillingStripePlanSwitcher
          billing={input.billing}
          disabled={
            actions.busy !== null || direct.cancel.phase.kind === "cancelling"
          }
          onBusyChange={direct.setPlanChanging}
          organizationId={input.organizationId}
        />
      ) : null}
    </>
  );
}

function useRestoreOrganizationWiring(
  organizationId: string,
  recovery: ReturnType<typeof usePurgedOrganizationRecovery>,
) {
  const tearleads = useTearleads();
  const { persistSession } = useIdentity();
  const createRestoreOrganization = useCallback(() => {
    if (recovery.replacement) {
      return Promise.resolve(recovery.replacement);
    }
    return tearleads.session.prepareNativeSubscriptionRestoreOrganization({
      organizationProfileName:
        ORG_MANAGER_LABELS.restoredSubscriptionOrganizationName,
    });
  }, [recovery.replacement, tearleads]);
  const claimNativeSubscription = useCallback(
    async (organizationId: string, store: NativeSubscriptionStore) =>
      (
        await tearleads.organizations.claimNativeSubscription(
          organizationId,
          store,
        )
      )?.organizationId === organizationId,
    [tearleads],
  );
  const checkNativePurchaseEligibility = useCallback(
    (store: NativeSubscriptionStore) =>
      tearleads.organizations.checkNativePurchaseEligibility(
        organizationId,
        store,
      ),
    [organizationId, tearleads],
  );
  const completeRestoreOrganization = useCallback(
    (organizationId: string) =>
      recovery.replacement
        ? Promise.resolve(
            recovery.replacement.organizationId === organizationId,
          )
        : tearleads.session.completeNativeSubscriptionRestoreOrganization(
            organizationId,
          ),
    [recovery.replacement, tearleads],
  );
  const activateRestoredOrganization = useCallback(
    async (organization: { containerId: string; organizationId: string }) => {
      if (recovery.replacement) {
        if (
          recovery.replacement.organizationId !== organization.organizationId ||
          !(await recovery.finalize())
        ) {
          throw new Error("Purged organization recovery did not finish");
        }
        return;
      }
      tearleads.session.setContext(organization);
      if (!(await persistSession())) {
        throw new Error("Restored organization session was not persisted");
      }
    },
    [persistSession, recovery, tearleads],
  );
  return {
    activateRestoredOrganization,
    checkNativePurchaseEligibility,
    claimNativeSubscription,
    completeRestoreOrganization,
    createRestoreOrganization,
  };
}

interface BillingPanelProps {
  readonly isOrgAdmin: boolean;
  readonly isPersonalOrganization?: boolean | null;
  readonly organizationId: string;
  readonly userId: string | null;
}

function useBillingPanelContext(props: BillingPanelProps) {
  const sourceBilling = useOrganizationBilling();
  const recovery = usePurgedOrganizationRecovery({
    enabled: props.isOrgAdmin && props.isPersonalOrganization === true,
    organizationId: props.organizationId,
    sourceBilling,
    userId: props.userId,
  });
  const billing = recovery.billing;
  const billingOrganizationId =
    recovery.replacement?.organizationId ?? props.organizationId;
  const isPersonal = recovery.active
    ? true
    : (props.isPersonalOrganization ?? null);
  const refresh = recovery.active ? recovery.refresh : billing.refresh;
  const nativePurchaseAllowed =
    billing.view !== null &&
    allowsNativePurchase({
      isActive: billing.view.isActive,
      isPersonalOrganization: isPersonal,
      status: billing.view.status,
      subscriptionSource: billing.view.subscriptionSource,
    });
  return {
    billing,
    billingOrganizationId,
    isPersonal,
    nativePurchaseAllowed,
    recovery,
    refresh,
  };
}

// Billing owns the window's Refresh while visible, outranking the roster-wide
// refresh so the toolbar re-reads this organization's billing and history.
function useBillingWindowRefresh(
  input: Pick<BillingPanelControlsInput, "actions" | "direct"> & {
    readonly refresh: () => Promise<void>;
    readonly refreshing: boolean;
  },
) {
  const { actions, direct, refresh, refreshing } = input;
  const busy =
    actions.busy !== null ||
    direct.checkoutActive ||
    direct.cancel.phase.kind === "cancelling" ||
    direct.planChanging;
  const onRefresh = useCallback(() => void refresh(), [refresh]);
  useWindowRefreshMenuItem({
    disabled: busy || refreshing,
    onRefresh,
    priority: 100,
    refreshing,
  });
  return onRefresh;
}

export function BillingPanel(props: BillingPanelProps) {
  const { isOrgAdmin, userId } = props;
  const {
    billing,
    billingOrganizationId,
    isPersonal,
    nativePurchaseAllowed,
    recovery,
    refresh,
  } = useBillingPanelContext(props);
  const restoreOrganization = useRestoreOrganizationWiring(
    billingOrganizationId,
    recovery,
  );
  const management = useBillingManagementUrl(
    billingOrganizationId,
    isOrgAdmin &&
      !recovery.active &&
      billing.view?.subscriptionSource === "native",
    billing.billing,
  );
  const actions = useBillingActions({
    billingIsActive: billing.view?.isActive ?? false,
    billingPendingSeatCount: billing.view?.pendingSeatCount ?? null,
    billingSeatCount: billing.view?.seatCount ?? null,
    ...restoreOrganization,
    isOrgAdmin,
    nativePurchaseAllowed,
    organizationId: billingOrganizationId,
    refresh,
    startTrial: billing.startTrial,
    userId,
  });
  const history = useBillingHistory(
    billingOrganizationId,
    isOrgAdmin && !recovery.active,
    billing.billing,
  );
  const direct = useDirectCheckoutWiring({
    isOrgAdmin,
    organizationId: billingOrganizationId,
    userId,
    view: billing.view,
    refresh,
    onPaid: actions.markActivationPending,
    managementUrl: management.managementUrl,
    recoveryActive: recovery.active,
  });
  const handleRefresh = useBillingWindowRefresh({
    actions,
    direct,
    refresh,
    refreshing: billing.loading || recovery.recovering || history.loading,
  });
  const subscriptionManagement = useOpenSubscriptionManagement(
    handleRefresh,
    billingOrganizationId,
  );

  return (
    <div className={direct.panelClassName}>
      {direct.checkoutScreenOpen ? null : (
        <BillingRecoveryStatus {...recovery} onRetry={recovery.retry} />
      )}
      <BillingPanelSubscriptionControls
        actions={actions}
        billing={billing}
        direct={direct}
        isOrgAdmin={isOrgAdmin}
        isPersonalOrganization={isPersonal}
        nativePurchaseAllowed={nativePurchaseAllowed}
        onRetryBilling={handleRefresh}
        organizationId={billingOrganizationId}
        subscriptionManagement={subscriptionManagement}
      />
      <OptionalBillingHistory
        enabled={isOrgAdmin && !recovery.active && !direct.checkoutScreenOpen}
        history={history}
      />
    </div>
  );
}
