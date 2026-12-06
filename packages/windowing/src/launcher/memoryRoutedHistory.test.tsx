import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import {
  useWindowStateData,
  WindowStateProvider,
} from "../window/WindowStateProvider";
import {
  type LauncherNavigationActions,
  LauncherNavigationProvider,
  type LauncherNavigationState,
  useLauncherNavigationActions,
  useLauncherNavigationState,
} from "./LauncherNavigationProvider";
import type { LauncherDefinition } from "./launcherDefinition";
import {
  createInitialMemoryRoutedHistory,
  getMemoryRoutedHistoryAvailability,
  navigateMemoryRoutedHistory,
  stepMemoryRoutedHistory,
} from "./memoryRoutedHistory";
import type { NavigationMode } from "./navigationMode";

const TEST_DEFINITION: LauncherDefinition = {
  apps: {
    contacts: { createComponent: () => () => null, title: "Contacts" },
    explorer: { createComponent: () => () => null, title: "Explorer" },
    notes: { createComponent: () => () => null, title: "Notes" },
  },
  homeAppId: "explorer",
  order: ["explorer", "contacts", "notes"],
};

const browser = window as typeof window & {
  happyDOM: { setURL: (url: string) => void };
};
const initialUrl = window.location.href;

function setPath(path: string) {
  browser.happyDOM.setURL(`http://localhost${path}`);
}

afterEach(() => {
  cleanup();
  browser.happyDOM.setURL(initialUrl);
  window.history.replaceState(null, "", "/");
});

test("memoryRoutedHistory pushes, replaces, steps back/forward, and truncates forward entries", () => {
  const initial = createInitialMemoryRoutedHistory();
  expect(getMemoryRoutedHistoryAvailability(initial)).toEqual({
    canGoBack: false,
    canGoForward: false,
  });

  const contacts = navigateMemoryRoutedHistory(initial, {
    path: "/app/contacts",
    route: { appId: "contacts", pathSegments: [] },
  });
  expect(contacts.index).toBe(1);
  expect(contacts.entries[1]?.entryKey).not.toBe(contacts.entries[0].entryKey);
  expect(getMemoryRoutedHistoryAvailability(contacts)).toEqual({
    canGoBack: true,
    canGoForward: false,
  });

  // Navigating to the same path replaces in place and preserves entryKey.
  const samePath = navigateMemoryRoutedHistory(contacts, {
    path: "/app/contacts",
    route: { appId: "contacts", pathSegments: [] },
  });
  expect(samePath.entries).toHaveLength(2);
  expect(samePath.entries[1]?.entryKey).toBe(contacts.entries[1]?.entryKey);

  // Explicit replace swaps the current entry while keeping entryKey.
  const replaced = navigateMemoryRoutedHistory(contacts, {
    path: "/app/notes",
    replace: true,
    route: { appId: "notes", pathSegments: [] },
  });
  expect(replaced.entries).toHaveLength(2);
  expect(replaced.entries[1]?.route.appId).toBe("notes");
  expect(replaced.entries[1]?.entryKey).toBe(contacts.entries[1]?.entryKey);

  const backed = stepMemoryRoutedHistory(replaced, -1);
  expect(backed.index).toBe(0);
  expect(getMemoryRoutedHistoryAvailability(backed)).toEqual({
    canGoBack: false,
    canGoForward: true,
  });
  // Stepping past bounds returns the exact state reference.
  expect(stepMemoryRoutedHistory(backed, -1)).toBe(backed);

  const forwarded = stepMemoryRoutedHistory(backed, 1);
  expect(forwarded.index).toBe(1);
  expect(stepMemoryRoutedHistory(forwarded, 1)).toBe(forwarded);

  // Navigating from an earlier index drops forward history.
  const branched = navigateMemoryRoutedHistory(backed, {
    path: "/app/explorer",
    route: { appId: "explorer", pathSegments: [] },
  });
  expect(branched.entries).toHaveLength(2);
  expect(branched.entries[1]?.route.appId).toBe("explorer");
  expect(getMemoryRoutedHistoryAvailability(branched)).toEqual({
    canGoBack: true,
    canGoForward: false,
  });
});

interface NavigationHandle {
  actions: LauncherNavigationActions;
  state: LauncherNavigationState;
}

function Probe({ onUpdate }: { onUpdate: (handle: NavigationHandle) => void }) {
  const actions = useLauncherNavigationActions();
  const state = useLauncherNavigationState();
  onUpdate({ actions, state });
  return null;
}

test("memory-routed launchers navigate independently without mutating window.history and survive mode toggles", () => {
  setPath("/app/notes");
  window.history.replaceState({ host: "keep" }, "", "/app/notes");
  const originalPush = window.history.pushState;
  const originalReplace = window.history.replaceState;
  let historyWrites = 0;
  window.history.pushState = (...args) => {
    historyWrites += 1;
    return originalPush.apply(window.history, args);
  };
  window.history.replaceState = (...args) => {
    historyWrites += 1;
    return originalReplace.apply(window.history, args);
  };

  const handles: {
    left: NavigationHandle | null;
    right: NavigationHandle | null;
  } = { left: null, right: null };

  function Harness({ mode }: { mode: NavigationMode }) {
    return (
      <>
        <WindowStateProvider>
          <LauncherNavigationProvider
            definition={TEST_DEFINITION}
            mode={mode}
            routing="memory"
          >
            <Probe
              onUpdate={(handle) => {
                handles.left = handle;
              }}
            />
          </LauncherNavigationProvider>
        </WindowStateProvider>
        <WindowStateProvider>
          <LauncherNavigationProvider
            definition={TEST_DEFINITION}
            mode={mode}
            routing="memory"
          >
            <Probe
              onUpdate={(handle) => {
                handles.right = handle;
              }}
            />
          </LauncherNavigationProvider>
        </WindowStateProvider>
      </>
    );
  }

  try {
    const view = render(<Harness mode="routed" />);

    expect(handles.left?.state.route).toEqual({
      appId: null,
      pathSegments: [],
    });
    expect(handles.right?.state.route).toEqual({
      appId: null,
      pathSegments: [],
    });
    expect(historyWrites).toBe(0);
    expect(window.location.pathname).toBe("/app/notes");

    act(() => {
      handles.left?.actions.openMiniApp({ appId: "contacts" });
    });
    expect(handles.left?.state.route).toEqual({
      appId: "contacts",
      pathSegments: [],
    });
    expect(handles.left?.state.history).toEqual({
      canGoBack: true,
      canGoForward: false,
    });
    expect(handles.right?.state.route).toEqual({
      appId: null,
      pathSegments: [],
    });
    expect(handles.right?.state.history).toEqual({
      canGoBack: false,
      canGoForward: false,
    });

    act(() => {
      handles.right?.actions.openMiniApp({
        appId: "notes",
        pathSegments: ["note", "n1"],
      });
    });
    expect(handles.right?.state.route).toEqual({
      appId: "notes",
      pathSegments: ["note", "n1"],
    });
    expect(handles.left?.state.route).toEqual({
      appId: "contacts",
      pathSegments: [],
    });

    act(() => {
      handles.left?.actions.goBack();
    });
    expect(handles.left?.state.route).toEqual({
      appId: null,
      pathSegments: [],
    });
    expect(handles.left?.state.history).toEqual({
      canGoBack: false,
      canGoForward: true,
    });
    expect(handles.right?.state.route).toEqual({
      appId: "notes",
      pathSegments: ["note", "n1"],
    });

    // Toggling routed -> windowed -> routed preserves both panes' memory state.
    view.rerender(<Harness mode="windowed" />);
    expect(handles.left?.state.historyEntryKey).toBeNull();
    expect(handles.right?.state.historyEntryKey).toBeNull();

    view.rerender(<Harness mode="routed" />);
    expect(handles.left?.state.route).toEqual({
      appId: null,
      pathSegments: [],
    });
    expect(handles.left?.state.history.canGoForward).toBe(true);
    expect(handles.right?.state.route).toEqual({
      appId: "notes",
      pathSegments: ["note", "n1"],
    });
    expect(handles.right?.state.history.canGoBack).toBe(true);

    act(() => {
      handles.left?.actions.goForward();
    });
    expect(handles.left?.state.route).toEqual({
      appId: "contacts",
      pathSegments: [],
    });
    expect(historyWrites).toBe(0);
    expect(window.location.pathname).toBe("/app/notes");
    expect(window.history.state).toEqual({ host: "keep" });
  } finally {
    window.history.pushState = originalPush;
    window.history.replaceState = originalReplace;
  }
});

test("memory routing defaults routeWindowEnabled to false in windowed mode", () => {
  setPath("/app/notes");
  let windowAppIds: Array<string | undefined> = [];

  function WindowProbe() {
    windowAppIds = useWindowStateData().windows.map((entry) => entry.appId);
    return null;
  }

  render(
    <WindowStateProvider>
      <LauncherNavigationProvider
        definition={TEST_DEFINITION}
        mode="windowed"
        routing="memory"
      >
        <WindowProbe />
      </LauncherNavigationProvider>
    </WindowStateProvider>,
  );

  expect(windowAppIds).toEqual([]);
});
