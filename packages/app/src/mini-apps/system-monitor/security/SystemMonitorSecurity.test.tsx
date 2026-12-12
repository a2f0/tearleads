import { afterEach, expect, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { KeyingVerificationError } from "@tearleads/crypto";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import { openSystemMonitor } from "../../../../test/helpers/openSystemMonitor";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../../test/helpers/paneTestUtils";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";

afterEach(async () => {
  await cleanupPaneTestEnvironment();
  window.history.replaceState(null, "", "/");
}, MOCK_SERVER_RESET_TIMEOUT_MS);

const sdkRef: { current: Tearleads | null } = { current: null };

function CaptureSdk() {
  sdkRef.current = useTearleads();
  return null;
}

async function recordIncident(
  code: KeyingVerificationError["code"],
  operation: string,
) {
  const sdk = sdkRef.current;
  if (!sdk) throw new Error("The pane SDK was not captured.");
  await act(async () => {
    expect(
      await sdk.securityIncidents.record(
        new KeyingVerificationError(code, "verification failed"),
        {
          objectId: "6a1f0c2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b",
          objectKind: "document",
          operation,
        },
      ),
    ).toBe("recorded");
  });
}

test(
  "the Security tab lists recorded incidents as they arrive, with recovery guidance",
  async () => {
    const view = renderPane({
      children: <CaptureSdk />,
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
    expect(monitor.queryByText("Server state went backwards")).toBeNull();

    await recordIncident("rollback", "document.sync");
    await monitor.findByText("Server state went backwards");
    const table = view.getByRole("table", { name: "Security incidents" });
    await waitFor(() => {
      expect(within(table).getAllByRole("row")).toHaveLength(3);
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
    expect(within(table).getAllByRole("row")).toHaveLength(3);

    fireEvent.click(view.getByRole("button", { name: "Export Local Changes" }));
    await view.findByRole(
      "region",
      { name: "Backup / Restore" },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
  },
  PANE_ASYNC_TEST_TIMEOUT_MS * 3,
);
