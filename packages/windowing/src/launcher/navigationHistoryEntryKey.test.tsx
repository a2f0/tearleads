import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { WindowStateProvider } from "../window/WindowStateProvider";
import {
  LauncherNavigationProvider,
  useLauncherNavigationActions,
  useLauncherNavigationState,
  useMiniAppRouteSegments,
} from "./LauncherNavigationProvider";
import type { LauncherDefinition } from "./launcherDefinition";

const EmptyApp = () => null;

const TEST_DEFINITION: LauncherDefinition<"explorer" | "search"> = {
  apps: {
    explorer: { createComponent: () => EmptyApp, title: "Explorer" },
    search: { createComponent: () => EmptyApp, title: "Search" },
  },
  homeAppId: "explorer",
};

interface BrowserHistoryRecord {
  readonly path: string;
  readonly state: unknown;
}

function installBrowserHistoryHarness(initialPath: string) {
  const happyDomWindow = window as typeof window & {
    happyDOM?: { setURL: (url: string) => void };
  };
  const originalBack = window.history.back;
  const originalForward = window.history.forward;
  const originalPushState = window.history.pushState;
  const originalReplaceState = window.history.replaceState;

  const stack: BrowserHistoryRecord[] = [{ path: initialPath, state: null }];
  let index = 0;

  const syncLocation = (record: BrowserHistoryRecord) => {
    happyDomWindow.happyDOM?.setURL(`http://localhost${record.path}`);
    originalReplaceState.call(window.history, record.state, "", record.path);
  };

  syncLocation(stack[0] as BrowserHistoryRecord);

  window.history.pushState = function pushStateHarness(
    data: unknown,
    _unused: string,
    url?: string | URL | null,
  ) {
    const nextPath =
      typeof url === "string"
        ? url
        : url instanceof URL
          ? url.pathname
          : window.location.pathname;
    stack.splice(index + 1);
    stack.push({ path: nextPath, state: structuredClone(data) });
    index = stack.length - 1;
    syncLocation(stack[index] as BrowserHistoryRecord);
  };

  window.history.replaceState = function replaceStateHarness(
    data: unknown,
    _unused: string,
    url?: string | URL | null,
  ) {
    const nextPath =
      typeof url === "string"
        ? url
        : url instanceof URL
          ? url.pathname
          : window.location.pathname;
    stack[index] = { path: nextPath, state: structuredClone(data) };
    syncLocation(stack[index] as BrowserHistoryRecord);
  };

  window.history.back = function backHarness() {
    if (index <= 0) {
      return;
    }
    index -= 1;
    const target = stack[index] as BrowserHistoryRecord;
    syncLocation(target);
    window.dispatchEvent(
      new PopStateEvent("popstate", { state: target.state }),
    );
  };

  window.history.forward = function forwardHarness() {
    if (index >= stack.length - 1) {
      return;
    }
    index += 1;
    const target = stack[index] as BrowserHistoryRecord;
    syncLocation(target);
    window.dispatchEvent(
      new PopStateEvent("popstate", { state: target.state }),
    );
  };

  return {
    restore: () => {
      window.history.back = originalBack;
      window.history.forward = originalForward;
      window.history.pushState = originalPushState;
      window.history.replaceState = originalReplaceState;
      happyDomWindow.happyDOM?.setURL("http://localhost/");
      window.history.replaceState(null, "", "/");
    },
  };
}

afterEach(() => {
  cleanup();
});

function Probe() {
  const { goBack, goForward, openMiniApp } = useLauncherNavigationActions();
  const { historyEntryKey, route } = useLauncherNavigationState();
  const explorerRoute = useMiniAppRouteSegments("explorer");
  const searchRoute = useMiniAppRouteSegments("search");

  return (
    <div>
      <button
        onClick={() =>
          openMiniApp({
            appId: "search",
            pathSegments: [],
          })
        }
        type="button"
      >
        Open Search
      </button>
      <button
        onClick={() =>
          searchRoute.setPathSegments(["containers", "folder-1"], {
            replace: true,
          })
        }
        type="button"
      >
        Replace Search Folder
      </button>
      <button
        onClick={() =>
          openMiniApp({
            appId: "explorer",
            pathSegments: ["containers", "folder-1", "documents", "doc-1"],
          })
        }
        type="button"
      >
        Open Document
      </button>
      <button onClick={goBack} type="button">
        Back
      </button>
      <button onClick={goForward} type="button">
        Forward
      </button>
      <output data-testid="app">{route.appId ?? "home"}</output>
      <output data-testid="nav-key">{historyEntryKey ?? "null"}</output>
      <output data-testid="explorer-key">
        {explorerRoute.historyEntryKey ?? "null"}
      </output>
      <output data-testid="search-key">
        {searchRoute.historyEntryKey ?? "null"}
      </output>
    </div>
  );
}

describe("LauncherNavigationProvider historyEntryKey", () => {
  test("issues fresh keys on push, preserves keys on replace, and restores exact keys across Back and Forward", async () => {
    const harness = installBrowserHistoryHarness("/");
    try {
      const view = render(
        <WindowStateProvider>
          <LauncherNavigationProvider
            definition={TEST_DEFINITION}
            mode="routed"
          >
            <Probe />
          </LauncherNavigationProvider>
        </WindowStateProvider>,
      );

      // Home app at "/" receives the initial routed history entry key;
      // inactive apps read null.
      const homeKey = view.getByTestId("nav-key").textContent ?? "";
      expect(homeKey).not.toBe("null");
      expect(view.getByTestId("explorer-key").textContent).toBe(homeKey);
      expect(view.getByTestId("search-key").textContent).toBe("null");

      // Pushing Search creates a distinct entry key.
      fireEvent.click(view.getByRole("button", { name: "Open Search" }));
      const firstSearchKey = view.getByTestId("search-key").textContent ?? "";
      expect(firstSearchKey).not.toBe("null");
      expect(firstSearchKey).not.toBe(homeKey);
      expect(view.getByTestId("explorer-key").textContent).toBe("null");

      // Replacing Search path segments keeps the exact same entry key.
      fireEvent.click(
        view.getByRole("button", { name: "Replace Search Folder" }),
      );
      expect(view.getByTestId("search-key").textContent).toBe(firstSearchKey);

      // Drilling into an Explorer document pushes a fresh entry key.
      fireEvent.click(view.getByRole("button", { name: "Open Document" }));
      const documentKey = view.getByTestId("explorer-key").textContent ?? "";
      expect(documentKey).not.toBe("null");
      expect(documentKey).not.toBe(firstSearchKey);
      expect(view.getByTestId("search-key").textContent).toBe("null");

      // Back -> Forward -> Back restores the exact entry keys every time.
      act(() => {
        fireEvent.click(view.getByRole("button", { name: "Back" }));
      });
      await waitFor(() => {
        expect(view.getByTestId("search-key").textContent).toBe(firstSearchKey);
      });

      act(() => {
        fireEvent.click(view.getByRole("button", { name: "Forward" }));
      });
      await waitFor(() => {
        expect(view.getByTestId("explorer-key").textContent).toBe(documentKey);
      });

      act(() => {
        fireEvent.click(view.getByRole("button", { name: "Back" }));
      });
      await waitFor(() => {
        expect(view.getByTestId("search-key").textContent).toBe(firstSearchKey);
      });

      // Returning to Explorer and pushing a brand-new Search entry creates a
      // separate entry key, leaving the earlier Search entry distinct in history.
      act(() => {
        fireEvent.click(view.getByRole("button", { name: "Forward" }));
      });
      await waitFor(() => {
        expect(view.getByTestId("explorer-key").textContent).toBe(documentKey);
      });
      fireEvent.click(view.getByRole("button", { name: "Open Search" }));
      const secondSearchKey = view.getByTestId("search-key").textContent ?? "";
      expect(secondSearchKey).not.toBe("null");
      expect(secondSearchKey).not.toBe(firstSearchKey);
      expect(secondSearchKey).not.toBe(documentKey);
    } finally {
      harness.restore();
    }
  });

  test("returns null in windowed mode without mutating window.history.state", () => {
    const harness = installBrowserHistoryHarness("/app/search");
    try {
      window.history.replaceState({ host: "preserved" }, "", "/app/search");
      const view = render(
        <WindowStateProvider>
          <LauncherNavigationProvider
            definition={TEST_DEFINITION}
            mode="windowed"
          >
            <Probe />
          </LauncherNavigationProvider>
        </WindowStateProvider>,
      );

      expect(view.getByTestId("nav-key").textContent).toBe("null");
      expect(view.getByTestId("search-key").textContent).toBe("null");
      expect(window.history.state).toEqual({ host: "preserved" });
    } finally {
      harness.restore();
    }
  });

  test("backfills and persists a key when popping a legacy entry that has a cursor but no entry key", async () => {
    const harness = installBrowserHistoryHarness("/app/search");
    try {
      // Seed entry 0 with a navigation cursor + custom host state, without an entry key.
      window.history.replaceState(
        {
          __tearleadsAppNavigation: { entries: 2, index: 0 },
          host: "kept",
        },
        "",
        "/app/search",
      );
      window.history.pushState(
        {
          __tearleadsAppNavigation: { entries: 2, index: 1 },
          __tearleadsAppNavigationEntryKey: "entry-doc-1",
        },
        "",
        "/app/explorer/containers/folder-1/documents/doc-1",
      );

      const view = render(
        <WindowStateProvider>
          <LauncherNavigationProvider
            definition={TEST_DEFINITION}
            mode="routed"
          >
            <Probe />
          </LauncherNavigationProvider>
        </WindowStateProvider>,
      );
      expect(view.getByTestId("explorer-key").textContent).toBe("entry-doc-1");

      // Pop back onto entry 0 (has cursor, no entry key).
      act(() => {
        fireEvent.click(view.getByRole("button", { name: "Back" }));
      });
      await waitFor(() => {
        expect(view.getByTestId("app").textContent).toBe("search");
      });
      const backfilledKey = view.getByTestId("search-key").textContent ?? "";
      expect(backfilledKey).not.toBe("null");
      expect(backfilledKey).not.toBe("entry-doc-1");
      expect(window.history.state).toEqual({
        __tearleadsAppNavigation: { entries: 2, index: 0 },
        __tearleadsAppNavigationEntryKey: backfilledKey,
        host: "kept",
      });

      // Forward -> Back preserves that exact backfilled key.
      act(() => {
        fireEvent.click(view.getByRole("button", { name: "Forward" }));
      });
      await waitFor(() => {
        expect(view.getByTestId("explorer-key").textContent).toBe(
          "entry-doc-1",
        );
      });
      act(() => {
        fireEvent.click(view.getByRole("button", { name: "Back" }));
      });
      await waitFor(() => {
        expect(view.getByTestId("search-key").textContent).toBe(backfilledKey);
      });
    } finally {
      harness.restore();
    }
  });
});
