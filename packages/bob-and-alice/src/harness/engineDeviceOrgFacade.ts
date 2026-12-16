import type {
  OrganizationMemberships,
  Organizations,
} from "@tearleads/client-sdk";
import {
  cancelEngineStripeSubscription,
  changeEngineStripePlan,
  checkEngineNativePurchaseEligibility,
  claimEngineNativeSubscription,
  createEngineOrgManagerActions,
  createEngineStripeCheckout,
  createEngineStripeCheckoutSession,
  ensureAuthenticatedEngineSyncSession,
  flushEnginePersonalOrgRotation,
  listEngineLocalOrganizations,
  listEngineOrgSyncPauses,
  listEnginePendingBlobDeletions,
  listEngineUserOrganizations,
  loadEngineBilling,
  loadEngineBillingHistory,
  loadEngineBillingManagementUrl,
  loadEngineStripeCheckoutOptions,
  refreshEngineUserOrganizations,
  setEngineOrganizationLeaveRequested,
  setEngineOrgSyncPause,
  startEngineTrial,
  subscribeEngineOrgSyncPauses,
  subscribeEngineUserOrganizations,
} from "@tearleads/client-sdk/engine-workflows";
import { waitForEngineIdle } from "./engineDeviceSyncControl";
import type { EngineAuthFacadeDeps } from "./engineDeviceTypes";

function createEngineMembershipsFacade(
  deps: EngineAuthFacadeDeps,
): OrganizationMemberships {
  const { engine, origin, shell } = deps;
  const sessionCtx = { apiBaseUrl: origin, tearleads: shell };
  return {
    appliedRevision() {
      return undefined;
    },
    async loadPausedOrganizationIds() {
      return listEngineOrgSyncPauses(engine);
    },
    async refresh() {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      const list = await refreshEngineUserOrganizations(engine, sessionCtx);
      const resolved =
        list ?? (await listEngineUserOrganizations(engine, sessionCtx));
      if (resolved && shell.network.online && shell.session.syncEnabled) {
        const sharedOrgIds = resolved
          .filter(
            (membership) =>
              !membership.isPersonalOrganizationOwner && !membership.syncPaused,
          )
          .map((membership) => membership.organizationId);
        if (sharedOrgIds.length > 0) {
          void (async () => {
            await waitForEngineIdle(engine, 10_000).catch(() => undefined);
            for (const organizationId of sharedOrgIds) {
              await flushEnginePersonalOrgRotation(engine, shell, {
                apiBaseUrl: origin,
                includeAllMembers: true,
                organizationId,
              }).catch(() => undefined);
            }
          })();
        }
      }
      return resolved;
    },
    async setLeaveRequested(organizationId, leaveRequested) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return setEngineOrganizationLeaveRequested(
        engine,
        shell,
        organizationId,
        leaveRequested,
        origin,
      );
    },
    async setSyncPaused(organizationId, syncPaused) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return setEngineOrgSyncPause(
        engine,
        organizationId,
        syncPaused,
        sessionCtx,
      );
    },
    subscribeToMemberships(listener) {
      return subscribeEngineUserOrganizations(engine, listener);
    },
    subscribeToSyncPauses(listener) {
      return subscribeEngineOrgSyncPauses(engine, listener);
    },
  };
}

function createEngineBillingMethods(
  deps: EngineAuthFacadeDeps,
  resolveOrgId: (organizationId?: string) => string | null,
) {
  const { engine, origin, shell } = deps;
  const sessionCtx = { apiBaseUrl: origin, tearleads: shell };
  const withAuthedOrg = async <T>(
    organizationId: string | undefined,
    work: (orgId: string) => Promise<T>,
  ): Promise<T | null> => {
    const orgId = resolveOrgId(organizationId);
    if (!orgId) return null;
    await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
    return work(orgId);
  };
  return {
    cancelStripeSubscription(organizationId?: string) {
      return withAuthedOrg(organizationId, (orgId) =>
        cancelEngineStripeSubscription(engine, orgId),
      );
    },
    changeStripePlan(
      priceId: string,
      currentSeatCount: number,
      organizationId?: string,
    ) {
      return withAuthedOrg(organizationId, (orgId) =>
        changeEngineStripePlan(engine, orgId, priceId, currentSeatCount),
      );
    },
    async checkNativePurchaseEligibility(
      organizationId: string,
      store: Parameters<Organizations["checkNativePurchaseEligibility"]>[1],
    ) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return checkEngineNativePurchaseEligibility(
        engine,
        organizationId,
        store,
      );
    },
    async claimNativeSubscription(
      organizationId: string,
      store: Parameters<Organizations["claimNativeSubscription"]>[1],
    ) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return claimEngineNativeSubscription(engine, organizationId, store);
    },
    createStripeCheckout(priceId: string, organizationId?: string) {
      return withAuthedOrg(organizationId, (orgId) =>
        createEngineStripeCheckout(engine, orgId, priceId),
      );
    },
    createStripeCheckoutSession(
      priceId: string,
      returnUrl: string,
      organizationId?: string,
    ) {
      return withAuthedOrg(organizationId, (orgId) =>
        createEngineStripeCheckoutSession(engine, orgId, priceId, returnUrl),
      );
    },
    loadBilling() {
      const orgId = resolveOrgId();
      return orgId
        ? loadEngineBilling(engine, orgId, sessionCtx)
        : Promise.resolve(null);
    },
    loadBillingForOrganization(organizationId: string) {
      return loadEngineBilling(engine, organizationId, sessionCtx);
    },
    loadBillingHistory(organizationId?: string) {
      return withAuthedOrg(organizationId, (orgId) =>
        loadEngineBillingHistory(engine, orgId),
      );
    },
    loadBillingManagementUrl(organizationId?: string) {
      return withAuthedOrg(organizationId, (orgId) =>
        loadEngineBillingManagementUrl(engine, orgId),
      );
    },
    loadStripeCheckoutOptions(organizationId?: string) {
      return withAuthedOrg(organizationId, (orgId) =>
        loadEngineStripeCheckoutOptions(engine, orgId),
      );
    },
    startTrial(organizationId?: string) {
      const orgId = resolveOrgId(organizationId);
      return orgId
        ? startEngineTrial(engine, orgId, sessionCtx)
        : Promise.resolve(null);
    },
  };
}

export function createEngineOrganizationsFacade(
  deps: EngineAuthFacadeDeps,
): Organizations {
  const { engine, origin, shell } = deps;
  const actions = createEngineOrgManagerActions({
    apiBaseUrl: origin,
    client: engine,
    tearleads: shell,
  });
  const sessionCtx = { apiBaseUrl: origin, tearleads: shell };
  const resolveOrgId = (organizationId?: string): string | null =>
    organizationId ??
    shell.session.organizationId ??
    shell.session.defaultOrganizationId;

  return {
    ...shell.organizations,
    ...actions,
    ...createEngineBillingMethods(deps, resolveOrgId),
    addUserToGroup(input) {
      return actions.addUserToGroup(
        input.groupId,
        input.targetUserId,
        input.expectedGroupName,
      );
    },
    listLocalOrganizations() {
      return listEngineLocalOrganizations(
        engine,
        shell.session.userId ?? undefined,
      );
    },
    listPendingBlobDeletions(organizationId, query) {
      return listEnginePendingBlobDeletions(
        engine,
        organizationId,
        query,
        sessionCtx,
      );
    },
    memberships: createEngineMembershipsFacade(deps),
    removeUserFromGroup(input) {
      return actions.removeUserFromGroup(
        input.groupId,
        input.removedUserId,
        input.expectedGroupName,
      );
    },
  };
}
