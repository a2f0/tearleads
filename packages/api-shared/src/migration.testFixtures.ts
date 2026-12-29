import { expect } from "bun:test";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as postgresDrizzle } from "drizzle-orm/pglite";
import { migrate as migratePostgres } from "drizzle-orm/pglite/migrator";
import { transparencyLogs } from "./schema";

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

export const TEST_LOG_ID = "transparency.tearleads.com/v1/local";
export const TEST_ORG_ID = "20000000-0000-4000-8000-000000000001";
export const TEST_USER_ID = "20000000-0000-4000-8000-000000000002";
export const TEST_OTHER_USER_ID = "20000000-0000-4000-8000-000000000003";
const TEST_EMPTY_ROOT =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const TEST_HEX_A = "a".repeat(64);
export const TEST_HEX_B = "b".repeat(64);
export const TEST_HEX_C = "c".repeat(64);
export const TEST_HEX_D = "d".repeat(64);
export const TEST_WITNESSED_AT = new Date("2026-12-28T20:01:00.000Z");

/** Opens an in-memory PGlite instance with every Drizzle migration applied. */
export async function openMigratedPglite() {
  const client = new PGlite();
  const db = postgresDrizzle(client);
  await migratePostgres(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return { client, db };
}

/** Opens a migrated PGlite instance seeded with one active empty transparency log. */
export async function openMigratedTransparencyDb() {
  const { client, db } = await openMigratedPglite();
  await db.insert(transparencyLogs).values({
    genesisLogRoot: TEST_EMPTY_ROOT,
    genesisTreeSize: 0,
    logId: TEST_LOG_ID,
    logKeyFingerprint: TEST_HEX_A,
    sequencedLogRoot: TEST_EMPTY_ROOT,
    sequencedTreeSize: 0,
    status: "active",
  });
  return { client, db };
}

/** Asserts that `operation` rejects with PostgreSQL constraint `constraintName`. */
export async function expectConstraintFailure(
  operation: Promise<unknown>,
  constraintName: string,
): Promise<void> {
  try {
    await operation;
  } catch (error: unknown) {
    const cause = error instanceof Error ? error.cause : undefined;
    expect(`${String(error)} ${String(cause)}`).toContain(constraintName);
    return;
  }
  throw new Error(`Expected constraint failure ${constraintName}`);
}
