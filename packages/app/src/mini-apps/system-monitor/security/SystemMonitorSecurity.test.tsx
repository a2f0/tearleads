import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import type { KeyingVerificationError } from "@tearleads/crypto";
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import { openSystemMonitor } from "../../../../test/helpers/openSystemMonitor";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../../test/helpers/pane/paneTestUtils";
import { WRONG_KEYS_GUIDANCE } from "../../../components/security-incidents/securityIncidentGuidance";
import * as EngineSlice from "../../../providers/engine/useEngineSlice";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import type { GroupKeyRefusalNotice } from "../../../stores/security-incidents/groupKeyRefusalNotices";
import * as Incidents from "../../../stores/security-incidents/SecurityIncidentsProvider";
import * as RefusalNotices from "../../../stores/security-incidents/useGroupKeyRefusalNotices";
import { SystemMonitorSecurity } from "./SystemMonitorSecurity";

afterEach(async () => {
  mock.restore();
  await cleanupPaneTestEnvironment();
  window.history.replaceState(null, "", "/");
}, MOCK_SERVER_RESET_TIMEOUT_MS);

const engineClientRef: { current: EngineClient | null } = { current: null };

function CaptureEngineClient() {
  engineClientRef.current = useIdentityEngineClient();
  return null;
}

async function capturedEngineClient(): Promise<EngineClient> {
  await waitFor(
    () => {
      expect(engineClientRef.current).not.toBeNull();
    },
    { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
  );
  const engineClient = engineClientRef.current;
  if (!engineClient)
    throw new Error("The pane engine client was not captured.");
  return engineClient;
}

async function recordIncident(
  code: KeyingVerificationError["code"],
  operation: string,
  objectId = "6a1f0c2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b",
) {
  const engineClient = await capturedEngineClient();
  await act(async () => {
    const result = await engineClient.dispatch({
      input: {
        code,
        objectId,
        objectKind: "document",
        operation,
      },
      method: "recordSecurityIncident",
    });
    expect(result.kind).toBe("securityIncidentRecorded");
    if (result.kind === "securityIncidentRecorded") {
      expect(result.incident).not.toBeNull();
    }
  });
}

test(
  "the Security tab lists recorded incidents as they arrive, with recovery guidance",
  async () => {
    const view = renderPane({
      children: <CaptureEngineClient />,
      hostConfig: createTestHostConfig({ autoProvisionIdentity: true }),
      pinSystemMonitor: false,
    });
    openSystemMonitor(view);
    // The pane alert repeats the recovery titles, so read the window alone.
    const monitor = within(
      await view.findByRole("region", { name: "System Monitor" }),
    );
    fireEvent.click(await monitor.findByRole("tab", { name: "Security" }));
    await view.findByText(
      "No security incidents",
      {},
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    await recordIncident("hash_mismatch", "hydrate_attachment");
    await monitor.findByText("Data failed verification");
    expect(monitor.getAllByText(WRONG_KEYS_GUIDANCE.title)).toHaveLength(1);
    expect(monitor.queryByText("Server state went backwards")).toBeNull();

    // Only an incident that asks to start over offers the way there.
    const exportButton = { name: "Export Local Changes" };
    await recordIncident("object_mismatch", "organization.accepted");
    await monitor.findByText("Your changes may have been read");
    expect(monitor.queryByRole("button", exportButton)).toBeNull();
    await recordIncident("object_mismatch", "organization.undecided");
    await monitor.findByRole("button", exportButton);
    expect(
      monitor.getByRole("button", { name: "Open Identity Manager" }),
    ).toBeTruthy();

    await recordIncident("rollback", "document.sync");
    await monitor.findByText("Server state went backwards");
    // The way out of wrong keys comes after what is more urgent, and after the
    // refused data that leads to it.
    const shown =
      view.getByRole("region", { name: "System Monitor" }).textContent ?? "";
    const places = [
      "Your changes may have been read",
      "Server state went backwards",
      "Data failed verification",
      WRONG_KEYS_GUIDANCE.title,
      "Last seen",
    ].map((text) => shown.indexOf(text));
    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
    const table = view.getByRole("table", { name: "Security incidents" });
    await waitFor(() => {
      expect(within(table).getAllByRole("row")).toHaveLength(5);
    });
    expect(within(table).getByText("Rollback")).toBeTruthy();
    expect(within(table).getByText("Hash mismatch")).toBeTruthy();
    expect(within(table).getByText("document.sync")).toBeTruthy();
    expect(within(table).getByText("hydrate_attachment")).toBeTruthy();

    // A repeat of the same incident raises its count instead of adding a row.
    await recordIncident("rollback", "document.sync");
    await waitFor(() => {
      const rollbackRow = within(table).getByText("Rollback").closest("tr");
      expect(rollbackRow?.textContent).toMatch(/2$/);
    });
    expect(within(table).getAllByRole("row")).toHaveLength(5);

    const [exportChanges] = monitor.getAllByRole("button", exportButton);
    if (!exportChanges) throw new Error("no button exports the changes");
    fireEvent.click(exportChanges);
    await view.findByRole(
      "region",
      { name: "Backup / Restore" },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
  },
  PANE_ASYNC_TEST_TIMEOUT_MS * 3,
);

test(
  "an incident of a note that was tied to somebody else's document names the note and the way out",
  async () => {
    const view = renderPane({
      children: <CaptureEngineClient />,
      hostConfig: createTestHostConfig({ autoProvisionIdentity: true }),
      pinSystemMonitor: false,
    });
    openSystemMonitor(view);
    const monitor = within(
      await view.findByRole("region", { name: "System Monitor" }),
    );
    fireEvent.click(await monitor.findByRole("tab", { name: "Security" }));
    const engineClient = await capturedEngineClient();
    const localId = crypto.randomUUID();
    await act(async () => {
      await engineClient.dispatch({
        method: "saveDocument",
        params: {
          documentKind: "note",
          localId,
          text: "Letter to my doctor",
        },
      });
    });
    await recordIncident(
      "signer_mismatch",
      "document.adoption.verify",
      localId,
    );
    await monitor.findByText(/save it as a copy/);
    const table = view.getByRole("table", { name: "Security incidents" });
    await within(table).findByText("Letter to my doctor");
    expect(
      within(table).getByText("Connected to somebody else's item"),
    ).toBeTruthy();
    // Nothing was refused here that wrong keys could explain.
    expect(monitor.queryByText(WRONG_KEYS_GUIDANCE.title)).toBeNull();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS * 2,
);

test("the way out of wrong keys is shown once for several groups", () => {
  const notice = { member: "Carol", organization: "Acme" };
  let notices: ReadonlyArray<GroupKeyRefusalNotice> = [
    { ...notice, group: "Design", id: "design" },
    { ...notice, group: "Members", id: "members" },
  ];
  spyOn(RefusalNotices, "useGroupKeyRefusalNotices").mockImplementation(
    () => notices,
  );
  spyOn(Incidents, "useSecurityIncidents").mockImplementation(() => ({
    incidents: [],
    requestId: 0,
    status: "ready",
  }));
  const view = render(<SystemMonitorSecurity />);
  expect(view.getAllByText(WRONG_KEYS_GUIDANCE.title)).toHaveLength(1);
  // The notices are in the tab already, so they do not send the user there.
  const text = view.container.textContent ?? "";
  expect(text.split(`see “${WRONG_KEYS_GUIDANCE.title}” below`)).toHaveLength(
    3,
  );
  expect(text).not.toContain("the Security tab");
  notices = notices.map((shown) => ({ ...shown, member: null }));
  view.rerender(<SystemMonitorSecurity />);
  expect(view.queryByText(WRONG_KEYS_GUIDANCE.title)).toBeNull();
});

test("surfaces degraded and expired transparency witness freshness banners", () => {
  let freshness: "degraded" | "disabled" | "expired" | "verified" = "degraded";
  let degradedLogs: ReadonlyArray<string> = [
    "transparency.tearleads.com/v1/prod",
  ];
  let freshnessError: string | null = null;
  spyOn(RefusalNotices, "useGroupKeyRefusalNotices").mockImplementation(
    () => [],
  );
  spyOn(Incidents, "useSecurityIncidents").mockImplementation(() => ({
    incidents: [],
    requestId: 0,
    status: "ready",
  }));
  const syncStatusSpy = spyOn(
    EngineSlice,
    "useEngineSyncStatus",
  ).mockImplementation(
    () =>
      ({
        transparencyDegradedLogIds: degradedLogs,
        transparencyFreshnessError: freshnessError,
        transparencyFreshnessStatus: freshness,
      }) as ReturnType<typeof EngineSlice.useEngineSyncStatus>,
  );

  const view = render(<SystemMonitorSecurity />);
  expect(syncStatusSpy).toHaveBeenCalledTimes(1);
  expect(
    view.getByText("Transparency witness freshness degraded"),
  ).toBeTruthy();
  expect(view.container.textContent).toContain(
    "transparency witness coverage is more than 15 minutes behind",
  );
  expect(view.container.textContent).toContain(
    "transparency.tearleads.com/v1/prod",
  );

  freshness = "expired";
  degradedLogs = [];
  freshnessError = "effective lag 90000s";
  view.rerender(<SystemMonitorSecurity />);
  expect(view.getByText("Transparency witness freshness expired")).toBeTruthy();
  expect(view.container.textContent).toContain("effective lag 90000s");

  freshness = "verified";
  freshnessError = null;
  view.rerender(<SystemMonitorSecurity />);
  expect(
    view.queryByText("Transparency witness freshness degraded"),
  ).toBeNull();
  expect(view.queryByText("Transparency witness freshness expired")).toBeNull();
});
