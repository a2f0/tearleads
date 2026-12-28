import {
  type MiniAppRouteSetOptions,
  useMiniAppRouteState,
} from "@tearleads/windowing";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  areOrgManagerRoutesEqual,
  DEFAULT_ORG_MANAGER_ROUTE,
  formatOrgManagerRouteSegments,
  leaveOrgManagerOrganization,
  type OrgManagerGrantRouteRef,
  type OrgManagerRoute,
  type OrgManagerTab,
  type OrgManagerView,
  openOrgManagerPolicyVersion,
  orgManagerGroupRoute,
  orgManagerParentRoute,
  orgManagerSectionRoute,
  orgManagerUserRoute,
  parseOrgManagerRouteSegments,
  readOrgManagerRouteSelection,
  resolveOrgManagerRoute,
  selectOrgManagerRouteTab,
} from "../routes";

/** Shows another tab of the open page. */
export type SelectOrgManagerTab = (tab: OrgManagerTab) => void;
/** Opens a version of the policy history that is showing. */
export type OpenPolicyVersion = (stateHash: string) => void;

type SetOrgManagerRoute = (
  nextRoute: OrgManagerRoute,
  options?: MiniAppRouteSetOptions,
) => void;

function useOrgManagerRouteActions(
  routeRef: { readonly current: OrgManagerRoute },
  setRoute: SetOrgManagerRoute,
) {
  return useMemo(() => {
    const replaceRoute = (nextRoute: OrgManagerRoute) => {
      if (!areOrgManagerRoutesEqual(routeRef.current, nextRoute)) {
        setRoute(nextRoute, { replace: true });
      }
    };
    const selectTab: SelectOrgManagerTab = (tab) => {
      const nextRoute = selectOrgManagerRouteTab(routeRef.current, tab);
      // Back leaves a page instead of retracing its tabs. Leaving an open
      // policy version is a step of its own, which Back returns from.
      if (readOrgManagerRouteSelection(routeRef.current).policyStateHash) {
        setRoute(nextRoute);
      } else {
        replaceRoute(nextRoute);
      }
    };
    const openPolicyVersion: OpenPolicyVersion = (stateHash) =>
      setRoute(openOrgManagerPolicyVersion(routeRef.current, stateHash));
    return {
      /**
       * Leaves the open detail where the host has no Back of its own. Replaced,
       * so that Back does not then lead into the detail again.
       */
      closeDetail: () => {
        const parentRoute = orgManagerParentRoute(routeRef.current);
        if (parentRoute) {
          replaceRoute(parentRoute);
        }
      },
      /**
       * Closes what is open of an organization that has been left. Replaced, so
       * that Back does not return to the other organization's details.
       */
      closeOrganizationDetails: () =>
        replaceRoute(leaveOrgManagerOrganization(routeRef.current)),
      openGrantRoute: (grantRef: OrgManagerGrantRouteRef) =>
        setRoute({ grantRef, view: "grants" }),
      openPolicyVersion,
      /**
       * Opens a group. Null closes one that is gone, which Back must not lead
       * to again.
       */
      selectGroup: (groupId: string | null) =>
        groupId === null
          ? replaceRoute(orgManagerSectionRoute("groups"))
          : setRoute(orgManagerGroupRoute(groupId)),
      selectTab,
      /** Opens a user. Null closes one that is gone, as for a group. */
      selectUser: (userId: string | null) =>
        userId === null
          ? replaceRoute(orgManagerSectionRoute("directory"))
          : setRoute(orgManagerUserRoute(userId)),
      setView: (view: OrgManagerView) => setRoute(orgManagerSectionRoute(view)),
    };
  }, [routeRef, setRoute]);
}

/** What Org Manager shows, which its path names. */
export function useOrgManagerRoute(params: {
  directory: {
    readonly users: ReadonlyArray<{ readonly userId: string }>;
  } | null;
  groups: ReadonlyArray<{ readonly groupId: string }>;
}) {
  const { directory, groups } = params;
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
  const selection = readOrgManagerRouteSelection(route);
  const { selectedGroupId, selectedUserId } = selection;
  // Loads that finish between a navigation and its render read these.
  const routeRef = useRef(route);
  const selectedGroupIdRef = useRef(selectedGroupId);
  const selectedUserIdRef = useRef(selectedUserId);

  const setRoute: SetOrgManagerRoute = useCallback(
    (nextRoute, options = {}) => {
      const next = readOrgManagerRouteSelection(nextRoute);
      routeRef.current = nextRoute;
      selectedGroupIdRef.current = next.selectedGroupId;
      selectedUserIdRef.current = next.selectedUserId;
      setBaseRoute(nextRoute, options);
    },
    [setBaseRoute],
  );

  useLayoutEffect(() => {
    routeRef.current = route;
    selectedGroupIdRef.current = selectedGroupId;
    selectedUserIdRef.current = selectedUserId;
  }, [route, selectedGroupId, selectedUserId]);

  useEffect(() => {
    const nextRoute = resolveOrgManagerRoute(route, {
      groups,
      users: directory?.users ?? [],
    });
    if (nextRoute !== route) {
      setRoute(nextRoute, { replace: true });
    }
  }, [directory, groups, route, setRoute]);

  return {
    ...useOrgManagerRouteActions(routeRef, setRoute),
    ...selection,
    hasOpenDetail: orgManagerParentRoute(route) !== null,
    route,
    selectedGroupIdRef,
    selectedUserIdRef,
  };
}
