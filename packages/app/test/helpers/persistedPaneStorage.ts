import type { EngineClient } from "@tearleads/client-sdk";
import type {
  CreateEngineClientOptions,
  DeleteEngineDatabaseOptions,
} from "../../src/host/AppHostConfig";
import { wsUrl } from "./msw/server";
import {
  createNativeTestEngineVault,
  type NativeTestEngineVault,
  openNativeVaultEngineClient,
} from "./nativeTestEngineVault";

/**
 * Records the engine clients a pane opens and closes over a vault store, for
 * a test that restarts the pane and asserts which databases it opened.
 */
export function trackPersistedPaneEngineClients(vaults: {
  readonly deleteDatabase: (dbName: string) => void;
  /** Opens a client whose `close()` leaves its vault ready to reopen. */
  readonly open: (
    openOptions: CreateEngineClientOptions,
  ) => Promise<EngineClient>;
}) {
  const engineClients: EngineClient[] = [];
  const initializedEngineDatabaseNames: string[] = [];
  const closedEngineClients = new Set<EngineClient>();

  const createEngineClient = async (
    openOptions: CreateEngineClientOptions,
  ): Promise<EngineClient> => {
    initializedEngineDatabaseNames.push(openOptions.dbName);
    const client = await vaults.open(openOptions);
    engineClients.push(client);
    const originalClose = client.close.bind(client);
    const wrappedClose = async () => {
      try {
        await originalClose();
      } finally {
        closedEngineClients.add(client);
      }
    };
    return Object.assign(Object.create(Object.getPrototypeOf(client)), client, {
      close: wrappedClose,
    }) as EngineClient;
  };

  const deleteEngineDatabase = async (
    deleteOptions: DeleteEngineDatabaseOptions,
  ): Promise<void> => {
    vaults.deleteDatabase(deleteOptions.dbName);
  };

  return {
    closedEngineClients,
    createEngineClient,
    deleteEngineDatabase,
    engineClients,
    hostOverrides: () => ({ createEngineClient, deleteEngineDatabase }),
    initializedEngineDatabaseNames,
  };
}

/**
 * Native engine vaults that survive engine replacement: a pane that closes its
 * client and opens the same `dbName` again, as a restart does, reopens the
 * same encrypted SQLite file and blob directory.
 */
export function createPersistedPaneStorage() {
  const engineVaults = new Map<string, NativeTestEngineVault>();

  const deleteDatabase = (dbName: string): void => {
    const vault = engineVaults.get(dbName);
    if (!vault) return;
    engineVaults.delete(dbName);
    vault.destroy();
  };

  return trackPersistedPaneEngineClients({
    deleteDatabase,
    open(openOptions) {
      let vault = engineVaults.get(openOptions.dbName);
      if (!vault) {
        vault = createNativeTestEngineVault({
          label: openOptions.dbName,
          reopenable: true,
        });
        engineVaults.set(openOptions.dbName, vault);
      }
      return openNativeVaultEngineClient(vault, {
        allowLocalSeeding: openOptions.allowLocalSeeding,
        blobKey: openOptions.blobKey,
        blobNamespace: openOptions.scopeKey || "test-engine-scope",
        deleteDatabase: () => deleteDatabase(openOptions.dbName),
        runtimePeerSeed: openOptions.runtimePeerSeed ?? "test-engine-peer",
        wsUrl,
      });
    },
  });
}
