import { afterEach, expect, test } from "bun:test";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { openSystemMonitor } from "../../../test/helpers/openSystemMonitor";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  getPaneStatusText,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../test/helpers/pane/paneTestUtils";
import { PaneWindowingTestProvider } from "../../../test/helpers/pane/paneWindowingTestProvider";
import {
  DeveloperModeProvider,
  developerModeStorageKey,
} from "../../providers/developer-mode/DeveloperModeProvider";
import { DualPaneProvider, PaneSideProvider } from "../../shell/pane/dual-pane";
import { PaneProvider } from "../../shell/pane/runtime/PaneProvider";
import { Pane } from "../../shell/pane/shell/Pane";
import { systemMonitorModeStorageKey } from "./systemMonitorMode";

afterEach(async () => {
  await cleanupPaneTestEnvironment();
  window.history.replaceState(null, "", "/");
}, MOCK_SERVER_RESET_TIMEOUT_MS);

// renderPane() mounts the left pane, so the persisted mode lands under this key.
const MODE_KEY = systemMonitorModeStorageKey("left");
const DEVELOPER_MODE_KEY = developerModeStorageKey();

function spyPushState(onPush: (url: string | URL | null | undefined) => void) {
  const originalPushState = window.history.pushState;
  window.history.pushState = function pushStateSpy(
    data: unknown,
    unused: string,
    url?: string | URL | null,
  ) {
    onPush(url);
    return originalPushState.call(window.history, data, unused, url);
  };
  return () => {
    window.history.pushState = originalPushState;
  };
}

function renderRoutedPane({
  autoProvisionIdentity = false,
}: {
  autoProvisionIdentity?: boolean;
} = {}) {
  window.history.replaceState(null, "", "/");

  // Layout mounts the app's layout and the developer-mode provider above the
  // panes in production, so this routed harness mirrors that composition.
  return render(
    <PaneWindowingTestProvider navigationMode="routed">
      <DeveloperModeProvider>
        <DualPaneProvider>
          <PaneSideProvider side="left">
            <PaneProvider
              hostConfig={createTestHostConfig({ autoProvisionIdentity })}
            >
              <Pane className="pane" routedVisible />
            </PaneProvider>
          </PaneSideProvider>
        </DualPaneProvider>
      </DeveloperModeProvider>
    </PaneWindowingTestProvider>,
  );
}

function openRoutedMiniAppLink(
  view: ReturnType<typeof renderRoutedPane>,
  name: string,
) {
  // The routed nav rail defaults to collapsed, so open it (when it isn't
  // already) before reaching the app links it hosts.
  const expandRail = view.queryByRole("button", {
    name: "Expand navigation rail",
  });
  if (expandRail) {
    fireEvent.click(expandRail);
  } else {
    fireEvent.click(view.getByRole("button", { name: "Menu" }));
  }
  fireEvent.click(view.getByRole("link", { name }));
}

function forceRoutedTier(tier: "mobile" | "tablet"): () => void {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    addEventListener: () => {},
    addListener: () => {},
    dispatchEvent: () => false,
    matches: tier === "tablet" && query.includes("min-width"),
    media: query,
    onchange: null,
    removeEventListener: () => {},
    removeListener: () => {},
  })) as unknown as typeof window.matchMedia;

  return () => {
    window.matchMedia = originalMatchMedia;
  };
}

test("home pane hides the monitor inline and keeps it out of the tray", () => {
  const view = renderPane({ pinSystemMonitor: false });

  expect(view.container.querySelector(".pane-content")).toBeNull();
  expect(view.container.querySelector(".window")).toBeNull();
  expect(view.queryByRole("button", { name: "System Monitor" })).toBeNull();

  view.unmount();
});

test("Start menu opens a window with Logs and Status tabs", async () => {
  const view = renderPane({ pinSystemMonitor: false });

  openSystemMonitor(view);

  const logsTab = await view.findByRole("tab", { name: "Logs" });
  expect(logsTab.getAttribute("aria-selected")).toBe("true");
  expect(view.getByRole("tab", { name: "Status" })).toBeTruthy();
  expect(view.queryByRole("tab", { name: "Feature Flags" })).toBeNull();

  // Logs tab is active first; the boot prompt shows, status does not.
  expect(
    view.getByText(
      /Generate a key pair from the pane menu to boot this pane\./,
    ),
  ).toBeTruthy();
  expect(view.queryByText(/SQLite Worker/i)).toBeNull();

  fireEvent.click(view.getByRole("tab", { name: "Status" }));

  await waitFor(() => {
    expect(view.getByText(/SQLite Worker/i)).toBeTruthy();
  });

  view.unmount();
});

test("right-clicking the system monitor controls network mode", async () => {
  const view = renderPane({ pinSystemMonitor: false });

  openSystemMonitor(view);
  fireEvent.click(await view.findByRole("tab", { name: "Status" }));

  const systemMonitor =
    view.container.querySelector<HTMLElement>(".system-monitor");
  if (!systemMonitor) {
    throw new Error("Expected System Monitor app root.");
  }

  fireEvent.contextMenu(systemMonitor, { clientX: 20, clientY: 20 });
  fireEvent.click(await view.findByRole("button", { name: "Force Offline" }));
  await waitFor(() => {
    expect(getPaneStatusText(view)).toMatch(/network:\s*offline \(manual\)/);
  });

  fireEvent.contextMenu(systemMonitor, { clientX: 30, clientY: 30 });
  fireEvent.click(await view.findByRole("button", { name: "Force Online" }));

  await waitFor(() => {
    expect(getPaneStatusText(view)).toMatch(/network:\s*online \(manual\)/);
  });

  view.unmount();
});

test("right-clicking selected system monitor text keeps the browser menu", async () => {
  const view = renderPane({ pinSystemMonitor: false });
  const originalGetSelection = window.getSelection;

  openSystemMonitor(view);
  await view.findByRole("tab", { name: "Logs" });

  const systemMonitor =
    view.container.querySelector<HTMLElement>(".system-monitor");
  if (!systemMonitor) {
    throw new Error("Expected System Monitor app root.");
  }

  Object.defineProperty(window, "getSelection", {
    configurable: true,
    value: () =>
      ({
        toString: () => "selected monitor text",
      }) as Selection,
  });

  try {
    expect(
      fireEvent.contextMenu(systemMonitor, { clientX: 30, clientY: 30 }),
    ).toBe(true);
    expect(view.queryByRole("button", { name: "Force Offline" })).toBeNull();
  } finally {
    Object.defineProperty(window, "getSelection", {
      configurable: true,
      value: originalGetSelection,
    });
    view.unmount();
  }
});

test("tabs follow the roving-tabindex pattern and arrow keys switch tabs", async () => {
  const view = renderPane({ pinSystemMonitor: false });

  openSystemMonitor(view);
  const logsTab = await view.findByRole("tab", { name: "Logs" });
  const statusTab = view.getByRole("tab", { name: "Status" });

  // Only the active tab is in the tab order.
  expect(logsTab.getAttribute("tabindex")).toBe("0");
  expect(statusTab.getAttribute("tabindex")).toBe("-1");

  fireEvent.keyDown(logsTab, { key: "ArrowRight" });

  await waitFor(() => {
    expect(statusTab.getAttribute("aria-selected")).toBe("true");
    expect(statusTab.getAttribute("tabindex")).toBe("0");
    expect(logsTab.getAttribute("tabindex")).toBe("-1");
  });
  expect(view.getByText(/SQLite Worker/i)).toBeTruthy();

  // ArrowLeft wraps back to the first tab.
  fireEvent.keyDown(statusTab, { key: "ArrowLeft" });
  await waitFor(() => {
    expect(logsTab.getAttribute("aria-selected")).toBe("true");
  });

  view.unmount();
});

test("routed system monitor launches from nav and tabs update the path", async () => {
  const pushedUrls: Array<string | URL | null | undefined> = [];
  const restorePushState = spyPushState((url) => pushedUrls.push(url));
  const view = renderRoutedPane();

  try {
    openRoutedMiniAppLink(view, "System Monitor");

    const logsTab = await view.findByRole("tab", { name: "Logs" });
    expect(logsTab.getAttribute("aria-selected")).toBe("true");
    expect(pushedUrls.at(-1)).toBe("/app/system-monitor");

    fireEvent.click(view.getByRole("tab", { name: "Status" }));

    await waitFor(() => {
      expect(pushedUrls.at(-1)).toBe("/app/system-monitor/status");
      expect(
        view.getByRole("tab", { name: "Status" }).getAttribute("aria-selected"),
      ).toBe("true");
    });
    expect(view.getByText(/SQLite Worker/i)).toBeTruthy();

    fireEvent.click(view.getByRole("tab", { name: "Logs" }));

    await waitFor(() => {
      expect(pushedUrls.at(-1)).toBe("/app/system-monitor");
      expect(
        view.getByRole("tab", { name: "Logs" }).getAttribute("aria-selected"),
      ).toBe("true");
    });
  } finally {
    restorePushState();
    view.unmount();
  }
});

test("pin to desktop closes the window, renders inline, and persists the choice", async () => {
  const view = renderPane({ pinSystemMonitor: false });

  openSystemMonitor(view);
  await view.findByRole("tab", { name: "Logs" });
  openSystemMonitor(view);
  expect(view.container.querySelectorAll(".window")).toHaveLength(1);
  expect(view.container.querySelector(".system-monitor-toolbar")).toBeNull();
  expect(
    view.container.querySelectorAll(".window-titlebar-buttons > button"),
  ).toHaveLength(3);
  expect(
    view
      .getByRole("button", { name: "Pin to Desktop" })
      .closest(".window-toolbar"),
  ).not.toBeNull();

  fireEvent.click(view.getByRole("menuitem", { name: "File" }));
  await waitFor(() => {
    expect(view.getByRole("menuitem", { name: "Close" })).toBeTruthy();
  });
  expect(view.queryByRole("menuitem", { name: "Pin to Desktop" })).toBeNull();

  fireEvent.click(view.getByRole("menuitem", { name: "View" }));
  await waitFor(() => {
    expect(view.getByRole("menuitem", { name: "Pin to Desktop" })).toBeTruthy();
  });

  fireEvent.click(view.getByRole("button", { name: "Pin to Desktop" }));

  await waitFor(() => {
    // The window is gone and the monitor renders inline (status + log).
    expect(view.container.querySelector(".window")).toBeNull();
    expect(view.container.querySelector(".pane-content")).not.toBeNull();
  });
  expect(view.getByText(/SQLite Worker/i)).toBeTruthy();
  expect(globalThis.localStorage.getItem(MODE_KEY)).toBe("pinned");

  view.unmount();
});

for (const tier of ["tablet", "mobile"] as const) {
  test(
    `${tier} routed monitor omits windowed-only toolbar actions`,
    async () => {
      const restoreMatchMedia = forceRoutedTier(tier);
      globalThis.localStorage.setItem(DEVELOPER_MODE_KEY, "enabled");
      const view = renderRoutedPane({ autoProvisionIdentity: true });

      try {
        openRoutedMiniAppLink(view, "System Monitor");
        expect(
          await view.findByRole("tab", { name: "Feature Flags" }),
        ).toBeTruthy();
        expect(
          view.queryByRole("button", { name: "Disable Developer Mode" }),
        ).toBeNull();
        expect(
          view.queryByRole("button", {
            name: /Pin to (Desktop|Home Screen)/,
          }),
        ).toBeNull();

        fireEvent.click(view.getByRole("tab", { name: "Status" }));
        await waitFor(
          () => {
            expect(getPaneStatusText(view)).not.toContain("publicKey: none");
          },
          { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
        );
        expect(view.queryByRole("button", { name: "Kill Worker" })).toBeNull();
      } finally {
        view.unmount();
        restoreMatchMedia();
      }
    },
    PANE_ASYNC_TEST_TIMEOUT_MS,
  );
}

test("closing the window via its X button leaves the Start menu to reopen it", async () => {
  const view = renderPane({ pinSystemMonitor: false });

  openSystemMonitor(view);
  await view.findByRole("tab", { name: "Logs" });

  const closeButton =
    view.container.querySelector<HTMLButtonElement>(".window-close");
  if (!closeButton) {
    throw new Error("Expected the window close button.");
  }
  fireEvent.click(closeButton);

  await waitFor(() => {
    expect(view.container.querySelector(".window")).toBeNull();
  });
  // Closing is not pinning: the monitor stays windowed (nothing renders inline)
  // and the launcher is still the way back in.
  expect(view.container.querySelector(".pane-content")).toBeNull();
  expect(globalThis.localStorage.getItem(MODE_KEY)).toBe("windowed");

  openSystemMonitor(view);
  expect(await view.findByRole("tab", { name: "Logs" })).toBeTruthy();
  expect(view.container.querySelector(".window")).not.toBeNull();

  view.unmount();
});

test("a pinned monitor renders inline (status + log) on load", () => {
  const view = renderPane({ pinSystemMonitor: true });

  expect(view.container.querySelector(".pane-content")).not.toBeNull();
  expect(view.container.querySelector(".pane-log")).not.toBeNull();
  expect(view.container.querySelector(".window")).toBeNull();
  expect(globalThis.localStorage.getItem(MODE_KEY)).toBe("pinned");

  view.unmount();
});

test(
  "clicking the Start menu entry while pinned pops back out to a window",
  async () => {
    const view = renderPane({ pinSystemMonitor: true });

    expect(view.container.querySelector(".pane-content")).not.toBeNull();

    openSystemMonitor(view);

    await waitFor(
      () => {
        expect(view.container.querySelector(".window")).not.toBeNull();
        // Inline render is gone once unpinned.
        expect(view.container.querySelector(".pane-content")).toBeNull();
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(globalThis.localStorage.getItem(MODE_KEY)).toBe("windowed");

    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
