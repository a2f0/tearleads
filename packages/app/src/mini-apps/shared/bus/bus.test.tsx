import { afterEach, expect, test } from "bun:test";
import {
  MiniAppWindow,
  useWindowActions,
  useWindowStateData,
  WindowStateProvider,
} from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { AppNavigationTestProvider } from "../../../../test/helpers/appNavigationTestProvider";
import {
  createMiniApps,
  EmptyMiniApp,
} from "../../../../test/helpers/miniAppBusFixtures";
import { useAppNavigationState } from "../../../navigation/AppNavigationProvider";
import {
  MiniAppBusProvider,
  useHasPendingMiniAppMessage,
  useMiniAppBusActions,
  useMiniAppMessage,
  useOptionalMiniAppMessage,
} from "./bus";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

test("mini-app bus opens a target app and delivers route messages", async () => {
  const receivedGroupIds: string[] = [];

  function OrgManagerProbe() {
    useMiniAppMessage("org-manager", (message) => {
      if (message.type === "open-group") {
        receivedGroupIds.push(message.groupId);
      }
    });

    return <div>Org Manager Ready</div>;
  }

  function OpenButtons() {
    const { openMiniApp } = useMiniAppBusActions();
    return (
      <>
        <button
          type="button"
          onClick={() =>
            openMiniApp({
              appId: "org-manager",
              message: {
                appId: "org-manager",
                groupId: "group-1",
                type: "open-group",
              },
              position: { x: 10, y: 10 },
            })
          }
        >
          Open group 1
        </button>
        <button
          type="button"
          onClick={() =>
            openMiniApp({
              appId: "org-manager",
              message: {
                appId: "org-manager",
                groupId: "group-2",
                type: "open-group",
              },
              position: { x: 20, y: 20 },
            })
          }
        >
          Open group 2
        </button>
      </>
    );
  }

  function WindowLayer() {
    const { windows } = useWindowStateData();
    return (
      <>
        <div data-testid="window-count">{windows.length}</div>
        {windows.map((windowEntry) => (
          <MiniAppWindow key={windowEntry.id} windowId={windowEntry.id} />
        ))}
      </>
    );
  }

  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        mode="windowed"
        launcher={{ apps: createMiniApps(OrgManagerProbe) }}
      >
        <MiniAppBusProvider>
          <OpenButtons />
          <WindowLayer />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );

  fireEvent.click(view.getByRole("button", { name: "Open group 1" }));

  await waitFor(() => {
    expect(view.getByText("Org Manager Ready")).toBeTruthy();
    expect(receivedGroupIds).toEqual(["group-1"]);
    expect(view.getByTestId("window-count").textContent).toBe("1");
  });

  fireEvent.click(view.getByRole("button", { name: "Open group 2" }));

  await waitFor(() => {
    expect(receivedGroupIds).toEqual(["group-1", "group-2"]);
    expect(view.getByTestId("window-count").textContent).toBe("1");
  });
});

test("mini-app bus opens contacts and delivers import messages", async () => {
  const receivedUserIds: string[] = [];

  function ContactsProbe() {
    useMiniAppMessage("contacts", (message) => {
      receivedUserIds.push(message.userId);
    });

    return <div>Contacts Ready</div>;
  }

  function OpenButton() {
    const { openMiniApp } = useMiniAppBusActions();
    return (
      <button
        type="button"
        onClick={() =>
          openMiniApp({
            appId: "contacts",
            message: {
              appId: "contacts",
              type: "import-contact",
              userId: "user-1",
            },
            pathSegments: ["import"],
            position: { x: 10, y: 10 },
          })
        }
      >
        Import contact
      </button>
    );
  }

  function WindowLayer() {
    const { windows } = useWindowStateData();
    return (
      <>
        <div data-testid="window-count">{windows.length}</div>
        {windows.map((windowEntry) => (
          <MiniAppWindow key={windowEntry.id} windowId={windowEntry.id} />
        ))}
      </>
    );
  }

  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        mode="windowed"
        launcher={{ apps: createMiniApps(EmptyMiniApp, ContactsProbe) }}
      >
        <MiniAppBusProvider>
          <OpenButton />
          <WindowLayer />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );

  fireEvent.click(view.getByRole("button", { name: "Import contact" }));

  await waitFor(() => {
    expect(view.getByText("Contacts Ready")).toBeTruthy();
    expect(receivedUserIds).toEqual(["user-1"]);
    expect(view.getByTestId("window-count").textContent).toBe("1");
  });
});

test("mini-app bus routes target apps without windows in routed mode", async () => {
  const receivedGroupIds: string[] = [];
  const originalPushState = window.history.pushState;
  let pushedUrl: string | URL | null | undefined;
  window.history.pushState = function pushStateSpy(
    _data: unknown,
    _unused: string,
    url?: string | URL | null,
  ) {
    pushedUrl = url;
  };

  function OrgManagerProbe() {
    useMiniAppMessage("org-manager", (message) => {
      if (message.type === "open-group") {
        receivedGroupIds.push(message.groupId);
      }
    });

    return <div>Routed Org Manager Ready</div>;
  }

  function OpenButton() {
    const { openMiniApp } = useMiniAppBusActions();
    return (
      <button
        type="button"
        onClick={() =>
          openMiniApp({
            appId: "org-manager",
            message: {
              appId: "org-manager",
              groupId: "group-1",
              type: "open-group",
            },
            pathSegments: ["groups", "group-1"],
            position: { x: 10, y: 10 },
          })
        }
      >
        Open routed group
      </button>
    );
  }

  function RoutedLayer() {
    const {
      route: { appId },
    } = useAppNavigationState();
    const { windows } = useWindowStateData();

    return (
      <>
        <div data-testid="window-count">{windows.length}</div>
        {appId === "org-manager" && <OrgManagerProbe />}
      </>
    );
  }

  try {
    const view = render(
      <WindowStateProvider>
        <AppNavigationTestProvider
          mode="routed"
          launcher={{ apps: createMiniApps(OrgManagerProbe) }}
        >
          <MiniAppBusProvider>
            <OpenButton />
            <RoutedLayer />
          </MiniAppBusProvider>
        </AppNavigationTestProvider>
      </WindowStateProvider>,
    );

    fireEvent.click(view.getByRole("button", { name: "Open routed group" }));

    await waitFor(() => {
      expect(pushedUrl).toBe("/app/org-manager/groups/group-1");
      expect(view.getByText("Routed Org Manager Ready")).toBeTruthy();
      expect(receivedGroupIds).toEqual(["group-1"]);
      expect(view.getByTestId("window-count").textContent).toBe("0");
    });
  } finally {
    window.history.pushState = originalPushState;
  }
});

test("mini-app bus action consumers do not re-render on window state changes", () => {
  let actionRenderCount = 0;

  function ActionConsumer() {
    actionRenderCount += 1;
    useMiniAppBusActions();

    return <div data-testid="action-renders">{actionRenderCount}</div>;
  }

  function CreateWindowButton() {
    const { create } = useWindowActions();

    return (
      <button type="button" onClick={() => create("Window", 0, 0)}>
        Add window
      </button>
    );
  }

  function WindowCounter() {
    const { windows } = useWindowStateData();

    return <div data-testid="window-count">{windows.length}</div>;
  }

  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        mode="windowed"
        launcher={{ apps: createMiniApps(EmptyMiniApp) }}
      >
        <MiniAppBusProvider>
          <ActionConsumer />
          <CreateWindowButton />
          <WindowCounter />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );

  expect(view.getByTestId("action-renders").textContent).toBe("1");
  expect(view.getByTestId("window-count").textContent).toBe("0");

  fireEvent.click(view.getByRole("button", { name: "Add window" }));

  expect(view.getByTestId("window-count").textContent).toBe("1");
  expect(view.getByTestId("action-renders").textContent).toBe("1");
});

test("useOptionalMiniAppMessage and useHasPendingMiniAppMessage work safely outside a provider and report queued messages", async () => {
  const standaloneReceived: string[] = [];
  let standalonePending = true;

  function StandaloneProbe() {
    standalonePending = useHasPendingMiniAppMessage("explorer");
    useOptionalMiniAppMessage("explorer", (message) => {
      if (message.type === "focus-container-contents") {
        standaloneReceived.push(message.containerId);
      }
    });
    return <div>Standalone</div>;
  }

  const standalone = render(<StandaloneProbe />);
  expect(standalonePending).toBe(false);
  expect(standaloneReceived).toEqual([]);
  standalone.unmount();

  const observedPendingOnRender: boolean[] = [];
  const delivered: string[] = [];

  function ExplorerProbe() {
    const hasPending = useHasPendingMiniAppMessage(
      "explorer",
      (message) => message.type === "focus-container-contents",
    );
    observedPendingOnRender.push(hasPending);
    useOptionalMiniAppMessage("explorer", (message) => {
      if (message.type === "focus-container-contents") {
        delivered.push(message.containerId);
      }
    });
    return <div>Explorer Probe</div>;
  }

  function Trigger() {
    const { openMiniApp } = useMiniAppBusActions();
    return (
      <button
        onClick={() =>
          openMiniApp({
            appId: "explorer",
            message: {
              appId: "explorer",
              containerId: "folder-work",
              type: "focus-container-contents",
            },
            pathSegments: ["items", "folder-work"],
          })
        }
        type="button"
      >
        Open folder
      </button>
    );
  }

  function WindowLayer() {
    const { windows } = useWindowStateData();
    return windows.map((windowEntry) => (
      <MiniAppWindow key={windowEntry.id} windowId={windowEntry.id} />
    ));
  }

  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        mode="windowed"
        launcher={{
          apps: {
            ...createMiniApps(EmptyMiniApp),
            explorer: {
              createComponent: () => ExplorerProbe,
              title: "Explorer",
            },
          },
        }}
      >
        <MiniAppBusProvider>
          <Trigger />
          <WindowLayer />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );

  fireEvent.click(view.getByRole("button", { name: "Open folder" }));

  await waitFor(() => {
    expect(delivered).toEqual(["folder-work"]);
  });
  // On its first render the mounted Explorer saw the queued message before
  // claiming it, then observed false once claimed.
  expect(observedPendingOnRender[0]).toBe(true);
  expect(observedPendingOnRender.at(-1)).toBe(false);
});

test("bus messages for one app do not re-render subscribers of another app", async () => {
  let explorerRenders = 0;
  const contactsDelivered: string[] = [];

  function ExplorerListener() {
    explorerRenders += 1;
    useHasPendingMiniAppMessage("explorer");
    useOptionalMiniAppMessage("explorer", () => {});
    return null;
  }

  function ContactsListener() {
    useMiniAppMessage("contacts", (message) => {
      contactsDelivered.push(message.userId);
    });
    return null;
  }

  function SendContactsButton() {
    const { sendMiniAppMessage } = useMiniAppBusActions();
    return (
      <button
        onClick={() =>
          sendMiniAppMessage({
            appId: "contacts",
            type: "import-contact",
            userId: "user-9",
          })
        }
        type="button"
      >
        Send contacts message
      </button>
    );
  }

  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        mode="windowed"
        launcher={{ apps: createMiniApps(EmptyMiniApp) }}
      >
        <MiniAppBusProvider>
          <ExplorerListener />
          <ContactsListener />
          <SendContactsButton />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );

  const rendersBeforeSend = explorerRenders;
  fireEvent.click(view.getByRole("button", { name: "Send contacts message" }));
  await waitFor(() => {
    expect(contactsDelivered).toEqual(["user-9"]);
  });
  expect(explorerRenders).toBe(rendersBeforeSend);
});
