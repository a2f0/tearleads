import { afterEach, expect, test } from "bun:test";
import { waitFor, within } from "@testing-library/react";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  getExplorerSidebarItemsByName,
  getPaneRoot,
  renderSinglePane,
  selectContainerAndWaitForItemTable,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { openExplorer } from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { openOrgManager } from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import { createAdditionalOrganization } from "../../../../test/helpers/dual-pane/organizationCreation";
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
import type { ProxiedApiRequest } from "../../../../test/helpers/proxiedApiResponse";
import { measureWorkflowRequests } from "../../../../test/helpers/workflowRequestBudget";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

function seededDocumentIds(response: unknown): string[] {
  const read = (value: unknown, ...path: string[]): unknown =>
    path.reduce<unknown>(
      (current, key) =>
        typeof current === "object" && current !== null
          ? Reflect.get(current, key)
          : undefined,
      value,
    );
  const systemContainers = read(response, "systemContainers");
  return [
    read(response, "rootMetadataDocumentId"),
    read(response, "rosterProfileContainer", "metadataDocument", "id"),
    read(response, "rosterProfileDocumentId"),
    read(response, "organizationMetadataContainer", "metadataDocument", "id"),
    read(response, "organizationProfileDocumentId"),
    ...(Array.isArray(systemContainers)
      ? systemContainers.map((item) => read(item, "metadataDocument", "id"))
      : []),
  ].filter((id): id is string => typeof id === "string");
}

/**
 * Provisioned documents need no sync read during personal bootstrap; an
 * additional organization opened in Org Manager reads the roster profile with
 * no registration commit position.
 */
function expectSeededFirstSyncs(
  requests: readonly ProxiedApiRequest[],
  provisioningPath: RegExp,
  position: "position" | "none",
): void {
  const provisioning = requests.find(
    (request) =>
      request.method === "POST" &&
      provisioningPath.test(requestPath(request.url)) &&
      request.status === 200,
  );
  if (!provisioning) throw new Error("Expected a provisioning response");
  const response: unknown = JSON.parse(provisioning.responseBody);
  const commitLsn = Reflect.get(Object(response), "commitLsn");
  expect(typeof commitLsn).toBe(
    position === "position" ? "string" : "undefined",
  );
  const firstSyncMinLsns = seededDocumentIds(response).flatMap((documentId) => {
    for (const request of requests) {
      const path = requestPath(request.url);
      if (path.endsWith(`/documents/${documentId}/sync`)) {
        return [
          Reflect.get(
            Object(JSON.parse(request.requestBody ?? "{}")),
            "minLsn",
          ),
        ];
      }
      if (path.endsWith("/documents/pulls/query")) {
        const items = Reflect.get(
          Object(JSON.parse(request.requestBody ?? "{}")),
          "items",
        );
        const match = Array.isArray(items)
          ? items.find(
              (entry) =>
                Reflect.get(Object(entry), "documentId") === documentId,
            )
          : undefined;
        if (match !== undefined) {
          return [Reflect.get(Object(match), "minLsn")];
        }
      }
    }
    return [];
  });
  if (position === "position") {
    expect(firstSyncMinLsns).toHaveLength(0);
    return;
  }
  for (const minLsn of firstSyncMinLsns) {
    expect(minLsn).toBe(commitLsn);
  }
}

test(
  "personal organization bootstrap has a complete request budget",
  async () => {
    useTestApiAppHandlers();
    const bootstrap = await measureWorkflowRequests({
      label: "personal organization bootstrap",
      operation: async () => {
        const pane = getPaneRoot(renderSinglePane(), "left");
        await waitForSinglePaneProvisioning(pane);
        await openExplorer(pane);
        await waitFor(() => {
          for (const name of ["Contacts", "Trash"]) {
            expect(
              getExplorerSidebarItemsByName(pane, name).length,
            ).toBeGreaterThan(0);
          }
        });
        const table = await selectContainerAndWaitForItemTable(
          pane,
          "Contacts",
        );
        await within(table).findByRole("button", { name: "You" });
      },
      mutations: [
        { method: "POST", path: /^\/auth\/register$/u, count: 1 },
        {
          method: "POST",
          path: /^\/containers\/with-metadata-document$/u,
          count: 1,
        },
        { method: "POST", path: /^\/documents$/u, count: 1 },
      ],
      budget: {
        // Registration commits the genesis user_device_states row atomically
        // (#3580) and stores the enrollment with its head, which the sign-in's
        // response reports unchanged: no device chain read, no key envelope
        // read, and no PUT /auth/device-state. It also returns and persists the
        // founding v1 readModel snapshot (#3424), so known_organizations_ack
        // matches the local cursor with zero GET /read-model requests.
        // Measured 8 in fast runs (~386 KB sent including independent-root
        // Roster Profiles Admins/Members grants and KEK wraps, ~21.3 KB
        // received: register, verify, billing, memberships, parent-lanes, 1
        // document listing, create container, create document). Ceiling 15
        // equals the sum of per-route CI scheduling headroom below (+1
        // org-policy, +1 root projection, +2 extra listings, +3 document syncs
        // on a slower runner).
        total: 15,
        bodyBytes: { request: 398_000, response: 24_500 },
        byRequest: {
          "GET /auth/device-states/:userId": 0,
          "PUT /auth/device-state": 0,
          "GET /auth/device-state/keys": 0,
          "GET /organizations/:organizationId/read-model": 0,
          // Measured 1: policy warmer shares the read across post-auth creates.
          "GET /principals/organization/:organizationId/policy": 1,
          "GET /principals/group/:groupId/policy": 0,
          // Founding policy history is already held locally at registration.
          "GET /principals/history": 0,
          // A new device's folders become known after its connection was
          // acknowledged, so they are listed at once while the catch-up
          // waits on the tree crawl. Its sweep then lists every lane the
          // crawl was served, those included: a listing sent before the
          // crawl served a row cannot answer for it.
          "POST /containers/documents/query": 3,
          // Measured 2: the first read of the founder's roster profile and the
          // self contact's write (provisioning commitLsn and seeded birth
          // fields skip empty read-only syncs). Keep one for a second root pass.
          "POST /documents/:documentId/sync": 3,
          // Measured 1: a crawl lists every parent lane in one request.
          "POST /containers/parent-lanes/query": 1,
          "POST /containers/writer-projections/query": 1,
          // Provisioning commits the root's metadata, so no device-first copy
          // is replayed through a document projection. Discovery reuses the
          // signed heads of the seeded profile documents.
          "POST /documents/writer-projections/query": 0,
          "GET /organization-memberships": 1,
          "GET /organizations/:organizationId/billing": 1,
          "POST /auth/register": 1,
          "POST /auth/verify": 1,
          "POST /auth/ws-ticket": 0,
          "POST /containers/with-metadata-document": 1,
          "POST /documents": 1,
        },
      },
    });
    expectSeededFirstSyncs(bootstrap, /^\/auth\/register$/u, "position");
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);

test(
  "additional organization creation and activation have a complete request budget",
  async () => {
    useTestApiAppHandlers();
    const pane = getPaneRoot(renderSinglePane(), "left");
    await waitForSinglePaneProvisioning(pane);
    // Contacts promotion starts after authentication. Its remote commits must
    // finish before measuring creation of a different organization.
    await waitFor(
      () => {
        const committedPosts = listProxiedApiRequests().filter(
          (request) => request.method === "POST" && request.status === 200,
        );
        for (const path of [
          "/containers/with-metadata-document",
          "/documents",
        ]) {
          expect(
            committedPosts.some((request) => request.url.endsWith(path)),
          ).toBe(true);
        }
      },
      { timeout: 20_000 },
    );
    await openOrgManager(pane);
    await waitForPaneRuntimeToSettle(20_000);
    const creation = await measureWorkflowRequests({
      label: "additional organization creation + activation",
      operation: async () => {
        await createAdditionalOrganization(pane, "Request budget org");
        await waitFor(() => {
          expect(
            within(pane).getByRole("combobox", { name: "Organizations" })
              .textContent,
          ).toContain("Request budget org");
        });
      },
      mutations: [{ method: "POST", path: /^\/organizations$/u, count: 1 }],
      budget: {
        // Provisioning primes the new organization's policy and founding
        // readModel snapshot locally (#3424), so known_organizations_ack skips
        // catch-up and Org Manager's org-switch refresh is a 271 B empty delta
        // (measured 4 calls, ~267.5 KB sent, ~14.9 KB received).
        total: 4,
        bodyBytes: { request: 275_000, response: 17_000 },
        byRequest: {
          "GET /principals/organization/:organizationId/policy": 0,
          "GET /principals/group/:groupId/policy": 0,
          // Provisioning seeds the organization profile document's signed
          // head, so discovery needs no projection or public history for it.
          "POST /documents/writer-projections/query": 0,
          "GET /principals/history": 0,
          // One batched listing covers every lane of the new organization.
          "POST /containers/documents/query": 1,
          "GET /organizations/:organizationId/billing": 1,
          "GET /organizations/:organizationId/read-model": 1,
          "POST /documents/:documentId/sync": 1,
          "POST /organizations": 1,
        },
      },
    });
    expectSeededFirstSyncs(creation, /^\/organizations$/u, "none");
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
