import type { EngineClient } from "@tearleads/client-sdk";
import type {
  CreateEngineClientOptions,
  DeleteEngineDatabaseOptions,
} from "../../src/host/AppHostConfig";
import {
  createNativeTestEngineVault,
  type NativeTestEngineVault,
  openNativeVaultEngineClient,
  openNativeVaultEngineHost,
} from "./engine/nativeTestEngineVault";
import {
  cleanUpTestEngineVaults,
  registerTestEngineVaultCleanup,
} from "./engine/testEngineVaultHooks";

type VaultMap = Map<string, NativeTestEngineVault>;

const namespaceVaultsByName = new Map<string, VaultMap>();
const activeVaultMaps = new Set<VaultMap>();

// A destroyed vault cannot be opened, so the maps forget every vault whenever
// the vaults are destroyed: after a test, and after a file (the preload).
registerTestEngineVaultCleanup(() => {
  for (const vaults of activeVaultMaps) {
    vaults.clear();
  }
  activeVaultMaps.clear();
  namespaceVaultsByName.clear();
});

/**
 * Closes every test vault's engine and deletes its files: the vaults of
 * `createInMemoryEngineClientFactory` and of `createPersistedPaneStorage`,
 * and the databases of the opt-in WASM storage.
 */
export function clearInMemoryTestEngineVaults(): void {
  cleanUpTestEngineVaults();
}

function getVaultMap(namespace: string | undefined): VaultMap {
  if (!namespace) {
    return new Map();
  }
  let existing = namespaceVaultsByName.get(namespace);
  if (!existing) {
    existing = new Map();
    namespaceVaultsByName.set(namespace, existing);
  }
  return existing;
}

/** Runs one statement on each vault of a `namespace` whose engines are closed. */
export function execSqlInTestEngineNamespace(namespace: string, sql: string) {
  return [...getVaultMap(namespace).values()].flatMap((vault) =>
    vault.execSql(sql),
  );
}

function deleteVaultEntry(vaults: VaultMap, dbName: string): void {
  const existing = vaults.get(dbName);
  if (!existing) return;
  vaults.delete(dbName);
  if (vaults.size === 0) {
    activeVaultMaps.delete(vaults);
  }
  existing.destroy();
}

/**
 * Creates a real native Rust `EngineClient` + `deleteEngineDatabase` host pair
 * over `globalThis.fetch` / `globalThis.WebSocket`, so unit/integration tests
 * run against the production `"rust-engine"` path with MSW and test spies.
 *
 * Each `dbName` is a vault holding one client at a time. By default the vault
 * is the engine's in-memory database: closing its client discards it, and
 * opening that `dbName` again fails the test rather than starting empty.
 *
 * A `reopenable` factory keeps each vault in a file instead, so closing a
 * client and opening the same `dbName` again reads what the first one wrote,
 * as a restart, a lock or an identity switch does, until
 * `deleteEngineDatabase` or `clearInMemoryTestEngineVaults()` removes it.
 * Factories sharing a `namespace` share their vaults, which are reopenable by
 * default unless `reopenable: false` is passed.
 */
export function createInMemoryEngineClientFactory(options?: {
  readonly allowLocalSeeding?: boolean | undefined;
  readonly namespace?: string | undefined;
  /** Defaults to whether a `namespace` is given. */
  readonly reopenable?: boolean | undefined;
  readonly wsUrl?: string | undefined;
}): {
  readonly createEngineClient: (
    openOptions: CreateEngineClientOptions,
  ) => Promise<EngineClient>;
  readonly deleteEngineDatabase: (
    deleteOptions: DeleteEngineDatabaseOptions,
  ) => Promise<void>;
} {
  const vaults = getVaultMap(options?.namespace);
  const reopenable = options?.reopenable ?? options?.namespace !== undefined;

  return {
    async createEngineClient(openOptions) {
      let vault = vaults.get(openOptions.dbName);
      if (!vault) {
        vault = createNativeTestEngineVault({
          label: openOptions.dbName,
          reopenable,
        });
        vaults.set(openOptions.dbName, vault);
        activeVaultMaps.add(vaults);
      }
      return openNativeVaultEngineClient(vault, {
        allowLocalSeeding:
          options?.allowLocalSeeding === true ||
          openOptions.allowLocalSeeding === true,
        blobKey: openOptions.blobKey,
        blobNamespace: openOptions.scopeKey || "test-engine-scope",
        deleteDatabase: () => deleteVaultEntry(vaults, openOptions.dbName),
        runtimePeerSeed: openOptions.runtimePeerSeed ?? "test-engine-peer",
        wsUrl: options?.wsUrl,
      });
    },
    async deleteEngineDatabase(deleteOptions) {
      deleteVaultEntry(vaults, deleteOptions.dbName);
    },
  };
}

/**
 * Generates an authentic full-history Loro snapshot and version vector using
 * the native Rust CRDT runtime without JS `@tearleads/loro`.
 */
export async function buildRustLoroSnapshotForTest(input: {
  readonly documentKind: string;
  readonly fields?: Readonly<Record<string, string>> | undefined;
  readonly localId: string;
  readonly text?: string | undefined;
}): Promise<{ readonly endVersionVector: string; readonly snapshot: string }> {
  // The history update is read back from SQLite, which the native engine
  // shares with no second connection, so the engine is closed first.
  const vault = createNativeTestEngineVault({
    label: `snapshot of ${input.localId}`,
    reopenable: true,
  });
  try {
    const host = openNativeVaultEngineHost(vault, {
      blobNamespace: "test-snapshot-builder",
      runtimePeerSeed: `peer-${input.localId}`,
    });
    try {
      host.migrateSchema();
      host.upsertContainer({
        displayName: "Snapshot Root",
        effectiveAccessLevel: "admin",
        id: "snapshot-root",
        localCreatedAt: "2026-01-01T00:00:00.000Z",
        localUpdatedAt: "2026-01-01T00:00:00.000Z",
        organizationId: "snapshot-org",
      });
      host.saveDocument({
        containerId: "snapshot-root",
        documentKind: input.documentKind,
        ...(input.fields !== undefined ? { fields: input.fields } : {}),
        localId: input.localId,
        organizationId: "snapshot-org",
        ...(input.text !== undefined ? { text: input.text } : {}),
      });
    } finally {
      host.close();
    }
    const [row] = vault.execSql(
      'SELECT "update_data", "partial_end_version_vector" FROM "document_history_updates" WHERE "local_id" = ? LIMIT 1',
      [input.localId],
    );
    const {
      partial_end_version_vector: endVersionVector,
      update_data: snapshot,
    } = row ?? {};
    if (typeof snapshot !== "string" || typeof endVersionVector !== "string") {
      throw new Error(
        `Rust engine did not write history update for ${input.localId}`,
      );
    }
    return { endVersionVector, snapshot };
  } finally {
    vault.destroy();
  }
}
