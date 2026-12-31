import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  RoutedPane,
  useMiniAppRouteSegments,
  WindowMenuProvider,
  WindowStateProvider,
  WindowToolBar,
} from "@tearleads/windowing";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { AppNavigationTestProvider } from "../../../test/helpers/appNavigationTestProvider";
import {
  createMiniApps,
  EmptyMiniApp,
} from "../../../test/helpers/miniAppBusFixtures";
import * as AccountBootstrapProgress from "../../identity/onboarding/useAccountBootstrapProgress";
import { MiniAppBusProvider, useMiniAppMessage } from "../shared/bus/bus";
import * as SharedWithMeHook from "./hooks/useSharedWithMe";
import { SHARED_WITH_ME_LABELS } from "./labels";
import type { SharedWithMeRow } from "./model/sharedWithMeRows";
import { SharedWithMe } from "./SharedWithMe";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
  window.history.replaceState(null, "", "/");
});

const DESIGN_ROW: SharedWithMeRow = {
  folder: {
    accessLevel: "write",
    id: "shared-design",
    name: "Design",
    workspaceRoot: false,
  },
  key: "folder:shared-design",
  kind: "folder",
  organization: {
    canAskToLeave: true,
    leaveRequested: false,
    name: "Acme",
    organizationId: "acme",
    syncPaused: false,
  },
};

function createModel(
  overrides: Partial<SharedWithMeHook.SharedWithMeModel> = {},
): SharedWithMeHook.SharedWithMeModel {
  return {
    cancelRefresh: () => undefined,
    isRefreshing: false,
    ready: true,
    refresh: async () => undefined,
    refreshError: null,
    rows: [DESIGN_ROW],
    syncChoices: {
      changingOrganizationId: null,
      error: null,
      memberships: new Map(),
      pausedOrganizationIds: new Set(),
      setLeaveRequested: async () => undefined,
      setSyncPaused: async () => undefined,
    },
    ...overrides,
  };
}

function windowToolbarTree() {
  const apps = {
    ...createMiniApps(EmptyMiniApp),
    "shared-with-me": {
      createComponent: () => SharedWithMe,
      title: "Shared with Me",
    },
  };
  return (
    <WindowStateProvider>
      <AppNavigationTestProvider
        launcher={{ apps, homeAppId: "shared-with-me" }}
        mode="windowed"
      >
        <MiniAppBusProvider>
          <WindowMenuProvider>
            <WindowToolBar />
            <SharedWithMe />
          </WindowMenuProvider>
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>
  );
}

test("opening a shared folder routes Explorer and sends focus-container-contents over the bus", async () => {
  activeSpies.push(
    spyOn(
      AccountBootstrapProgress,
      "useAccountBootstrapProgress",
    ).mockReturnValue(null),
    spyOn(SharedWithMeHook, "useSharedWithMe").mockReturnValue(createModel()),
  );

  const receivedFocusIds: string[] = [];

  function ExplorerBusProbe() {
    const { pathSegments } = useMiniAppRouteSegments("explorer");
    useMiniAppMessage("explorer", (message) => {
      if (message.type === "focus-container-contents") {
        receivedFocusIds.push(message.containerId);
      }
    });
    return (
      <output data-testid="explorer-route">{pathSegments.join("/")}</output>
    );
  }

  window.history.replaceState(null, "", "/app/shared-with-me");
  const apps = {
    ...createMiniApps(EmptyMiniApp),
    explorer: {
      createComponent: () => ExplorerBusProbe,
      title: "Explorer",
    },
    "shared-with-me": {
      createComponent: () => SharedWithMe,
      title: "Shared with Me",
    },
  };

  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        launcher={{ apps, homeAppId: "shared-with-me" }}
        mode="routed"
      >
        <MiniAppBusProvider>
          <RoutedPane menuIcon={<span>M</span>} />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );

  fireEvent.click(view.getByText("Design"));

  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(
      "items/shared-design",
    );
    expect(receivedFocusIds).toEqual(["shared-design"]);
  });
});

test("routed app bar toolbar exposes Refresh even when nothing is shared yet", () => {
  const refresh = mock(async () => undefined);
  activeSpies.push(
    spyOn(
      AccountBootstrapProgress,
      "useAccountBootstrapProgress",
    ).mockReturnValue(null),
    spyOn(SharedWithMeHook, "useSharedWithMe").mockReturnValue(
      createModel({
        refresh,
        refreshError: SHARED_WITH_ME_LABELS.refreshFailed,
        rows: [],
      }),
    ),
  );

  window.history.replaceState(null, "", "/app/shared-with-me");
  const apps = {
    ...createMiniApps(EmptyMiniApp),
    "shared-with-me": {
      createComponent: () => SharedWithMe,
      title: "Shared with Me",
    },
  };

  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        launcher={{ apps, homeAppId: "shared-with-me" }}
        mode="routed"
      >
        <MiniAppBusProvider>
          <RoutedPane menuIcon={<span>M</span>} />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );

  const toolbar = within(view.getByRole("toolbar", { name: "Toolbar" }));
  const refreshButton = toolbar.getByRole("button", {
    name: "Refresh",
  }) as HTMLButtonElement;
  expect(refreshButton.disabled).toBe(false);
  expect(view.getByRole("alert").textContent).toBe(
    SHARED_WITH_ME_LABELS.refreshFailed,
  );

  fireEvent.click(refreshButton);
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("window toolbar wires Refresh, busy Cancel Refresh, disabled states, and refresh errors", () => {
  const refresh = mock(async () => undefined);
  const cancelRefresh = mock(() => undefined);
  let currentModel = createModel({ cancelRefresh, refresh });
  let currentProgress: ReturnType<
    typeof AccountBootstrapProgress.useAccountBootstrapProgress
  > = null;

  activeSpies.push(
    spyOn(
      AccountBootstrapProgress,
      "useAccountBootstrapProgress",
    ).mockImplementation(() => currentProgress),
    spyOn(SharedWithMeHook, "useSharedWithMe").mockImplementation(
      () => currentModel,
    ),
  );

  const view = render(windowToolbarTree());
  const toolbar = within(view.getByRole("toolbar", { name: "Toolbar" }));

  const idleButton = toolbar.getByRole("button", {
    name: "Refresh",
  }) as HTMLButtonElement;
  expect(idleButton.disabled).toBe(false);
  fireEvent.click(idleButton);
  expect(refresh).toHaveBeenCalledTimes(1);

  // While refreshing, the toolbar shows the spinner and Cancel Refresh menu.
  currentModel = createModel({ cancelRefresh, isRefreshing: true, refresh });
  view.rerender(windowToolbarTree());

  const busyButton = toolbar.getByRole("button", {
    name: "Refreshing...",
  }) as HTMLButtonElement;
  expect(busyButton.getAttribute("aria-busy")).toBe("true");
  expect(busyButton.querySelector(".window-refresh-spinner")).not.toBeNull();
  fireEvent.contextMenu(busyButton, { clientX: 10, clientY: 10 });
  fireEvent.click(view.getByRole("button", { name: "Cancel Refresh" }));
  expect(cancelRefresh).toHaveBeenCalledTimes(1);

  // Disabled while a membership change is in flight and surfaces refresh errors.
  currentModel = createModel({
    cancelRefresh,
    refresh,
    refreshError: SHARED_WITH_ME_LABELS.refreshFailed,
    syncChoices: {
      ...createModel().syncChoices,
      changingOrganizationId: "acme",
    },
  });
  view.rerender(windowToolbarTree());

  expect(
    (toolbar.getByRole("button", { name: "Refresh" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(view.getByRole("alert").textContent).toBe(
    SHARED_WITH_ME_LABELS.refreshFailed,
  );

  // Disabled while account bootstrap holds the empty surface busy.
  currentProgress = {
    description: "Setting up your account",
    phase: "creating-account",
    title: "Setting up your account",
  };
  currentModel = createModel({ cancelRefresh, refresh, rows: [] });
  view.rerender(windowToolbarTree());

  expect(
    (toolbar.getByRole("button", { name: "Refresh" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});
