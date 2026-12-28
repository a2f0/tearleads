/** Each tabbed page's tabs. The first is its default, which paths leave out. */
const TABS = {
  directory: ["profile", "groups", "grants"],
  groups: ["members", "policy-history", "grants"],
  organization: ["profile", "policy-history"],
  usage: ["synced", "device", "pending-deletion"],
} as const;

type OrgManagerTabbedView = keyof typeof TABS;
export type OrgManagerUserTab = (typeof TABS.directory)[number];
export type OrgManagerGroupTab = (typeof TABS.groups)[number];
export type OrgManagerOrganizationTab = (typeof TABS.organization)[number];
export type OrgManagerUsageTab = (typeof TABS.usage)[number];
export type OrgManagerTab = (typeof TABS)[OrgManagerTabbedView][number];

export type OrgManagerGrantSubjectType = "group" | "user";

export interface OrgManagerGrantRouteRef {
  containerId: string;
  subjectId: string;
  subjectType: OrgManagerGrantSubjectType;
}

/**
 * A page's tab. Its policy history also has versions, one of which may be open.
 * A version is named by its state hash, which, unlike its number, never names a
 * version of another organization or group.
 */
type PolicyPageTab<Tab extends OrgManagerTab> =
  | { readonly tab: Exclude<Tab, "policy-history"> }
  | { readonly stateHash: string | null; readonly tab: "policy-history" };

/** A section, or the one item it has open, and the tab that is showing. */
export type OrgManagerRoute =
  | { readonly view: "billing" }
  | { readonly view: "menu" }
  | { readonly userId: null; readonly view: "directory" }
  | {
      readonly tab: OrgManagerUserTab;
      readonly userId: string;
      readonly view: "directory";
    }
  | { readonly groupId: null; readonly view: "groups" }
  | ({
      readonly groupId: string;
      readonly view: "groups";
    } & PolicyPageTab<OrgManagerGroupTab>)
  | {
      readonly grantRef: OrgManagerGrantRouteRef | null;
      readonly view: "grants";
    }
  | ({
      readonly view: "organization";
    } & PolicyPageTab<OrgManagerOrganizationTab>)
  | { readonly tab: OrgManagerUsageTab; readonly view: "usage" };

export type OrgManagerView = OrgManagerRoute["view"];

/**
 * The default a non-routed (windowed) org-manager opens on: the roster, shown
 * beside the always-visible sidebar. Compact routed layouts instead open on
 * {@link MENU_ORG_MANAGER_ROUTE} — see {@link parseOrgManagerRouteSegments}.
 */
export const DEFAULT_ORG_MANAGER_ROUTE: OrgManagerRoute = {
  userId: null,
  view: "directory",
};

/**
 * The base (segment-less) routed view. On a compact/mobile layout this renders
 * the section menu home; wider layouts collapse it back to the roster since
 * their sidebar already lists the sections (see the model's `showCompactMenu`).
 */
const MENU_ORG_MANAGER_ROUTE: OrgManagerRoute = { view: "menu" };

/** A section with nothing open in it, on its first tab. */
export function orgManagerSectionRoute(view: OrgManagerView): OrgManagerRoute {
  switch (view) {
    case "directory":
      return DEFAULT_ORG_MANAGER_ROUTE;
    case "groups":
      return { groupId: null, view };
    case "grants":
      return { grantRef: null, view };
    case "organization":
      return { tab: TABS.organization[0], view };
    case "usage":
      return { tab: TABS.usage[0], view };
    case "billing":
    case "menu":
      return { view };
  }
}

export function orgManagerUserRoute(userId: string): OrgManagerRoute {
  return { tab: TABS.directory[0], userId, view: "directory" };
}

export function orgManagerGroupRoute(groupId: string): OrgManagerRoute {
  return { groupId, tab: TABS.groups[0], view: "groups" };
}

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

function isOrgManagerGrantSubjectType(
  subjectType: string | undefined,
): subjectType is OrgManagerGrantSubjectType {
  return subjectType === "group" || subjectType === "user";
}

function parseTab<Tab extends OrgManagerTab>(
  tabs: readonly [Tab, ...Tab[]],
  segment: string | undefined,
): Tab {
  return tabs.find((tab) => tab === segment) ?? tabs[0];
}

function parseGrantRef([
  detail,
  subjectType,
  subjectId,
  containerId,
]: ReadonlyArray<string>): OrgManagerGrantRouteRef | null {
  return detail === "detail" &&
    isOrgManagerGrantSubjectType(subjectType) &&
    subjectId &&
    containerId
    ? { containerId, subjectId, subjectType }
    : null;
}

export function parseOrgManagerRouteSegments(
  pathSegments: ReadonlyArray<string>,
): OrgManagerRoute {
  const [view, ...rest] = pathSegments;
  if (!isOrgManagerView(view)) {
    return MENU_ORG_MANAGER_ROUTE;
  }
  const [first, second, third] = rest;
  switch (view) {
    case "directory":
      return first
        ? { tab: parseTab(TABS.directory, second), userId: first, view }
        : orgManagerSectionRoute(view);
    case "groups": {
      if (!first) {
        return orgManagerSectionRoute(view);
      }
      const tab = parseTab(TABS.groups, second);
      return tab === "policy-history"
        ? { groupId: first, stateHash: third || null, tab, view }
        : { groupId: first, tab, view };
    }
    case "grants":
      return { grantRef: parseGrantRef(rest), view };
    case "organization": {
      const tab = parseTab(TABS.organization, first);
      return tab === "policy-history"
        ? { stateHash: second || null, tab, view }
        : { tab, view };
    }
    case "usage":
      return { tab: parseTab(TABS.usage, first), view };
    case "billing":
    case "menu":
      return { view };
  }
}

/** The path of the open page itself, whichever of its tabs is showing. */
function formatPageSegments(route: OrgManagerRoute): ReadonlyArray<string> {
  switch (route.view) {
    case "menu":
      return [];
    case "directory":
      return route.userId === null ? [route.view] : [route.view, route.userId];
    case "groups":
      return route.groupId === null
        ? [route.view]
        : [route.view, route.groupId];
    case "grants":
      return route.grantRef
        ? [
            route.view,
            "detail",
            route.grantRef.subjectType,
            route.grantRef.subjectId,
            route.grantRef.containerId,
          ]
        : [route.view];
    case "billing":
    case "organization":
    case "usage":
      return [route.view];
  }
}

export function formatOrgManagerRouteSegments(
  route: OrgManagerRoute,
): ReadonlyArray<string> {
  const page = formatPageSegments(route);
  if (!("tab" in route) || route.tab === TABS[route.view][0]) {
    return page;
  }
  return "stateHash" in route && route.stateHash !== null
    ? [...page, route.tab, route.stateHash]
    : [...page, route.tab];
}

/** Two routes are the same page when they have the same path. */
export function areOrgManagerRoutesEqual(
  left: OrgManagerRoute,
  right: OrgManagerRoute,
): boolean {
  const leftPath = formatOrgManagerRouteSegments(left);
  const rightPath = formatOrgManagerRouteSegments(right);
  return (
    leftPath.length === rightPath.length &&
    leftPath.every((segment, index) => segment === rightPath[index])
  );
}

/** What a route has open, for the code that loads and shows it. */
export interface OrgManagerRouteSelection {
  /** The open policy version, in whichever page's history lists it. */
  readonly policyStateHash: string | null;
  /** The tab showing on each kind of page, or its first when none is open. */
  readonly routeTabs: {
    readonly group: OrgManagerGroupTab;
    readonly organization: OrgManagerOrganizationTab;
    readonly usage: OrgManagerUsageTab;
    readonly user: OrgManagerUserTab;
  };
  readonly selectedGrantRef: OrgManagerGrantRouteRef | null;
  readonly selectedGroupId: string | null;
  readonly selectedUserId: string | null;
}

export function readOrgManagerRouteSelection(
  route: OrgManagerRoute,
): OrgManagerRouteSelection {
  const user =
    route.view === "directory" && route.userId !== null ? route : null;
  const group =
    route.view === "groups" && route.groupId !== null ? route : null;
  const organization = route.view === "organization" ? route : null;
  return {
    policyStateHash: "stateHash" in route ? route.stateHash : null,
    routeTabs: {
      group: group?.tab ?? TABS.groups[0],
      organization: organization?.tab ?? TABS.organization[0],
      usage: route.view === "usage" ? route.tab : TABS.usage[0],
      user: user?.tab ?? TABS.directory[0],
    },
    selectedGrantRef: route.view === "grants" ? route.grantRef : null,
    selectedGroupId: group?.groupId ?? null,
    selectedUserId: user?.userId ?? null,
  };
}

/** The open page on another of its tabs; on its first if it has no such tab. */
export function selectOrgManagerRouteTab(
  route: OrgManagerRoute,
  tab: OrgManagerTab,
): OrgManagerRoute {
  return "tab" in route
    ? parseOrgManagerRouteSegments([...formatPageSegments(route), tab])
    : route;
}

/** One version of the policy history that is showing. */
export function openOrgManagerPolicyVersion(
  route: OrgManagerRoute,
  stateHash: string,
): OrgManagerRoute {
  return "stateHash" in route ? { ...route, stateHash } : route;
}

/**
 * Where an open detail leads back to: a policy version to its history, and a
 * user, group, or grant to its section's list. Null where nothing is open.
 */
export function orgManagerParentRoute(
  route: OrgManagerRoute,
): OrgManagerRoute | null {
  const { policyStateHash, selectedGrantRef, selectedGroupId, selectedUserId } =
    readOrgManagerRouteSelection(route);
  if (policyStateHash !== null) {
    return selectOrgManagerRouteTab(route, "policy-history");
  }
  return selectedGrantRef || selectedGroupId || selectedUserId
    ? orgManagerSectionRoute(route.view)
    : null;
}

/**
 * What stays open when the organization is left. Its users, groups, grants, and
 * policy versions close; every organization has the same usage tabs.
 */
export function leaveOrgManagerOrganization(
  route: OrgManagerRoute,
): OrgManagerRoute {
  return route.view === "usage" ? route : orgManagerSectionRoute(route.view);
}

/**
 * The route without a user or group its organization does not have. An empty
 * list has not loaded, which says nothing about either.
 */
export function resolveOrgManagerRoute(
  route: OrgManagerRoute,
  loaded: {
    readonly groups: ReadonlyArray<{ readonly groupId: string }>;
    readonly users: ReadonlyArray<{ readonly userId: string }>;
  },
): OrgManagerRoute {
  const { groups, users } = loaded;
  const { selectedGroupId, selectedUserId } =
    readOrgManagerRouteSelection(route);
  const isGone =
    (selectedGroupId !== null &&
      groups.length > 0 &&
      resolveOrgManagerSelectedGroupId(selectedGroupId, groups) === null) ||
    (selectedUserId !== null &&
      resolveOrgManagerSelectedUserId(selectedUserId, users) === null);
  return isGone ? orgManagerSectionRoute(route.view) : route;
}

/** The selected user, unless a roster that has loaded does not have it. */
export function resolveOrgManagerSelectedUserId(
  selectedUserId: string | null,
  users: ReadonlyArray<{ readonly userId: string }>,
): string | null {
  return users.length === 0 ||
    users.some((user) => user.userId === selectedUserId)
    ? selectedUserId
    : null;
}

export function resolveOrgManagerSelectedGroupId(
  selectedGroupId: string | null,
  groups: ReadonlyArray<{ readonly groupId: string }>,
): string | null {
  return groups.some((group) => group.groupId === selectedGroupId)
    ? selectedGroupId
    : null;
}
