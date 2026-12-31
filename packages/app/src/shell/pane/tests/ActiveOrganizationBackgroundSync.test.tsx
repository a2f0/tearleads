import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import { waitForAppTestRuntimeQuiet } from "../../../../test/helpers/appRuntimeIdle";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  getPaneRoot,
  getPaneUserId,
  interact,
  POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  renderDualPane,
  waitForDualPaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { importPeerIntoRoster } from "../../../../test/helpers/dual-pane/dualPaneRosterKit";
import {
  addPeerToAdminsGroup,
  createOrganizationGroup,
  openOrgManager,
} from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  inspectPolicyVersionDetail,
  listPolicyVersions,
  openOrganizationPolicyHistoryTab,
} from "../../../../test/helpers/org-manager/policyHistoryTable";
import { organizationSwitcherOptions } from "../../../../test/helpers/organizationSwitcherOptions";
import { requestPath } from "../../../../test/helpers/pane/dualPaneRequestSummary";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";

interface VerifyResponse {
  organizationId?: unknown;
  token?: unknown;
  userId?: unknown;
}

function readPaneSession(userId: string): {
  authorization: string;
  organizationId: string;
} {
  for (const request of listProxiedApiRequests()) {
    if (
      request.method !== "POST" ||
      requestPath(request.url) !== "/auth/verify" ||
      request.status !== 200
    ) {
      continue;
    }
    const body = JSON.parse(request.responseBody) as VerifyResponse;
    if (
      body.userId === userId &&
      typeof body.token === "string" &&
      typeof body.organizationId === "string"
    ) {
      return {
        authorization: `Bearer ${body.token}`,
        organizationId: body.organizationId,
      };
    }
  }
  throw new Error(`No authenticated session found for ${userId}`);
}

async function closeOrgManager(pane: HTMLElement): Promise<void> {
  const closeButton = pane.querySelector<HTMLButtonElement>(".window-close");
  invariant(closeButton, "Expected Org Manager window close button.");
  await interact(() => {
    fireEvent.click(closeButton);
  });
  await waitFor(() => {
    expect(within(pane).queryByRole("button", { name: "Groups" })).toBeNull();
  });
}

async function switchOrgManagerToForeignOrg(pane: HTMLElement): Promise<void> {
  await openOrgManager(pane);
  const switcher = within(pane).getByRole("combobox", {
    name: "Organizations",
  });
  invariant(switcher instanceof HTMLButtonElement, "Expected org switcher.");
  await interact(() => {
    fireEvent.click(switcher);
  });
  const foreignOption = await waitFor(() => {
    const options = organizationSwitcherOptions(pane);
    expect(options.length).toBeGreaterThanOrEqual(2);
    const option = options.find(
      (candidate) => candidate.getAttribute("aria-selected") === "false",
    );
    invariant(option, "Expected foreign organization option.");
    return option;
  });
  await interact(() => {
    fireEvent.click(foreignOption);
  });
}

afterEach(async () => {
  cleanup();
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "active organization converges read model, custom group names, and policy history in the background while Org Manager is closed (#3424)",
  async () => {
    let blockLeftAuthToken: string | null = null;
    const heldResolvers: Array<() => void> = [];
    useTestApiAppHandlers({
      holdRequest: (request) => {
        if (
          blockLeftAuthToken !== null &&
          request.headers.get("authorization") === blockLeftAuthToken
        ) {
          return new Promise<void>((resolve) => {
            heldResolvers.push(resolve);
          });
        }
        return undefined;
      },
    });

    const releaseHeld = () => {
      blockLeftAuthToken = null;
      for (const resolve of heldResolvers.splice(0)) {
        resolve();
      }
    };

    try {
      const view = renderDualPane();
      const leftPane = getPaneRoot(view, "left");
      const rightPane = getPaneRoot(view, "right");
      await waitForDualPaneProvisioning(leftPane, rightPane);
      await waitForPersonalBootstrap(2);
      const leftUserId = getPaneUserId(leftPane);
      const rightUserId = getPaneUserId(rightPane);
      const leftSession = readPaneSession(leftUserId);

      // Add right peer to Admins of left's active personal org, then CLOSE Org Manager on left.
      await importPeerIntoRoster(leftPane, rightUserId);
      await addPeerToAdminsGroup(leftPane, rightUserId);
      await closeOrgManager(leftPane);

      // Switch right pane (acting as a remote peer / CLI seed) into left's active org.
      await switchOrgManagerToForeignOrg(rightPane);
      await waitForAppTestRuntimeQuiet({
        quietMs: 400,
        timeoutMs: POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
      });

      // While left has Org Manager CLOSED, right creates a new custom group in left's active org.
      const beforeMutationIndex = listProxiedApiRequests().length;
      await createOrganizationGroup(rightPane, "Background Seed Group");

      // Left must automatically converge in the background:
      // 1. Delta GET /organizations/:id/read-model?cursor=...
      // 2. Background group-name policy read GET /principals/group/:id/policy
      // 3. Active-org background policy history warm GET /organizations/:id/policy-history
      const readModelPath = `/organizations/${leftSession.organizationId}/read-model`;
      const policyHistoryPath = `/organizations/${leftSession.organizationId}/policy-history`;
      await waitForCondition(
        () => {
          const leftReqs = listProxiedApiRequests()
            .slice(beforeMutationIndex)
            .filter(
              (req) =>
                req.authorization === leftSession.authorization &&
                req.method === "GET" &&
                req.status === 200,
            );
          const syncedDeltaReadModel = leftReqs.some(
            (req) =>
              requestPath(req.url) === readModelPath &&
              new URL(req.url).searchParams.has("cursor"),
          );
          const warmedCustomGroupName = leftReqs.some((req) =>
            /^\/principals\/group\/[^/]+\/policy$/u.test(requestPath(req.url)),
          );
          const warmedPolicyHistory = leftReqs.some(
            (req) => requestPath(req.url) === policyHistoryPath,
          );
          return (
            syncedDeltaReadModel && warmedCustomGroupName && warmedPolicyHistory
          );
        },
        "Left pane did not converge read model, custom group name, and policy history in the background.",
        POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
      );
      await waitForAppTestRuntimeQuiet({
        quietMs: 400,
        timeoutMs: POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
      });

      const tap = (el: HTMLElement) => interact(() => fireEvent.click(el));
      const waitForLeftText = (text: string, timeout: number) =>
        waitFor(() => expect(within(leftPane).getByText(text)).toBeTruthy(), {
          timeout,
        });
      // Hold every subsequent HTTP request from left so no server reply can land
      // while opening Org Manager: both the background-synced group and the
      // background-warmed Policy history must render immediately from SQLite.
      blockLeftAuthToken = leftSession.authorization;
      await openOrgManager(leftPane);
      await tap(within(leftPane).getByRole("button", { name: "Groups" }));
      await waitFor(
        () => expect(leftPane.textContent).toContain("Background Seed Group"),
        { timeout: 10_000 },
      );

      await openOrganizationPolicyHistoryTab(leftPane);
      await waitForLeftText("Group created: Background Seed Group", 10_000);
      const newestVersion = listPolicyVersions(leftPane)[0];
      invariant(newestVersion !== undefined, "Expected newest policy version.");
      await inspectPolicyVersionDetail(leftPane, newestVersion, (detail) => {
        expect(
          within(detail).getByText("Group created: Background Seed Group"),
        ).toBeTruthy();
      });

      // Release HTTP while leaving Policy history OPEN on left. When right
      // creates another group, left's open Policy history table must update
      // live without clicking Refresh.
      releaseHeld();
      await createOrganizationGroup(rightPane, "Live Delta Group");
      await waitForLeftText(
        "Group created: Live Delta Group",
        POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
      );
    } finally {
      releaseHeld();
    }
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
