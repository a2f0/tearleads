export type OrgManagerView =
  | "menu"
  | "directory"
  | "groups"
  | "grants"
  | "organization"
  | "usage"
  | "billing";

/**
 * An open policy history: its list, or the one version named by its state hash.
 * The hash, unlike the version number, never names a version of another
 * organization or group.
 */
export interface OrgManagerPolicyHistoryRoute {
  readonly stateHash: string | null;
}

export interface OrgManagerRoute {
  /**
   * The policy history open on the organization's page, or on the selected
   * group's. Null on every other tab and view.
   */
  policyHistory: OrgManagerPolicyHistoryRoute | null;
  selectedGrantRef: OrgManagerGrantRouteRef | null;
  selectedGroupId: string | null;
  view: OrgManagerView;
}

/**
 * The default a non-routed (windowed) org-manager opens on: the roster, shown
 * beside the always-visible sidebar. Compact routed layouts instead open on
 * {@link MENU_ORG_MANAGER_ROUTE} — see {@link parseOrgManagerRouteSegments}.
 */
export const DEFAULT_ORG_MANAGER_ROUTE: OrgManagerRoute = {
  policyHistory: null,
  selectedGrantRef: null,
  selectedGroupId: null,
  view: "directory",
};

/**
 * The base (segment-less) routed view. On a compact/mobile layout this renders
 * the section menu home; wider layouts collapse it back to the roster since
 * their sidebar already lists the sections (see the model's `showCompactMenu`).
 */
const MENU_ORG_MANAGER_ROUTE: OrgManagerRoute = {
  policyHistory: null,
  selectedGrantRef: null,
  selectedGroupId: null,
  view: "menu",
};

export type OrgManagerGrantSubjectType = "group" | "user";

export interface OrgManagerGrantRouteRef {
  containerId: string;
  subjectId: string;
  subjectType: OrgManagerGrantSubjectType;
}

type OrgManagerGroupRouteTarget = {
  readonly groupId: string;
};

function isOrgManagerView(view: string | undefined): view is OrgManagerView {
  return (
    view === "menu" ||
    view === "directory" ||
    view === "groups" ||
    view === "grants" ||
    view === "organization" ||
    view === "usage" ||
    view === "billing"
  );
}

const POLICY_HISTORY_SEGMENT = "policy-history";

function parsePolicyHistorySegments(
  segment: string | undefined,
  stateHash: string | undefined,
): OrgManagerPolicyHistoryRoute | null {
  return segment === POLICY_HISTORY_SEGMENT
    ? { stateHash: stateHash ?? null }
    : null;
}

function formatPolicyHistorySegments(
  policyHistory: OrgManagerPolicyHistoryRoute | null,
): ReadonlyArray<string> {
  if (!policyHistory) {
    return [];
  }
  return policyHistory.stateHash
    ? [POLICY_HISTORY_SEGMENT, policyHistory.stateHash]
    : [POLICY_HISTORY_SEGMENT];
}

export function parseOrgManagerRouteSegments(
  pathSegments: ReadonlyArray<string>,
): OrgManagerRoute {
  const [viewSegment, secondSegment, thirdSegment] = pathSegments;
  const fourthSegment = pathSegments[3];
  if (!viewSegment) {
    return MENU_ORG_MANAGER_ROUTE;
  }

  if (!isOrgManagerView(viewSegment)) {
    return MENU_ORG_MANAGER_ROUTE;
  }

  if (viewSegment === "groups") {
    return {
      policyHistory: parsePolicyHistorySegments(thirdSegment, fourthSegment),
      selectedGrantRef: null,
      selectedGroupId: secondSegment ?? null,
      view: "groups",
    };
  }

  if (viewSegment === "grants" && secondSegment === "detail") {
    return {
      policyHistory: null,
      selectedGrantRef:
        isOrgManagerGrantSubjectType(thirdSegment) &&
        fourthSegment &&
        pathSegments[4]
          ? {
              containerId: pathSegments[4],
              subjectId: fourthSegment,
              subjectType: thirdSegment,
            }
          : null,
      selectedGroupId: null,
      view: "grants",
    };
  }

  return {
    policyHistory:
      viewSegment === "organization"
        ? parsePolicyHistorySegments(secondSegment, thirdSegment)
        : null,
    selectedGrantRef: null,
    selectedGroupId: secondSegment === "groups" ? (thirdSegment ?? null) : null,
    view: viewSegment,
  };
}

export function formatOrgManagerRouteSegments({
  policyHistory,
  selectedGrantRef,
  selectedGroupId,
  view,
}: OrgManagerRoute): ReadonlyArray<string> {
  if (view === "menu") {
    return [];
  }

  if (view === "groups") {
    return selectedGroupId
      ? [
          "groups",
          selectedGroupId,
          ...formatPolicyHistorySegments(policyHistory),
        ]
      : ["groups"];
  }

  if (view === "organization" && policyHistory) {
    return ["organization", ...formatPolicyHistorySegments(policyHistory)];
  }

  if (view === "grants" && selectedGrantRef) {
    return [
      "grants",
      "detail",
      selectedGrantRef.subjectType,
      selectedGrantRef.subjectId,
      selectedGrantRef.containerId,
    ];
  }

  return selectedGroupId ? [view, "groups", selectedGroupId] : [view];
}

export function resolveOrgManagerSelectedGroupId(
  selectedGroupId: string | null,
  groups: ReadonlyArray<OrgManagerGroupRouteTarget>,
): string | null {
  if (
    selectedGroupId &&
    groups.some((group) => group.groupId === selectedGroupId)
  ) {
    return selectedGroupId;
  }

  return null;
}

/** Another group on the groups view closes the history the last one had open. */
export function selectOrgManagerRouteGroup(
  route: OrgManagerRoute,
  selectedGroupId: string | null,
): OrgManagerRoute {
  return {
    ...route,
    policyHistory: route.view === "groups" ? null : route.policyHistory,
    selectedGroupId,
  };
}

export function resolveOrgManagerRoute(
  route: OrgManagerRoute,
  groups: ReadonlyArray<OrgManagerGroupRouteTarget>,
): OrgManagerRoute {
  if (groups.length === 0) {
    return route;
  }

  const selectedGroupId = resolveOrgManagerSelectedGroupId(
    route.selectedGroupId,
    groups,
  );

  return selectedGroupId === route.selectedGroupId
    ? route
    : selectOrgManagerRouteGroup(route, selectedGroupId);
}

export function areOrgManagerRoutesEqual(
  left: OrgManagerRoute,
  right: OrgManagerRoute,
): boolean {
  return (
    left.view === right.view &&
    left.selectedGroupId === right.selectedGroupId &&
    // Undefined with no history open, null on the list.
    left.policyHistory?.stateHash === right.policyHistory?.stateHash &&
    areOrgManagerGrantRouteRefsEqual(
      left.selectedGrantRef,
      right.selectedGrantRef,
    )
  );
}

function isOrgManagerGrantSubjectType(
  subjectType: string | undefined,
): subjectType is OrgManagerGrantSubjectType {
  return subjectType === "group" || subjectType === "user";
}

function areOrgManagerGrantRouteRefsEqual(
  left: OrgManagerGrantRouteRef | null,
  right: OrgManagerGrantRouteRef | null,
): boolean {
  if (left === right) {
    return true;
  }

  return (
    Boolean(left) &&
    Boolean(right) &&
    left?.containerId === right?.containerId &&
    left?.subjectId === right?.subjectId &&
    left?.subjectType === right?.subjectType
  );
}
