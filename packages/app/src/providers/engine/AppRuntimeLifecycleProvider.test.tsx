import { afterEach, expect, test } from "bun:test";
import {
  createMemoryBlobStore,
  type EngineClient,
  type EngineSliceId,
  type EngineSliceView,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import type { CreateEngineClientOptions } from "../../host/AppHostConfig";
import { AppRuntimeProvider } from "../AppRuntimeProvider";
import { isWorkerStorageWipePending } from "../device-reset/deviceReset";
import { useIdentity } from "../identity/IdentityProvider";
import {
  type AppRuntimeLifecycleContextValue,
  useOptionalAppRuntimeLifecycle,
} from "./AppRuntimeLifecycleProvider";

afterEach(cleanup);

function makeFakeEngineClient(): {
  readonly client: EngineClient;
  readonly dispatchedMethods: Array<string>;
  closed: () => boolean;
} {
  let isClosed = false;
  const dispatchedMethods: Array<string> = [];
  const cachedLoadingViews = new Map<EngineSliceId, EngineSliceView>();
  const client: EngineClient = {
    async close() {
      isClosed = true;
    },
    async dispatch(command) {
      dispatchedMethods.push(command.method);
      if (command.method === "migrateSchema") {
        return {
          kind: "migrated",
          result: { schemaVersion: 25, tableCount: 74 },
        };
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
    async getRevisions() {
      return [];
    },
    getSnapshot<K extends EngineSliceId>(slice: K): EngineSliceView<K> {
      let view = cachedLoadingViews.get(slice);
      if (!view) {
        view = {
          error: null,
          revision: null,
          slice,
          state: null,
          status: "loading",
        };
        cachedLoadingViews.set(slice, view);
      }
      return view as EngineSliceView<K>;
    },
    onSyncError: () => () => undefined,
    onSyncStatus: () => () => undefined,
    async refreshSlice() {
      throw new Error("not used in lifecycle test");
    },
    subscribe: () => () => undefined,
  };
  return { client, closed: () => isClosed, dispatchedMethods };
}

function renderRustLifecycleProbe(
  hostConfig: ReturnType<typeof createHostConfigForTest>,
) {
  const captured: {
    generateKey: (() => Promise<boolean>) | null;
    lifecycle: AppRuntimeLifecycleContextValue | null;
  } = { generateKey: null, lifecycle: null };

  function Probe() {
    captured.generateKey = useIdentity().generateKey;
    captured.lifecycle = useOptionalAppRuntimeLifecycle();
    return null;
  }

  const view = render(
    <AppRuntimeProvider
      autoProvisionEnabled={false}
      engineRuntimeMode="rust-engine"
      hostConfig={hostConfig}
    >
      <Probe />
    </AppRuntimeProvider>,
  );
  return { captured, view };
}

test("AppRuntimeProvider in rust-engine mode disables legacy SQLite worker, opens Rust engine, and migrates schema", async () => {
  let legacySqliteCalls = 0;
  const engineOpens: Array<CreateEngineClientOptions> = [];
  const capturedBlobKeysAtOpen: Array<Uint8Array | undefined> = [];
  const fakeClient = makeFakeEngineClient();

  const { captured, view } = renderRustLifecycleProbe(
    createHostConfigForTest({
      apiBaseUrl: "http://localhost:3001",
      createBlobStore: () => createMemoryBlobStore(),
      createEngineClient: async (options) => {
        engineOpens.push(options);
        capturedBlobKeysAtOpen.push(options.blobKey?.slice());
        return fakeClient.client;
      },
      createSQLiteRuntime: () => {
        legacySqliteCalls += 1;
        throw new Error(
          "legacy SQLite worker must not spawn in rust-engine mode",
        );
      },
      disableLocalIdentityPersistence: true,
      storagePersistence: {
        databasePersistence: "memory",
        requestPersistentStorage: false,
      },
      wsUrl: "ws://localhost:3001/events",
    }),
  );

  expect(captured.lifecycle?.mode).toBe("rust-engine");
  expect(captured.lifecycle?.state.status).toBe("keyless");
  expect(legacySqliteCalls).toBe(0);
  expect(engineOpens).toHaveLength(0);

  await act(async () => {
    await captured.generateKey?.();
  });

  await waitFor(() => {
    expect(captured.lifecycle?.state.status).toBe("ready");
  });
  expect(legacySqliteCalls).toBe(0);
  expect(engineOpens).toHaveLength(1);
  expect(engineOpens[0]?.dbName).toMatch(/^\/app-identity-.+\.db$/u);
  expect(typeof engineOpens[0]?.runtimePeerSeed).toBe("string");
  expect((engineOpens[0]?.runtimePeerSeed ?? "").length).toBeGreaterThan(0);
  expect(capturedBlobKeysAtOpen[0]?.byteLength).toBe(32);
  // Caller zeroizes blobKey after host.open() completes.
  expect(Array.from(engineOpens[0]?.blobKey ?? [])).toEqual(
    new Array(32).fill(0),
  );
  expect(fakeClient.dispatchedMethods).toContain("migrateSchema");

  view.unmount();
  expect(fakeClient.closed()).toBe(true);
});

test("AppRuntimeProvider in rust-engine mode clears WORKER_STORAGE_WIPE_KEY on boot", async () => {
  localStorage.setItem("tearleads.device-reset.worker-storage-wipe", "1");
  expect(isWorkerStorageWipePending()).toBe(true);

  const fakeClient = makeFakeEngineClient();
  const { captured, view } = renderRustLifecycleProbe(
    createHostConfigForTest({
      apiBaseUrl: "http://localhost:3001",
      createBlobStore: () => createMemoryBlobStore(),
      createEngineClient: async () => fakeClient.client,
      disableLocalIdentityPersistence: true,
      storagePersistence: {
        databasePersistence: "memory",
        requestPersistentStorage: false,
      },
      wsUrl: "ws://localhost:3001/events",
    }),
  );

  try {
    await act(async () => {
      await captured.generateKey?.();
    });
    await waitFor(() => {
      expect(captured.lifecycle?.state.status).toBe("ready");
    });
    expect(isWorkerStorageWipePending()).toBe(false);
  } finally {
    localStorage.removeItem("tearleads.device-reset.worker-storage-wipe");
    view.unmount();
  }
});
