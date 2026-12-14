import { afterEach, expect, spyOn, test } from "bun:test";
import { waitFor } from "@testing-library/react";
import invariant from "invariant";
import {
  getExplorerSidebarItem,
  getPaneUserId,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { openExplorer } from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  delayInterestAcknowledgements,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  editLifecycleNote,
  expectLifecycleReads,
  expectNoLateLifecycleRequests,
  getLifecycleConnectionGeneration,
  listLifecyclePendingWritesCount,
  renderLifecyclePane,
  seedLifecycleTree,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleQuiet,
  waitForLifecycleTreeCrawl,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  waitForPersistedPaneLocalIdentity,
} from "../../../../test/helpers/paneTestUtils";
import { createPersistedPaneStorage } from "../../../../test/helpers/persistedPaneStorage";
import type { ProxiedApiRequestBudget } from "../../../../test/helpers/proxiedApiRequestBudget";
import { measureWorkflowRequests } from "../../../../test/helpers/workflowRequestBudget";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

/** The measured restart's interest acknowledgement latency. */
const ACKNOWLEDGEMENT_LATENCY_MS = 300;

test("restart storage survives a closed and terminated worker", async () => {
  const storage = createPersistedPaneStorage();
  const options = {
    dbName: "restart-canary",
    cipher: "chacha20",
    key: "test",
  } as const;
  const first = storage.createRuntime();
  await first.client.init(options);
  await first.client.exec({ sql: "CREATE TABLE restart_canary (value TEXT)" });
  await first.client.exec({
    sql: "INSERT INTO restart_canary VALUES ('persisted')",
  });
  await first.client.close();
  first.terminateNow();
  const second = storage.createRuntime();
  try {
    await second.client.init(options);
    const tables = await second.client.exec({
      sql: "SELECT name FROM sqlite_master WHERE name = 'restart_canary'",
    });
    expect(tables.rows).toEqual([{ name: "restart_canary" }]);
    expect(
      (await second.client.exec({ sql: "SELECT value FROM restart_canary" }))
        .rows,
    ).toEqual([{ value: "persisted" }]);
  } finally {
    await second.client.close();
    second.terminateNow();
  }
});

/**
 * Restarts a pane holding two folders of `notesPerFolder` notes each and
 * measures the last restart. `settledRestarts` earlier restarts run first and
 * are left to settle unmeasured: the first restart after local writes lists
 * the rows those writes published, and the ones after it list nothing. With
 * `editedText`, the last unmeasured restart rewrites one note before it
 * closes, so the measured restart is the first one after that edit.
 */
async function measureRestart(input: {
  readonly budget: ProxiedApiRequestBudget;
  readonly editedText?: string;
  /**
   * Hold the measured restart's tree crawl until a root refresh has been
   * requested, as a share hint or Explorer's open catch-up requests one, so
   * it arrives while the catch-up still waits on that crawl.
   */
  readonly rootRefreshBeforeCrawl?: boolean;
  /** Folders of one note each, beyond the fixture's two. */
  readonly extraFolders?: number;
  readonly label: string;
  readonly notesPerFolder: number;
  readonly settledRestarts?: number;
}) {
  // Holds one tree request, the next one sent: the measured restart's crawl.
  let crawlAnswers: Promise<void> | undefined;
  let crawlHeld = false;
  let restarted: ReturnType<typeof renderLifecyclePane> | undefined;
  // Document listings and syncs the measured restart sent before its
  // connection was acknowledged: the acknowledgement's catch-up decides which
  // lanes to list and which opened documents to read.
  const sentBeforeAcknowledgement: string[] = [];
  const measuredConnectionGeneration = () => {
    try {
      return restarted
        ? getLifecycleConnectionGeneration(
            restarted.sdk(),
            restarted.engineClient,
          )
        : undefined;
    } catch {
      return undefined;
    }
  };
  useTestApiAppHandlers({
    holdRequest: (request) => {
      const { pathname } = new URL(request.url);
      if (
        (pathname === "/containers/documents/query" ||
          /^\/documents\/[^/]+\/sync$/u.test(pathname)) &&
        measuredConnectionGeneration() === 0
      ) {
        sentBeforeAcknowledgement.push(`${request.method} ${pathname}`);
      }
      if (pathname !== "/containers/parent-lanes/query") {
        return undefined;
      }
      const held = crawlAnswers;
      crawlAnswers = undefined;
      if (held) crawlHeld = true;
      return held;
    },
  });
  const storage = createPersistedPaneStorage();
  const namespace = `restart-budget-${crypto.randomUUID()}`;
  const hostConfig = createTestHostConfig({
    autoProvisionIdentity: true,
    localIdentityNamespace: namespace,
  }).withOverrides(storage.hostOverrides());
  const first = renderLifecyclePane(hostConfig);
  await seedLifecycleTree(first.pane, input.notesPerFolder, input.extraFolders);
  const firstEngine = first.engineClient();
  const usingEngine = firstEngine !== null;
  await waitForLifecycleConnection(first.sdk(), 1, first.engineClient);
  await waitForPersistedPaneLocalIdentity(namespace);
  const userId = getPaneUserId(first.pane);
  const firstSdk = first.sdk();
  const firstTree = usingEngine
    ? null
    : firstSdk.deviceFirst.open().containerStore;
  expect(await listLifecyclePendingWritesCount(firstSdk, firstEngine)).toBe(0);
  // A local-only sentinel cannot be recreated by the test API. Its survival
  // distinguishes reopening SQLite from recovering a new DB from the server.
  if (usingEngine) {
    storage.execEngineSql("CREATE TABLE restart_canary (value TEXT)");
    storage.execEngineSql("INSERT INTO restart_canary VALUES (?)", [userId]);
  } else {
    await firstSdk.runtime
      .input()
      .infra.execSql("CREATE TABLE restart_canary (value TEXT)");
    await firstSdk.runtime
      .input()
      .infra.execSql("INSERT INTO restart_canary VALUES (?)", [userId]);
  }
  const dispose = spyOn(firstSdk, "dispose");
  await unmountLifecyclePane(first);
  expect(dispose).toHaveBeenCalledTimes(1);
  dispose.mockRestore();
  const expectWorkersClosed = async (count: number) => {
    if (usingEngine) {
      await waitFor(() => expect(storage.closedEngineClients.size).toBe(count));
      return;
    }
    await waitFor(() => expect(storage.closedWorkers.size).toBe(count));
    expect(storage.workers.every((worker) => worker.terminated)).toBe(true);
  };
  await expectWorkersClosed(1);

  const settledRestarts = input.settledRestarts ?? 0;
  for (let restart = 1; restart <= settledRestarts; restart += 1) {
    const settled = renderLifecyclePane(hostConfig);
    await waitForSinglePaneProvisioning(settled.pane);
    await waitForLifecycleConnection(settled.sdk(), 1, settled.engineClient);
    await openExplorer(settled.pane);
    await waitForLifecycleQuiet();
    if (restart === settledRestarts && input.editedText !== undefined) {
      await editLifecycleNote(settled.pane, settled.sdk(), input.editedText);
      await waitForLifecycleQuiet();
    }
    await unmountLifecyclePane(settled);
    await expectWorkersClosed(1 + restart);
  }

  const requests = await measureWorkflowRequests({
    label: input.label,
    budget: input.budget,
    mutations: [],
    operation: async () => {
      const rootRefreshRequested = Promise.withResolvers<void>();
      if (input.rootRefreshBeforeCrawl) {
        crawlAnswers = rootRefreshRequested.promise;
      }
      // A hub acknowledges a round trip after the declaration, and the tree
      // loads first: whatever the restart lists before the acknowledgement
      // reaches the server inside this window.
      delayInterestAcknowledgements(ACKNOWLEDGEMENT_LATENCY_MS);
      const second = renderLifecyclePane(hostConfig);
      restarted = second;
      await waitForSinglePaneProvisioning(second.pane);
      if (input.rootRefreshBeforeCrawl) {
        // The acknowledgement has started the crawl, whose request is held.
        await waitFor(() => {
          expect(
            getLifecycleConnectionGeneration(second.sdk(), second.engineClient),
          ).toBeGreaterThanOrEqual(1);
          expect(crawlHeld).toBe(true);
        });
        const secondEngine = second.engineClient();
        // The root refresh takes its turn among the sweeps at once, ahead
        // of the catch-up, which is still waiting on the crawl.
        if (secondEngine) {
          const rootRefresh = secondEngine.dispatch({
            method: "syncRefreshRootLane",
          });
          rootRefreshRequested.resolve();
          await rootRefresh;
        } else {
          const rootRefresh = second
            .sdk()
            .deviceFirst.open()
            .reconciler.reconcileRootContainersNow();
          rootRefreshRequested.resolve();
          await rootRefresh;
        }
      }
      await waitForLifecycleConnection(second.sdk(), 1, second.engineClient);
      const secondEngine = second.engineClient();
      expect(second.sdk()).not.toBe(firstSdk);
      if (usingEngine) {
        expect(secondEngine).not.toBeNull();
        expect(secondEngine).not.toBe(firstEngine);
      } else {
        expect(second.sdk().deviceFirst.open().containerStore).not.toBe(
          firstTree,
        );
      }
      expect(getPaneUserId(second.pane)).toBe(userId);
      if (usingEngine) {
        expect(
          storage.execEngineSql("SELECT value FROM restart_canary"),
        ).toEqual([{ value: userId }]);
      } else {
        expect(
          await second
            .sdk()
            .runtime.input()
            .infra.execSql("SELECT value FROM restart_canary"),
        ).toEqual([{ value: userId }]);
      }
      await openExplorer(second.pane);
      for (const name of ["Canary A", "Canary B"]) {
        expect(getExplorerSidebarItem(second.pane, name)).toBeTruthy();
      }
      expect(
        await listLifecyclePendingWritesCount(second.sdk(), secondEngine),
      ).toBe(0);
      await waitForLifecycleTreeCrawl(second.sdk(), secondEngine);
      // The catch-up's sweep and the initial probe list after the crawl.
      await waitForLifecycleQuiet();
      // Every row these lanes listed is this device's own write, which its
      // cursor already counts and whose access head its record names.
      if (usingEngine) {
        expect(
          storage.execEngineSql(
            "SELECT document_id FROM document_listing_revalidations",
          ),
        ).toEqual([]);
      } else {
        expect(
          await second
            .sdk()
            .runtime.input()
            .infra.execSql(
              "SELECT document_id FROM document_listing_revalidations",
            ),
        ).toEqual([]);
      }
    },
  });
  expectLifecycleReads(requests);
  await expectNoLateLifecycleRequests();
  expect(sentBeforeAcknowledgement).toEqual([]);
  const initNames = usingEngine
    ? storage.initializedEngineDatabaseNames
    : storage.initializedDatabaseNames;
  expect(initNames).toHaveLength(2 + settledRestarts);
  expect(new Set(initNames).size).toBe(1);
  invariant(restarted, "Expected restarted pane");
  await unmountLifecyclePane(restarted);
  await expectWorkersClosed(2 + settledRestarts);
  await expectNoLateLifecycleRequests();
  return requests;
}

test("a pane restart reconciles its persisted tree without replaying writes", async () => {
  // The first restart after the notes were created: their lanes list the
  // rows those creates published. No listed row's head is read back: each
  // create saved the head it authored to the discovery head cache. No note
  // is synced: the cursor each create left covers the count its row lists.
  // Local policy history and read-path warmers satisfy policy checks without
  // extra organization-policy or history HTTP reads. Allow up to 3 document
  // listings (Explorer open + initial probe + catch-up) when Explorer opens
  // before the probe settles, as it does more often on slower runners:
  // measured 7 with two listings and 8 with three (down from 16; #3515 retired
  // pullSystemDocument so the unchanged self contact sends no sync). The
  // projection is the Contacts container's.
  await measureRestart({
    budget: {
      total: 8,
      byRequest: {
        "POST /auth/ws-ticket": 1,
        "GET /organization-memberships": 1,
        "GET /organizations/:organizationId/billing": 1,
        "POST /containers/parent-lanes/query": 1,
        "POST /containers/documents/query": 3,
        "GET /principals/organization/:organizationId/policy": 0,
        "GET /principals/group/:groupId/policy": 0,
        "GET /principals/history": 0,
        "POST /containers/writer-projections/query": 1,
        "POST /documents/writer-projections/query": 0,
        "POST /documents/:documentId/sync": 0,
      },
    },
    label: "persisted pane restart",
    notesPerFolder: 1,
  });
}, 60_000);

// A restart whose lanes already listed this device's own writes, which is
// every restart after the first. The server holds nothing the device lacks,
// so the tree crawl is served no folder's row and the catch-up after the
// acknowledgement lists no document lane: no note is synced or has its head
// read, and the cost is the same with two notes and with eight. Nothing lists
// before the acknowledgement: the lanes a regain queues and the startup probes
// of the documents it opens wait for it, and its catch-up covers them. Up to
// two listings cover the lane Explorer opens (if ahead of the probe) and one
// unwatermarked batch for the initial probe; no document is synced, and one
// tree crawl lists up to 32 parent lanes at once (measured 5, and 6 when
// Explorer opens ahead of the probe; down from 10).
const SETTLED_RESTART_BUDGET: ProxiedApiRequestBudget = {
  total: 6,
  byRequest: {
    "POST /auth/ws-ticket": 1,
    // A restart holds no membership list (it is kept in memory), so it names
    // no revision on its declaration and reads the list once.
    "GET /organization-memberships": 1,
    "GET /organizations/:organizationId/billing": 1,
    "POST /containers/parent-lanes/query": 1,
    "POST /containers/documents/query": 2,
    "GET /principals/organization/:organizationId/policy": 0,
    "GET /principals/group/:groupId/policy": 0,
    "GET /principals/history": 0,
    "POST /containers/writer-projections/query": 0,
    "POST /documents/writer-projections/query": 0,
    "POST /documents/:documentId/sync": 0,
  },
};

/**
 * A settled restart's body bytes. The initial probe's listing is the one
 * response that grows with the account: by one head (about 180 bytes: an
 * id, an access epoch and head, and an update count) for each document,
 * where a full row is about 640. With full rows the responses measured
 * 2,505 bytes more with two notes, 5,283 more with eight, and 5,217 more
 * with eight folders.
 *
 * `measured` below is the bytes of the five requests the runs behind these
 * ceilings sent. The count budget above allows six, for the ordering a slower
 * runner takes more often, so each ceiling covers the largest set it allows,
 * the five and:
 *
 * - a second listing. The one seen in this file is Explorer's listing of
 *   the empty root lane ahead of the probe (111 request, 104 response
 *   bytes, in the first restart). The ceilings cover the largest listing of
 *   one lane this fixture has instead: a folder's lane from its watermark,
 *   in full rows (283 request bytes, and 915 response bytes with one note:
 *   275 around the rows and 640 for each). When that second listing is
 *   the root lane's, the probe's batch leaves the lane out, and the two
 *   orderings measure within 5 bytes of each other;
 * - about 100 bytes for generated ids and timestamps.
 *
 * These ceilings no longer carry a sync's 384 request and 297 response
 * bytes: the count budget stopped allowing one when every run measured none.
 */
function settledRestartBudget(input: {
  readonly measured: NonNullable<ProxiedApiRequestBudget["bodyBytes"]>;
  /** Notes in the largest folder, for the second listing's rows. */
  readonly notesPerFolder: number;
}): ProxiedApiRequestBudget {
  const { measured, notesPerFolder } = input;
  return {
    ...SETTLED_RESTART_BUDGET,
    bodyBytes: {
      request: measured.request + 283 + 100,
      response: measured.response + 275 + 640 * notesPerFolder + 100,
    },
  };
}

test("a settled restart costs the same requests whatever the number of notes, and a head for each", async () => {
  // Six more notes cost six more heads: 1,062 more response bytes, where
  // full rows cost 3,840 more. The ceilings are 2,363 request bytes at both
  // sizes, and 5,902 and 8,884 response bytes.
  for (const [notesPerFolder, response] of [
    [1, 4_887],
    [4, 5_949],
  ] as const) {
    await measureRestart({
      budget: settledRestartBudget({
        measured: { request: 1_980, response },
        notesPerFolder,
      }),
      label: `settled restart with ${notesPerFolder * 2} notes`,
      notesPerFolder,
      settledRestarts: 1,
    });
    await cleanupPaneTestEnvironment();
  }
}, 180_000);

test("a settled restart costs the same with two folders and with eight", async () => {
  // Six more folders cost no more requests: the initial probe reads every
  // lane's unwatermarked listing in one batch, the tree crawl lists every
  // parent lane in one request, and no folder's row moved, so the catch-up
  // lists no document lane. Each folder adds its lanes to the two batched
  // requests and its rows to their answers: the ceilings are 3,652 request
  // and 9,159 response bytes.
  await measureRestart({
    budget: settledRestartBudget({
      measured: { request: 3_269, response: 8_144 },
      notesPerFolder: 1,
    }),
    extraFolders: 6,
    label: "settled restart with 8 folders",
    notesPerFolder: 1,
    settledRestarts: 1,
  });
}, 180_000);

test("a root refresh before the crawl answers costs a settled restart no listing", async () => {
  // A root refresh arrives while the catch-up waits on the tree crawl. It
  // lists the root lane (one more tree request) and leaves the document lanes
  // to the catch-up, which the crawl then tells that nothing moved. Explorer
  // opens once the probe has listed the lane it shows, so the probe is the
  // one document listing (measured 6 in every run).
  await measureRestart({
    budget: {
      total: 6,
      byRequest: {
        ...SETTLED_RESTART_BUDGET.byRequest,
        "POST /containers/parent-lanes/query": 2,
        "POST /containers/documents/query": 1,
      },
    },
    rootRefreshBeforeCrawl: true,
    label: "settled restart, root refresh before the crawl answered",
    notesPerFolder: 1,
    settledRestarts: 1,
  });
}, 180_000);

test("the first restart after a local edit owes that note no read", async () => {
  // The edit republished the note's folder, so the tree crawl is served that
  // folder's row and the catch-up lists its document lane: one more listing
  // than a settled restart (measured 6, and 7 when Explorer opens ahead of
  // the probe; down from 12). The device's own accepted update is behind its
  // cursor, so the listing owes no read: no document is synced, and the note
  // does not have its head read.
  await measureRestart({
    budget: {
      total: 7,
      byRequest: {
        ...SETTLED_RESTART_BUDGET.byRequest,
        "POST /containers/documents/query": 3,
      },
    },
    editedText: "Rewritten on this device",
    label: "restart after a local edit",
    notesPerFolder: 1,
    settledRestarts: 1,
  });
}, 120_000);
