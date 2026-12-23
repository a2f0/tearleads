import type { EngineClient } from "@tearleads/client-sdk";
import {
  getCachedEngineTwoFactorStatus,
  readCachedEngineTwoFactorStatus,
  subscribeEngineTwoFactorStatus,
} from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useReducer } from "react";
import {
  MiniAppButton,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useIsIdentityEngineOpening } from "../../../providers/engine/useIsIdentityEngineOpening";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useLog } from "../../../providers/logging/LogProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import { ORG_MANAGER_LABELS } from "../labels";

interface EngineTwoFactorScope {
  readonly authToken: string;
  readonly engineClient: EngineClient;
}

type EngineTwoFactorRequiredState =
  | { readonly scope: null; readonly status: "idle" }
  | {
      readonly request: symbol;
      readonly scope: EngineTwoFactorScope;
      readonly status: "loading";
    }
  | {
      readonly requiredOrgIds: readonly string[];
      readonly scope: EngineTwoFactorScope;
      readonly status: "loaded";
    }
  | { readonly scope: EngineTwoFactorScope; readonly status: "failed" };

type EngineTwoFactorRequiredEvent =
  | { readonly type: "reset" }
  | {
      readonly request: symbol;
      readonly scope: EngineTwoFactorScope;
      readonly type: "started";
    }
  | {
      readonly requiredOrgIds: readonly string[];
      readonly scope: EngineTwoFactorScope;
      readonly type: "loaded";
    }
  | { readonly request: symbol; readonly type: "failed" };

const INITIAL_ENGINE_TWO_FACTOR_STATE: EngineTwoFactorRequiredState = {
  scope: null,
  status: "idle",
};

function sameScope(
  left: EngineTwoFactorScope | null,
  right: EngineTwoFactorScope,
): boolean {
  return (
    left !== null &&
    left.authToken === right.authToken &&
    left.engineClient === right.engineClient
  );
}

function transitionEngineTwoFactorRequired(
  state: EngineTwoFactorRequiredState,
  event: EngineTwoFactorRequiredEvent,
): EngineTwoFactorRequiredState {
  switch (event.type) {
    case "reset":
      return state.status === "idle" ? state : INITIAL_ENGINE_TWO_FACTOR_STATE;
    case "started":
      return {
        request: event.request,
        scope: event.scope,
        status: "loading",
      };
    case "loaded":
      return sameScope(state.scope, event.scope)
        ? {
            requiredOrgIds: event.requiredOrgIds,
            scope: event.scope,
            status: "loaded",
          }
        : state;
    case "failed":
      // A newer answer or read may have replaced the one that failed.
      return state.status === "loading" && state.request === event.request
        ? { scope: state.scope, status: "failed" }
        : state;
  }
}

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
  const engineClient = useIdentityEngineClient();
  const engineOpening = useIsIdentityEngineOpening();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const { logError } = useLog();
  const status = useTearleadsStoreSnapshot(tearleads.twoFactor);
  const { authToken } = useTearleadsStoreSnapshot(tearleads.session);
  const [engineState, dispatch] = useReducer(
    transitionEngineTwoFactorRequired,
    INITIAL_ENGINE_TWO_FACTOR_STATE,
  );

  useEffect(() => {
    if (!signedIn || !authToken || !engineClient) {
      dispatch({ type: "reset" });
      return undefined;
    }
    const scope: EngineTwoFactorScope = { authToken, engineClient };
    let active = true;
    const syncOrLoad = () => {
      const cached = readCachedEngineTwoFactorStatus(engineClient, authToken);
      if (cached) {
        dispatch({
          requiredOrgIds: cached.requiredByOrganizationIds,
          scope,
          type: "loaded",
        });
        return;
      }
      const request = Symbol("two-factor status");
      dispatch({ request, scope, type: "started" });
      // The answer arrives through the subscription, unless a newer one has
      // overtaken it.
      getCachedEngineTwoFactorStatus(engineClient, authToken, {
        apiBaseUrl,
        tearleads,
      }).catch((error: unknown) => {
        if (!active) return;
        logError("Failed to load two-factor status", error);
        dispatch({ request, type: "failed" });
      });
    };
    const unsubscribe = subscribeEngineTwoFactorStatus(
      engineClient,
      syncOrLoad,
    );
    syncOrLoad();
    return () => {
      active = false;
      unsubscribe();
    };
  }, [apiBaseUrl, authToken, engineClient, logError, signedIn, tearleads]);

  useEffect(() => {
    if (
      engineClient ||
      engineOpening ||
      !signedIn ||
      !authToken ||
      status !== null
    ) {
      return;
    }
    tearleads.twoFactor.status().catch((error: unknown) => {
      logError("Failed to load two-factor status", error);
    });
  }, [
    authToken,
    engineClient,
    engineOpening,
    logError,
    signedIn,
    status,
    tearleads,
  ]);

  if (engineClient) {
    if (
      !signedIn ||
      !authToken ||
      engineState.status !== "loaded" ||
      !sameScope(engineState.scope, { authToken, engineClient })
    ) {
      return false;
    }
    return engineState.requiredOrgIds.includes(organizationId);
  }
  return (status?.requiredByOrganizationIds ?? []).includes(organizationId);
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
