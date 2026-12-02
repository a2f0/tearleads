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
import { requestPath } from "../../../../test/helpers/dualPaneRequestSummary";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  waitForPaneRuntimeToSettle,
} from "../../../../test/helpers/paneTestUtils";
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
  expect(firstSyncMinLsns.length).toBeGreaterThan(0);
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
        // Sign-in enrolls the device: one root-signed genesis (#3503).
        { method: "PUT", path: /^\/auth\/device-state$/u, count: 1 },
      ],
      budget: {
        // Held-history recovery, read-path policy warmers, and retiring
        // pullSystemDocument (#3515) dropped bootstrap from 20 calls to 14
        // measured in every run (275.2 KB sent, 24.8 KB received); keep one
        // call of scheduling headroom for a second root-lane sync pass, which
        // no measured run took. Enrolling the device at the first sign-in
        // then added two calls, a chain read and the genesis commit (#3503),
        // which measured 295.0 KB sent in all.
        total: 17,
        bodyBytes: { request: 300_000, response: 26_500 },
        byRequest: {
          "GET /auth/device-states/:userId": 1,
          "PUT /auth/device-state": 1,
          "GET /auth/device-state/keys": 0,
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
          "GET /containers/:containerId/writer-projection": 1,
          // Provisioning commits the root's metadata, so no device-first copy
          // is replayed through a document projection. Discovery reuses the
          // signed heads of the seeded profile documents.
          "GET /documents/:documentId/writer-projection": 0,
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
        // Provisioning primes the new organization's policy locally, so
        // activation runs in 5 calls (210.4 KB sent, 13.0 KB received).
        total: 5,
        bodyBytes: { request: 215_000, response: 15_000 },
        byRequest: {
          "GET /principals/organization/:organizationId/policy": 0,
          "GET /principals/group/:groupId/policy": 0,
          // Provisioning seeds the organization profile document's signed
          // head, so discovery needs no projection or public history for it.
          "GET /documents/:documentId/writer-projection": 0,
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
