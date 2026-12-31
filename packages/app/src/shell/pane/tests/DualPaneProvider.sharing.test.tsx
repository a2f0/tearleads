import { afterEach, expect, test } from "bun:test";
import { cleanup } from "@testing-library/react";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  getPaneRoot,
  getPaneUserId,
  renderDualPane,
  SHARED_NOTE_TITLE,
  waitForDualPaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createChildContainer,
  createNoteWithAttachment,
  openExplorer,
  selectSharedRoot,
  waitForExplorerNoteVisible,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { importPeerIntoRoster } from "../../../../test/helpers/dual-pane/dualPaneRosterKit";
import { shareContainerWithPeer } from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  capturePostShareSyncBaseline,
  waitForNoPostShareSyncFailures,
} from "../../../../test/helpers/dual-pane/dualPaneSyncKit";
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  expectProxiedApiRequestBudget,
  type ProxiedApiRequestBudget,
  profileProxiedApiRequests,
} from "../../../../test/helpers/proxiedApiRequestBudget";
import { documentSyncIntentCounts } from "../../../../test/helpers/proxiedApiRequestMetrics";

const OWNER_GRANTED_ROOT_ATTACHMENT_REQUEST_BUDGET: ProxiedApiRequestBudget = {
  // Measure after provisioning/roster import, including background settlement.
  // Retain headroom for independently scheduled verification/recovery pulls.
  // See docs/sync/request-budgets.md; DUAL_PANE_REQUEST_PROFILE=1 prints phase,
  // byte and sync-intent data.
  // Batched container/metadata projections, compact v2 grants, and read-path
  // policy warmers reduce total calls from 47 to 34-36 (105.6-106.4 KB sent
  // including body knownCitations, 299-303 KB received); keep headroom for
  // when post-share settle finishes inside RECITE_SPACING_MS (250 ms) so the
  // second descendant recitation lands after selectSharedRoot starts (+2
  // parent-lanes/query = +703 request bytes), plus an extra sync/projection.
  // Includes ML-KEM-1024 wraps, ML-DSA-87 signed content-key bundles (#3588),
  // and ML-DSA-87 PeerClaim peer-key bindings embedded on first commit (#4643).
  total: 41,
  bodyBytes: { request: 156_000, response: 415_000 },
  byRequest: {
    "GET /principals/history": 0,
    "POST /documents/writer-projections/query": 8,
    "POST /documents/:documentId/sync": 12,
    // Batched discovery: one listing per reconciliation pass (measured 2).
    "POST /containers/documents/query": 3,
    "GET /containers": 0,
    // Four held descendants re-cite the shared root (spaced 250 ms apart) and
    // publish refresh hints. Measured 3 when the second recitation lands before
    // selectSharedRoot's crawl, or 5 when post-share settle finishes inside
    // 250 ms and the recitation hint schedules one follow-up two-request crawl.
    "POST /containers/parent-lanes/query": 5,
    "GET /auth/user-identity/:userId": 0,
    "POST /auth/ws-ticket": 0,
    // All container writer projections go through POST .../query.
    "POST /containers/writer-projections/query": 7,
    "GET /documents/:documentId/attachments": 2,
    "GET /organizations/:organizationId/billing": 0,
    // None: the share's response carries the sharer's delta, which the
    // hint's cursor check applies (measured 1 before it did, 4 before
    // ungranted recites stopped stamping grants).
    "GET /organizations/:organizationId/read-model": 0,
    "GET /principals/group/:groupId/policy": 0,
    // Measured 3: write-planning warmers check fresh; read-path warmers use local.
    "GET /principals/organization/:organizationId/policy": 5,
    "GET /organizations/:organizationId/groups": 0,
    "POST /containers/with-metadata-document": 1,
    "POST /containers/:containerId/share": 1,
    "POST /containers/:containerId/recite": 3,
  },
};

afterEach(async () => {
  cleanup();
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "an active roster peer can receive a root grant after attachment writes",
  async () => {
    useTestApiAppHandlers();
    const view = renderDualPane();
    const leftPane = getPaneRoot(view, "left");
    const rightPane = getPaneRoot(view, "right");

    await waitForDualPaneProvisioning(leftPane, rightPane);
    // The budget below has no room for a late upload of a pane's own contact.
    await waitForPersonalBootstrap(2);
    await importPeerIntoRoster(leftPane, getPaneUserId(rightPane));
    const testRequestStartIndex = listProxiedApiRequests().length;
    let requestPhaseStartIndex = testRequestStartIndex;

    await openExplorer(leftPane);
    profileProxiedApiRequests("open left explorer", requestPhaseStartIndex);
    requestPhaseStartIndex = listProxiedApiRequests().length;

    await openExplorer(rightPane);
    profileProxiedApiRequests("open right explorer", requestPhaseStartIndex);
    requestPhaseStartIndex = listProxiedApiRequests().length;

    await createChildContainer(leftPane, "Empty");
    profileProxiedApiRequests("create empty folder", requestPhaseStartIndex);
    requestPhaseStartIndex = listProxiedApiRequests().length;

    await createNoteWithAttachment(leftPane);
    profileProxiedApiRequests(
      "create note with attachment",
      requestPhaseStartIndex,
    );
    requestPhaseStartIndex = listProxiedApiRequests().length;

    const postShareBaseline = capturePostShareSyncBaseline();
    await shareContainerWithPeer(leftPane, "/");
    await waitForNoPostShareSyncFailures(
      [leftPane, rightPane],
      postShareBaseline,
    );
    profileProxiedApiRequests(
      "share root + post-share settle",
      requestPhaseStartIndex,
    );
    requestPhaseStartIndex = listProxiedApiRequests().length;

    const postDiscoveryBaseline = capturePostShareSyncBaseline();
    // The recipient pane re-lists its root containers automatically when the
    // share arrives (serverEventsBinding handles the "shared_with_you" event),
    // so the shared note surfaces without a manual refresh.
    await selectSharedRoot(rightPane);
    await waitForExplorerNoteVisible(rightPane, SHARED_NOTE_TITLE);
    await waitForNoPostShareSyncFailures(
      [leftPane, rightPane],
      postDiscoveryBaseline,
    );
    profileProxiedApiRequests(
      "auto-discover shared note settle",
      requestPhaseStartIndex,
    );

    const shareRequest = listProxiedApiRequests()
      .filter(
        (request) =>
          request.method === "POST" &&
          new URL(request.url).pathname.endsWith("/share"),
      )
      .at(-1);
    expect(shareRequest?.status).toBe(200);
    profileProxiedApiRequests("test total", testRequestStartIndex);
    const syncIntents = documentSyncIntentCounts(
      listProxiedApiRequests().slice(testRequestStartIndex),
    );
    // The empty folder's metadata rides its create as the create's seed; the
    // note attachment needs a write. If the eager note create finishes before
    // typing, the text needs its own sync; otherwise it is already in the
    // create payload. Both schedules are valid (delaying typing until after
    // creation reproduces the second write).
    expect(syncIntents.writeBearing).toBeGreaterThanOrEqual(1);
    expect(syncIntents.writeBearing).toBeLessThanOrEqual(2);
    expect(syncIntents.readOnly).toBeLessThanOrEqual(10);
    expectProxiedApiRequestBudget(
      "active-roster-user root attachment share",
      listProxiedApiRequests().slice(testRequestStartIndex),
      OWNER_GRANTED_ROOT_ATTACHMENT_REQUEST_BUDGET,
    );
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
