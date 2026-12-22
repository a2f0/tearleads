import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import invariant from "invariant";
import { waitForAppTestRuntimeToSettle } from "../../../../test/helpers/appRuntimeIdle";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  getExplorerSidebarItemsByName,
  getPaneRoot,
  getPaneUserId,
  interact,
  listExplorerContainerItems,
  POST_SHARE_NETWORK_IDLE_QUIET_MS,
  POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  renderDualPane,
  SHARED_NOTE_TITLE,
  selectContainerAndWaitForItemTable,
  waitForDualPaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  clickExplorerRefresh,
  createChildContainer,
  createNoteWithAttachment,
  openExplorer,
  refreshUntil,
  selectPeerSharedContainer,
  selectSharedRoot,
  waitForExplorerNoteVisible,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { importPeerIntoRoster } from "../../../../test/helpers/dual-pane/dualPaneRosterKit";
import {
  clickShareWithPeer,
  shareContainerWithPeer,
} from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  capturePostShareSyncBaseline,
  waitForNoPostShareSyncFailures,
} from "../../../../test/helpers/dual-pane/dualPaneSyncKit";
import { summarizeProxiedApiRequests } from "../../../../test/helpers/dualPaneRequestSummary";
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
import { waitForPersonalBootstrap } from "../../../../test/helpers/waitForPersonalBootstrap";

const UNNAMED_CONTACT_TITLE = "Untitled contact";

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
  // Includes ML-KEM-1024 wraps and ML-DSA-87 signed content-key bundles (#3588).
  total: 41,
  bodyBytes: { request: 146_000, response: 415_000 },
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
  "an active roster peer can receive a direct container grant",
  async () => {
    useTestApiAppHandlers();
    const view = renderDualPane();
    const leftPane = getPaneRoot(view, "left");
    const rightPane = getPaneRoot(view, "right");

    await waitForDualPaneProvisioning(leftPane, rightPane);
    await importPeerIntoRoster(leftPane, getPaneUserId(rightPane));

    await openExplorer(leftPane);
    await openExplorer(rightPane);

    await createChildContainer(leftPane, "Shared");
    await shareContainerWithPeer(leftPane, "Shared");
    await selectPeerSharedContainer(rightPane, "Shared");

    expect(listExplorerContainerItems(rightPane).length).toBeGreaterThan(1);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);

test(
  "an active roster peer sees the owner contact without the You label",
  async () => {
    useTestApiAppHandlers();
    const view = renderDualPane();
    const leftPane = getPaneRoot(view, "left");
    const rightPane = getPaneRoot(view, "right");

    await waitForDualPaneProvisioning(leftPane, rightPane);
    const ownerUserId = getPaneUserId(leftPane);
    await importPeerIntoRoster(leftPane, getPaneUserId(rightPane));

    await openExplorer(leftPane);
    await openExplorer(rightPane);

    await refreshUntil(
      leftPane,
      () => getExplorerSidebarItemsByName(leftPane, "Contacts").length > 0,
      "Owner did not provision the Contacts system folder.",
    );
    const ownerContactsItemsTable = await selectContainerAndWaitForItemTable(
      leftPane,
      "Contacts",
    );
    await waitFor(() => {
      expect(
        within(ownerContactsItemsTable).queryByRole("button", {
          name: "You",
        }) ??
          within(ownerContactsItemsTable).queryByRole("button", {
            name: UNNAMED_CONTACT_TITLE,
          }),
      ).toBeTruthy();
    });
    await act(async () => {
      await waitForAppTestRuntimeToSettle({
        apiQuietMs: POST_SHARE_NETWORK_IDLE_QUIET_MS,
        timeoutMs: POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
      });
    });

    const postShareBaseline = capturePostShareSyncBaseline();
    await shareContainerWithPeer(leftPane, "Contacts");
    await waitForNoPostShareSyncFailures(
      [leftPane, rightPane],
      postShareBaseline,
    );

    await clickExplorerRefresh(rightPane);
    await refreshUntil(
      rightPane,
      () => getExplorerSidebarItemsByName(rightPane, "Contacts").length > 1,
      "Peer did not discover the shared Contacts container.",
    );

    const sharedContactsItem = getExplorerSidebarItemsByName(
      rightPane,
      "Contacts",
    ).at(-1);
    invariant(sharedContactsItem, "Expected a shared Contacts sidebar item.");
    await interact(() => {
      fireEvent.click(sharedContactsItem);
    });

    let sharedContactsItemsTable = await waitFor(() =>
      within(rightPane).getByRole("table", {
        name: "Items in Contacts",
      }),
    );
    await refreshUntil(
      rightPane,
      () => {
        sharedContactsItemsTable =
          within(rightPane).queryByRole("table", {
            name: "Items in Contacts",
          }) ?? sharedContactsItemsTable;
        return Boolean(
          within(sharedContactsItemsTable).queryByRole("button", {
            name: UNNAMED_CONTACT_TITLE,
          }),
        );
      },
      "Peer did not discover the owner self contact in shared Contacts.",
    );

    expect(
      within(sharedContactsItemsTable).queryByRole("button", { name: "You" }),
    ).toBeNull();
    // The owner's unnamed self contact never shows the owner's user ID.
    expect(
      within(sharedContactsItemsTable).getByRole("button", {
        name: UNNAMED_CONTACT_TITLE,
      }),
    ).toBeTruthy();
    expect(
      within(sharedContactsItemsTable).queryByRole("button", {
        name: ownerUserId,
      }),
    ).toBeNull();
    await waitForNoPostShareSyncFailures(
      [leftPane, rightPane],
      postShareBaseline,
    );
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);

test(
  "a duplicate direct grant to an active roster peer is a no-op",
  async () => {
    useTestApiAppHandlers();
    const view = renderDualPane();
    const leftPane = getPaneRoot(view, "left");
    const rightPane = getPaneRoot(view, "right");

    await waitForDualPaneProvisioning(leftPane, rightPane);
    await importPeerIntoRoster(leftPane, getPaneUserId(rightPane));

    await openExplorer(leftPane);

    await createChildContainer(leftPane, "Shared");
    await shareContainerWithPeer(leftPane, "Shared");

    const duplicateShareBaseline = capturePostShareSyncBaseline();
    await clickShareWithPeer(leftPane);
    await waitForNoPostShareSyncFailures([leftPane], duplicateShareBaseline);

    const duplicateShareRequests = listProxiedApiRequests()
      .slice(duplicateShareBaseline.requestStartIndex)
      .filter(
        (request) =>
          request.method === "POST" &&
          new URL(request.url).pathname.endsWith("/share"),
      );
    expect(
      duplicateShareRequests,
      `Duplicate peer share should not create another share mutation.\nrequests=\n${summarizeProxiedApiRequests(listProxiedApiRequests().slice(duplicateShareBaseline.requestStartIndex))}`,
    ).toEqual([]);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);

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
