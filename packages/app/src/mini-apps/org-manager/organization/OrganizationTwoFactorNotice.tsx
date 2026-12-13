import { useEffect, useState } from "react";
import {
  MiniAppButton,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import { useOptionalEngineHost } from "../../../providers/engine/EngineProvider";
import { getEngineTwoFactorStatus } from "../../../providers/engine/engineDevicesAndTwoFactor";
import { useLog } from "../../../providers/logging/LogProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import { ORG_MANAGER_LABELS } from "../labels";

/**
 * Whether the organization refuses this session until it passes a second
 * factor. The status loads once per session token; turning two-factor on
 * updates it in place.
 */
function useOrganizationTwoFactorRequired(
  organizationId: string,
  signedIn: boolean,
): boolean {
  const tearleads = useTearleads();
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const { logError } = useLog();
  const status = useTearleadsStoreSnapshot(tearleads.twoFactor);
  const { authToken } = useTearleadsStoreSnapshot(tearleads.session);
  const [engineRequiredOrgIds, setEngineRequiredOrgIds] = useState<
    readonly string[] | null
  >(null);

  useEffect(() => {
    if (!signedIn || !authToken) {
      setEngineRequiredOrgIds(null);
      return;
    }
    if (engineClient) {
      let active = true;
      void getEngineTwoFactorStatus(engineClient)
        .then((next) => {
          if (active) setEngineRequiredOrgIds(next.requiredByOrganizationIds);
        })
        .catch((error: unknown) => {
          logError("Failed to load two-factor status", error);
        });
      return () => {
        active = false;
      };
    }
    if (status !== null) return undefined;
    tearleads.twoFactor.status().catch((error: unknown) => {
      logError("Failed to load two-factor status", error);
    });
    return undefined;
  }, [authToken, engineClient, logError, signedIn, status, tearleads]);

  const requiredIds = engineClient
    ? (engineRequiredOrgIds ?? status?.requiredByOrganizationIds ?? [])
    : (status?.requiredByOrganizationIds ?? []);
  return requiredIds.includes(organizationId);
}

/** Explains a refusal by the organization's two-factor requirement. */
export function OrganizationTwoFactorNotice({
  organizationId,
  signedIn,
}: {
  readonly organizationId: string;
  readonly signedIn: boolean;
}) {
  const required = useOrganizationTwoFactorRequired(organizationId, signedIn);
  const { openMiniApp } = useMiniAppBusActions();
  if (!required) return null;

  return (
    <div className="org-manager-two-factor-notice">
      <MiniAppStatus role="alert" tone="error">
        {ORG_MANAGER_LABELS.twoFactorRequiredNotice}
      </MiniAppStatus>
      <MiniAppToolbar wrap>
        <MiniAppButton
          onClick={() =>
            openMiniApp({
              appId: "identity-manager",
              pathSegments: ["two-factor"],
            })
          }
          type="button"
        >
          {ORG_MANAGER_LABELS.twoFactorSetUpAction}
        </MiniAppButton>
      </MiniAppToolbar>
    </div>
  );
}
