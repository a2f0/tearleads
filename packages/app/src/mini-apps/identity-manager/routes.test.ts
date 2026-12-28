import { afterEach, expect, test } from "bun:test";
import {
  MiniAppRouteSegmentsProvider,
  type MiniAppRouteSetOptions,
} from "@tearleads/windowing";
import { act, cleanup, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import {
  formatIdentityManagerRouteSegments,
  type IdentityManagerRoute,
  parseIdentityManagerRouteSegments,
} from "./routes";
import { useIdentityManagerRoute } from "./useIdentityManagerRoute";

afterEach(cleanup);

const PAGES: ReadonlyArray<[ReadonlyArray<string>, IdentityManagerRoute]> = [
  [[], { view: "menu" }],
  [["general"], { view: "general" }],
  [["recovery-key"], { tab: "backup", view: "recovery-key" }],
  [["recovery-key", "recovery"], { tab: "recovery", view: "recovery-key" }],
  [["pin-lock"], { view: "pin-lock" }],
  [["two-factor"], { view: "two-factor" }],
  [["devices"], { view: "devices" }],
  [["active-sessions"], { sessionId: null, view: "active-sessions" }],
  [["active-sessions", "s-1"], { sessionId: "s-1", view: "active-sessions" }],
  [["local-data"], { view: "local-data" }],
  [["delete-account"], { view: "delete-account" }],
];

test.each(PAGES)("the path %j names one page", (segments, route) => {
  expect(parseIdentityManagerRouteSegments(segments)).toEqual(route);
  expect(formatIdentityManagerRouteSegments(route)).toEqual(segments);
});

test.each([
  [["unknown"], { view: "menu" }],
  [["recovery-key", "unknown"], { tab: "backup", view: "recovery-key" }],
  [["general", "unknown"], { view: "general" }],
])("the path %j opens the nearest page", (segments, route) => {
  expect(parseIdentityManagerRouteSegments(segments)).toEqual(
    route as IdentityManagerRoute,
  );
});

type Navigation = ReturnType<typeof useIdentityManagerRoute>;

/** Runs one action at a path, and returns how it changed the path. */
function navigateFrom(
  pathSegments: ReadonlyArray<string>,
  go: (navigation: Navigation) => void,
) {
  const updates: Array<{
    options: MiniAppRouteSetOptions | undefined;
    segments: ReadonlyArray<string>;
  }> = [];
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(
      MiniAppRouteSegmentsProvider,
      {
        appId: "identity-manager",
        canGoBack: false,
        goBack: () => {},
        pathSegments,
        setPathSegments: (segments, options) =>
          updates.push({ options, segments }),
        windowId: "window-1",
      },
      children,
    );
  const view = renderHook(useIdentityManagerRoute, { wrapper });
  act(() => go(view.result.current));
  return updates;
}

test("opening a session adds a step for Back", () => {
  const updates = navigateFrom(["active-sessions"], (route) =>
    route.openSession("s-1"),
  );
  expect(updates).toEqual([
    { options: {}, segments: ["active-sessions", "s-1"] },
  ]);
});

test.each<[string, string[], (route: Navigation) => void, string[]]>([
  [
    "closing a session",
    ["active-sessions", "s-1"],
    (route) => route.closeSession(),
    ["active-sessions"],
  ],
  [
    "another recovery key tab",
    ["recovery-key"],
    (route) => route.selectRecoveryKeyTab("recovery"),
    ["recovery-key", "recovery"],
  ],
  [
    "a section that asks to",
    ["pin-lock"],
    (route) => route.setView("general", { replace: true }),
    ["general"],
  ],
])("%s replaces the path", (_name, from, go, segments) => {
  expect(navigateFrom(from, go)).toEqual([
    { options: { replace: true }, segments },
  ]);
});
