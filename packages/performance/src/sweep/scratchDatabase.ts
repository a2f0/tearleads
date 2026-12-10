import {
  createPostgresPoolConfig,
  PostgresPool,
} from "@tearleads/api-shared/postgres-transport";
import { parseLocalDatabaseUrl } from "../inProcess/postgresProxy";
import { sweepSuiteDatabases } from "./suites";

/** The only databases a sweep may drop: the six its probes measure against. */
const scratchDatabases = new Set<string>(Object.values(sweepSuiteDatabases));

/** The statements that leave `name` empty; refuses any other database. */
export function recreateStatements(name: string): readonly string[] {
  if (!scratchDatabases.has(name))
    throw new Error(`${name} is not a probe's scratch database.`);
  return [
    `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
    `CREATE DATABASE "${name}"`,
  ];
}

/**
 * Drops and creates one probe's scratch database on a loopback server.
 *
 * A probe starts the API, which applies every migration, and a migration
 * that adds a required column cannot apply to the rows an earlier sweep
 * left: the probe then fails before it measures anything. An empty database
 * per sweep also keeps one run's rows out of the next run's plans.
 */
export async function recreateScratchDatabase(
  server: string,
  name: string,
): Promise<void> {
  const statements = recreateStatements(name);
  // Neither statement runs inside the database it names.
  const maintenance = parseLocalDatabaseUrl(`${server}/postgres`);
  const pool = new PostgresPool(
    createPostgresPoolConfig({ DATABASE_URL: maintenance.href }),
  );
  try {
    for (const statement of statements) await pool.query(statement);
  } finally {
    await pool.end();
  }
}
