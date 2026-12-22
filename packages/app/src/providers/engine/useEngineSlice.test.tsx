import { afterEach, expect, test } from "bun:test";
import {
  createDirectEngineTransport,
  createEngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type EngineSliceSnapshot,
  type EngineTransport,
  type EngineTransportPushHandlers,
  type EngineWasmSyncStatus,
} from "@tearleads/client-sdk";
import {
  isNativeLibraryAvailable,
  openNativeMemoryEngine,
} from "@tearleads/core/native";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import { AppHostConfigProvider } from "../host/AppHostConfigProvider";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "./EngineProvider";
import {
  subscribeEngineSliceUpdates,
  useEngineSyncStatus,
  useOptionalEngineSlice,
} from "./useEngineSlice";

afterEach(cleanup);

function makeMemoryTransport(): {
  readonly transport: EngineTransport;
  readonly snapshotCalls: Array<string>;
  readonly emitPush: {
    invalidate: (slices: ReadonlyArray<string>) => void;
    syncStatus: (status: EngineWasmSyncStatus) => void;
  };
  setExplorerCount: (count: number) => void;
} {
  let explorerRevision = 1;
  let explorerCount = 0;
  const contactsRevision = 1;
  const snapshotCalls: string[] = [];
  let pushHandlers: EngineTransportPushHandlers | null = null;

  const transport: EngineTransport = {
    async close() {},
    async execute(
      command: EngineClientCommand,
    ): Promise<EngineClientCommandResult> {
      if (command.method !== "getSliceSnapshot") {
        return { kind: "closed" };
      }
      snapshotCalls.push(
        `${command.slice}:${JSON.stringify(command.params ?? null)}`,
      );
      if (command.slice === "runtime") {
        const snapshot: EngineSliceSnapshot<"runtime"> = {
          revision: 1,
          slice: "runtime",
          state: {
            authenticated: true,
            lifecycle: "active",
            pausedOrganizationCount: 0,
            realtimeState: "acknowledged",
            schemaVersion: 25,
            syncInitialized: true,
            tableCount: 74,
            treeReady: true,
            version: "0.1.0",
          },
        };
        return { kind: "sliceSnapshot", snapshot };
      }
      if (command.slice === "explorer") {
        const snapshot: EngineSliceSnapshot<"explorer"> = {
          revision: explorerRevision,
          slice: "explorer",
          state: {
            containers: Array.from({ length: explorerCount }, (_, i) => ({
              displayName: `Folder ${i}`,
              effectiveAccessLevel: "write",
              id: `c-${i}`,
              localUpdatedAt: "2026-01-01T00:00:00Z",
              organizationId: "org-1",
              parentId: null,
              rootLaneMember: true,
              systemSlot: null,
            })),
            documents: [],
            searchContainerIds: [],
            searchDocumentIds: [],
          },
        };
        return { kind: "sliceSnapshot", snapshot };
      }
      const snapshot: EngineSliceSnapshot<"contacts"> = {
        revision: contactsRevision,
        slice: "contacts",
        state: { contacts: [] },
      };
      return { kind: "sliceSnapshot", snapshot };
    },
    subscribePushEvents(handlers) {
      pushHandlers = handlers;
      return () => {
        pushHandlers = null;
      };
    },
  };

  return {
    emitPush: {
      invalidate(slices) {
        pushHandlers?.onInvalidateSlices?.(slices);
      },
      syncStatus(status) {
        pushHandlers?.onSyncStatus?.(status);
      },
    },
    setExplorerCount(count) {
      explorerCount = count;
      explorerRevision += 1;
    },
    snapshotCalls,
    transport,
  };
}

test("useOptionalEngineSlice isolates slices, stabilizes params, and resets sync status on close", async () => {
  const { emitPush, setExplorerCount, snapshotCalls, transport } =
    makeMemoryTransport();
  const captured: {
    host: EngineHostContextValue | null;
    syncStatus: EngineWasmSyncStatus | null;
    explorerRenders: number;
    contactsRenders: number;
    explorerCount: number;
  } = {
    contactsRenders: 0,
    explorerCount: -1,
    explorerRenders: 0,
    host: null,
    syncStatus: null,
  };

  function HostProbe() {
    captured.host = useOptionalEngineHost();
    captured.syncStatus = useEngineSyncStatus();
    return null;
  }

  function ExplorerProbe({ tick }: { readonly tick: number }) {
    void tick;
    // Intentionally fresh object literal each render with same keys/values.
    const view = useOptionalEngineSlice("explorer", {
      limit: 50,
      organizationId: "org-1",
    });
    captured.explorerRenders += 1;
    captured.explorerCount =
      view?.status === "ready" ? view.state.containers.length : -1;
    return null;
  }

  function ContactsProbe() {
    useOptionalEngineSlice("contacts");
    captured.contactsRenders += 1;
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  const ui = (tick: number) => (
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <HostProbe />
        <ExplorerProbe tick={tick} />
        <ContactsProbe />
      </EngineProvider>
    </AppHostConfigProvider>
  );

  const view = render(ui(0));
  expect(captured.explorerCount).toBe(-1);
  expect(captured.syncStatus).toBeNull();

  await act(async () => {
    await captured.host?.open({
      dbName: "slice-test",
      key: "k",
      persistence: "memory",
      scopeKey: "scope-slice",
    });
  });

  await waitFor(() => {
    expect(captured.explorerCount).toBe(0);
  });

  const callsBeforeRerender = snapshotCalls.length;

  // Parent rerender with structurally identical inline params must not re-fetch.
  view.rerender(ui(1));
  expect(snapshotCalls.length).toBe(callsBeforeRerender);

  // Invalidate ONLY explorer: explorer updates, contacts never re-renders.
  const contactsRendersBeforeExplorerBump = captured.contactsRenders;
  setExplorerCount(2);
  act(() => {
    emitPush.invalidate(["explorer"]);
  });
  await waitFor(() => {
    expect(captured.explorerCount).toBe(2);
  });
  expect(captured.contactsRenders).toBe(contactsRendersBeforeExplorerBump);

  // Sync status push updates and clears cleanly on engine close.
  const nextSyncStatus: EngineWasmSyncStatus = {
    authenticated: true,
    credentialsInstalled: false,
    effects: [],
    lastWorkflowResult: null,
    lifecycle: "active",
    pendingAttachmentSyncs: [],
    pendingDocumentSyncs: [],
    pendingHttpRequestId: null,
    primaryAttention: null,
    realtimeState: "acknowledged",
    treeReady: true,
  };
  act(() => {
    emitPush.syncStatus(nextSyncStatus);
  });
  expect(captured.syncStatus?.lifecycle).toBe("active");

  await act(async () => {
    await captured.host?.close();
  });
  expect(captured.syncStatus).toBeNull();
  expect(captured.explorerCount).toBe(-1);
});

test.if(isNativeLibraryAvailable())(
  "useOptionalEngineSlice reads live SQLite-backed slices from native Rust engine",
  async () => {
    const captured: {
      host: EngineHostContextValue | null;
      tableCount: number | null;
      containerNames: ReadonlyArray<string>;
    } = {
      containerNames: [],
      host: null,
      tableCount: null,
    };

    function NativeProbe() {
      captured.host = useOptionalEngineHost();
      const runtime = useOptionalEngineSlice("runtime");
      const explorer = useOptionalEngineSlice("explorer", {
        organizationId: "org-live",
      });
      captured.tableCount =
        runtime?.status === "ready" ? runtime.state.tableCount : null;
      captured.containerNames =
        explorer?.status === "ready"
          ? explorer.state.containers.map((c) => c.displayName ?? "")
          : [];
      return null;
    }

    const hostConfig = createHostConfigForTest({
      apiBaseUrl: "http://localhost:3001",
      createEngineClient: async () => {
        const nativeEngine = openNativeMemoryEngine({
          runtimePeerSeed: "react-live-peer",
        });
        nativeEngine.migrateSchema();
        return createEngineClient(
          createDirectEngineTransport(nativeEngine, { closeHostOnClose: true }),
        );
      },
      wsUrl: "ws://localhost:3001/events",
    });

    const view = render(
      <AppHostConfigProvider value={hostConfig}>
        <EngineProvider>
          <NativeProbe />
        </EngineProvider>
      </AppHostConfigProvider>,
    );

    await act(async () => {
      const client = await captured.host?.open({
        dbName: "live-mem",
        key: "k",
        persistence: "memory",
        scopeKey: "scope-live",
      });
      await client?.dispatch({
        method: "upsertContainer",
        params: {
          displayName: "Rust Live Folder",
          id: "c-live-1",
          organizationId: "org-live",
        },
      });
    });

    await waitFor(() => {
      expect(captured.tableCount).toBe(86);
      expect(captured.containerNames).toEqual(["Rust Live Folder"]);
    });

    view.unmount();
  },
);

test("subscribeEngineSliceUpdates skips initial hydration on cold slices and delivers the first update on already-hydrated slices", async () => {
  const mem = makeMemoryTransport();
  const client = createEngineClient(mem.transport);
  try {
    // 1. Cold slice: skips initial hydration emission, delivers subsequent update.
    const coldUpdates: number[] = [];
    const unsubCold = subscribeEngineSliceUpdates(client, "explorer", (s) => {
      coldUpdates.push(s.containers.length);
    });
    await waitFor(() => {
      expect(client.getSnapshot("explorer").status).toBe("ready");
    });
    expect(coldUpdates).toEqual([]);

    // 2. Already-hydrated slice: very first subsequent invalidation MUST be delivered!
    const warmUpdates: number[] = [];
    const unsubWarm = subscribeEngineSliceUpdates(client, "explorer", (s) => {
      warmUpdates.push(s.containers.length);
    });

    mem.setExplorerCount(2);
    mem.emitPush.invalidate(["explorer"]);
    await waitFor(() => {
      expect(coldUpdates).toEqual([2]);
      expect(warmUpdates).toEqual([2]);
    });

    unsubCold();
    unsubWarm();
  } finally {
    await client.close();
  }
});

test("subscribeEngineSliceUpdates delivers recovery update when slice starts in error state", async () => {
  const mem = makeMemoryTransport();
  let failNext = true;
  const transport: EngineTransport = {
    close: () => mem.transport.close?.() ?? Promise.resolve(),
    async execute(command) {
      if (command.method === "getSliceSnapshot" && failNext) {
        failNext = false;
        throw new Error("transient slice read failure");
      }
      return mem.transport.execute(command);
    },
    subscribePushEvents: (h) =>
      mem.transport.subscribePushEvents?.(h) ?? (() => {}),
  };
  const client = createEngineClient(transport);
  try {
    const keepAlive = client.subscribe("explorer", () => {});
    await waitFor(() => {
      expect(client.getSnapshot("explorer").status).toBe("error");
    });

    mem.setExplorerCount(3);
    const recovered: number[] = [];
    const unsub = subscribeEngineSliceUpdates(client, "explorer", (s) => {
      recovered.push(s.containers.length);
    });
    await waitFor(() => {
      expect(recovered).toEqual([3]);
    });
    unsub();
    keepAlive();
  } finally {
    await client.close();
  }
});
