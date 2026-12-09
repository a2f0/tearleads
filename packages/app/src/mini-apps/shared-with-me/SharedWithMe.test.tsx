import { afterEach, expect, spyOn, test } from "bun:test";
import {
  RoutedPane,
  useMiniAppRouteSegments,
  WindowStateProvider,
} from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { AppNavigationTestProvider } from "../../../test/helpers/appNavigationTestProvider";
import {
  createMiniApps,
  EmptyMiniApp,
} from "../../../test/helpers/miniAppBusFixtures";
import * as AccountBootstrapProgress from "../../identity/useAccountBootstrapProgress";
import { MiniAppBusProvider, useMiniAppMessage } from "../shared/bus/bus";
import * as SharedWithMeHook from "./hooks/useSharedWithMe";
import { SharedWithMe } from "./SharedWithMe";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
  window.history.replaceState(null, "", "/");
});

test("opening a shared folder routes Explorer and sends focus-container-contents over the bus", async () => {
  activeSpies.push(
    spyOn(
      AccountBootstrapProgress,
      "useAccountBootstrapProgress",
    ).mockReturnValue({
      pending: false,
      stage: "ready",
    } as unknown as ReturnType<
      typeof AccountBootstrapProgress.useAccountBootstrapProgress
    >),
    spyOn(SharedWithMeHook, "useSharedWithMe").mockReturnValue({
      ready: true,
      rows: [
        {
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
        },
      ],
      syncChoices: {
        changingOrganizationId: null,
        error: null,
        memberships: new Map(),
        pausedOrganizationIds: new Set(),
        setLeaveRequested: async () => undefined,
        setSyncPaused: async () => undefined,
      },
    }),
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
