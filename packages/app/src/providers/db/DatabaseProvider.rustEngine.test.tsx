import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createMemoryBlobStore,
  type EngineClient,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  createFakeEngineClient,
  type FakeEngineClientHandle,
} from "../../../test/helpers/fakeEngineClient";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import { AppRuntimeProvider } from "../AppRuntimeProvider";
import { useIdentity } from "../identity/IdentityProvider";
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

test("DatabaseProvider in rust-engine mode bridges status, id, ensureIdentityReady, purgeWorker, purgeIdentityDatabase, waitingForAnotherTab, and pagehide/pageshow", async () => {
  let releaseMigrate!: () => void;
  const deferMigrate = new Promise<void>((resolve) => {
    releaseMigrate = resolve;
  });
  let emitWaiting: ((waiting: boolean) => void) | undefined;
  let releaseOpen!: (client: EngineClient) => void;
  const unopenedDeletes: string[] = [];
  const fake = makeTestEngineClient({ deferMigrate });

  const captured: {
    db: ReturnType<typeof useDatabase> | null;
    generateKey: (() => Promise<boolean>) | null;
    signingFingerprint: string | null;
  } = { db: null, generateKey: null, signingFingerprint: null };

  function Probe() {
    captured.db = useDatabase();
    const identity = useIdentity();
    captured.generateKey = identity.generateKey;
    captured.signingFingerprint = identity.signingFingerprint;
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createBlobStore: () => createMemoryBlobStore(),
    createEngineClient: (options) => {
      emitWaiting = options.onWaitingForAnotherTab;
      return new Promise<EngineClient>((resolve) => {
        releaseOpen = resolve;
      });
    },
    deleteEngineDatabase: async (options) => {
      unopenedDeletes.push(options.dbName);
    },
    disableLocalIdentityPersistence: true,
    storagePersistence: {
      databasePersistence: "memory",
      requestPersistentStorage: false,
    },
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppRuntimeProvider
      autoProvisionEnabled={false}
      engineRuntimeMode="rust-engine"
      hostConfig={hostConfig}
    >
      <Probe />
    </AppRuntimeProvider>,
  );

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
    emitWaiting?.(true);
  });
  expect(captured.db?.waitingForAnotherTab).toBe(true);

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
  expect(captured.db?.waitingForAnotherTab).toBe(false);
  expect(captured.db?.id).toBe(sqliteDbNameForSigningFingerprint(activeFp));
  expect(captured.db?.client).toBeNull();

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
  const captured: {
    db: ReturnType<typeof useDatabase> | null;
    generateKey: (() => Promise<boolean>) | null;
    signingFingerprint: string | null;
  } = { db: null, generateKey: null, signingFingerprint: null };

  function Probe() {
    captured.db = useDatabase();
    const identity = useIdentity();
    captured.generateKey = identity.generateKey;
    captured.signingFingerprint = identity.signingFingerprint;
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createBlobStore: () => createMemoryBlobStore(),
    createEngineClient: async () => {
      attempt += 1;
      if (!allowOpen) {
        throw new Error("transient OPFS lock contention");
      }
      return recoveredClient.client;
    },
    disableLocalIdentityPersistence: true,
    storagePersistence: {
      databasePersistence: "memory",
      requestPersistentStorage: false,
    },
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppRuntimeProvider
      autoProvisionEnabled={false}
      engineRuntimeMode="rust-engine"
      hostConfig={hostConfig}
    >
      <Probe />
    </AppRuntimeProvider>,
  );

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
