import { expect, test } from "bun:test";
import {
  areOrgManagerRoutesEqual,
  DEFAULT_ORG_MANAGER_ROUTE,
  formatOrgManagerRouteSegments,
  type OrgManagerRoute,
  parseOrgManagerRouteSegments,
  resolveOrgManagerRoute,
  resolveOrgManagerSelectedGroupId,
} from "./routes";

const groups = [{ groupId: "admins" }, { groupId: "members" }] as const;

const MENU_ROUTE: OrgManagerRoute = {
  policyHistory: null,
  selectedGrantRef: null,
  selectedGroupId: null,
  view: "menu",
};

test("org manager route preserves a valid selected group", () => {
  expect(resolveOrgManagerSelectedGroupId("members", groups)).toBe("members");
  expect(
    resolveOrgManagerRoute(
      {
        policyHistory: null,
        selectedGrantRef: null,
        selectedGroupId: "members",
        view: "grants",
      },
      groups,
    ),
  ).toEqual({
    policyHistory: null,
    selectedGrantRef: null,
    selectedGroupId: "members",
    view: "grants",
  });
});

test("org manager route keeps group selection empty until a group is selected", () => {
  expect(resolveOrgManagerSelectedGroupId(null, groups)).toBeNull();
  expect(resolveOrgManagerSelectedGroupId("missing", groups)).toBeNull();
  expect(resolveOrgManagerRoute(DEFAULT_ORG_MANAGER_ROUTE, groups)).toEqual({
    policyHistory: null,
    selectedGrantRef: null,
    selectedGroupId: null,
    view: "directory",
  });
});

test("org manager route keeps a pending group while groups are unavailable", () => {
  expect(resolveOrgManagerSelectedGroupId("admins", [])).toBeNull();
  expect(
    resolveOrgManagerRoute(
      {
        policyHistory: null,
        selectedGrantRef: null,
        selectedGroupId: "admins",
        view: "groups",
      },
      [],
    ),
  ).toEqual({
    policyHistory: null,
    selectedGrantRef: null,
    selectedGroupId: "admins",
    view: "groups",
  });
});

test("org manager base segments resolve to the section menu", () => {
  // The segment-less base route is the compact section menu; the roster now
  // carries an explicit "directory" segment so the two are distinguishable.
  expect(parseOrgManagerRouteSegments([])).toEqual(MENU_ROUTE);
  expect(parseOrgManagerRouteSegments(["nonsense"])).toEqual(MENU_ROUTE);
  expect(parseOrgManagerRouteSegments(["directory"])).toEqual(
    DEFAULT_ORG_MANAGER_ROUTE,
  );
  expect(formatOrgManagerRouteSegments(MENU_ROUTE)).toEqual([]);
  expect(formatOrgManagerRouteSegments(DEFAULT_ORG_MANAGER_ROUTE)).toEqual([
    "directory",
  ]);
});

test("org manager route segments preserve view and selected group", () => {
  expect(parseOrgManagerRouteSegments(["groups", "admins"])).toEqual({
    policyHistory: null,
    selectedGrantRef: null,
    selectedGroupId: "admins",
    view: "groups",
  });
  expect(parseOrgManagerRouteSegments(["grants", "groups", "admins"])).toEqual({
    policyHistory: null,
    selectedGrantRef: null,
    selectedGroupId: "admins",
    view: "grants",
  });
  expect(
    parseOrgManagerRouteSegments([
      "grants",
      "detail",
      "group",
      "admins",
      "container-1",
    ]),
  ).toEqual({
    policyHistory: null,
    selectedGrantRef: {
      containerId: "container-1",
      subjectId: "admins",
      subjectType: "group",
    },
    selectedGroupId: null,
    view: "grants",
  });

  expect(
    formatOrgManagerRouteSegments({
      policyHistory: null,
      selectedGrantRef: null,
      selectedGroupId: "admins",
      view: "groups",
    }),
  ).toEqual(["groups", "admins"]);
  expect(
    formatOrgManagerRouteSegments({
      policyHistory: null,
      selectedGrantRef: null,
      selectedGroupId: "admins",
      view: "grants",
    }),
  ).toEqual(["grants", "groups", "admins"]);
  expect(
    formatOrgManagerRouteSegments({
      policyHistory: null,
      selectedGrantRef: {
        containerId: "container-1",
        subjectId: "admins",
        subjectType: "group",
      },
      selectedGroupId: null,
      view: "grants",
    }),
  ).toEqual(["grants", "detail", "group", "admins", "container-1"]);
});

const ORGANIZATION_ROUTE: OrgManagerRoute = {
  ...DEFAULT_ORG_MANAGER_ROUTE,
  view: "organization",
};
const ADMINS_ROUTE: OrgManagerRoute = {
  ...DEFAULT_ORG_MANAGER_ROUTE,
  selectedGroupId: "admins",
  view: "groups",
};

test.each([
  [ORGANIZATION_ROUTE, ["organization"]],
  [ADMINS_ROUTE, ["groups", "admins"]],
])("policy history routes under %j", (page, segments) => {
  for (const [policyHistory, historySegments] of [
    [null, []],
    [{ stateHash: null }, ["policy-history"]],
    [{ stateHash: "state-1" }, ["policy-history", "state-1"]],
  ] as const) {
    const route = { ...page, policyHistory };
    const path = [...segments, ...historySegments];
    expect(formatOrgManagerRouteSegments(route)).toEqual(path);
    expect(parseOrgManagerRouteSegments(path)).toEqual(route);
  }
});

test("a page, its policy history, and each version are different routes", () => {
  const routes = [
    null,
    { stateHash: null },
    { stateHash: "a" },
    { stateHash: "b" },
  ].map((policyHistory) => ({ ...ORGANIZATION_ROUTE, policyHistory }));
  for (const [leftIndex, left] of routes.entries()) {
    for (const [rightIndex, right] of routes.entries()) {
      expect(areOrgManagerRoutesEqual(left, { ...right })).toBe(
        leftIndex === rightIndex,
      );
    }
  }
});

test("a group that is gone takes its open policy history with it", () => {
  const policyHistory = { stateHash: "state-1" };
  expect(
    resolveOrgManagerRoute(
      { ...ADMINS_ROUTE, policyHistory, selectedGroupId: "missing" },
      groups,
    ),
  ).toEqual({ ...ADMINS_ROUTE, selectedGroupId: null });
  expect(
    resolveOrgManagerRoute({ ...ADMINS_ROUTE, policyHistory }, groups),
  ).toEqual({ ...ADMINS_ROUTE, policyHistory });
});
