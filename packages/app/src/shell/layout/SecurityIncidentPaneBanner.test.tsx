import { afterEach, expect, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import type { KeyingVerificationError } from "@tearleads/crypto";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../test/helpers/pane/paneTestUtils";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";

afterEach(async () => {
  await cleanupPaneTestEnvironment();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
}, MOCK_SERVER_RESET_TIMEOUT_MS);

const engineClientRef: { current: EngineClient | null } = { current: null };

function CaptureEngineClient() {
  engineClientRef.current = useIdentityEngineClient();
  return null;
}

function requireEngineClient(): EngineClient {
  const engineClient = engineClientRef.current;
  if (!engineClient)
    throw new Error("The pane engine client was not captured.");
  return engineClient;
}

async function recordIncident(code: KeyingVerificationError["code"]) {
  await act(async () => {
    const result = await requireEngineClient().dispatch({
      input: {
        code,
        objectId: "6a1f0c2e-3b4d-4e5f-8a6b-7c8d9e0f1a2b",
        objectKind: "document",
        operation: "document.sync",
      },
      method: "recordSecurityIncident",
    });
    expect(result.kind).toBe("securityIncidentRecorded");
    if (result.kind === "securityIncidentRecorded") {
      expect(result.incident).not.toBeNull();
    }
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
      children: <CaptureEngineClient />,
      hostConfig: createTestHostConfig({ autoProvisionIdentity: true }),
      pinSystemMonitor: false,
    });
    await waitFor(
      async () => {
        expect(engineClientRef.current).not.toBeNull();
        const res = await requireEngineClient().dispatch({
          method: "listSecurityIncidents",
        });
        expect(res.kind).toBe("securityIncidents");
        if (res.kind === "securityIncidents") {
          expect(res.incidents).toEqual([]);
        }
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
