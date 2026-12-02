import { afterEach, expect, test } from "bun:test";
import { WindowStateProvider } from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { AppNavigationTestProvider } from "../../../../test/helpers/appNavigationTestProvider";
import { createMiniApps } from "../../../../test/helpers/miniAppBusFixtures";
import { MiniAppBusProvider, useMiniAppMessage } from "../../shared/bus/bus";
import { getActiveExplorerContainerId } from "../../shared/containers/activeExplorerContainer";
import type { MiniAppMessage } from "../../types";
import { useExplorerSearchBridge } from "./useExplorerSearchBridge";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

test("useExplorerSearchBridge publishes active folder id and sends set-scope bus message to Search", async () => {
  const received: Array<Extract<MiniAppMessage, { appId: "search" }>> = [];

  function SearchProbe() {
    useMiniAppMessage("search", (message) => {
      received.push(message);
    });
    return null;
  }

  function ExplorerProbe({ activeId }: { activeId: string | null }) {
    const openSearchInContainer = useExplorerSearchBridge(activeId);
    return (
      <button
        onClick={() => openSearchInContainer("folder-work")}
        type="button"
      >
        Search Folder
      </button>
    );
  }

  const miniApps = createMiniApps(() => null);
  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider launcher={{ apps: miniApps }} mode="routed">
        <MiniAppBusProvider>
          <ExplorerProbe activeId="folder-work" />
          <SearchProbe />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );

  expect(getActiveExplorerContainerId()).toBe("folder-work");

  fireEvent.click(view.getByRole("button", { name: "Search Folder" }));
  await waitFor(() => {
    expect(received).toEqual([
      {
        appId: "search",
        scope: {
          containerId: "folder-work",
          includeSubfolders: true,
          kind: "folder",
        },
        type: "set-scope",
      },
    ]);
  });

  view.unmount();
  expect(getActiveExplorerContainerId()).toBeNull();
});
