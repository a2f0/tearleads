import type { EngineClient } from "@tearleads/client-sdk";
import type {
  CreateEngineClientOptions,
  DeleteEngineDatabaseOptions,
} from "../../src/host/AppHostConfig";
import { createInMemoryEngineClientFactory } from "./inMemoryEngineClientFactory";
import { wsUrl } from "./msw/server";

/**
 * Records the engine clients a pane opens and closes over a vault store, for
 * a test that restarts the pane and asserts which databases it opened.
 */
export function trackPersistedPaneEngineClients(vaults: {
  /** Opens a client whose `close()` leaves its vault ready to reopen. */
  readonly createEngineClient: (
    openOptions: CreateEngineClientOptions,
  ) => Promise<EngineClient>;
  readonly deleteEngineDatabase: (
    deleteOptions: DeleteEngineDatabaseOptions,
  ) => Promise<void>;
}) {
  const engineClients: EngineClient[] = [];
  const initializedEngineDatabaseNames: string[] = [];
  const closedEngineClients = new Set<EngineClient>();

  const createEngineClient = async (
    openOptions: CreateEngineClientOptions,
  ): Promise<EngineClient> => {
    initializedEngineDatabaseNames.push(openOptions.dbName);
    const client = await vaults.createEngineClient(openOptions);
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

  const { deleteEngineDatabase } = vaults;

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
  return trackPersistedPaneEngineClients(
    createInMemoryEngineClientFactory({ reopenable: true, wsUrl }),
  );
}
