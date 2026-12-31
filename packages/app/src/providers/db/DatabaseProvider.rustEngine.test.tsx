import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createMemoryBlobStore,
  type EngineClient,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  createFakeEngineClient,
  type FakeEngineClientHandle,
} from "../../../test/helpers/engine/fakeEngineClient";
import { createSharedMemoryLocalKeyringFactory } from "../../../test/helpers/identity/sharedMemoryLocalKeyring";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import type { CreateEngineClientOptions } from "../../host/AppHostConfig";
import { AppRuntimeProvider } from "../AppRuntimeProvider";
import {
  EngineProvider,
  useOptionalEngineHost,
} from "../engine/EngineProvider";
import { AppHostConfigProvider } from "../host/AppHostConfigProvider";
import { useIdentity } from "../identity/IdentityProvider";
import { useSeedPreconditions } from "../seed/seedPreconditions";
import { useDatabase } from "./DatabaseProvider";
import { sqliteDbNameForSigningFingerprint } from "./sqliteDbName";

afterEach(cleanup);

function makeTestEngineClient(options?: {
  readonly deferMigrate?: Promise<void>;
}): FakeEngineClientHandle {
  return createFakeEngineClient({
    async dispatch(command) {
      if (command.method === "migrateSchema") {
        await options?.deferMigrate;
        return {
          kind: "migrated",
          result: { schemaVersion: 25, tableCount: 74 },
        };
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
  });
}

function renderRustEngineDatabaseHarness(
  overrides: Partial<Parameters<typeof createHostConfigForTest>[0]>,
) {
  const captured: {
    db: ReturnType<typeof useDatabase> | null;
    generateKey: (() => Promise<boolean>) | null;
    seedBlockedReason: string | null | undefined;
    signingFingerprint: string | null;
  } = {
    db: null,
    generateKey: null,
    seedBlockedReason: undefined,
    signingFingerprint: null,
  };

  function Probe() {
    captured.db = useDatabase();
    const identity = useIdentity();
    const seed = useSeedPreconditions({ status: "idle" });
    captured.generateKey = identity.generateKey;
    captured.seedBlockedReason = seed.syncRefusalsLocalBlockedReason;
    captured.signingFingerprint = identity.signingFingerprint;
    return null;
  }

  const hostConfig = createHostConfigForTest({
    allowLocalSeeding: true,
    apiBaseUrl: "http://localhost:3001",
    createBlobStore: () => createMemoryBlobStore(),
    disableLocalIdentityPersistence: true,
    storagePersistence: {
      databasePersistence: "memory",
      requestPersistentStorage: false,
    },
    wsUrl: "ws://localhost:3001/events",
    ...overrides,
  });

  const view = render(
    <AppRuntimeProvider autoProvisionEnabled={false} hostConfig={hostConfig}>
      <Probe />
    </AppRuntimeProvider>,
  );

  return { captured, view };
}

test("DatabaseProvider in rust-engine mode bridges status, id, ensureIdentityReady, purgeWorker, purgeIdentityDatabase, engineWait, and pagehide/pageshow", async () => {
  let releaseMigrate!: () => void;
  const deferMigrate = new Promise<void>((resolve) => {
    releaseMigrate = resolve;
  });
  let emitWaiting: CreateEngineClientOptions["onEngineWait"];
  let releaseOpen!: (client: EngineClient) => void;
  const unopenedDeletes: string[] = [];
  const fake = makeTestEngineClient({ deferMigrate });

  const { captured, view } = renderRustEngineDatabaseHarness({
    createEngineClient: (options) => {
      emitWaiting = options.onEngineWait;
      return new Promise<EngineClient>((resolve) => {
        releaseOpen = resolve;
      });
    },
    deleteEngineDatabase: async (options) => {
      unopenedDeletes.push(options.dbName);
    },
  });

  expect(captured.db?.rustEngineBacked).toBe(true);
  expect(captured.db?.status).toBe("idle");
  expect(captured.db?.client).toBeNull();
  expect(captured.db?.id).toBeNull();

  await act(async () => {
    await captured.generateKey?.();
  });
  const activeFp = captured.signingFingerprint;
  expect(activeFp).toBeString();
  if (!activeFp) return;

  // Waiting behind another tab surfaces while status is still idle.
  await waitFor(() => expect(emitWaiting).toBeDefined());
  act(() => {
    emitWaiting?.("busy");
  });
  expect(captured.db?.engineWait).toBe("busy");

  // ensureIdentityReady stays pending until migrateSchema settles.
  let readyResolved = false;
  const readyPromise = captured.db?.ensureIdentityReady(activeFp).then(() => {
    readyResolved = true;
  });

  await act(async () => {
    releaseOpen(fake.client);
  });
  expect(readyResolved).toBe(false);
  expect(captured.db?.status).toBe("idle");

  await act(async () => {
    releaseMigrate();
    await readyPromise;
  });
  await waitFor(() => expect(captured.db?.status).toBe("ready"));
  expect(readyResolved).toBe(true);
  expect(captured.db?.engineWait).toBeNull();
  // An open database keeps working while another tab takes over, but not when
  // that tab has another version or this tab's engine is gone.
  for (const [reason, reported] of [
    ["busy", null],
    ["other-version", "other-version"],
    ["stopped", "stopped"],
    [null, null],
  ] as const) {
    act(() => emitWaiting?.(reason));
    expect(captured.db?.engineWait ?? null).toBe(reported);
    expect(captured.db?.status).toBe("ready");
  }
  expect(captured.db?.id).toBe(sqliteDbNameForSigningFingerprint(activeFp));
  expect(captured.db?.client).toBeNull();
  // Local-only seeding is unblocked from the DB gate once the Rust engine
  // finishes migrating, and now only waits for a personal org and root folder.
  expect(captured.seedBlockedReason).toBe(
    "Waiting for a registered personal organization and root folder.",
  );

  // Purging another identity calls deleteEngineDatabase without disturbing the active engine.
  await act(async () => {
    await captured.db?.purgeIdentityDatabase("fp-inactive");
  });
  expect(unopenedDeletes).toEqual([
    sqliteDbNameForSigningFingerprint("fp-inactive"),
  ]);
  expect(fake.deleted()).toBe(false);

  // pagehide triggers synchronous terminateNow; persisted pageshow triggers reload.
  const reloadSpy = spyOn(window.location, "reload").mockImplementation(
    () => undefined,
  );
  try {
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(fake.terminated()).toBe(true);

    const persistedShow = new Event("pageshow") as PageTransitionEvent;
    Object.defineProperty(persistedShow, "persisted", { value: true });
    window.dispatchEvent(persistedShow);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  } finally {
    reloadSpy.mockRestore();
  }

  view.unmount();
});

test("DatabaseProvider in rust-engine mode wires purgeWorker to EngineClient.deleteDatabase and retries failed boots on ensureIdentityReady", async () => {
  let allowOpen = false;
  let attempt = 0;
  const recoveredClient = makeTestEngineClient();

  const { captured, view } = renderRustEngineDatabaseHarness({
    createEngineClient: async () => {
      attempt += 1;
      if (!allowOpen) {
        throw new Error("transient OPFS lock contention");
      }
      return recoveredClient.client;
    },
  });

  await act(async () => {
    await captured.generateKey?.();
  });
  const fp = captured.signingFingerprint;
  expect(fp).toBeString();
  if (!fp) return;
  await waitFor(() => expect(captured.db?.status).toBe("error"));

  allowOpen = true;
  let retryPromise: Promise<void> | undefined;
  act(() => {
    retryPromise = captured.db?.ensureIdentityReady(fp);
  });
  await retryPromise;
  await waitFor(() => expect(captured.db?.status).toBe("ready"));
  expect(attempt).toBeGreaterThanOrEqual(2);

  await act(async () => {
    await captured.db?.purgeWorker();
  });
  expect(recoveredClient.deleted()).toBe(true);

  view.unmount();
});

test("DatabaseProvider in rust-engine mode reopens after clearWorker, rejects ensureIdentityReady when locked, and wipes persisted DB via host when idle/locked", async () => {
  let openCount = 0;
  const fake = makeTestEngineClient();
  const { captured, view } = renderRustEngineDatabaseHarness({
    createEngineClient: async () => {
      openCount += 1;
      return fake.client;
    },
    createLocalKeyring: createSharedMemoryLocalKeyringFactory(),
    storagePersistence: {
      databasePersistence: "opfs-sahpool",
      requestPersistentStorage: false,
    },
  });

  await act(async () => {
    await captured.generateKey?.();
  });
  const fp = captured.signingFingerprint;
  expect(fp).toBeString();
  if (!fp) return;
  await waitFor(() => expect(captured.db?.status).toBe("ready"));
  const opensBeforeClear = openCount;

  // Closing the active engine to `idle` while keeping the same fingerprint
  // recovers via `ensureIdentityReady(fp)` -> `retryLifecycle()` instead of hanging.
  act(() => {
    captured.db?.clearWorker();
  });
  await waitFor(() => {
    expect(openCount).toBeGreaterThan(opensBeforeClear);
    expect(captured.db?.status).toBe("ready");
  });
  view.unmount();

  // When the runtime is locked (engine `idle`, activeSigningFingerprint set),
  // `ensureIdentityReady` rejects immediately instead of hanging, and
  // `purgeWorker` deletes the persisted vault through `deleteEngineDatabase`.
  const hostDeletes: string[] = [];
  let failHostDelete = false;
  const lockedCapture: {
    db: ReturnType<typeof useDatabase> | null;
    host: ReturnType<typeof useOptionalEngineHost>;
  } = { db: null, host: null };

  function LockedProbe() {
    lockedCapture.host = useOptionalEngineHost();
    lockedCapture.db = useDatabase();
    return null;
  }

  const lockedView = render(
    <AppHostConfigProvider
      value={createHostConfigForTest({
        apiBaseUrl: "http://localhost:3001",
        createEngineClient: async () => fake.client,
        deleteEngineDatabase: async (options) => {
          if (failHostDelete) {
            throw new Error("missing SQLite cipher key while locked");
          }
          hostDeletes.push(options.dbName);
        },
        storagePersistence: {
          databasePersistence: "opfs-sahpool",
          requestPersistentStorage: false,
        },
        wsUrl: "ws://localhost:3001/events",
      })}
    >
      <EngineProvider>
        <LockedProbe />
      </EngineProvider>
    </AppHostConfigProvider>,
  );

  const lockedFp = "fp-locked-1";
  act(() => {
    lockedCapture.host?.publishLifecycle(
      {
        activeDbName: sqliteDbNameForSigningFingerprint(lockedFp),
        activeSigningFingerprint: lockedFp,
        hasLifecycleOwner: true,
        runtimeState: { generation: 2, status: "locked" },
      },
      { reopen: null, retry: null },
    );
  });

  await expect(lockedCapture.db?.ensureIdentityReady(lockedFp)).rejects.toThrow(
    "Local keyring is locked",
  );
  await act(async () => {
    await lockedCapture.db?.purgeWorker();
  });
  expect(hostDeletes).toEqual([sqliteDbNameForSigningFingerprint(lockedFp)]);

  failHostDelete = true;
  await expect(lockedCapture.db?.purgeWorker()).rejects.toThrow(
    "missing SQLite cipher key while locked",
  );

  lockedView.unmount();
});
