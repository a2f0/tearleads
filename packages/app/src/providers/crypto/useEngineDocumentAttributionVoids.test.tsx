import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createMemoryBlobStore,
  type EngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import type { DocumentEditAttributionResponse } from "@tearleads/validators/response";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { type PropsWithChildren, StrictMode, useEffect } from "react";
import { versionOf } from "../../../test/helpers/attributionReads";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import type { ServerCopy } from "../../stores/documents/serverCopy";
import { useAttributionRangesForDocument } from "../../stores/documents/useDocumentAttributionRanges";
import { useRowWritersForDocument } from "../../stores/documents/useDocumentRowWriters";
import { sqliteDbNameForSigningFingerprint } from "../db/sqliteDbName";
import * as EngineProvider from "../engine/EngineProvider";
import type { EngineHostContextValue } from "../engine/engineProviderTypes";
import * as AppHostConfigProvider from "../host/AppHostConfigProvider";
import * as LocalKeyringLockProvider from "../local-keyring/LocalKeyringLockProvider";
import * as LogProvider from "../logging/LogProvider";
import {
  TearleadsProvider,
  TearleadsRuntimeInfraOverlay,
  useTearleads,
} from "../sdk/TearleadsProvider";
import * as SyncModeProvider from "../sync-mode/SyncModeProvider";
import { useEngineDocumentAttributionVoids } from "./useEngineDocumentAttributionVoids";

const restores: Array<() => void> = [];
const TEST_API_ORIGIN = "https://api.example.test";
const TEST_DOC_ID = "7b0f6f9e-5f0e-4c3e-9c5c-0c1f3f0a0001";
const TEST_USER_ALICE = "11111111-1111-4111-8111-111111111111";
const TEST_USER_FORGER = "22222222-2222-4222-8222-222222222222";
const TEST_FP_ALICE = "a".repeat(64);
const TEST_FP_FORGER = "b".repeat(64);

afterEach(() => {
  cleanup();
  for (const restore of restores.splice(0)) restore();
});

function setupAttributionHarness() {
  const seenPaths: string[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    req: Parameters<typeof fetch>[0],
  ) => {
    const url = new URL(
      typeof req === "string"
        ? req
        : req instanceof URL
          ? req.toString()
          : req.url,
    );
    seenPaths.push(url.pathname);
    if (url.pathname === `/documents/${TEST_DOC_ID}/attribution/ranges`) {
      return Response.json({
        attributionRevision: 5,
        documentId: TEST_DOC_ID,
        hasMore: false,
        items: [
          {
            authorityKind: "direct",
            createdAt: "2026-12-21T00:00:00.000Z",
            endCounter: 4,
            peerId: "1",
            signedAt: "2026-12-21T00:00:00.000Z",
            startCounter: 0,
            updateId: "upd-good",
            writerKeyFingerprint: TEST_FP_ALICE,
            writerUserId: TEST_USER_ALICE,
          },
          {
            authorityKind: "direct",
            createdAt: "2026-12-21T00:01:00.000Z",
            endCounter: 9,
            peerId: "1",
            signedAt: "2026-12-21T00:01:00.000Z",
            startCounter: 4,
            updateId: "upd-void",
            writerKeyFingerprint: TEST_FP_FORGER,
            writerUserId: TEST_USER_FORGER,
          },
        ],
        nextCursor: null,
      });
    }
    if (url.pathname === `/documents/${TEST_DOC_ID}/attribution`) {
      return Response.json(
        {
          attributionRevision: 5,
          documentId: TEST_DOC_ID,
          segments: [
            {
              authorityKind: "direct",
              endCounter: 9,
              peerId: "1",
              startCounter: 0,
              writerKeyFingerprint: TEST_FP_FORGER,
              writerUserId: TEST_USER_FORGER,
            },
          ],
          truncated: false,
        },
        {
          headers: {
            "Cache-Control": "private, no-cache",
            ETag: 'W/"test-attribution"',
          },
        },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch);
  restores.push(() => fetchSpy.mockRestore());

  const dispatched: EngineClientCommand[] = [];
  const client: EngineClient = createFakeEngineClient({
    async dispatch(command): Promise<EngineClientCommandResult> {
      dispatched.push(command);
      if (command.method === "listDocumentFinalVoidUpdateIds") {
        return {
          kind: "documentFinalVoidUpdateIds",
          updateIds: ["upd-void"],
        };
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
  }).client;

  const engineHostSpy = spyOn(
    EngineProvider,
    "useOptionalEngineHost",
  ).mockReturnValue(null);
  const spies = [
    spyOn(AppHostConfigProvider, "useAppHostConfig").mockReturnValue(
      createHostConfigForTest({
        apiBaseUrl: TEST_API_ORIGIN,
        createBlobStore: () => createMemoryBlobStore(),
        localIdentityNamespace: "test-ns",
        wsUrl: "",
      }),
    ),
    spyOn(LocalKeyringLockProvider, "useLocalKeyringLock").mockReturnValue({
      createLocalKeyring: () => {
        throw new Error("unused");
      },
      isLocked: false,
    } as unknown as ReturnType<
      typeof LocalKeyringLockProvider.useLocalKeyringLock
    >),
    spyOn(LogProvider, "useLog").mockReturnValue({
      log: () => undefined,
      logError: () => undefined,
    }),
    spyOn(SyncModeProvider, "useSyncMode").mockReturnValue({
      setSyncEnabled: () => undefined,
      syncEnabled: true,
    } as unknown as ReturnType<typeof SyncModeProvider.useSyncMode>),
    engineHostSpy,
  ];
  restores.push(...spies.map((spy) => () => spy.mockRestore()));

  return { client, dispatched, engineHostSpy, seenPaths };
}

test("useEngineDocumentAttributionVoids registers before descendant useEffects and fails closed when unavailable", async () => {
  const { client, dispatched, seenPaths } = setupAttributionHarness();

  let captured: Tearleads | null = null;
  const childResults: Array<DocumentEditAttributionResponse | null> = [];

  function Parent({
    active,
    children,
  }: PropsWithChildren<{ readonly active: EngineClient | null }>) {
    captured = useTearleads();
    useEngineDocumentAttributionVoids(active);
    return <>{children}</>;
  }

  function DescendantReader({ ready }: { readonly ready: boolean }) {
    const tearleads = useTearleads();
    useEffect(() => {
      if (!ready) return;
      tearleads.session.setContext({
        authToken: "tok-1",
        defaultOrganizationId: "org-1",
        isAuthenticated: true,
        organizationId: "org-1",
        userId: TEST_USER_ALICE,
      });
      void tearleads.containerContents
        .loadDocumentEditAttribution(TEST_DOC_ID)
        .then((res) => {
          childResults.push(res);
        });
    }, [ready, tearleads]);
    return null;
  }

  // Under StrictMode, descendant useEffect runs on the same commit where
  // Parent mounts with a ready client; layout registration guarantees it never
  // observes an unregistered loader or hits the unfiltered compact endpoint.
  const view = render(
    <StrictMode>
      <TearleadsProvider>
        <Parent active={client}>
          <DescendantReader ready />
        </Parent>
      </TearleadsProvider>
    </StrictMode>,
  );

  await waitFor(() => {
    expect(childResults.length).toBeGreaterThanOrEqual(1);
  });
  for (const compact of childResults) {
    expect(compact?.segments).toEqual([
      {
        authorityKind: "direct",
        endCounter: 4,
        peerId: "1",
        startCounter: 0,
        writerKeyFingerprint: TEST_FP_ALICE,
        writerUserId: TEST_USER_ALICE,
      },
    ]);
  }
  expect(
    seenPaths.every(
      (path) => path === `/documents/${TEST_DOC_ID}/attribution/ranges`,
    ),
  ).toBe(true);

  if (!captured) throw new Error("Expected Tearleads context");
  const tearleads: Tearleads = captured;
  const page = await tearleads.containerContents.loadDocumentAttributionRanges({
    cursor: null,
    documentId: TEST_DOC_ID,
    limit: 100,
  });
  expect(page.items.map((item) => item.updateId)).toEqual(["upd-good"]);
  expect(page.voidUpdateIds).toEqual(["upd-void"]);
  expect(
    dispatched.filter((c) => c.method === "listDocumentFinalVoidUpdateIds")
      .length,
  ).toBeGreaterThanOrEqual(2);

  // When the active engine becomes unavailable (null), attribution fails closed
  // with zero HTTP requests instead of serving unfiltered server attribution.
  const pathsBeforeUnavailable = seenPaths.length;
  view.rerender(
    <StrictMode>
      <TearleadsProvider>
        <Parent active={null}>
          <DescendantReader ready={false} />
        </Parent>
      </TearleadsProvider>
    </StrictMode>,
  );
  expect(
    await tearleads.containerContents.loadDocumentEditAttribution(TEST_DOC_ID),
  ).toBeNull();
  await expect(
    tearleads.containerContents.loadDocumentAttributionRanges({
      cursor: null,
      documentId: TEST_DOC_ID,
      limit: 100,
    }),
  ).rejects.toThrow("local void verdicts are unavailable");
  expect(seenPaths.length).toBe(pathsBeforeUnavailable);
});

function createMockEngineHost(input: {
  readonly state: EngineHostContextValue["state"];
  readonly lifecycleSnapshot: EngineHostContextValue["lifecycleSnapshot"];
}): EngineHostContextValue {
  return {
    available: true,
    client: input.state.status === "ready" ? input.state.client : null,
    close: async () => undefined,
    deleteDatabase: async () => undefined,
    engineWait: null,
    getHostSnapshot: () => ({
      engineState: input.state,
      lifecycle: input.lifecycleSnapshot,
    }),
    lifecycleSnapshot: input.lifecycleSnapshot,
    open: async () => {
      throw new Error("unused");
    },
    publishLifecycle: () => undefined,
    purgeIdentityDatabase: async () => undefined,
    reopenLifecycle: () => undefined,
    retryLifecycle: () => undefined,
    state: input.state,
    subscribeHostState: () => () => undefined,
    terminateNow: () => undefined,
  };
}

function createReadyEngineHost(input: {
  readonly client: EngineClient;
  readonly dbName: string;
  readonly generation: number;
  readonly signingFingerprint: string;
}): EngineHostContextValue {
  return createMockEngineHost({
    lifecycleSnapshot: {
      activeDbName: input.dbName,
      activeSigningFingerprint: input.signingFingerprint,
      hasLifecycleOwner: true,
      runtimeState: {
        generation: input.generation,
        status: "ready",
      },
    },
    state: {
      client: input.client,
      requestId: input.generation,
      status: "ready",
      target: {
        dbName: input.dbName,
        persistence: "memory",
        scopeKey: input.dbName,
      },
    },
  });
}

test("engineHost snapshot gating fails closed while opening or mismatched and recovers once ready", async () => {
  const { client, engineHostSpy, seenPaths } = setupAttributionHarness();
  const aliceSigningKeyPair = generateSigningSeedAndKeyPair();
  const aliceEncapsulationKeyPair = generateKemSeedAndKeyPair();
  const otherDbName = sqliteDbNameForSigningFingerprint(TEST_FP_FORGER);
  const openingDbName = sqliteDbNameForSigningFingerprint(TEST_FP_ALICE);

  const openingHost = createMockEngineHost({
    lifecycleSnapshot: {
      activeDbName: null,
      activeSigningFingerprint: null,
      hasLifecycleOwner: true,
      runtimeState: {
        generation: 1,
        status: "opening_engine",
      },
    },
    state: {
      requestId: 1,
      status: "opening",
      target: {
        dbName: openingDbName,
        persistence: "memory",
        scopeKey: openingDbName,
      },
    },
  });
  engineHostSpy.mockReturnValue(openingHost);

  let captured: Tearleads | null = null;
  let latestWriter: string | null = null;
  let latestRangeIds: string[] | null = null;

  function HostShell({
    dbId,
    dbStatus,
  }: {
    readonly dbId: string | null;
    readonly dbStatus: "idle" | "ready";
  }) {
    const tearleads = useTearleads();
    captured = tearleads;
    useEngineDocumentAttributionVoids(client);
    return (
      <TearleadsRuntimeInfraOverlay dbId={dbId} dbStatus={dbStatus}>
        <AttributionReaders />
      </TearleadsRuntimeInfraOverlay>
    );
  }

  const serverCopy: ServerCopy = {
    documentId: TEST_DOC_ID,
    status: "complete",
    version: versionOf(["1", 63]),
  };
  function AttributionReaders() {
    const resolveWriter = useRowWritersForDocument({
      currentAuthorId: null,
      enabled: true,
      serverCopy,
    });
    const ranges = useAttributionRangesForDocument({
      enabled: true,
      serverCopy,
    });
    const writer = resolveWriter("1");
    latestWriter = writer.status === "proven" ? writer.userId : null;
    latestRangeIds = ranges?.map((item) => item.updateId) ?? null;
    return null;
  }

  const view = render(
    <TearleadsProvider>
      <HostShell dbId={null} dbStatus="idle" />
    </TearleadsProvider>,
  );

  if (!captured) throw new Error("Expected Tearleads context");
  const tearleads: Tearleads = captured;
  await act(async () => {
    await tearleads.identity.setKeyPairs({
      encapsulationKeyPair: aliceEncapsulationKeyPair,
      signingKeyPair: aliceSigningKeyPair,
    });
    tearleads.session.setContext({
      authToken: "tok-1",
      defaultOrganizationId: "org-1",
      isAuthenticated: true,
      organizationId: "org-1",
      userId: TEST_USER_ALICE,
    });
  });
  const aliceFp = tearleads.identity.signingFingerprint;
  if (!aliceFp) throw new Error("Expected active signing fingerprint");
  const aliceDbName = sqliteDbNameForSigningFingerprint(aliceFp);

  // 1. Engine opening (not ready): direct reads fail closed and hooks stay idle.
  expect(
    await tearleads.containerContents.loadDocumentEditAttribution(TEST_DOC_ID),
  ).toBeNull();
  expect(seenPaths).toEqual([]);
  expect(latestWriter).toBeNull();

  // 2. Engine ready for a different identity: resolveReadyEngineClientForIdentity
  // returns null, so even with dbStatus="ready" reads fail closed and hooks stay idle.
  engineHostSpy.mockReturnValue(
    createReadyEngineHost({
      client,
      dbName: otherDbName,
      generation: 1,
      signingFingerprint: TEST_FP_FORGER,
    }),
  );
  view.rerender(
    <TearleadsProvider>
      <HostShell dbId={otherDbName} dbStatus="ready" />
    </TearleadsProvider>,
  );
  expect(
    await tearleads.containerContents.loadDocumentEditAttribution(TEST_DOC_ID),
  ).toBeNull();
  expect(seenPaths).toEqual([]);
  expect(latestWriter).toBeNull();

  // 3. Engine becomes ready for Alice without rotating domainScope or cycling sync:
  // both row writers and attribution ranges automatically recover with void filtering.
  engineHostSpy.mockReturnValue(
    createReadyEngineHost({
      client,
      dbName: aliceDbName,
      generation: 2,
      signingFingerprint: aliceFp,
    }),
  );
  view.rerender(
    <TearleadsProvider>
      <HostShell dbId={aliceDbName} dbStatus="ready" />
    </TearleadsProvider>,
  );

  await waitFor(() => {
    expect(latestWriter).toBe(TEST_USER_ALICE);
    expect(latestRangeIds).toEqual(["upd-good"]);
  });
  expect(
    seenPaths.every(
      (path) => path === `/documents/${TEST_DOC_ID}/attribution/ranges`,
    ),
  ).toBe(true);
});
