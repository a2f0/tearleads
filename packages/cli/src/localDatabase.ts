import type { ExecSqlClientLike } from "@tearleads/client-sdk/sqlite";
import { openNativeMemoryDatabase } from "@tearleads/core/native";

// Ephemeral in-memory native SQLite database: every `--ephemeral` command
// starts empty and leaves nothing on disk.
export async function openLocalDatabase(): Promise<{
  readonly client: ExecSqlClientLike;
  close(): void;
}> {
  const database = openNativeMemoryDatabase();
  const client: ExecSqlClientLike = {
    exec: async (options) => database.exec(options),
  };
  return { client, close: () => database.close() };
}
