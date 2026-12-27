import { expect, test } from "bun:test";
import {
  MiniAppRouteSegmentsProvider,
  type MiniAppRouteSetOptions,
} from "@tearleads/windowing";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import {
  formatIdentityManagerRouteSegments,
  parseIdentityManagerRouteSegments,
} from "./routes";
import { useIdentityManagerRoute } from "./useIdentityManagerRoute";

test("identity manager base and unknown routes resolve to the section menu", () => {
  expect(parseIdentityManagerRouteSegments([])).toBe("menu");
  expect(parseIdentityManagerRouteSegments(["unknown"])).toBe("menu");
  expect(formatIdentityManagerRouteSegments("menu")).toEqual([]);
});

test("identity manager routes preserve each section", () => {
  for (const view of [
    "general",
    "recovery-key",
    "pin-lock",
    "two-factor",
    "devices",
    "active-sessions",
    "local-data",
    "delete-account",
  ] as const) {
    expect(parseIdentityManagerRouteSegments([view])).toBe(view);
    expect(formatIdentityManagerRouteSegments(view)).toEqual([view]);
  }
});

test("identity-manager route updates forward the replace option", () => {
  const updates: Array<{
    options: MiniAppRouteSetOptions | undefined;
    segments: ReadonlyArray<string>;
  }> = [];
  const setPathSegments = (
    segments: ReadonlyArray<string>,
    options?: MiniAppRouteSetOptions,
  ) => updates.push({ options, segments });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(
      MiniAppRouteSegmentsProvider,
      {
        appId: "identity-manager",
        canGoBack: false,
        goBack: () => {},
        pathSegments: ["pin-lock"],
        setPathSegments,
        windowId: "window-1",
      },
      children,
    );
  const view = renderHook(useIdentityManagerRoute, { wrapper });

  act(() => view.result.current.setView("general", { replace: true }));

  expect(view.result.current.view).toBe("pin-lock");
  expect(updates).toEqual([
    { options: { replace: true }, segments: ["general"] },
  ]);
});
