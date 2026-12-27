import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  type RenderResult,
  render,
  waitFor,
} from "@testing-library/react";
import {
  useWindowStateData,
  WindowStateProvider,
} from "../window/WindowStateProvider";
import {
  LauncherNavigationProvider,
  useLauncherNavigationActions,
  useLauncherNavigationState,
  useMiniAppRouteSegments,
} from "./LauncherNavigationProvider";
import {
  captureHistoryMutations,
  createLauncherMiniApps,
} from "./launcher.testUtils";
import { MiniAppWindow } from "./MiniAppWindow";

function ContactsRouteProbe() {
  const { pathSegments, setPathSegments } = useMiniAppRouteSegments("contacts");

  return (
    <>
      <button
        type="button"
        onClick={() => setPathSegments(["contact", "grace"])}
      >
        Select Grace
      </button>
      <div data-testid="contacts-window-path">{pathSegments.join("/")}</div>
    </>
  );
}

const TEST_MINI_APPS = createLauncherMiniApps({
  contacts: { createComponent: () => ContactsRouteProbe },
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

function NavigationProbe() {
  const { goBack, goForward, navigateMiniAppRoute, openMiniApp } =
    useLauncherNavigationActions();
  const {
    history,
    route: { appId, pathSegments },
  } = useLauncherNavigationState();
  const contactsRoute = useMiniAppRouteSegments("contacts");
  const { windows } = useWindowStateData();

  return (
    <>
      <button type="button" onClick={() => openMiniApp({ appId: "contacts" })}>
        Open Contacts
      </button>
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
      <button
        type="button"
        onClick={() =>
          openMiniApp({
            appId: "contacts",
            pathSegments: ["contact", "hopper"],
          })
        }
      >
        Open Contacts at Hopper
      </button>
      <button
        type="button"
        onClick={() =>
          navigateMiniAppRoute({
            appId: "contacts",
            pathSegments: ["contact", "ada"],
          })
        }
      >
        Open Ada
      </button>
      <button
        type="button"
        onClick={() =>
          navigateMiniAppRoute({
            appId: "contacts",
            pathSegments: ["contact", "ada"],
            replace: true,
          })
        }
      >
        Replace Ada
      </button>
      <button type="button" onClick={goBack}>
        Go Back
      </button>
      <button type="button" onClick={goForward}>
        Go Forward
      </button>
      <div data-testid="active-app">{appId ?? "none"}</div>
      <div data-testid="active-path">{pathSegments.join("/")}</div>
      <div data-testid="can-go-back">{String(history.canGoBack)}</div>
      <div data-testid="can-go-forward">{String(history.canGoForward)}</div>
      <div data-testid="contacts-path">
        {contactsRoute.pathSegments.join("/")}
      </div>
      <div data-testid="window-count">{windows.length}</div>
      {windows.map((entry) => (
        <MiniAppWindow key={entry.id} windowId={entry.id} />
      ))}
    </>
  );
}

function createAppNavigationHistoryState(index: number, entries: number) {
  return {
    __tearleadsAppNavigation: {
      entries,
      index,
    },
  };
}

function readAppNavigationHistoryState(state: unknown) {
  if (typeof state !== "object" || state === null) {
    return null;
  }

  return (
    state as {
      __tearleadsAppNavigation?: { entries: number; index: number };
    }
  ).__tearleadsAppNavigation;
}

function renderNavigationProbe(mode: "routed" | "windowed"): RenderResult {
  return render(
    <WindowStateProvider>
      <LauncherNavigationProvider
        definition={{ apps: TEST_MINI_APPS }}
        mode={mode}
      >
        <NavigationProbe />
      </LauncherNavigationProvider>
    </WindowStateProvider>,
  );
}

async function expectHistoryAvailability(
  view: RenderResult,
  canGoBack: boolean,
  canGoForward: boolean,
  expectedPath?: string,
) {
  await waitFor(() => {
    if (expectedPath !== undefined) {
      expect(view.getByTestId("active-path").textContent).toBe(expectedPath);
    }
    expect(view.getByTestId("can-go-back").textContent).toBe(String(canGoBack));
    expect(view.getByTestId("can-go-forward").textContent).toBe(
      String(canGoForward),
    );
  });
}

async function expectRoutedClickPushes(
  buttonName: string,
  expectedUrl: string,
  checks: Record<string, string>,
) {
  const history = captureHistoryMutations();
  const view = renderNavigationProbe("routed");
  fireEvent.click(view.getByRole("button", { name: buttonName }));

  try {
    await waitFor(() => {
      expect(history.pushed.at(-1)?.url).toBe(expectedUrl);
      for (const [testId, expected] of Object.entries(checks)) {
        expect(view.getByTestId(testId).textContent).toBe(expected);
      }
    });
  } finally {
    history.restore();
  }
}

function expectWindowedClickNoPush(
  buttonName: string,
  checks: Record<string, string>,
) {
  const history = captureHistoryMutations();
  const view = renderNavigationProbe("windowed");

  try {
    fireEvent.click(view.getByRole("button", { name: buttonName }));
    expect(history.pushed).toHaveLength(0);
    for (const [testId, expected] of Object.entries(checks)) {
      expect(view.getByTestId(testId).textContent).toBe(expected);
    }
  } finally {
    history.restore();
  }
}

test("routed navigation pushes mini-app routes without creating windows", async () => {
  await expectRoutedClickPushes("Open Contacts", "/app/contacts", {
    "active-app": "contacts",
    "window-count": "0",
  });
});

test("routed navigation tracks app-owned history availability", async () => {
  const history = captureHistoryMutations();
  const view = renderNavigationProbe("routed");

  try {
    expect(view.getByTestId("can-go-back").textContent).toBe("false");
    expect(view.getByTestId("can-go-forward").textContent).toBe("false");

    const steps = [
      {
        button: "Open Contacts",
        entries: 2,
        previousIndex: 0,
        nextIndex: 1,
        url: "/app/contacts",
      },
      {
        button: "Open Ada",
        entries: 3,
        expectedPath: "contact/ada",
        previousIndex: 1,
        nextIndex: 2,
        url: "/app/contacts/contact/ada",
      },
    ];

    for (const step of steps) {
      fireEvent.click(view.getByRole("button", { name: step.button }));
      await expectHistoryAvailability(view, true, false, step.expectedPath);
      expect(
        readAppNavigationHistoryState(history.replaced.at(-1)?.data),
      ).toEqual({
        entries: step.entries,
        index: step.previousIndex,
      });
      expect(history.pushed.at(-1)?.url).toBe(step.url);
      expect(
        readAppNavigationHistoryState(history.pushed.at(-1)?.data),
      ).toEqual({
        entries: step.entries,
        index: step.nextIndex,
      });
    }
  } finally {
    history.restore();
  }
});

test("routed replace navigation preserves the current history cursor", async () => {
  const history = captureHistoryMutations();
  const view = renderNavigationProbe("routed");

  try {
    fireEvent.click(view.getByRole("button", { name: "Open Contacts" }));
    await waitFor(() => {
      expect(view.getByTestId("can-go-back").textContent).toBe("true");
    });

    fireEvent.click(view.getByRole("button", { name: "Replace Ada" }));
    await expectHistoryAvailability(view, true, false, "contact/ada");

    expect(history.pushed.map((entry) => entry.url)).toEqual(["/app/contacts"]);
    expect(history.replaced.at(-1)?.url).toBe("/app/contacts/contact/ada");
    expect(
      readAppNavigationHistoryState(history.replaced.at(-1)?.data),
    ).toEqual({
      entries: 2,
      index: 1,
    });
  } finally {
    history.restore();
  }
});

test("routed popstate restores route and forward availability", async () => {
  const originalForward = window.history.forward;
  let forwardCallCount = 0;
  window.history.forward = function forwardSpy() {
    forwardCallCount += 1;
  };
  const view = renderNavigationProbe("routed");

  try {
    fireEvent.click(view.getByRole("button", { name: "Open Contacts" }));
    fireEvent.click(view.getByRole("button", { name: "Open Ada" }));

    await waitFor(() => {
      expect(view.getByTestId("active-path").textContent).toBe("contact/ada");
    });

    const poppedState = createAppNavigationHistoryState(1, 3);
    act(() => {
      window.history.replaceState(poppedState, "", "/app/contacts");
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: poppedState }),
      );
    });

    await expectHistoryAvailability(view, true, true, "");

    const forwardButton = view.getByRole("button", { name: "Go Forward" });
    fireEvent.click(forwardButton);
    fireEvent.click(forwardButton);
    expect(forwardCallCount).toBe(1);
    await waitFor(() => {
      expect(view.getByTestId("can-go-forward").textContent).toBe("false");
    });
  } finally {
    window.history.forward = originalForward;
  }
});

test("routed history actions are no-ops at history boundaries", () => {
  const originalBack = window.history.back;
  const originalForward = window.history.forward;
  let backCallCount = 0;
  let forwardCallCount = 0;
  window.history.back = function backSpy() {
    backCallCount += 1;
  };
  window.history.forward = function forwardSpy() {
    forwardCallCount += 1;
  };
  const view = renderNavigationProbe("routed");

  try {
    fireEvent.click(view.getByRole("button", { name: "Go Back" }));
    fireEvent.click(view.getByRole("button", { name: "Go Forward" }));

    expect(backCallCount).toBe(0);
    expect(forwardCallCount).toBe(0);
  } finally {
    window.history.back = originalBack;
    window.history.forward = originalForward;
  }
});

test("routed navigation pushes mini-app subroutes", async () => {
  await expectRoutedClickPushes("Open Ada", "/app/contacts/contact/ada", {
    "active-app": "contacts",
    "active-path": "contact/ada",
    "contacts-path": "contact/ada",
  });
});

test("windowed navigation creates a mini-app window without changing route", () => {
  expectWindowedClickNoPush("Open Contacts", {
    "active-app": "none",
    "window-count": "1",
  });
});

test("windowed direct route navigation does not push browser history", () => {
  expectWindowedClickNoPush("Open Ada", {
    "active-app": "none",
    "active-path": "",
    "window-count": "0",
  });
});

test("windowed mini-app opens with window-local route segments", async () => {
  const history = captureHistoryMutations();
  const view = renderNavigationProbe("windowed");

  try {
    fireEvent.click(view.getByRole("button", { name: "Open Contacts at Ada" }));

    await waitFor(() => {
      expect(history.pushed).toHaveLength(0);
      expect(view.getByTestId("window-count").textContent).toBe("1");
      expect(view.getByTestId("contacts-window-path").textContent).toBe(
        "contact/ada",
      );
    });

    fireEvent.click(view.getByRole("button", { name: "Select Grace" }));

    await waitFor(() => {
      expect(view.getByTestId("contacts-window-path").textContent).toBe(
        "contact/grace",
      );
    });
  } finally {
    history.restore();
  }
});

test("windowed mini-app reuse receives the next route segments", async () => {
  const view = renderNavigationProbe("windowed");

  fireEvent.click(view.getByRole("button", { name: "Open Contacts at Ada" }));

  await waitFor(() => {
    expect(view.getByTestId("contacts-window-path").textContent).toBe(
      "contact/ada",
    );
  });

  fireEvent.click(
    view.getByRole("button", { name: "Open Contacts at Hopper" }),
  );

  await waitFor(() => {
    expect(view.getByTestId("window-count").textContent).toBe("1");
    expect(view.getByTestId("contacts-window-path").textContent).toBe(
      "contact/hopper",
    );
  });
});
