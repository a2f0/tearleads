import { afterEach, expect, test } from "bun:test";
import {
  createEngineClient,
  type EngineSliceSnapshot,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { createIdleEngineSyncStatus } from "../../../../test/helpers/engine/mockEngineClient";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import { openSystemMonitor } from "../../../../test/helpers/openSystemMonitor";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  renderPane,
} from "../../../../test/helpers/pane/paneTestUtils";
import { createAppBuildInfo } from "../../../host/AppHostConfig";
import { AppRuntimeProvider } from "../../../providers/AppRuntimeProvider";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../../../providers/engine/EngineProvider";
import { AppHostEnvironmentProvider } from "../../../providers/host/AppHostEnvironmentProvider";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import {
  ENVIRONMENT_LABELS,
  useSystemEnvironment,
} from "./useSystemEnvironment";

afterEach(async () => {
  await cleanupPaneTestEnvironment();
  window.history.replaceState(null, "", "/");
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function installClipboard(writeText: Clipboard["writeText"]): void {
  Object.defineProperty(Navigator.prototype, "clipboard", {
    configurable: true,
    get: () => ({ writeText }),
  });
}

const STAMPED_BUILD_INFO = createAppBuildInfo({
  commit: "abc1234",
  packageVersionsJson: JSON.stringify({
    app: "0.2.3",
    "@tearleads/client-sdk": "0.3.4",
  }),
  target: "web",
  version: "9.9.9",
});

function openMonitor() {
  const view = renderPane({
    hostConfig: createTestHostConfig().withOverrides({
      buildInfo: STAMPED_BUILD_INFO,
    }),
    pinSystemMonitor: false,
  });
  openSystemMonitor(view);
  return view;
}

async function openEnvironmentTab() {
  const view = openMonitor();
  fireEvent.click(await view.findByRole("tab", { name: "Environment" }));
  return view;
}

test("environment tab joins the tab list without displacing the existing tabs", async () => {
  const view = openMonitor();

  const environmentTab = await view.findByRole("tab", { name: "Environment" });
  expect(environmentTab.getAttribute("aria-selected")).toBe("false");
  // Logs stays the default; Environment is additive.
  expect(
    view.getByRole("tab", { name: "Logs" }).getAttribute("aria-selected"),
  ).toBe("true");

  fireEvent.click(environmentTab);
  expect(environmentTab.getAttribute("aria-selected")).toBe("true");
  expect(
    view.container
      .querySelector(".system-monitor-environment-table")
      ?.classList.contains("mini-app-info-table--borderless"),
  ).toBe(true);

  view.unmount();
});

test("environment tab reports build identity from the host config", async () => {
  const view = await openEnvironmentTab();

  expect(view.getByText(ENVIRONMENT_LABELS.platform)).toBeTruthy();
  expect(view.getByText("web")).toBeTruthy();
  expect(view.getByText("9.9.9")).toBeTruthy();
  expect(view.getByText("abc1234")).toBeTruthy();
  expect(view.getByText("Package: app").closest("tr")?.textContent).toContain(
    "0.2.3",
  );
  expect(
    view.getByText("Package: @tearleads/client-sdk").closest("tr")?.textContent,
  ).toContain("0.3.4");
  // The native build number row is always present; with no reader on the web
  // test host config it stays unknown rather than dropping the row.
  expect(view.getByText(ENVIRONMENT_LABELS.buildNumber)).toBeTruthy();
  expect(
    view.getByText(ENVIRONMENT_LABELS.rustEngine).closest("tr")?.textContent,
  ).toContain("Keyless");

  view.unmount();
});

test("environment tab reports a build the bundler did not stamp as unknown", async () => {
  const view = renderPane({
    hostConfig: createTestHostConfig(),
    pinSystemMonitor: false,
  });
  openSystemMonitor(view);
  fireEvent.click(await view.findByRole("tab", { name: "Environment" }));

  for (const label of [
    ENVIRONMENT_LABELS.appVersion,
    ENVIRONMENT_LABELS.buildCommit,
  ]) {
    const cells = view.getByText(label).closest("tr")?.querySelectorAll("td");
    expect(cells?.[cells.length - 1]?.textContent).toBe("unknown");
  }
  expect(
    view.getByText(ENVIRONMENT_LABELS.platform).closest("tr")?.textContent,
  ).toContain("web");

  view.unmount();
});

test("environment tab reports the native build number from the host config reader", async () => {
  const view = renderPane({
    hostConfig: createTestHostConfig().withOverrides({
      buildInfo: STAMPED_BUILD_INFO,
      readNativeBuildNumber: () => Promise.resolve("1042"),
    }),
    pinSystemMonitor: false,
  });
  openSystemMonitor(view);
  fireEvent.click(await view.findByRole("tab", { name: "Environment" }));

  expect(view.getByText(ENVIRONMENT_LABELS.buildNumber)).toBeTruthy();
  // The reader resolves after mount, so the row updates in place.
  expect(await view.findByText("1042")).toBeTruthy();

  view.unmount();
});

test("environment tab reports the backend api and websocket urls", async () => {
  const view = await openEnvironmentTab();

  // The configured endpoints, so a release that fell back to the localhost dev
  // default (unreachable from a device) is diagnosable at a glance rather than
  // reading as an unexplained "offline".
  expect(view.getByText(ENVIRONMENT_LABELS.apiUrl)).toBeTruthy();
  expect(view.getByText(ENVIRONMENT_LABELS.wsUrl)).toBeTruthy();
  expect(view.getByText("http://localhost:3001")).toBeTruthy();
  // No test response carries a build header, so the row holds its place as
  // unknown rather than disappearing.
  const apiVersionRow = view
    .getByText(ENVIRONMENT_LABELS.apiVersion)
    .closest("tr");
  expect(apiVersionRow?.textContent).toContain("unknown");

  view.unmount();
});

test("environment tab reports the app theme and the os color scheme separately", async () => {
  const view = await openEnvironmentTab();

  // Two distinct rows: the app's stored theme is a user choice and routinely
  // disagrees with the OS preference.
  expect(view.getByText(ENVIRONMENT_LABELS.appTheme)).toBeTruthy();
  expect(view.getByText(ENVIRONMENT_LABELS.osColorScheme)).toBeTruthy();

  view.unmount();
});

test("environment tab always reports the raw user agent", async () => {
  const view = await openEnvironmentTab();

  expect(view.getByText(ENVIRONMENT_LABELS.userAgent)).toBeTruthy();
  expect(view.getByText(navigator.userAgent)).toBeTruthy();

  view.unmount();
});

test("copy button is in the toolbar and reachable from every tab", async () => {
  const view = openMonitor();

  // Still on the default Logs tab.
  await view.findByRole("tab", { name: "Logs" });
  const copyButton = view.getByRole("button", {
    name: "Copy report for support",
  });
  expect(copyButton.closest(".window-toolbar")).not.toBeNull();
  expect(copyButton.closest(".mini-app-tabs")).toBeNull();

  view.unmount();
});

test("copy button serializes every tab regardless of which one is open", async () => {
  const copied: string[] = [];
  installClipboard((value) => {
    copied.push(value);
    return Promise.resolve();
  });

  // Deliberately left on the Logs tab: the Status and Environment tabs are
  // never mounted, and their sections must still be captured.
  const view = openMonitor();
  await view.findByRole("tab", { name: "Logs" });

  fireEvent.click(
    view.getByRole("button", { name: "Copy report for support" }),
  );

  expect(copied).toHaveLength(1);
  const report = copied[0] ?? "";
  expect(report).toContain("# System Monitor Report");
  expect(report).toContain("## Environment");
  expect(report).toContain("## Status");
  expect(report).toContain("## API Requests");
  expect(report).toContain("## Logs");
  expect(report).toContain(`| ${ENVIRONMENT_LABELS.appVersion} | 9.9.9 |`);
  expect(report).toContain(`| ${ENVIRONMENT_LABELS.buildCommit} | abc1234 |`);
  expect(report).toContain("| Package: app | 0.2.3 |");
  expect(report).toContain("| Package: @tearleads/client-sdk | 0.3.4 |");
  // Status comes from the snapshot, not from a mounted Status tab.
  expect(report).toContain("| SQLite Worker |");

  view.unmount();
});

test("copy report omits feature flags while developer mode is off", async () => {
  const copied: string[] = [];
  installClipboard((value) => {
    copied.push(value);
    return Promise.resolve();
  });

  const view = openMonitor();
  await view.findByRole("tab", { name: "Logs" });
  expect(view.queryByRole("tab", { name: "Feature Flags" })).toBeNull();

  fireEvent.click(
    view.getByRole("button", { name: "Copy report for support" }),
  );

  expect(copied[0] ?? "").not.toContain("## Feature Flags");

  view.unmount();
});

test("useSystemEnvironment surfaces live Rust engine version and schema once ready", async () => {
  const runtimeSnapshot: EngineSliceSnapshot<"runtime"> = {
    revision: 1,
    slice: "runtime",
    state: {
      authenticated: false,
      lifecycle: "active",
      pausedOrganizationCount: 0,
      realtimeState: null,
      schemaVersion: 25,
      syncInitialized: true,
      tableCount: 74,
      treeReady: false,
      version: "0.4.2",
    },
  };
  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "runtime"
      ) {
        return { kind: "sliceSnapshot", snapshot: runtimeSnapshot };
      }
      return { kind: "closed" };
    },
  };
  const captured: {
    host: EngineHostContextValue | null;
    rustEngineValue: string;
  } = {
    host: null,
    rustEngineValue: "",
  };

  function Probe() {
    captured.host = useOptionalEngineHost();
    const rows = useSystemEnvironment();
    captured.rustEngineValue =
      rows.find((row) => row.label === ENVIRONMENT_LABELS.rustEngine)?.value ??
      "";
    return null;
  }

  const hostConfig = createTestHostConfig().withOverrides({
    createEngineClient: async () => createEngineClient(transport),
  });
  const view = render(
    <AppHostEnvironmentProvider hostConfig={hostConfig}>
      <EngineProvider>
        <Probe />
      </EngineProvider>
    </AppHostEnvironmentProvider>,
  );

  expect(captured.rustEngineValue).toBe("Available");

  await act(async () => {
    await captured.host?.open({
      dbName: "env-db",
      key: "k",
      persistence: "memory",
      scopeKey: "scope-env",
    });
  });

  await waitFor(() => {
    expect(captured.rustEngineValue).toBe(
      "Ready (v0.4.2 · schema v25 · 74 tables · sync active)",
    );
  });

  view.unmount();
});

test("useSystemEnvironment integrates AppRuntimeMachine lifecycle with live runtime and system-monitor slices", async () => {
  let monitorRevision = 1;
  let intentCount = 1;
  let pushHandlers: EngineTransportPushHandlers | null = null;
  const runtimeSnapshot: EngineSliceSnapshot<"runtime"> = {
    revision: 1,
    slice: "runtime",
    state: {
      authenticated: true,
      lifecycle: "active",
      pausedOrganizationCount: 1,
      realtimeState: "acknowledged",
      schemaVersion: 25,
      syncInitialized: true,
      tableCount: 74,
      treeReady: true,
      version: "0.4.2",
    },
  };
  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (command.method === "migrateSchema") {
        return {
          kind: "migrated",
          result: { schemaVersion: 25, tableCount: 74 },
        };
      }
      if (command.method !== "getSliceSnapshot") {
        return { kind: "closed" };
      }
      if (command.slice === "runtime") {
        return { kind: "sliceSnapshot", snapshot: runtimeSnapshot };
      }
      if (command.slice === "system-monitor") {
        const snapshot: EngineSliceSnapshot<"system-monitor"> = {
          revision: monitorRevision,
          slice: "system-monitor",
          state: {
            groupKeyRefusals: [],
            pausedOrganizationIds: ["org-paused"],
            recentIncidents: [],
            recentIntents: Array.from({ length: intentCount }, (_, idx) => ({
              createdAt: "2026-01-01T00:00:00Z",
              failureCode: null,
              holdKind: null,
              holdSince: null,
              id: `intent-${idx}`,
              intentType: "document.move",
              lane: "document.placement",
              lastAttemptedAt: null,
              lastError: null,
              localId: `doc-${idx}`,
              sourceContainerId: null,
              subjectId: `doc-${idx}`,
              syncStatus: "pending",
              targetContainerId: "folder-1",
              updatedAt: "2026-01-01T00:00:00Z",
            })),
            recentNotices: [],
            schemaVersion: 25,
            syncStatus: null,
            tableCount: 74,
            version: "0.4.2",
          },
        };
        return { kind: "sliceSnapshot", snapshot };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushHandlers = handlers;
      return () => {
        pushHandlers = null;
      };
    },
  };

  const captured: {
    generateKey: (() => Promise<boolean>) | null;
    rustEngineValue: string;
    rustMonitorValue: string | null;
  } = {
    generateKey: null,
    rustEngineValue: "",
    rustMonitorValue: null,
  };

  function Probe() {
    captured.generateKey = useIdentity().generateKey;
    const rows = useSystemEnvironment();
    captured.rustEngineValue =
      rows.find((row) => row.label === ENVIRONMENT_LABELS.rustEngine)?.value ??
      "";
    captured.rustMonitorValue =
      rows.find((row) => row.label === ENVIRONMENT_LABELS.rustEngineMonitor)
        ?.value ?? null;
    return null;
  }

  const hostConfig = createTestHostConfig().withOverrides({
    createEngineClient: async () => createEngineClient(transport),
    disableLocalIdentityPersistence: true,
    storagePersistence: {
      databasePersistence: "memory",
      requestPersistentStorage: false,
    },
  });

  const view = render(
    <AppRuntimeProvider autoProvisionEnabled={false} hostConfig={hostConfig}>
      <Probe />
    </AppRuntimeProvider>,
  );

  expect(captured.rustEngineValue).toBe("Keyless");
  expect(captured.rustMonitorValue).toBeNull();

  await act(async () => {
    await captured.generateKey?.();
  });

  await waitFor(() => {
    expect(captured.rustEngineValue).toBe(
      "Ready (v0.4.2 · schema v25 · 74 tables · sync active)",
    );
    expect(captured.rustMonitorValue).toBe(
      "1 intents · 0 notices · 0 incidents · 1 paused orgs",
    );
  });

  monitorRevision = 2;
  intentCount = 3;
  act(() => {
    pushHandlers?.onInvalidateSlices?.(["system-monitor"]);
  });

  await waitFor(() => {
    expect(captured.rustMonitorValue).toBe(
      "3 intents · 0 notices · 0 incidents · 1 paused orgs",
    );
  });

  act(() => {
    pushHandlers?.onSyncStatus?.(
      createIdleEngineSyncStatus({
        lastLaneErrors: { "doc:1": "timeout", "struct:parent:root": "offline" },
      }),
    );
  });

  await waitFor(() => {
    expect(captured.rustMonitorValue).toBe(
      "3 intents · 0 notices · 0 incidents · 1 paused orgs · 2 retrying lanes",
    );
  });

  view.unmount();
});
