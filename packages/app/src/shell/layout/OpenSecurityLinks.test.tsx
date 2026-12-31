import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { EngineClient, SecurityIncident } from "@tearleads/client-sdk";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { openSystemMonitor } from "../../../test/helpers/openSystemMonitor";
import { listVaultContainers } from "../../../test/helpers/pane/paneContactsFolders";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  openExplorer,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../test/helpers/pane/paneTestUtils";
import { systemMonitorModeStorageKey } from "../../mini-apps/system-monitor/systemMonitorMode";
import { useAppNavigationActions } from "../../navigation/AppNavigationProvider";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import * as RefusalNotices from "../../stores/security-incidents/useGroupKeyRefusalNotices";
import * as TestSystemBanner from "./TestSystemBanner";

type View = ReturnType<typeof renderPane>;

const MODE_KEY = systemMonitorModeStorageKey("left");
const WAIT = { timeout: PANE_ASYNC_TEST_TIMEOUT_MS };
const REFUSALS = [
  {
    group: "Design",
    id: "acme-design-carol",
    member: "Carol",
    organization: "Acme",
  },
];

const REFUSAL_TITLE = "The key of the group “Design” was not renewed";

/** No link of the app names a tab on the pinned monitor yet. */
function StatusLink() {
  const { openMiniApp } = useAppNavigationActions();
  return (
    <button
      onClick={() =>
        openMiniApp({ appId: "system-monitor", pathSegments: ["status"] })
      }
      type="button"
    >
      Open Status
    </button>
  );
}

const engineClientRef: { current: EngineClient | null } = { current: null };

function CaptureEngineClient() {
  engineClientRef.current = useIdentityEngineClient();
  return null;
}

afterEach(async () => {
  mock.restore();
  engineClientRef.current = null;
  await cleanupPaneTestEnvironment();
  window.history.replaceState(null, "", "/");
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function requireEngineClient(): EngineClient {
  const client = engineClientRef.current;
  if (!client) throw new Error("The pane engine client was not captured.");
  return client;
}

/** A pane whose vault answers, so that it can record incidents. */
async function renderReadyPane(): Promise<View> {
  const view = renderPane({
    children: <CaptureEngineClient />,
    hostConfig: createTestHostConfig({ autoProvisionIdentity: true }),
    pinSystemMonitor: false,
  });
  await waitFor(async () => {
    const listed = await requireEngineClient().dispatch({
      method: "listSecurityIncidents",
    });
    expect(listed.kind).toBe("securityIncidents");
  }, WAIT);
  return view;
}

async function recordIncident(
  objectKind: NonNullable<SecurityIncident["objectKind"]>,
  objectId: string,
) {
  await act(async () => {
    const recorded = await requireEngineClient().dispatch({
      input: { code: "rollback", objectId, objectKind, operation: "test.sync" },
      method: "recordSecurityIncident",
    });
    expect(recorded.kind).toBe("securityIncidentRecorded");
  });
}

function findMonitorWindow(view: View): Promise<HTMLElement> {
  return view.findByRole("region", { name: "System Monitor" }, WAIT);
}

function desktopMonitor(view: View): Element | null {
  return view.container.querySelector(".pane-main > .pane-content");
}

function expectPinned(view: View) {
  expect(view.queryByRole("region", { name: "System Monitor" })).toBeNull();
  expect(desktopMonitor(view)).not.toBeNull();
  expect(localStorage.getItem(MODE_KEY)).toBe("pinned");
}

async function pinToDesktop(view: View) {
  const monitor = within(await findMonitorWindow(view));
  fireEvent.click(
    await monitor.findByRole("button", { name: "Pin to Desktop" }, WAIT),
  );
  await waitFor(() => expectPinned(view), WAIT);
}

/** The Security tab is open in the pane's one monitor, a window now. */
async function expectSecurityShown(view: View): Promise<HTMLElement> {
  const monitor = await findMonitorWindow(view);
  const tab = await within(monitor).findByRole("tab", { name: "Security" });
  expect(tab.getAttribute("aria-selected")).toBe("true");
  expect(desktopMonitor(view)).toBeNull();
  expect(localStorage.getItem(MODE_KEY)).toBe("windowed");
  return monitor;
}

function openSecurityFrom(notice: HTMLElement) {
  fireEvent.click(
    within(notice).getByRole("button", { name: "Open Security" }),
  );
}

async function findPaneNotice(view: View, title: string): Promise<HTMLElement> {
  const notice = (await view.findByText(title, {}, WAIT)).closest(
    ".security-incident-pane-banner",
  );
  if (!(notice instanceof HTMLElement)) throw new Error("No pane notice.");
  return notice;
}

test(
  "the incident notice opens Security while the monitor is pinned",
  async () => {
    const view = await renderReadyPane();
    openSystemMonitor(view);
    await pinToDesktop(view);
    await recordIncident("document", "6a1f0c2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b");

    openSecurityFrom(await findPaneNotice(view, "Security incident detected"));

    // The notice goes, so the window has to say what it said.
    const monitor = await expectSecurityShown(view);
    expect(
      await within(monitor).findByRole(
        "table",
        { name: "Security incidents" },
        WAIT,
      ),
    ).toBeTruthy();
    expect(view.queryByText("Security incident detected")).toBeNull();
    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS * 3,
);

test(
  "the group key notice opens Security while the monitor is pinned",
  async () => {
    spyOn(RefusalNotices, "useGroupKeyRefusalNotices").mockReturnValue(
      REFUSALS,
    );
    const view = renderPane({ pinSystemMonitor: false });
    openSystemMonitor(view);
    await pinToDesktop(view);

    openSecurityFrom(await findPaneNotice(view, REFUSAL_TITLE));

    const monitor = await expectSecurityShown(view);
    // Only the tab says it now.
    expect(
      await within(monitor).findByText(REFUSAL_TITLE, {}, WAIT),
    ).toBeTruthy();
    expect(view.getAllByText(REFUSAL_TITLE)).toHaveLength(1);
    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS * 2,
);

test(
  "a folder's notice in Explorer opens Security while the monitor is pinned",
  async () => {
    const view = await renderReadyPane();
    openSystemMonitor(view);
    await pinToDesktop(view);
    const explorer = await openExplorer(view);
    const root = (await listVaultContainers(requireEngineClient())).find(
      ({ parentId }) => parentId === null,
    );
    if (!root) throw new Error("Expected the root folder.");
    await recordIncident("container", root.id);
    await within(explorer).findByText(
      /^Security incident on this folder/,
      {},
      WAIT,
    );

    openSecurityFrom(explorer);

    await expectSecurityShown(view);
    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS * 3,
);

test(
  "the monitor can be pinned from the Security tab, however it was opened",
  async () => {
    spyOn(RefusalNotices, "useGroupKeyRefusalNotices").mockReturnValue(
      REFUSALS,
    );
    const view = renderPane({ pinSystemMonitor: false });
    openSystemMonitor(view);
    const opened = within(await findMonitorWindow(view));
    fireEvent.click(await opened.findByRole("tab", { name: "Security" }));
    await expectSecurityShown(view);
    await pinToDesktop(view);

    // This window opens for the Security tab, and can still be pinned.
    openSecurityFrom(await findPaneNotice(view, REFUSAL_TITLE));
    await expectSecurityShown(view);
    await pinToDesktop(view);
    expect(view.container.querySelectorAll(".window")).toHaveLength(0);
    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS * 2,
);

test(
  "a link to a tab on the desktop leaves the monitor pinned",
  async () => {
    spyOn(TestSystemBanner, "TestSystemBanner").mockImplementation(StatusLink);
    const view = renderPane({ pinSystemMonitor: false });
    const openStatus = () =>
      fireEvent.click(view.getByRole("button", { name: "Open Status" }));

    openStatus();
    const monitor = within(await findMonitorWindow(view));
    const tab = await monitor.findByRole("tab", { name: "Status" });
    expect(tab.getAttribute("aria-selected")).toBe("true");
    await pinToDesktop(view);

    openStatus();
    expectPinned(view);
    expect(view.container.querySelectorAll(".window")).toHaveLength(0);
    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS * 2,
);
