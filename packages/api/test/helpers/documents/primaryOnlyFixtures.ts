import {
  type ApiDatabase,
  createDefaultManagedApiDatabase,
  type PostgresReadRouting,
} from "@tearleads/api-shared/postgres";
import { createRouteApp } from "../../../src/routeApp";
import { getDefaultApiServiceRuntime } from "../../../src/services/runtime";
import { traceSyncQueries } from "../syncQueryTrace";
import { postDocumentRoute } from "./routeFixtures";

export async function withManagedApiDatabase<T>(
  buildReadRouting: (
    connectionString: string,
  ) => PostgresReadRouting | undefined,
  run: (database: ApiDatabase, connectionString: string) => Promise<T>,
): Promise<T> {
  const { DATABASE_URL: connectionString } = process.env;
  if (!connectionString) throw new Error("DATABASE_URL is required");
  const readRouting = buildReadRouting(connectionString);
  const managed = createDefaultManagedApiDatabase(
    { API_DATABASE: "postgres", DATABASE_URL: connectionString },
    readRouting === undefined ? {} : { readRouting },
  );
  try {
    return await run(managed.db, connectionString);
  } finally {
    await managed.close();
  }
}

export function withPrimaryOnlyDatabase<T>(
  run: (database: ApiDatabase, connectionString: string) => Promise<T>,
): Promise<T> {
  return withManagedApiDatabase(
    (connectionString) => ({
      connectionString,
      queryCache: "disabled",
      readTarget: "primary",
      transport: "direct",
    }),
    run,
  );
}

export function traceSyncRouteOnDatabase(input: {
  readonly database: ApiDatabase;
  readonly documentId: string;
  readonly request: unknown;
  readonly token: string;
}) {
  return traceSyncQueries(input.database, (observed) => {
    const app = createRouteApp({
      runtime: { ...getDefaultApiServiceRuntime(), db: observed },
    });
    return postDocumentRoute(
      input.token,
      input.documentId,
      "sync",
      input.request,
      app,
    );
  });
}
