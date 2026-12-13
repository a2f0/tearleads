import type { NativeSubscriptionStore } from "@tearleads/validators/billing";
import { useCallback } from "react";
import { useOptionalEngineHost } from "../../../providers/engine/EngineProvider";
import {
  checkEngineNativePurchaseEligibility,
  claimEngineNativeSubscription,
} from "../../../providers/engine/engineOrgBilling";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import type { usePurgedOrganizationRecovery } from "../hooks/usePurgedOrganizationRecovery";
import { ORG_MANAGER_LABELS } from "../labels";

export function useRestoreOrganizationWiring(
  organizationId: string,
  recovery: ReturnType<typeof usePurgedOrganizationRecovery>,
) {
  const tearleads = useTearleads();
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const { persistSession } = useIdentity();
  const createRestoreOrganization = useCallback(() => {
    if (recovery.replacement) return Promise.resolve(recovery.replacement);
    return tearleads.session.prepareNativeSubscriptionRestoreOrganization({
      organizationProfileName:
        ORG_MANAGER_LABELS.restoredSubscriptionOrganizationName,
    });
  }, [recovery.replacement, tearleads]);
  const claimNativeSubscription = useCallback(
    async (orgId: string, store: NativeSubscriptionStore) => {
      const res = engineClient
        ? await claimEngineNativeSubscription(engineClient, orgId, store)
        : await tearleads.organizations.claimNativeSubscription(orgId, store);
      return res?.organizationId === orgId;
    },
    [engineClient, tearleads],
  );
  const checkNativePurchaseEligibility = useCallback(
    (store: NativeSubscriptionStore) =>
      engineClient
        ? checkEngineNativePurchaseEligibility(
            engineClient,
            organizationId,
            store,
          )
        : tearleads.organizations.checkNativePurchaseEligibility(
            organizationId,
            store,
          ),
    [engineClient, organizationId, tearleads],
  );
  const completeRestoreOrganization = useCallback(
    (targetOrgId: string) =>
      recovery.replacement
        ? Promise.resolve(recovery.replacement.organizationId === targetOrgId)
        : tearleads.session.completeNativeSubscriptionRestoreOrganization(
            targetOrgId,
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
