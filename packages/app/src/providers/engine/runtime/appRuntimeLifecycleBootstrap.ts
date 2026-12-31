import type { EngineClient } from "@tearleads/client-sdk";
import { ensureUnauthenticatedEngineSyncActive } from "@tearleads/client-sdk/engine-workflows";
import {
  requestPersistentStorage,
  type StoragePersistencePolicy,
} from "@tearleads/client-sdk/sqlite";
import { useEffect } from "react";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";

async function logRustEnginePreSchemaCharacteristics(
  client: EngineClient,
  log: (message: string) => void,
): Promise<void> {
  try {
    const result = await client.dispatch({
      method: "getDatabaseCharacteristics",
    });
    if (result.kind !== "databaseCharacteristics") {
      return;
    }
    const { tableCount, tables, totalRowCount } = result.characteristics;
    if (tableCount === 0) {
      log("Database characteristics (pre-schema): no tables");
      return;
    }
    log(
      `Database characteristics (pre-schema): ${tableCount} table(s), ${totalRowCount} row(s) total`,
    );
    for (const table of tables) {
      log(`  ${table.name}: ${table.rowCount} row(s)`);
    }
  } catch (error: unknown) {
    log(
      `Failed to read database characteristics: ${unknownErrorMessage(error)}`,
    );
  }
}

export async function bootstrapRustEngineSchema(
  client: EngineClient,
  signal: AbortSignal,
  options: {
    readonly apiBaseUrl: string;
    readonly dbName: string | null;
    readonly log: (message: string) => void;
    readonly signingFingerprint: string | null;
  },
): Promise<void> {
  if (signal.aborted) {
    return;
  }
  await logRustEnginePreSchemaCharacteristics(client, options.log);
  if (signal.aborted) {
    return;
  }
  const result = await client.dispatch({ method: "migrateSchema" });
  if (result.kind !== "migrated") {
    throw new Error(
      `Unexpected Rust engine migrateSchema response kind: ${result.kind}`,
    );
  }
  if (!signal.aborted) {
    await ensureUnauthenticatedEngineSyncActive(
      client,
      options.apiBaseUrl,
      options.signingFingerprint,
    ).catch(() => undefined);
  }
  if (!signal.aborted && options.dbName) {
    options.log(`Database initialized successfully: ${options.dbName}`);
  }
}

export function useRustEnginePersistentStorageRequest(
  persistencePolicy: StoragePersistencePolicy,
  log: (message: string) => void,
): void {
  useEffect(() => {
    let cancelled = false;
    void requestPersistentStorage(persistencePolicy).then((result) => {
      if (cancelled || result === "not-requested") {
        return;
      }
      log(`Persistent storage request: ${result}`);
    });
    return () => {
      cancelled = true;
    };
  }, [log, persistencePolicy]);
}
