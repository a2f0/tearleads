import { afterEach, expect, test } from "bun:test";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import { waitForAppTestRuntimeToSettle } from "../../../../test/helpers/appRuntimeIdle";
import {
  getPaneRoot,
  interact,
  renderSinglePane,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { openOrgManager } from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  requestPath,
  summarizeProxiedApiRequests,
  truncateText,
} from "../../../../test/helpers/pane/dualPaneRequestSummary";
import { cleanupPaneTestEnvironment } from "../../../../test/helpers/pane/paneTestUtils";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";
import { ORG_MANAGER_LABELS } from "../../../mini-apps/org-manager/labels";
import { DATA_USAGE_LABELS } from "../../../mini-apps/shared/dataUsageLabels";

const ORG_MANAGER_USAGE_TEST_TIMEOUT_MS = 60_000;
const BOOTSTRAP_SYNC_SETTLE_TIMEOUT_MS = 6_000;
const ORG_MANAGER_RENDER_TIMEOUT_MS = 10_000;
const NETWORK_IDLE_QUIET_MS = 25;

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

async function openOrgManagerUsage(pane: HTMLElement) {
  await openOrgManager(pane, { timeoutMs: ORG_MANAGER_RENDER_TIMEOUT_MS });
  await interact(() => {
    fireEvent.click(
      within(pane).getByRole("button", { name: ORG_MANAGER_LABELS.usage }),
    );
  });

  await waitFor(
    () => {
      expect(
        within(pane).getByText(DATA_USAGE_LABELS.organizationDataUsage),
      ).toBeTruthy();
    },
    { timeout: ORG_MANAGER_RENDER_TIMEOUT_MS },
  );
}

function getOrgManagerWindowRoot(pane: HTMLElement): HTMLElement {
  const orgManagerTitle = within(pane).getByText("Org Manager", {
    selector: ".window-titlebar-title",
  });
  const orgManagerWindow = orgManagerTitle.closest<HTMLElement>(".window");
  invariant(orgManagerWindow, "Expected Org Manager window.");
  return orgManagerWindow;
}

function openOrgManagerViewMenu(pane: HTMLElement): HTMLElement {
  const orgManagerWindow = getOrgManagerWindowRoot(pane);
  const viewMenuButton = within(orgManagerWindow).getByRole("menuitem", {
    name: "View",
  });

  if (viewMenuButton.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(viewMenuButton);
  }

  return orgManagerWindow;
}

function clickAvailableOrgManagerRefresh(pane: HTMLElement): boolean {
  const orgManagerWindow = openOrgManagerViewMenu(pane);
  const refreshButton = within(orgManagerWindow).queryByRole("menuitem", {
    name: "Refresh",
  });

  if (refreshButton instanceof HTMLButtonElement && !refreshButton.disabled) {
    fireEvent.click(refreshButton);
    return true;
  }

  return false;
}

function countOrganizationDataUsageRequests(): number {
  return listProxiedApiRequests().filter(
    (request) =>
      request.method === "GET" &&
      requestPath(request.url).endsWith("/data-usage"),
  ).length;
}

function listPaneErrorLines(pane: HTMLElement): string[] {
  const text = pane.textContent ?? "";
  return text
    .split(/(?=\[\d{1,2}:\d{2}:\d{2})/u)
    .filter((line) => line.includes("ERROR:"))
    .map((line) => truncateText(line));
}

test(
  "registered pane org manager usage baselines bootstrap documents and updates",
  async () => {
    useTestApiAppHandlers();
    const view = renderSinglePane();
    const pane = getPaneRoot(view, "left");

    await waitForSinglePaneProvisioning(pane);
    await openOrgManagerUsage(pane);
    await act(async () => {
      await waitForAppTestRuntimeToSettle({
        apiQuietMs: NETWORK_IDLE_QUIET_MS,
        timeoutMs: BOOTSTRAP_SYNC_SETTLE_TIMEOUT_MS,
      });
    });
    // The settle quiet window coalesces the probe's yielded per-container turns
    // into one remote Usage reconcile after all startup sync work is quiet.
    expect(countOrganizationDataUsageRequests()).toBeLessThanOrEqual(1);

    // This is the org-manager-plus-system-bootstrap baseline. Usage counts
    // synced document update rows, not every document shell created by
    // registration. Eight documents / eight updates decompose as:
    //   1. root "/" metadata document                             (1 update)
    //   2. "Roster Profiles" container metadata document          (1 update)
    //   3. current user's roster profile document (display names) (1 update)
    //   4. "Organization Metadata" container metadata document    (1 update)
    //   5. Contacts system container metadata document            (1 update)
    //   6. Trash system container metadata document               (1 update)
    //   7. self-contact document inside Contacts                  (1 update)
    //   8. organization profile document ("Personal Org")         (1 update)
    // Document 4 is the org-public metadata container minted at
    // registration and read-granted to the Members group so any active
    // roster member can decrypt org-wide public fields; its own metadata
    // document syncs during bootstrap. Trash metadata is committed in the
    // registration transaction. Documents 5 and 7 come from the post-auth
    // promotion pass: Contacts starts device-first LOCAL-ONLY, then promotion
    // also re-runs the self-contact bootstrap with the remote identity so both
    // become synced. The auth-aware billing bootstrap flushes the organization
    // profile linked into the org metadata container once the trial is loaded.
    await waitForCondition(
      () => {
        if (pane.textContent?.includes("8 documents, 8 updates")) {
          return true;
        }

        clickAvailableOrgManagerRefresh(pane);
        return false;
      },
      () =>
        `Org Manager usage did not report the bootstrap document baseline.\nrequests=\n${summarizeProxiedApiRequests()}\npane=${truncateText(pane.textContent ?? "")}`,
      // The post-auth Contacts promotion pass that yields documents 5 and 7 is
      // verification-gated since #2276 and exceeds 10s under a loaded runner.
      40_000,
    ).catch((error: unknown) => {
      const latestUsage = listProxiedApiRequests()
        .filter((request) => requestPath(request.url).endsWith("/data-usage"))
        .at(-1);
      throw new Error(
        `Latest organization usage: ${latestUsage?.responseBody}`,
        { cause: error },
      );
    });
    expect(listPaneErrorLines(pane)).toEqual([]);
  },
  ORG_MANAGER_USAGE_TEST_TIMEOUT_MS,
);
