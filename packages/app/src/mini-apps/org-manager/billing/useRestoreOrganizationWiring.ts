import {
  checkEngineNativePurchaseEligibility,
  claimEngineNativeSubscription,
  completeStoreRestoreOrganization,
  prepareStoreRestoreOrganization,
} from "@tearleads/client-sdk/engine-workflows";
import type { NativeSubscriptionStore } from "@tearleads/validators/billing";
import { useCallback } from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import type { usePurgedOrganizationRecovery } from "../hooks/usePurgedOrganizationRecovery";
import { ORG_MANAGER_LABELS } from "../labels";

export function useRestoreOrganizationWiring(
  organizationId: string,
  recovery: ReturnType<typeof usePurgedOrganizationRecovery>,
) {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const { persistSession } = useIdentity();
  const createRestoreOrganization = useCallback(() => {
    if (recovery.replacement) return Promise.resolve(recovery.replacement);
    if (!engineClient) return Promise.resolve(null);
    return prepareStoreRestoreOrganization(
      engineClient,
      tearleads,
      apiBaseUrl,
      ORG_MANAGER_LABELS.restoredSubscriptionOrganizationName,
    );
  }, [apiBaseUrl, engineClient, recovery.replacement, tearleads]);
  const claimNativeSubscription = useCallback(
    async (orgId: string, store: NativeSubscriptionStore) => {
      const res = engineClient
        ? await claimEngineNativeSubscription(engineClient, orgId, store, {
            apiBaseUrl,
            tearleads,
          })
        : await tearleads.organizations.claimNativeSubscription(orgId, store);
      return res?.organizationId === orgId;
    },
    [apiBaseUrl, engineClient, tearleads],
  );
  const checkNativePurchaseEligibility = useCallback(
    (store: NativeSubscriptionStore) =>
      engineClient
        ? checkEngineNativePurchaseEligibility(
            engineClient,
            organizationId,
            store,
            { apiBaseUrl, tearleads },
          )
        : tearleads.organizations.checkNativePurchaseEligibility(
            organizationId,
            store,
          ),
    [apiBaseUrl, engineClient, organizationId, tearleads],
  );
  const completeRestoreOrganization = useCallback(
    async (targetOrgId: string) => {
      if (recovery.replacement) {
        return recovery.replacement.organizationId === targetOrgId;
      }
      return engineClient
        ? completeStoreRestoreOrganization(
            engineClient,
            tearleads,
            apiBaseUrl,
            targetOrgId,
          )
        : false;
    },
    [apiBaseUrl, engineClient, recovery.replacement, tearleads],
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
