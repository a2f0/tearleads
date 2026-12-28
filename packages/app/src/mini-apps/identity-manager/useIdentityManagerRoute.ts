import {
  type MiniAppRouteSetOptions,
  useMiniAppRouteState,
} from "@tearleads/windowing";
import { useMemo, useState } from "react";
import {
  DEFAULT_IDENTITY_MANAGER_ROUTE,
  formatIdentityManagerRouteSegments,
  type IdentityManagerRoute,
  type IdentityManagerView,
  identityManagerSectionRoute,
  parseIdentityManagerRouteSegments,
  type RecoveryKeyTab,
} from "./routes";

/** What Identity Manager shows, which its path names. */
export function useIdentityManagerRoute() {
  const [localRoute, setLocalRoute] = useState<IdentityManagerRoute>(
    DEFAULT_IDENTITY_MANAGER_ROUTE,
  );
  const { isRouted, route, setRoute } = useMiniAppRouteState({
    appId: "identity-manager",
    formatRouteSegments: formatIdentityManagerRouteSegments,
    localRoute,
    parseRouteSegments: parseIdentityManagerRouteSegments,
    setLocalRoute,
  });
  const actions = useMemo(
    () => ({
      /**
       * Returns to the list of sessions. Replaced, so that Back does not then
       * lead into the session again.
       */
      closeSession: () =>
        setRoute(identityManagerSectionRoute("active-sessions"), {
          replace: true,
        }),
      openSession: (sessionId: string) =>
        setRoute({ sessionId, view: "active-sessions" }),
      /** Replaced, so that Back leaves the section and not its last tab. */
      selectRecoveryKeyTab: (tab: RecoveryKeyTab) =>
        setRoute({ tab, view: "recovery-key" }, { replace: true }),
      setView: (view: IdentityManagerView, options?: MiniAppRouteSetOptions) =>
        setRoute(identityManagerSectionRoute(view), options),
    }),
    [setRoute],
  );

  return {
    ...actions,
    isRouted,
    openSessionId: route.view === "active-sessions" ? route.sessionId : null,
    recoveryKeyTab: route.view === "recovery-key" ? route.tab : "backup",
    view: route.view,
  } as const;
}
