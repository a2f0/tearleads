import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { WindowStateProvider } from "../window/WindowStateProvider";
import {
  LauncherNavigationProvider,
  useLauncherNavigationActions,
  useLauncherNavigationState,
} from "./LauncherNavigationProvider";
import {
  captureHistoryMutations,
  createLauncherMiniApps,
} from "./launcher.testUtils";

const TEST_MINI_APPS = createLauncherMiniApps();

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

function HomeNavigationProbe() {
  const { navigateHome, openMiniApp } = useLauncherNavigationActions();
  const {
    route: { appId, pathSegments },
  } = useLauncherNavigationState();

  return (
    <>
      <button
        type="button"
        onClick={() =>
          openMiniApp({
            appId: "contacts",
            pathSegments: ["contact", "ada"],
          })
        }
      >
        Open Contacts at Ada
      </button>
      <button type="button" onClick={() => navigateHome()}>
        Open Home
      </button>
      <div data-testid="active-app">{appId ?? "none"}</div>
      <div data-testid="active-path">{pathSegments.join("/")}</div>
    </>
  );
}

function renderHomeNavigationProbe(mode: "routed" | "windowed") {
  return render(
    <WindowStateProvider>
      <LauncherNavigationProvider
        definition={{ apps: TEST_MINI_APPS }}
        mode={mode}
      >
        <HomeNavigationProbe />
      </LauncherNavigationProvider>
    </WindowStateProvider>,
  );
}

test("routed navigation can return to home through app history", async () => {
  const history = captureHistoryMutations();
  const view = renderHomeNavigationProbe("routed");

  try {
    fireEvent.click(view.getByRole("button", { name: "Open Contacts at Ada" }));

    await waitFor(() => {
      expect(view.getByTestId("active-app").textContent).toBe("contacts");
      expect(view.getByTestId("active-path").textContent).toBe("contact/ada");
    });

    fireEvent.click(view.getByRole("button", { name: "Open Home" }));

    await waitFor(() => {
      expect(view.getByTestId("active-app").textContent).toBe("none");
      expect(view.getByTestId("active-path").textContent).toBe("");
    });
    expect(history.pushed.map((entry) => entry.url)).toEqual([
      "/app/contacts/contact/ada",
      "/",
    ]);
  } finally {
    history.restore();
  }
});

test("windowed home navigation does not touch browser history", () => {
  const history = captureHistoryMutations();
  const view = renderHomeNavigationProbe("windowed");

  try {
    fireEvent.click(view.getByRole("button", { name: "Open Home" }));

    expect(view.getByTestId("active-app").textContent).toBe("none");
    expect(view.getByTestId("active-path").textContent).toBe("");
    expect(history.pushed).toEqual([]);
  } finally {
    history.restore();
  }
});
