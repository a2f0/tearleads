import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineClient,
  type EngineClient,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  bootstrapEngineLocalRootContainer,
  disableEngineTwoFactor,
  readEngineBoundUserId,
  recordEngineIdentityAccountBinding,
} from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createDeferred } from "../../../test/helpers/deferred";
import {
  createRustEngineHostConfigForTest,
  createTestTearleads,
  createWorkflowTransportHarness,
  openEngineClientForTest,
  type WorkflowTransportHarness,
} from "../../../test/helpers/engineIntegrationHarness";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import { OrganizationTwoFactorNotice } from "../../mini-apps/org-manager/organization/OrganizationTwoFactorNotice";
import * as MiniAppBus from "../../mini-apps/shared/bus/bus";
import { AppRuntimeProvider } from "../AppRuntimeProvider";
import { useCryptoSession } from "../crypto/CryptoSessionProvider";
import { AppHostConfigProvider } from "../host/AppHostConfigProvider";
import { useIdentity } from "../identity/IdentityProvider";
import { LogProvider, useLogEntries } from "../logging/LogProvider";
import * as Runtime from "../sdk/TearleadsProvider";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "./EngineProvider";
import { getOrCreateEngineDocumentIndexes } from "./search/engineDocumentIndexes";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  while (restorers.length > 0) {
    restorers.pop()?.();
  }
});

test("rust-engine AppRuntimeProvider overlays RuntimeSnapshot.infra dbStatus/dbId and emits pre-schema diagnostics", async () => {
  const captured: {
    dbId: string | null;
    dbStatus: string;
    execSql: Runtime.RuntimeSnapshot["infra"]["execSql"] | null;
    generateKey: (() => Promise<boolean>) | null;
    logs: string[];
  } = {
    dbId: null,
    dbStatus: "idle",
    execSql: null,
    generateKey: null,
    logs: [],
  };

  function Probe() {
    const runtime = Runtime.useTearleadsRuntime();
    const entries = useLogEntries();
    captured.dbStatus = runtime.infra.dbStatus;
    captured.dbId = runtime.infra.dbId;
    captured.execSql = runtime.infra.execSql;
    captured.generateKey = useIdentity().generateKey;
    captured.logs = entries.map((entry) => entry.message);
    return null;
  }

  const hostConfig = createRustEngineHostConfigForTest(() =>
    openEngineClientForTest({
      migrate: false,
      runtimePeerSeed: "wave7b-infra-peer",
    }),
  );

  const view = render(
    <AppRuntimeProvider autoProvisionEnabled={false} hostConfig={hostConfig}>
      <Probe />
    </AppRuntimeProvider>,
  );

  await act(async () => {
    await captured.generateKey?.();
  });

  await waitFor(
    () => {
      expect(captured.dbStatus).toBe("ready");
      expect(captured.dbId).toMatch(/^\/app-identity-.+\.db$/u);
    },
    { timeout: 10_000 },
  );

  expect(
    captured.logs.some((msg) => msg.includes("Initializing database:")),
  ).toBe(true);
  expect(
    captured.logs.some((msg) =>
      msg.includes("Database characteristics (pre-schema):"),
    ),
  ).toBe(true);
  expect(
    captured.logs.some((msg) =>
      msg.includes("Database initialized successfully:"),
    ),
  ).toBe(true);
  // In pure rust-engine mode, the overlaid execSql fails closed loudly instead
  // of silently touching a closed legacy SQLite worker.
  await expect(captured.execSql?.("SELECT 1")).rejects.toThrow(
    "Direct SQLite execSql is unavailable in rust-engine mode",
  );

  view.unmount();
});

test("generating a second identity in rust-engine mode bootstraps its root container only in the new database", async () => {
  const bootstrapCallsByDb = new Map<string, string[]>();
  const captured: {
    containerId: string | null;
    dbId: string | null;
    dbStatus: string;
    generateKey: (() => Promise<boolean>) | null;
  } = {
    containerId: null,
    dbId: null,
    dbStatus: "idle",
    generateKey: null,
  };

  function Probe() {
    const runtime = Runtime.useTearleadsRuntime();
    captured.dbId = runtime.infra.dbId;
    captured.dbStatus = runtime.infra.dbStatus;
    captured.containerId = useCryptoSession().containerId;
    captured.generateKey = useIdentity().generateKey;
    return null;
  }

  const hostConfig = createRustEngineHostConfigForTest(async ({ dbName }) => {
    const raw = await openEngineClientForTest({
      migrate: false,
      runtimePeerSeed: `peer-${dbName}`,
    });
    const originalDispatch = raw.dispatch.bind(raw);
    spyOn(raw, "dispatch").mockImplementation(async (command) => {
      const res = await originalDispatch(command);
      if (
        command.method === "bootstrapLocalRootContainer" &&
        res.kind === "localRootBootstrapped"
      ) {
        const list = bootstrapCallsByDb.get(dbName) ?? [];
        list.push(res.result.containerId);
        bootstrapCallsByDb.set(dbName, list);
      }
      return res;
    });
    return raw;
  });

  const view = render(
    <AppRuntimeProvider autoProvisionEnabled={false} hostConfig={hostConfig}>
      <Probe />
    </AppRuntimeProvider>,
  );

  await act(async () => {
    await captured.generateKey?.();
  });
  await waitFor(
    () => {
      expect(captured.dbStatus).toBe("ready");
      expect(captured.dbId).toMatch(/^\/app-identity-.+\.db$/u);
      expect(captured.containerId).toBeTruthy();
    },
    { timeout: 10_000 },
  );
  const firstDbId = captured.dbId ?? "";
  const firstContainerId = captured.containerId ?? "";
  expect(bootstrapCallsByDb.get(firstDbId)).toEqual([firstContainerId]);

  // Generating a second identity while Identity 1 is active must NEVER write
  // Identity 2's root container into Identity 1's still-open engine database.
  await act(async () => {
    await captured.generateKey?.();
  });
  await waitFor(
    () => {
      expect(captured.dbStatus).toBe("ready");
      expect(captured.dbId).toBeTruthy();
      expect(captured.dbId).not.toBe(firstDbId);
      expect(captured.containerId).toBeTruthy();
      expect(captured.containerId).not.toBe(firstContainerId);
    },
    { timeout: 2_000 },
  );
  const secondDbId = captured.dbId ?? "";
  const secondContainerId = captured.containerId ?? "";
  expect(bootstrapCallsByDb.get(firstDbId)).toEqual([firstContainerId]);
  expect(bootstrapCallsByDb.get(secondDbId)).toEqual([secondContainerId]);

  view.unmount();
});

test("bootstrapEngineLocalRootContainer and account binding persist round-trip in Rust SQLite", async () => {
  const client: EngineClient = await openEngineClientForTest({
    runtimePeerSeed: "wave7b-bootstrap-peer",
  });
  const tearleads = await createTestTearleads();
  try {
    const containerId = await bootstrapEngineLocalRootContainer(
      client,
      tearleads,
    );
    expect(containerId).toBeTruthy();
    expect(tearleads.session.containerId).toBe(containerId);

    const listed = await client.dispatch({ method: "listContainers" });
    expect(listed.kind).toBe("containers");
    if (listed.kind === "containers") {
      expect(listed.containers.some((c) => c.id === containerId)).toBe(true);
    }

    const fp = tearleads.identity.signingFingerprint;
    expect(fp).toBeTruthy();
    if (!fp) return;

    expect(
      await readEngineBoundUserId(client, "https://api.example.test", fp),
    ).toBeNull();
    await recordEngineIdentityAccountBinding(
      client,
      "https://api.example.test",
      tearleads,
      "user-bound-1",
    );
    expect(
      await readEngineBoundUserId(client, "https://api.example.test", fp),
    ).toBe("user-bound-1");
  } finally {
    await client.close();
    tearleads.dispose();
  }
});

test("EngineDocumentIndexes yields in indexing at batch cap then resumes from cursor to ready", async () => {
  const seenCursors: Array<string | undefined> = [];
  const observedStates: Array<string> = [];
  const client = createEngineClient({
    async close() {},
    async execute(command) {
      if (command.method === "runIndexBackfillBatch") {
        seenCursors.push(command.afterDocumentLocalId);
        const batchNumber = seenCursors.length;
        const remaining = Math.max(0, 10 - batchNumber * 2);
        return {
          kind: "indexBackfillBatch",
          result: {
            done: remaining === 0,
            failedDocuments: 0,
            nextDocumentCursor:
              remaining === 0 ? null : `cursor-${batchNumber}`,
            processedContainers: 0,
            processedDocuments: 2,
            prunedContainerOrphans: 0,
            prunedDocumentOrphans: 0,
            remainingContainers: 0,
            remainingDocuments: remaining,
          },
        };
      }
      return { kind: "closed" };
    },
    subscribePushEvents() {
      return () => undefined;
    },
  });

  const indexes = getOrCreateEngineDocumentIndexes(client, () => undefined, 2);
  const unsubscribe = indexes.subscribe(() => {
    const s = indexes.getSnapshot().search.state;
    if (s.status === "indexing" || s.status === "ready") {
      observedStates.push(`${s.status}:${s.indexedCount}/${s.totalCount}`);
    }
  });
  const release = indexes.retain();
  try {
    await waitFor(() => {
      expect(indexes.getSnapshot().search.state).toEqual({
        indexedCount: 10,
        status: "ready",
        totalCount: 10,
      });
    });
    expect(seenCursors).toEqual([
      undefined,
      "cursor-1",
      "cursor-2",
      "cursor-3",
      "cursor-4",
    ]);
    expect(observedStates).toContain("indexing:4/10");
    expect(observedStates[observedStates.length - 1]).toBe("ready:10/10");
  } finally {
    unsubscribe();
    release();
    await client.close();
  }
});

const TWO_FACTOR_REQUIRED = {
  data: {
    enabled: false,
    recoveryCodesRemaining: 0,
    requiredByOrganizationIds: ["org-1"],
    sessionVerified: false,
  },
  ok: true,
};

/** Shows the notice of a signed-in user, with an open engine when `harness` is provided. */
async function openTwoFactorNotice(harness: WorkflowTransportHarness | null) {
  const tearleads = await createTestTearleads({
    authenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  const legacyStatusSpy = spyOn(tearleads.twoFactor, "status");
  const sdkSpy = spyOn(Runtime, "useTearleads").mockReturnValue(
    tearleads as unknown as Tearleads,
  );
  const busSpy = spyOn(MiniAppBus, "useMiniAppBusActions").mockReturnValue({
    openMiniApp: () => undefined,
    sendMiniAppMessage: () => undefined,
  });
  restorers.push(
    () => legacyStatusSpy.mockRestore(),
    () => busSpy.mockRestore(),
    () => sdkSpy.mockRestore(),
    () => tearleads.dispose(),
  );

  let host: EngineHostContextValue | null = null;
  let logs: string[] = [];
  function Probe({ show }: { readonly show: boolean }) {
    host = useOptionalEngineHost();
    logs = useLogEntries().map((entry) => entry.message);
    return show ? (
      <OrganizationTwoFactorNotice organizationId="org-1" signedIn />
    ) : null;
  }
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "https://api.example.test",
    ...(harness ? { createEngineClient: async () => harness.client } : {}),
    wsUrl: "wss://api.example.test/events",
  });
  const surface = (show: boolean) => (
    <AppHostConfigProvider value={hostConfig}>
      <LogProvider>
        <EngineProvider>
          <Probe show={show} />
        </EngineProvider>
      </LogProvider>
    </AppHostConfigProvider>
  );
  const view = render(surface(false));

  if (harness) {
    await act(async () => {
      await host?.open({
        dbName: "two-factor-notice-test",
        key: "k",
        persistence: "memory",
        scopeKey: "scope-notice",
      });
    });
  }
  view.rerender(surface(true));
  return { legacyStatusSpy, logs: () => logs, tearleads, view };
}

test("OrganizationTwoFactorNotice resets on authToken switch and clears stale state on fetch failure", async () => {
  let failFetch = false;
  const { tearleads, view } = await openTwoFactorNotice(
    createWorkflowTransportHarness({
      onWorkflow: () =>
        failFetch
          ? { error: "unauthorized", ok: false, status: 401 }
          : TWO_FACTOR_REQUIRED,
    }),
  );
  await waitFor(() => {
    expect(view.queryByRole("alert")).not.toBeNull();
  });

  // Switch to another user's token whose fetch fails: previous user's notice
  // must disappear immediately and never stay shown after failure.
  failFetch = true;
  act(() => {
    tearleads.session.setContext({ authToken: "token-user-2" });
  });
  await waitFor(() => {
    expect(view.queryByRole("alert")).toBeNull();
  });
  view.unmount();
});

test("OrganizationTwoFactorNotice keeps a newer answer when the overtaken read fails", async () => {
  const signIn = createDeferred<never>();
  const harness = createWorkflowTransportHarness({
    onCommand: () => signIn.promise,
    onWorkflow: () => TWO_FACTOR_REQUIRED,
  });
  const { logs, tearleads, view } = await openTwoFactorNotice(harness);
  expect(view.queryByRole("alert")).toBeNull();

  // The first read still waits for the engine to sign in.
  await act(async () => {
    await disableEngineTwoFactor(harness.client, tearleads, {
      code: "123456",
      method: "totp",
    });
  });
  expect(view.queryByRole("alert")).not.toBeNull();

  await act(async () => signIn.reject(new Error("sign-in failed")));
  await waitFor(() => {
    expect(logs().join()).toContain("Failed to load two-factor status");
  });
  expect(view.queryByRole("alert")).not.toBeNull();
  view.unmount();
});

test("OrganizationTwoFactorNotice stays hidden and never calls legacy tearleads.twoFactor when engine is closed", async () => {
  const { legacyStatusSpy, logs, view } = await openTwoFactorNotice(null);

  await act(async () => {
    await Promise.resolve();
  });
  expect(view.queryByRole("alert")).toBeNull();
  expect(legacyStatusSpy).not.toHaveBeenCalled();
  expect(logs()).toEqual([]);
  view.unmount();
});
