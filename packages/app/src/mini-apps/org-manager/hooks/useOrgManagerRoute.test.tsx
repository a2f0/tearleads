import { expect, test } from "bun:test";
import {
  useMiniAppRouteSegments,
  WindowStateProvider,
} from "@tearleads/windowing";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { AppNavigationTestProvider } from "../../../../test/helpers/appNavigationTestProvider";
import {
  createMiniApps,
  EmptyMiniApp,
} from "../../../../test/helpers/miniAppBusFixtures";
import { useOrgManagerRoute } from "./useOrgManagerRoute";

const groups = [{ groupId: "admins" }, { groupId: "members" }] as const;
const TEST_MINI_APPS = createMiniApps(EmptyMiniApp);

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

test("routed org manager opens on the section menu, not the roster", () => {
  const view = renderHook(() => useOrgManagerRoute({ groups }), {
    wrapper: RoutedWrapper,
  });

  expect(view.result.current.route.view).toBe("menu");

  act(() => {
    view.result.current.setView("grants");
  });

  expect(view.result.current.route.view).toBe("grants");
});

test("org manager route view changes preserve selected group", () => {
  const view = renderHook(() => useOrgManagerRoute({ groups }));

  expect(view.result.current.route).toEqual({
    policyHistory: null,
    selectedGrantRef: null,
    selectedGroupId: null,
    view: "directory",
  });

  act(() => {
    view.result.current.setSelectedGroupId("members");
  });
  act(() => {
    view.result.current.setView("grants");
  });

  expect(view.result.current.route).toEqual({
    policyHistory: null,
    selectedGrantRef: null,
    selectedGroupId: "members",
    view: "grants",
  });
  expect(view.result.current.selectedGroupIdRef.current).toBe("members");
});

test("org manager group route activates groups view", () => {
  const view = renderHook(() => useOrgManagerRoute({ groups }));

  act(() => {
    view.result.current.openGroupRoute("admins");
  });

  expect(view.result.current.route).toEqual({
    policyHistory: null,
    selectedGrantRef: null,
    selectedGroupId: "admins",
    view: "groups",
  });
});

test("org manager grant route activates grants view", () => {
  const view = renderHook(() => useOrgManagerRoute({ groups }));

  act(() => {
    view.result.current.openGrantRoute({
      containerId: "container-1",
      subjectId: "admins",
      subjectType: "group",
    });
  });

  expect(view.result.current.route).toEqual({
    policyHistory: null,
    selectedGrantRef: {
      containerId: "container-1",
      subjectId: "admins",
      subjectType: "group",
    },
    selectedGroupId: null,
    view: "grants",
  });
});

test.each([
  ["organization", null, ["organization"]],
  ["groups", "admins", ["groups", "admins"]],
] as const)(
  "a policy version of the %s page has its own path, and Back returns to the list",
  (view, groupId, page) => {
    const { result } = renderHook(
      () => ({
        orgManager: useOrgManagerRoute({ groups }),
        path: useMiniAppRouteSegments("org-manager"),
      }),
      { wrapper: RoutedWrapper },
    );
    act(() => {
      if (groupId) {
        result.current.orgManager.openGroupRoute(groupId);
      } else {
        result.current.orgManager.setView(view);
      }
    });
    act(() => {
      result.current.orgManager.openPolicyHistoryRoute(
        { stateHash: null },
        { replace: true },
      );
    });
    act(() => {
      result.current.orgManager.openPolicyHistoryRoute({
        stateHash: "state-1",
      });
    });

    expect(result.current.path.pathSegments).toEqual([
      ...page,
      "policy-history",
      "state-1",
    ]);
    expect(result.current.orgManager.route).toEqual({
      policyHistory: { stateHash: "state-1" },
      selectedGrantRef: null,
      selectedGroupId: groupId,
      view,
    });
    expect(result.current.path.canGoBack).toBe(true);
  },
);

test("leaving a page closes its policy history", () => {
  const { result } = renderHook(() => useOrgManagerRoute({ groups }));
  const openVersion = () =>
    act(() => {
      result.current.openPolicyHistoryRoute({ stateHash: "state-1" });
    });

  act(() => result.current.setView("organization"));
  openVersion();
  act(() => result.current.setView("groups"));
  expect(result.current.route.policyHistory).toBeNull();

  act(() => result.current.openGroupRoute("admins"));
  openVersion();
  act(() => result.current.setSelectedGroupId("members"));
  expect(result.current.route.policyHistory).toBeNull();
});

// The directory reset clears the selected group whenever the database or the
// session settles, which must not close a linked organization version.
test("clearing the selected group keeps the organization's policy history", () => {
  const { result } = renderHook(() => useOrgManagerRoute({ groups }));
  act(() => result.current.setView("organization"));
  act(() => {
    result.current.openPolicyHistoryRoute({ stateHash: "state-1" });
  });
  act(() => result.current.setSelectedGroupId(null));

  expect(result.current.route.policyHistory).toEqual({ stateHash: "state-1" });
});
