import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EngineClient } from "@tearleads/client-sdk";
import { nativeTestEngineVaultRoot } from "../../../test/helpers/engine/nativeTestEngineVault";
import {
  cleanUpTestEngineVaults,
  runEveryCleanup,
  takeTestEngineVaultMisuses,
} from "../../../test/helpers/engine/testEngineVaultHooks";
import {
  clearInMemoryTestEngineVaults,
  createInMemoryEngineClientFactory,
} from "../../../test/helpers/inMemoryEngineClientFactory";
import { createPersistedPaneStorage } from "../../../test/helpers/persistedPaneStorage";
import { createWasmPersistedPaneStorage } from "../../../test/helpers/wasmPersistedPaneStorage";

afterEach(() => {
  clearInMemoryTestEngineVaults();
});

const openOptions = {
  dbName: "/vault-test.db",
  key: "k-test",
  persistence: "memory" as const,
  scopeKey: "scope-test",
};

async function writeCanary(client: EngineClient): Promise<void> {
  await client.dispatch({ method: "migrateSchema" });
  await client.dispatch({
    method: "upsertContainer",
    params: {
      displayName: "Canary",
      effectiveAccessLevel: "admin",
      id: "canary",
      organizationId: "org-1",
    },
  });
}

async function hasCanary(client: EngineClient): Promise<boolean> {
  await client.dispatch({ method: "migrateSchema" });
  const res = await client.dispatch({ method: "listContainers" });
  if (res.kind !== "containers") {
    throw new Error(`Unexpected listContainers result: ${res.kind}`);
  }
  return res.containers.some((container) => container.id === "canary");
}

/** The SQLite files of this process's reopenable vaults. */
function vaultDatabaseFiles(): string[] {
  const root = nativeTestEngineVaultRoot();
  if (root === null) return [];
  return readdirSync(root)
    .map((entry) => join(root, entry, "vault.sqlite3"))
    .filter((file) => existsSync(file));
}

test("clearInMemoryTestEngineVaults drops unnamespaced vaults so reopened factories get a fresh database", async () => {
  const factory = createInMemoryEngineClientFactory();
  const openOptions = {
    dbName: "/unnamespaced-cleanup-test.db",
    key: "k-test",
    persistence: "memory" as const,
    scopeKey: "scope-test",
  };

  const firstClient = await factory.createEngineClient(openOptions);
  const firstMigrate = await firstClient.dispatch({ method: "migrateSchema" });
  expect(firstMigrate.kind).toBe("migrated");
  await firstClient.close();

  clearInMemoryTestEngineVaults();

  const secondClient = await factory.createEngineClient(openOptions);
  try {
    const secondMigrate = await secondClient.dispatch({
      method: "migrateSchema",
    });
    expect(secondMigrate.kind).toBe("migrated");
  } finally {
    await secondClient.close();
  }
});

test("a reopenable vault is an encrypted native file that outlives its client until it is deleted", async () => {
  const factory = createInMemoryEngineClientFactory({ reopenable: true });
  const first = await factory.createEngineClient(openOptions);
  await writeCanary(first);
  await first.close();

  const [databaseFile, ...others] = vaultDatabaseFiles();
  expect(others).toEqual([]);
  if (!databaseFile) throw new Error("Expected one vault database file");
  // bun:sqlite would write the plain SQLite header; the native library's
  // SQLite3MultipleCiphers file is ciphertext from its first byte.
  expect(
    readFileSync(databaseFile).subarray(0, 15).toString("latin1"),
  ).not.toBe("SQLite format 3");

  const second = await factory.createEngineClient(openOptions);
  expect(await hasCanary(second)).toBe(true);
  await second.close();

  await factory.deleteEngineDatabase(openOptions);
  expect(existsSync(databaseFile)).toBe(false);
  const third = await factory.createEngineClient(openOptions);
  expect(await hasCanary(third)).toBe(false);
  await third.close();
});

test("factories sharing a namespace share reopenable vaults, and others do not", async () => {
  const namespace = `vault-namespace-${crypto.randomUUID()}`;
  const writer = createInMemoryEngineClientFactory({ namespace });
  const first = await writer.createEngineClient(openOptions);
  await writeCanary(first);
  await first.close();

  const reader = createInMemoryEngineClientFactory({ namespace });
  const second = await reader.createEngineClient(openOptions);
  expect(await hasCanary(second)).toBe(true);
  await second.close();

  const stranger = createInMemoryEngineClientFactory({ reopenable: true });
  const third = await stranger.createEngineClient(openOptions);
  expect(await hasCanary(third)).toBe(false);
  await third.close();
});

test("an in-memory vault refuses to reopen, and the refusal is recorded to fail the test", async () => {
  const factory = createInMemoryEngineClientFactory();
  const first = await factory.createEngineClient(openOptions);
  await writeCanary(first);
  expect(vaultDatabaseFiles()).toEqual([]);
  await first.close();

  await expect(factory.createEngineClient(openOptions)).rejects.toThrow(
    /Cannot reopen in-memory test engine vault "\/vault-test\.db"/,
  );
  // The preload's afterEach fails a test that leaves a refusal here.
  expect(takeTestEngineVaultMisuses()).toEqual([
    expect.stringContaining("Cannot reopen in-memory test engine vault"),
  ]);

  // Deleting the database is not a reopen: the name starts a new vault.
  await factory.deleteEngineDatabase(openOptions);
  const second = await factory.createEngineClient(openOptions);
  expect(await hasCanary(second)).toBe(false);
  await second.close();
  expect(takeTestEngineVaultMisuses()).toEqual([]);
});

test("a vault holds one engine: an open waits for a started close and refuses a live client", async () => {
  const factory = createInMemoryEngineClientFactory({ reopenable: true });
  const first = await factory.createEngineClient(openOptions);
  await writeCanary(first);
  const closing = first.close();
  const second = await factory.createEngineClient(openOptions);
  await closing;
  expect(await hasCanary(second)).toBe(true);

  await expect(factory.createEngineClient(openOptions)).rejects.toThrow(
    /Cannot open a second engine on test engine vault "\/vault-test\.db"/,
  );
  expect(takeTestEngineVaultMisuses()).toHaveLength(1);
  // The refused open left the live client working.
  expect(await hasCanary(second)).toBe(true);
  await second.close();
});

test("clearInMemoryTestEngineVaults closes open engines and removes every vault file", async () => {
  const factory = createInMemoryEngineClientFactory({ reopenable: true });
  const client = await factory.createEngineClient(openOptions);
  await writeCanary(client);
  const root = nativeTestEngineVaultRoot();
  if (root === null) throw new Error("Expected a vault root directory");
  expect(vaultDatabaseFiles()).toHaveLength(1);

  clearInMemoryTestEngineVaults();

  expect(existsSync(root)).toBe(false);
  expect(nativeTestEngineVaultRoot()).toBeNull();
  await expect(client.dispatch({ method: "listContainers" })).rejects.toThrow(
    /Native engine handle is closed/,
  );
  await client.close();
});

test("persisted pane storage reopens the vault a closed client wrote and records its clients", async () => {
  const storage = createPersistedPaneStorage();
  const first = await storage.createEngineClient(openOptions);
  await writeCanary(first);
  expect(storage.closedEngineClients.size).toBe(0);
  await first.close();
  expect(storage.closedEngineClients.size).toBe(1);

  const second = await storage.createEngineClient(openOptions);
  expect(await hasCanary(second)).toBe(true);
  expect(storage.engineClients).toHaveLength(2);
  expect(storage.initializedEngineDatabaseNames).toEqual([
    openOptions.dbName,
    openOptions.dbName,
  ]);

  await storage.deleteEngineDatabase(openOptions);
  expect(vaultDatabaseFiles()).toEqual([]);
  await second.close();
  const third = await storage.createEngineClient(openOptions);
  expect(await hasCanary(third)).toBe(false);
  await writeCanary(third);
  await third.close();
  expect(storage.closedEngineClients.size).toBe(3);

  // A storage used again after a cleanup starts a new vault.
  clearInMemoryTestEngineVaults();
  const fourth = await storage.createEngineClient(openOptions);
  expect(await hasCanary(fourth)).toBe(false);
  await fourth.close();
});

test("the cleanup the preload runs after a file leaves a namespace ready for a new vault", async () => {
  const namespace = `vault-namespace-${crypto.randomUUID()}`;
  const first = await createInMemoryEngineClientFactory({
    namespace,
  }).createEngineClient(openOptions);
  await writeCanary(first);
  const [databaseFile] = vaultDatabaseFiles();
  if (!databaseFile) throw new Error("Expected one vault database file");

  // A file that fails before its own cleanup leaves this to happydom.ts.
  cleanUpTestEngineVaults();
  expect(existsSync(databaseFile)).toBe(false);

  const second = await createInMemoryEngineClientFactory({
    namespace,
  }).createEngineClient(openOptions);
  expect(await hasCanary(second)).toBe(false);
  await second.close();
});

test("clearInMemoryTestEngineVaults closes the WASM storage's open databases", async () => {
  const storage = createWasmPersistedPaneStorage();
  const client = await storage.createEngineClient(openOptions);
  await writeCanary(client);
  expect(
    storage.execEngineSql("SELECT id FROM containers WHERE id = ?", ["canary"]),
  ).toEqual([{ id: "canary" }]);

  clearInMemoryTestEngineVaults();

  expect(() => storage.execEngineSql("SELECT id FROM containers")).toThrow();
  await client.close();
});

test("a cleanup that throws does not stop the ones after it", () => {
  const ran: string[] = [];
  expect(() =>
    runEveryCleanup([
      () => {
        ran.push("first");
        throw new Error("first failed");
      },
      () => {
        ran.push("second");
        throw new Error("second failed");
      },
      () => {
        ran.push("third");
      },
    ]),
  ).toThrow("first failed");
  expect(ran).toEqual(["first", "second", "third"]);
});
