import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import {
  getPaneRoot,
  getPaneUserId,
  interact,
  renderDualPane,
  waitForDualPaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createOrganizationGroup,
  openOrgManager,
} from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import { createPeerIdentityLink } from "../../../../test/helpers/identity/identityLinkFixtures";
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { requestPath } from "../../../../test/helpers/pane/dualPaneRequestSummary";
import {
  cleanupPaneTestEnvironment,
  waitForPaneRuntimeToSettle,
} from "../../../../test/helpers/pane/paneTestUtils";
import { profileProxiedApiRequests } from "../../../../test/helpers/proxiedApiRequestBudget";
import { documentSyncIntentCounts } from "../../../../test/helpers/proxiedApiRequestMetrics";
import { measureWorkflowRequests } from "../../../../test/helpers/workflowRequestBudget";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

/** The answer to a change carries what is new in the lists, on a first add too. */
const NEVER_READ = {
  "GET /organizations/:organizationId/read-model": 0,
  "GET /principals/history": 0,
};

test("group creation and adding a peer have separate request budgets", async () => {
  useTestApiAppHandlers();
  const view = renderDualPane();
  const pane = getPaneRoot(view, "left");
  const peer = getPaneRoot(view, "right");
  await waitForDualPaneProvisioning(pane, peer);
  await waitForPersonalBootstrap(2);
  await openOrgManager(pane);
  const peerId = getPaneUserId(peer);
  for (const group of ["first", "second"] as const) {
    await waitForPaneRuntimeToSettle(20_000);
    const pairStart = listProxiedApiRequests().length;
    await measureWorkflowRequests({
      label: `create ${group} organization group`,
      operation: () => createOrganizationGroup(pane, `Budget ${group} group`),
      budget: {
        // Measured 3 in every run, with no headroom: the organization's
        // policy, the folder that seals the names, and the change. A create
        // keeps the organization directory's key, so it checks the admins'
        // user key epochs (#3580) against the device chains this pane holds
        // and reads none: the only admin is the creator, whose chain its
        // registration left in memory.
        total: 3,
        byRequest: {
          ...NEVER_READ,
          "GET /auth/device-states/:userId": 0,
          "POST /containers/writer-projections/query": 1,
          "GET /principals/group/:groupId/policy": 0,
          "GET /principals/organization/:organizationId/policy": 1,
          "POST /organizations/:organizationId/groups": 1,
        },
      },
      mutations: [
        {
          method: "POST",
          path: /^\/organizations\/[^/]+\/groups$/u,
          count: 1,
        },
      ],
    });
    const membershipRequests = await measureWorkflowRequests({
      label: `add peer to ${group} custom group`,
      operation: async () => {
        const input = within(pane).getByLabelText(
          "Roster user or identity link",
        );
        invariant(input instanceof HTMLInputElement, "Expected user id input");
        const peerIdentityLink = await createPeerIdentityLink(peerId);
        await interact(() => {
          fireEvent.change(input, { target: { value: peerIdentityLink } });
        });
        const add = within(pane).getByRole("button", { name: "Add" });
        await waitFor(() => {
          expect(add.hasAttribute("disabled")).toBe(false);
        });
        await interact(() => {
          fireEvent.click(add);
        });
        await waitFor(
          () => {
            expect(input.value).toBe("");
            expect(
              Array.from(
                pane.querySelectorAll(".org-manager-member-row [title]"),
              ).some((element) => element.getAttribute("title") === peerId),
            ).toBe(true);
          },
          { timeout: 15_000 },
        );
      },
      budget: {
        // Adding a peer reads the peer's user device chain once to target its
        // active user key epoch (#3580), though it enrolls the peer in Members
        // and in the group. The admin's device signs, so the peer reads the
        // admin's chain once to verify it, and holds it for the second group.
        // The admin's own key is never read: that device signs with it.
        // Each add reads the folder that seals the group names, since the
        // engine compares the group's name with the one the user chose. The
        // first one reads it again for the change, as it gives Members a new
        // key.
        // Measured 17 and 3 in every run (+1 container projection when the
        // peer joins Members and verifies the independent Roster Profiles
        // root); the first add keeps the one call of headroom its document
        // projection names.
        total: group === "first" ? 18 : 3,
        byRequest: {
          ...NEVER_READ,
          "GET /auth/device-states/:userId": group === "first" ? 2 : 0,
          "POST /containers/writer-projections/query":
            group === "first" ? 4 : 1,
          "GET /organization-memberships": group === "first" ? 1 : 0,
          "GET /principals/group/:groupId/policy": group === "first" ? 2 : 0,
          // None: each pane verified the other's identity link when the
          // dual pane started, so both hold the identity the add resolves.
          "GET /auth/user-identity/:userId": 0,
          "GET /principals/organization/:organizationId/policy":
            group === "first" ? 2 : 1,
          "PUT /organizations/:organizationId/groups/:groupId/policy-commit": 1,
          // Measured 1. A concurrent policy advance can require a fresh
          // post-create proof, which is the first add's one call of headroom.
          "POST /documents/writer-projections/query": group === "first" ? 2 : 0,
          "POST /documents/:documentId/sync": group === "first" ? 2 : 0,
          "POST /containers/parent-lanes/query": group === "first" ? 1 : 0,
          "POST /containers/documents/query": group === "first" ? 1 : 0,
          "GET /organizations/:organizationId/billing":
            group === "first" ? 1 : 0,
        },
      },
      mutations: [
        {
          method: "PUT",
          path: /^\/organizations\/[^/]+\/groups\/[^/]+\/policy-commit$/u,
          count: 1,
        },
      ],
    });
    expect(documentSyncIntentCounts(membershipRequests).writeBearing).toBe(0);
    const commit = membershipRequests.find(
      (request) =>
        request.method === "PUT" &&
        new URL(request.url).pathname.endsWith("/policy-commit"),
    );
    invariant(commit, "Expected a membership commit");
    invariant(commit.requestBody, "Expected a membership request body");
    const body: unknown = JSON.parse(commit.requestBody);
    if (group === "first") expect(body).toHaveProperty("memberPolicy");
    else expect(body).not.toHaveProperty("memberPolicy");
    // The first pair adds private metadata-root authority reads. Each pair's
    // ceiling is the sum of its phases', so it limits nothing the phase
    // budgets do not: it only catches a request sent outside the two measured
    // windows, after the create's closes and before the add's opens.
    const combined = listProxiedApiRequests().slice(pairStart);
    profileProxiedApiRequests(
      `create and add peer to ${group} group`,
      pairStart,
    );
    expect(combined.length).toBeLessThanOrEqual(group === "first" ? 21 : 6);
    expect(
      combined.filter(
        (request) =>
          request.method === "GET" &&
          requestPath(request.url) === "/principals/history",
      ).length,
    ).toBeLessThanOrEqual(0);
  }
}, 90_000);
