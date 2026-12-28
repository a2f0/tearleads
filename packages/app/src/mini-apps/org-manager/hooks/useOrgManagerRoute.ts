import {
  type MiniAppRouteSetOptions,
  useMiniAppRouteState,
} from "@tearleads/windowing";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  areOrgManagerRoutesEqual,
  DEFAULT_ORG_MANAGER_ROUTE,
  formatOrgManagerRouteSegments,
  type OrgManagerGrantRouteRef,
  type OrgManagerPolicyHistoryRoute,
  type OrgManagerRoute,
  type OrgManagerView,
  parseOrgManagerRouteSegments,
  resolveOrgManagerRoute,
  selectOrgManagerRouteGroup,
} from "../routes";

type OrgManagerGroupRouteTarget = {
  readonly groupId: string;
};

/** Opens a policy history on the current page, or closes it with null. */
export type OpenPolicyHistoryRoute = (
  policyHistory: OrgManagerPolicyHistoryRoute | null,
  options?: MiniAppRouteSetOptions,
) => void;

interface OrgManagerRouteState {
  /** Closes what the section shows of an organization that has been left. */
  closeOrganizationDetails: () => void;
  openGrantRoute: (grantRef: OrgManagerGrantRouteRef) => void;
  openGroupRoute: (groupId: string | null) => void;
  openPolicyHistoryRoute: OpenPolicyHistoryRoute;
  route: OrgManagerRoute;
  selectedGrantRef: OrgManagerGrantRouteRef | null;
  selectedGroupId: string | null;
  selectedGroupIdRef: { current: string | null };
  setSelectedGrantRef: (
    grantRef: OrgManagerGrantRouteRef | null,
    options?: MiniAppRouteSetOptions,
  ) => void;
  setSelectedGroupId: (
    groupId: string | null,
    options?: MiniAppRouteSetOptions,
  ) => void;
  setView: (view: OrgManagerView) => void;
}

type SetOrgManagerRoute = (
  nextRoute: OrgManagerRoute,
  options?: MiniAppRouteSetOptions,
) => void;

function useOrgManagerRouteActions(
  routeRef: { current: OrgManagerRoute },
  setRoute: SetOrgManagerRoute,
) {
  const setView = useCallback(
    (view: OrgManagerView) => {
      setRoute({
        ...routeRef.current,
        policyHistory: null,
        selectedGrantRef: null,
        view,
      });
    },
    [routeRef, setRoute],
  );

  const setSelectedGroupId = useCallback(
    (groupId: string | null, options: MiniAppRouteSetOptions = {}) => {
      setRoute(
        {
          ...selectOrgManagerRouteGroup(routeRef.current, groupId),
          selectedGrantRef: null,
        },
        options,
      );
    },
    [routeRef, setRoute],
  );

  const setSelectedGrantRef = useCallback(
    (
      grantRef: OrgManagerGrantRouteRef | null,
      options: MiniAppRouteSetOptions = {},
    ) => {
      setRoute(
        {
          policyHistory: null,
          selectedGrantRef: grantRef,
          selectedGroupId: null,
          view: "grants",
        },
        options,
      );
    },
    [routeRef, setRoute],
  );

  const openGroupRoute = useCallback(
    (groupId: string | null) => {
      setRoute({
        policyHistory: null,
        selectedGrantRef: null,
        selectedGroupId: groupId,
        view: "groups",
      });
    },
    [setRoute],
  );

  const openGrantRoute = useCallback(
    (grantRef: OrgManagerGrantRouteRef) => {
      setRoute({
        policyHistory: null,
        selectedGrantRef: grantRef,
        selectedGroupId: null,
        view: "grants",
      });
    },
    [setRoute],
  );

  const openPolicyHistoryRoute: OpenPolicyHistoryRoute = useCallback(
    (policyHistory, options = {}) => {
      setRoute({ ...routeRef.current, policyHistory }, options);
    },
    [routeRef, setRoute],
  );

  const closeOrganizationDetails = useCallback(() => {
    const nextRoute = {
      policyHistory: null,
      selectedGrantRef: null,
      selectedGroupId: null,
      view: routeRef.current.view,
    };
    if (!areOrgManagerRoutesEqual(routeRef.current, nextRoute)) {
      // Replaced, so Back does not return to the other organization's details.
      setRoute(nextRoute, { replace: true });
    }
  }, [routeRef, setRoute]);

  return {
    closeOrganizationDetails,
    openGrantRoute,
    openGroupRoute,
    openPolicyHistoryRoute,
    setSelectedGrantRef,
    setSelectedGroupId,
    setView,
  };
}

export function useOrgManagerRoute(params: {
  groups: ReadonlyArray<OrgManagerGroupRouteTarget>;
}): OrgManagerRouteState {
  const { groups } = params;
  const [localRoute, setLocalRoute] = useState<OrgManagerRoute>(
    DEFAULT_ORG_MANAGER_ROUTE,
  );
  const { route, setRoute: setBaseRoute } = useMiniAppRouteState({
    appId: "org-manager",
    formatRouteSegments: formatOrgManagerRouteSegments,
    localRoute,
    parseRouteSegments: parseOrgManagerRouteSegments,
    setLocalRoute,
  });
  const routeRef = useRef(route);
  const selectedGroupIdRef = useRef(route.selectedGroupId);

  const setRoute: SetOrgManagerRoute = useCallback(
    (nextRoute: OrgManagerRoute, options: MiniAppRouteSetOptions = {}) => {
      routeRef.current = nextRoute;
      selectedGroupIdRef.current = nextRoute.selectedGroupId;
      setBaseRoute(nextRoute, options);
    },
    [setBaseRoute],
  );

  useEffect(() => {
    routeRef.current = route;
    selectedGroupIdRef.current = route.selectedGroupId;
  }, [route]);

  useEffect(() => {
    const nextRoute = resolveOrgManagerRoute(route, groups);
    if (!areOrgManagerRoutesEqual(route, nextRoute)) {
      setRoute(nextRoute, { replace: true });
    }
  }, [groups, route, setRoute]);

  const routeActions = useOrgManagerRouteActions(routeRef, setRoute);

  return {
    ...routeActions,
    route,
    selectedGrantRef: route.selectedGrantRef,
    selectedGroupId: route.selectedGroupId,
    selectedGroupIdRef,
  };
}
