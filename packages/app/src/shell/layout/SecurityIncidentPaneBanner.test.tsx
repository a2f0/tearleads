import { afterEach, expect, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { KeyingVerificationError } from "@tearleads/crypto";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../test/helpers/paneTestUtils";
import { useTearleads } from "../../providers/sdk/TearleadsProvider";

afterEach(async () => {
  await cleanupPaneTestEnvironment();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
}, MOCK_SERVER_RESET_TIMEOUT_MS);

const sdkRef: { current: Tearleads | null } = { current: null };

function CaptureSdk() {
  sdkRef.current = useTearleads();
  return null;
}

function requireSdk(): Tearleads {
  const sdk = sdkRef.current;
  if (!sdk) throw new Error("The pane SDK was not captured.");
  return sdk;
}

async function recordIncident(code: KeyingVerificationError["code"]) {
  await act(async () => {
    expect(
      await requireSdk().securityIncidents.record(
        new KeyingVerificationError(code, "verification failed"),
        {
          objectId: "6a1f0c2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b",
          objectKind: "document",
          operation: "document.sync",
        },
      ),
    ).toBe("recorded");
  });
}

async function findPaneBanner(view: ReturnType<typeof renderPane>) {
  const title = await view.findByText(
    "Security incident detected",
    {},
    { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
  );
  const banner = title.closest(".security-incident-pane-banner");
  if (!(banner instanceof HTMLElement)) throw new Error("No pane banner.");
  return banner;
}

test(
  "the pane raises new incidents until dismissed, and again on the next one",
  async () => {
    const view = renderPane({
      children: <CaptureSdk />,
      hostConfig: createTestHostConfig({ autoProvisionIdentity: true }),
      pinSystemMonitor: false,
    });
    await waitFor(
      async () => {
        expect(await requireSdk().securityIncidents.list()).toEqual([]);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(view.queryByText("Security incident detected")).toBeNull();

    await recordIncident("rollback");
    const restore = await findPaneBanner(view);
    expect(
      within(restore).getByText("Server state went backwards"),
    ).toBeTruthy();
    fireEvent.click(within(restore).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      expect(view.queryByText("Security incident detected")).toBeNull();
    });

    // Only the new detection is raised; the dismissed rollback stays seen.
    await recordIncident("hash_mismatch");
    const report = await findPaneBanner(view);
    expect(within(report).getByText("Data failed verification")).toBeTruthy();

    // Opening the Security tab from the alert also marks it seen.
    fireEvent.click(
      within(report).getByRole("button", { name: "Open Security" }),
    );
    await view.findByRole(
      "table",
      { name: "Security incidents" },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(view.queryByText("Security incident detected")).toBeNull();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS * 3,
);
