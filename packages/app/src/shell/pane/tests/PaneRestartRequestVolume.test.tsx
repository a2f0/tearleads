import { afterEach, expect, spyOn, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { listEngineAllDocuments } from "@tearleads/client-sdk/engine-workflows";
import { fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import {
  getExplorerSidebarItem,
  getExplorerWindowRoot,
  getPaneUserId,
  interact,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  clickExplorerRefresh,
  openExplorer,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  delayInterestAcknowledgements,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { requestPath } from "../../../../test/helpers/pane/dualPaneRequestSummary";
import {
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
} from "../../../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  waitForPersistedPaneLocalIdentity,
} from "../../../../test/helpers/pane/paneTestUtils";
import type { ProxiedApiRequestBudget } from "../../../../test/helpers/proxiedApiRequestBudget";
import { createWasmPersistedPaneStorage } from "../../../../test/helpers/wasmPersistedPaneStorage";
import { measureWorkflowRequests } from "../../../../test/helpers/workflowRequestBudget";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

/** The measured restart's interest acknowledgement latency. */
const ACKNOWLEDGEMENT_LATENCY_MS = 300;

test("restart storage survives a closed engine client", async () => {
  const storage = createWasmPersistedPaneStorage();
  const options = {
    dbName: "restart-canary",
    key: "test",
    persistence: "memory",
    scopeKey: "restart-canary",
  } as const;
  const first = await storage.createEngineClient(options);
  storage.execEngineSql("CREATE TABLE restart_canary (value TEXT)");
  storage.execEngineSql("INSERT INTO restart_canary VALUES ('persisted')");
  await first.close();
  const second = await storage.createEngineClient(options);
  try {
    const tables = storage.execEngineSql(
      "SELECT name FROM sqlite_master WHERE name = 'restart_canary'",
    );
    expect(tables).toEqual([{ name: "restart_canary" }]);
    expect(storage.execEngineSql("SELECT value FROM restart_canary")).toEqual([
      { value: "persisted" },
    ]);
  } finally {
    await second.close();
  }
});

/**
 * What every restart requests. The API is told nothing about a held document,
 * and no policy, history or head is read. The engine's share is also exact in
 * the simulator's `app_restart_tests.rs`, at several sizes; what the app adds
 * is the billing read, and these ceilings keep it at that.
 */
const RESTART_REQUESTS = {
  "POST /auth/ws-ticket": 1,
  // A restart holds no membership list (it is kept in memory), so it names
  // no revision on its declaration and reads the list once.
  "GET /organization-memberships": 1,
  "GET /organizations/:organizationId/billing": 1,
  "POST /containers/parent-lanes/query": 1,
  "GET /principals/organization/:organizationId/policy": 0,
  "GET /principals/group/:groupId/policy": 0,
  "GET /principals/history": 0,
  "POST /containers/writer-projections/query": 0,
  "POST /documents/writer-projections/query": 0,
  "POST /documents/:documentId/sync": 0,
} as const;

/** Clicks an Explorer control once it is shown and enabled. */
async function clickInExplorer(pane: HTMLElement, role: string, name: string) {
  const explorer = within(getExplorerWindowRoot(pane));
  const control = await explorer.findByRole(role, { name });
  invariant(control instanceof HTMLButtonElement, `Expected "${name}"`);
  await waitFor(() => expect(control.disabled).toBe(false));
  await interact(() => {
    fireEvent.click(control);
  });
}

/**
 * What Explorer's Refresh and Rebuild send when nothing changed: one click of
 * each, over the real API. `engineDeviceFirst.sweeps.test.ts` pins what the app
 * asks the engine for. The simulator's `app_refresh_tests.rs` pins what the
 * engine sends for a Refresh; only this test pins what it sends for a Rebuild.
 */
async function measureRefreshes(pane: HTMLElement, engine: EngineClient) {
  const measureClick = async (
    label: string,
    budget: ProxiedApiRequestBudget,
    click: () => Promise<void>,
  ) => {
    const requests = await measureWorkflowRequests({
      label,
      budget,
      mutations: [],
      operation: async () => {
        await click();
        await waitForLifecycleQuiet();
      },
    });
    expectLifecycleReads(requests);
    await expectNoLateLifecycleRequests();
    return requests;
  };
  const listings = {
    "POST /containers/parent-lanes/query": 1,
    "POST /containers/documents/query": 2,
    "POST /containers/writer-projections/query": 0,
    "GET /principals/organization/:organizationId/policy": 0,
    "GET /principals/history": 0,
  };
  await measureClick(
    "explorer refresh with nothing changed",
    {
      total: 3,
      bodyBytes: { request: 3_800, response: 4_350 },
      byRequest: {
        ...listings,
        "POST /auth/ws-ticket": 0,
        "POST /documents/writer-projections/query": 0,
        "POST /documents/:documentId/sync": 0,
        "POST /documents/pulls/query": 0,
        "GET /principals/group/:groupId/policy": 0,
      },
    },
    () => clickExplorerRefresh(pane),
  );
  const rebuild = "Rebuild Sync State";
  // Rebuild is a repair, offered only with the sync diagnostics.
  const explorer = within(getExplorerWindowRoot(pane));
  expect(explorer.queryByRole("button", { name: rebuild })).toBe(null);
  await clickInExplorer(pane, "menuitem", "File");
  await clickInExplorer(pane, "menuitem", "Sync Lanes");
  const requests = await measureClick(
    "explorer rebuild with nothing changed",
    {
      total: 11,
      bodyBytes: { request: 9_000, response: 260_000 },
      // The engine holds no write projection or group policy in memory after a
      // launch, so it warms Admins on the first document and Members on the
      // independent Roster Profiles root's document, then batches the rest.
      byRequest: {
        ...listings,
        "POST /documents/writer-projections/query": 3,
        "GET /principals/group/:groupId/policy": 2,
        "POST /documents/:documentId/sync": 2,
        "POST /documents/pulls/query": 1,
      },
    },
    () => clickInExplorer(pane, "button", rebuild),
  );
  // It reads every document the device lists once, though none changed.
  const read = requests.flatMap(({ requestBody, url }) => {
    const path = requestPath(url);
    if (path !== "/documents/pulls/query") {
      return /^\/documents\/([^/]+)\/sync$/u.exec(path)?.[1] ?? [];
    }
    const { items } = JSON.parse(requestBody ?? "{}");
    return items.map((item: { documentId: string }) => item.documentId);
  });
  const held = await listEngineAllDocuments(engine);
  expect(held.map(({ title }) => title)).toEqual(
    expect.arrayContaining(["Note in Canary A", "Note in Canary B"]),
  );
  expect(read.sort()).toEqual(held.map(({ documentId }) => documentId).sort());
}

test("a pane restarts from its own database, and lists its notes only after writing them", async () => {
  let restarted: ReturnType<typeof renderLifecyclePane> | undefined;
  // Document listings and syncs a restart sent before its connection was
  // acknowledged: the acknowledgement decides which lanes to list.
  const sentBeforeAcknowledgement: string[] = [];
  const isAcknowledged = () => {
    try {
      return (
        !restarted ||
        getLifecycleConnectionGeneration(
          restarted.sdk(),
          restarted.engineClient,
        ) > 0
      );
    } catch {
      return true;
    }
  };
  useTestApiAppHandlers({
    holdRequest: (request) => {
      const { pathname } = new URL(request.url);
      if (
        (pathname === "/containers/documents/query" ||
          /^\/documents\/[^/]+\/sync$/u.test(pathname)) &&
        !isAcknowledged()
      ) {
        sentBeforeAcknowledgement.push(`${request.method} ${pathname}`);
      }
      return undefined;
    },
  });
  const storage = createWasmPersistedPaneStorage();
  const namespace = `restart-budget-${crypto.randomUUID()}`;
  const hostConfig = createTestHostConfig({
    autoProvisionIdentity: true,
    localIdentityNamespace: namespace,
  }).withOverrides(storage.hostOverrides());
  const expectWorkersClosed = async (count: number) => {
    await waitFor(() => expect(storage.closedEngineClients.size).toBe(count));
  };

  const first = renderLifecyclePane(hostConfig);
  await seedLifecycleTree(first.pane);
  const firstEngine = first.engineClient();
  invariant(firstEngine, "Expected Rust engine client on first launch");
  await waitForLifecycleConnection(first.sdk(), 1, first.engineClient);
  await waitForPersistedPaneLocalIdentity(namespace);
  const userId = getPaneUserId(first.pane);
  const firstSdk = first.sdk();
  expect(await listLifecyclePendingWritesCount(firstSdk, firstEngine)).toBe(0);
  // A local-only sentinel cannot be recreated by the test API. Its survival
  // distinguishes reopening SQLite from recovering a new DB from the server.
  storage.execEngineSql("CREATE TABLE restart_canary (value TEXT)");
  storage.execEngineSql("INSERT INTO restart_canary VALUES (?)", [userId]);
  // A listing this launch still owed would be sent before the restart's
  // acknowledgement.
  await waitForLifecycleQuiet();
  const dispose = spyOn(firstSdk, "dispose");
  await unmountLifecyclePane(first);
  expect(dispose).toHaveBeenCalledTimes(1);
  dispose.mockRestore();
  await expectWorkersClosed(1);

  const measureRestart = async (
    label: string,
    budget: ProxiedApiRequestBudget,
    whileOpen: (
      pane: HTMLElement,
      engine: EngineClient,
    ) => Promise<void> = async () => undefined,
  ) => {
    const requests = await measureWorkflowRequests({
      label,
      budget,
      mutations: [],
      operation: async () => {
        // A hub acknowledges a round trip after the declaration, and the tree
        // loads first: whatever the restart lists before the acknowledgement
        // reaches the server inside this window.
        delayInterestAcknowledgements(ACKNOWLEDGEMENT_LATENCY_MS);
        const pane = renderLifecyclePane(hostConfig);
        restarted = pane;
        await waitForSinglePaneProvisioning(pane.pane);
        await waitForLifecycleConnection(pane.sdk(), 1, pane.engineClient);
        const engine = pane.engineClient();
        expect(pane.sdk()).not.toBe(firstSdk);
        expect(engine).not.toBeNull();
        expect(engine).not.toBe(firstEngine);
        expect(getPaneUserId(pane.pane)).toBe(userId);
        expect(
          storage.execEngineSql("SELECT value FROM restart_canary"),
        ).toEqual([{ value: userId }]);
        await openExplorer(pane.pane);
        for (const name of ["Canary A", "Canary B"]) {
          expect(getExplorerSidebarItem(pane.pane, name)).toBeTruthy();
        }
        expect(await listLifecyclePendingWritesCount(pane.sdk(), engine)).toBe(
          0,
        );
        await waitForLifecycleTreeCrawl(pane.sdk(), engine);
        await waitForLifecycleQuiet();
        // Every row these lanes listed is this device's own write, which its
        // cursor already counts and whose access head its record names.
        expect(
          storage.execEngineSql(
            "SELECT document_id FROM document_listing_revalidations",
          ),
        ).toEqual([]);
      },
    });
    expectLifecycleReads(requests);
    await expectNoLateLifecycleRequests();
    expect(sentBeforeAcknowledgement).toEqual([]);
    invariant(restarted, "Expected restarted pane");
    const engine = restarted.engineClient();
    invariant(engine, "Expected Rust engine client after a restart");
    await whileOpen(restarted.pane, engine);
    await unmountLifecyclePane(restarted);
    await expectNoLateLifecycleRequests();
  };

  // The server moved every folder that the first launch wrote to, so their
  // documents are listed once. The device's own cursors cover what it lists.
  await measureRestart("first restart after local creates", {
    total: 5,
    bodyBytes: { request: 2_150, response: 9_200 },
    byRequest: { ...RESTART_REQUESTS, "POST /containers/documents/query": 1 },
  });
  await expectWorkersClosed(2);
  // After that the server holds nothing the device lacks, and serves no row.
  await measureRestart(
    "settled restart",
    {
      total: 4,
      bodyBytes: { request: 1_670, response: 3_150 },
      byRequest: { ...RESTART_REQUESTS, "POST /containers/documents/query": 0 },
    },
    measureRefreshes,
  );
  await expectWorkersClosed(3);
  const initNames = storage.initializedEngineDatabaseNames;
  expect(initNames).toHaveLength(3);
  expect(new Set(initNames).size).toBe(1);
}, 90_000);
