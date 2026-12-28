import { expect, test } from "bun:test";
import {
  areOrgManagerRoutesEqual,
  DEFAULT_ORG_MANAGER_ROUTE,
  formatOrgManagerRouteSegments,
  leaveOrgManagerOrganization,
  type OrgManagerRoute,
  openOrgManagerPolicyVersion,
  orgManagerParentRoute,
  parseOrgManagerRouteSegments,
  resolveOrgManagerRoute,
  resolveOrgManagerSelectedGroupId,
  selectOrgManagerRouteTab,
} from "./routes";

const LOADED = {
  groups: [{ groupId: "admins" }, { groupId: "members" }],
  users: [{ userId: "ada" }],
};
const NOT_LOADED = { groups: [], users: [] };

/** Every kind of page, by its path, with where its Back leads. */
const PAGES: readonly [
  segments: readonly string[],
  route: OrgManagerRoute,
  parent: readonly string[] | null,
][] = [
  [[], { view: "menu" }, null],
  [["billing"], { view: "billing" }, null],
  [["directory"], { userId: null, view: "directory" }, null],
  [
    ["directory", "ada"],
    { tab: "profile", userId: "ada", view: "directory" },
    ["directory"],
  ],
  [
    ["directory", "ada", "groups"],
    { tab: "groups", userId: "ada", view: "directory" },
    ["directory"],
  ],
  [
    ["directory", "ada", "grants"],
    { tab: "grants", userId: "ada", view: "directory" },
    ["directory"],
  ],
  [["groups"], { groupId: null, view: "groups" }, null],
  [
    ["groups", "admins"],
    { groupId: "admins", tab: "members", view: "groups" },
    ["groups"],
  ],
  [
    ["groups", "admins", "grants"],
    { groupId: "admins", tab: "grants", view: "groups" },
    ["groups"],
  ],
  [
    ["groups", "admins", "policy-history"],
    {
      groupId: "admins",
      stateHash: null,
      tab: "policy-history",
      view: "groups",
    },
    ["groups"],
  ],
  [
    ["groups", "admins", "policy-history", "state-1"],
    {
      groupId: "admins",
      stateHash: "state-1",
      tab: "policy-history",
      view: "groups",
    },
    ["groups", "admins", "policy-history"],
  ],
  [["grants"], { grantRef: null, view: "grants" }, null],
  [
    ["grants", "detail", "group", "admins", "container-1"],
    {
      grantRef: {
        containerId: "container-1",
        subjectId: "admins",
        subjectType: "group",
      },
      view: "grants",
    },
    ["grants"],
  ],
  [["organization"], { tab: "profile", view: "organization" }, null],
  [
    ["organization", "policy-history"],
    { stateHash: null, tab: "policy-history", view: "organization" },
    null,
  ],
  [
    ["organization", "policy-history", "state-1"],
    { stateHash: "state-1", tab: "policy-history", view: "organization" },
    ["organization", "policy-history"],
  ],
  [["usage"], { tab: "synced", view: "usage" }, null],
  [["usage", "device"], { tab: "device", view: "usage" }, null],
  [
    ["usage", "pending-deletion"],
    { tab: "pending-deletion", view: "usage" },
    null,
  ],
];

test.each(PAGES)("the path %j names one page", (segments, route, parent) => {
  expect(parseOrgManagerRouteSegments(segments)).toEqual(route);
  expect(formatOrgManagerRouteSegments(route)).toEqual(segments);
  const back = orgManagerParentRoute(route);
  expect(back && formatOrgManagerRouteSegments(back)).toEqual(parent);
});

test("no two pages are the same route", () => {
  for (const [leftIndex, [, left]] of PAGES.entries()) {
    for (const [rightIndex, [, right]] of PAGES.entries()) {
      expect(areOrgManagerRoutesEqual(left, { ...right })).toBe(
        leftIndex === rightIndex,
      );
    }
  }
});

test.each([
  [["nonsense"], []],
  [["menu"], []],
  [["billing", "nonsense"], ["billing"]],
  [
    ["directory", "ada", "nonsense"],
    ["directory", "ada"],
  ],
  [
    ["groups", "admins", "members"],
    ["groups", "admins"],
  ],
  [
    ["groups", "admins", "nonsense", "state-1"],
    ["groups", "admins"],
  ],
  [["grants", "detail", "nonsense", "admins", "container-1"], ["grants"]],
  [["grants", "detail", "group", "admins"], ["grants"]],
  [["usage", "nonsense"], ["usage"]],
])("the path %j opens %j", (segments, opened) => {
  expect(
    formatOrgManagerRouteSegments(parseOrgManagerRouteSegments(segments)),
  ).toEqual(opened);
});

test("a tab opens on the page it belongs to", () => {
  const user = parseOrgManagerRouteSegments(["directory", "ada"]);
  const version = parseOrgManagerRouteSegments([
    "groups",
    "admins",
    "policy-history",
    "state-1",
  ]);
  const path = (route: OrgManagerRoute) => formatOrgManagerRouteSegments(route);
  expect(path(selectOrgManagerRouteTab(user, "grants"))).toEqual([
    "directory",
    "ada",
    "grants",
  ]);
  // Another page's tab, and a section without tabs.
  expect(path(selectOrgManagerRouteTab(user, "device"))).toEqual([
    "directory",
    "ada",
  ]);
  expect(selectOrgManagerRouteTab({ view: "billing" }, "device")).toEqual({
    view: "billing",
  });
  // Leaving a version, for its history or for another tab, closes it.
  expect(path(selectOrgManagerRouteTab(version, "policy-history"))).toEqual([
    "groups",
    "admins",
    "policy-history",
  ]);
  expect(path(selectOrgManagerRouteTab(version, "grants"))).toEqual([
    "groups",
    "admins",
    "grants",
  ]);
});

test("a policy version opens only from a policy history", () => {
  const profile = parseOrgManagerRouteSegments(["organization"]);
  expect(openOrgManagerPolicyVersion(profile, "state-1")).toBe(profile);
  expect(
    formatOrgManagerRouteSegments(
      openOrgManagerPolicyVersion(
        parseOrgManagerRouteSegments(["organization", "policy-history"]),
        "state-1",
      ),
    ),
  ).toEqual(["organization", "policy-history", "state-1"]);
});

test.each([
  ["groups", ["groups", "missing", "policy-history", "state-1"]],
  ["directory", ["directory", "missing", "grants"]],
])("a detail missing from %s closes once that has loaded", (view, segments) => {
  const route = parseOrgManagerRouteSegments(segments);
  expect(resolveOrgManagerRoute(route, NOT_LOADED)).toBe(route);
  expect(
    formatOrgManagerRouteSegments(resolveOrgManagerRoute(route, LOADED)),
  ).toEqual([view]);
});

test.each([
  [["groups", "admins", "grants"]],
  [["directory", "ada", "groups"]],
  [["organization", "policy-history", "state-1"]],
])("%j stays open while the organization has it", (segments) => {
  const route = parseOrgManagerRouteSegments(segments);
  expect(resolveOrgManagerRoute(route, LOADED)).toBe(route);
});

test("the selected group is one the organization has", () => {
  expect(resolveOrgManagerSelectedGroupId("members", LOADED.groups)).toBe(
    "members",
  );
  expect(resolveOrgManagerSelectedGroupId("missing", LOADED.groups)).toBeNull();
  expect(resolveOrgManagerSelectedGroupId(null, LOADED.groups)).toBeNull();
  expect(resolveOrgManagerSelectedGroupId("admins", [])).toBeNull();
});

test.each([
  [["directory", "ada", "grants"], ["directory"]],
  [["groups", "admins"], ["groups"]],
  [["grants", "detail", "user", "ada", "container-1"], ["grants"]],
  [["organization", "policy-history", "state-1"], ["organization"]],
  [
    ["usage", "device"],
    ["usage", "device"],
  ],
])("leaving an organization at %j leaves %j open", (segments, left) => {
  expect(
    formatOrgManagerRouteSegments(
      leaveOrgManagerOrganization(parseOrgManagerRouteSegments(segments)),
    ),
  ).toEqual(left);
});

test("a window opens on the roster", () => {
  expect(formatOrgManagerRouteSegments(DEFAULT_ORG_MANAGER_ROUTE)).toEqual([
    "directory",
  ]);
});
