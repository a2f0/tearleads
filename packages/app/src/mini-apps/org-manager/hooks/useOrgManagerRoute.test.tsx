import { afterEach, expect, test } from "bun:test";
import {
  useMiniAppRouteSegments,
  WindowStateProvider,
} from "@tearleads/windowing";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { AppNavigationTestProvider } from "../../../../test/helpers/appNavigationTestProvider";
import {
  createMiniApps,
  EmptyMiniApp,
} from "../../../../test/helpers/miniAppBusFixtures";
import { useOrgManagerRoute } from "./useOrgManagerRoute";

type RouteParams = Parameters<typeof useOrgManagerRoute>[0];

const LOADED: RouteParams = {
  directory: { users: [{ userId: "ada" }, { userId: "grace" }] },
  groups: [{ groupId: "admins" }, { groupId: "members" }],
};
const TEST_MINI_APPS = createMiniApps(EmptyMiniApp);

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

function RoutedWrapper({ children }: { children: ReactNode }) {
  return (
    <WindowStateProvider>
      <AppNavigationTestProvider
        mode="routed"
        launcher={{ apps: TEST_MINI_APPS }}
      >
        {children}
      </AppNavigationTestProvider>
    </WindowStateProvider>
  );
}

type Route = ReturnType<typeof useOrgManagerRoute>;

const closeGroup = (route: Route) => route.selectGroup(null);
const closeUser = (route: Route) => route.selectUser(null);

/** Org Manager's route in the routed shell, with its path and Back. */
function renderRoute(initialProps: RouteParams = LOADED) {
  const { rerender, result } = renderHook(
    (params: RouteParams) => ({
      path: useMiniAppRouteSegments("org-manager"),
      route: useOrgManagerRoute(params),
    }),
    { initialProps, wrapper: RoutedWrapper },
  );
  return {
    back: () => act(() => result.current.path.goBack()),
    navigate: (go: (route: Route) => void): readonly string[] => {
      act(() => go(result.current.route));
      return result.current.path.pathSegments;
    },
    path: () => result.current.path.pathSegments,
    rerender,
    route: () => result.current.route,
  };
}

test("outside the routed shell, the roster shows and details still open", () => {
  const { result } = renderHook(() => useOrgManagerRoute(LOADED));
  expect(result.current.route).toEqual({ userId: null, view: "directory" });

  act(() => result.current.selectUser("ada"));
  expect(result.current.selectedUserId).toBe("ada");
  expect(result.current.hasOpenDetail).toBe(true);

  act(() => result.current.closeDetail());
  expect(result.current.selectedUserId).toBeNull();
  expect(result.current.hasOpenDetail).toBe(false);
});

test("a user, a group, and a grant each open at their own path", () => {
  const view = renderRoute();
  expect(view.navigate((route) => route.selectUser("ada"))).toEqual([
    "directory",
    "ada",
  ]);
  expect(view.navigate((route) => route.selectGroup("admins"))).toEqual([
    "groups",
    "admins",
  ]);
  expect(
    view.navigate((route) =>
      route.openGrantRoute({
        containerId: "container-1",
        subjectId: "admins",
        subjectType: "group",
      }),
    ),
  ).toEqual(["grants", "detail", "group", "admins", "container-1"]);

  view.back();
  expect(view.path()).toEqual(["groups", "admins"]);
  view.back();
  expect(view.path()).toEqual(["directory", "ada"]);
});

test("a load that finishes before the next render reads the new selection", () => {
  const view = renderRoute();
  act(() => {
    view.route().selectUser("ada");
    expect(view.route().selectedUserIdRef.current).toBe("ada");
    view.route().selectGroup("admins");
    expect(view.route().selectedUserIdRef.current).toBeNull();
    expect(view.route().selectedGroupIdRef.current).toBe("admins");
  });
});

test("Back leaves a page instead of retracing its tabs", () => {
  const view = renderRoute();
  view.navigate((route) => route.setView("directory"));
  view.navigate((route) => route.selectUser("ada"));
  view.navigate((route) => route.selectTab("groups"));
  expect(view.navigate((route) => route.selectTab("grants"))).toEqual([
    "directory",
    "ada",
    "grants",
  ]);
  view.back();
  expect(view.path()).toEqual(["directory"]);
});

test.each([
  ["organization", null, ["organization"]],
  ["groups", "admins", ["groups", "admins"]],
] as const)(
  "a policy version of the %s page has its own path, and Back returns to the list",
  (section, groupId, page) => {
    const view = renderRoute();
    view.navigate((route) =>
      groupId ? route.selectGroup(groupId) : route.setView(section),
    );
    view.navigate((route) => route.selectTab("policy-history"));
    expect(
      view.navigate((route) => route.openPolicyVersion("state-1")),
    ).toEqual([...page, "policy-history", "state-1"]);
    expect(view.route().policyStateHash).toBe("state-1");

    // Leaving the version by a tab is a step Back returns from.
    expect(view.navigate((route) => route.selectTab("policy-history"))).toEqual(
      [...page, "policy-history"],
    );
    view.back();
    expect(view.path()).toEqual([...page, "policy-history", "state-1"]);
    view.back();
    expect(view.path()).toEqual([...page, "policy-history"]);
  },
);

test("a section opens with nothing left open in it", () => {
  const view = renderRoute();
  view.navigate((route) => route.selectUser("ada"));
  expect(view.navigate((route) => route.setView("groups"))).toEqual(["groups"]);
  expect(view.navigate((route) => route.setView("directory"))).toEqual([
    "directory",
  ]);
});

test.each([
  ["user", ["directory", "missing", "grants"], ["directory"]],
  ["group", ["groups", "missing", "policy-history"], ["groups"]],
] as const)(
  "a linked %s waits for the organization to load, then closes if it is gone",
  (kind, linked, closed) => {
    const view = renderRoute({ directory: null, groups: [] });
    view.navigate((route) =>
      kind === "user"
        ? route.selectUser("missing")
        : route.selectGroup("missing"),
    );
    view.navigate((route) =>
      route.selectTab(kind === "user" ? "grants" : "policy-history"),
    );
    expect(view.path()).toEqual(linked);

    view.rerender(LOADED);
    expect(view.path()).toEqual(closed);
  },
);

test.each([
  [
    "user",
    (route: ReturnType<typeof useOrgManagerRoute>) => route.selectUser("ada"),
    "directory",
  ],
  [
    "group",
    (route: ReturnType<typeof useOrgManagerRoute>) =>
      route.selectGroup("admins"),
    "groups",
  ],
] as const)(
  "leaving an organization closes its %s, and Back does not reopen it",
  (_kind, open, section) => {
    const view = renderRoute();
    view.navigate((route) => route.setView("usage"));
    view.navigate(open);
    expect(view.navigate((route) => route.closeOrganizationDetails())).toEqual([
      section,
    ]);
    view.back();
    expect(view.path()).toEqual(["usage"]);
  },
);

test.each([
  ["group", (route: Route) => route.selectGroup("admins"), closeGroup],
  ["user", (route: Route) => route.selectUser("ada"), closeUser],
])(
  "Back does not lead to a %s that was closed as gone",
  (_kind, open, close) => {
    const view = renderRoute();
    view.navigate((route) => route.setView("usage"));
    view.navigate(open);
    view.navigate(close);
    view.back();
    expect(view.path()).toEqual(["usage"]);
  },
);

test("closing a detail replaces it, so Back cannot lead into it again", () => {
  const view = renderRoute();
  view.navigate((route) => route.setView("usage"));
  view.navigate((route) => route.selectUser("ada"));
  expect(view.navigate((route) => route.closeDetail())).toEqual(["directory"]);
  view.back();
  expect(view.path()).toEqual(["usage"]);
});
