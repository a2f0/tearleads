import { afterEach, expect, test } from "bun:test";
import { World } from "@tearleads/bob-and-alice/harness/world";
import {
  countRows,
  restoreDatabase,
  selectValue,
  snapshotDatabase,
} from "./databaseSnapshot";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

async function databaseState(documentId: string) {
  return {
    users: await countRows("public", "users"),
    updates: await countRows("public", "document_updates"),
    updateCount: await selectValue(
      `SELECT update_count FROM public.documents WHERE id = '${documentId}'`,
    ),
    publication: await selectValue(
      "SELECT publication::text FROM drizzle.discovery_cursor_key",
    ),
    sequence: await selectValue(
      `SELECT last_value::text FROM pg_sequences
        WHERE sequencename = 'document_updates_sequence_seq'`,
    ),
  };
}

async function snapshotSchemaExists(schema: string): Promise<boolean> {
  return (
    (await selectValue(
      `SELECT count(*)::int FROM information_schema.schemata
        WHERE schema_name = '${schema}'`,
    )) === 1
  );
}

test("a restore puts back rows, counters, and sequence positions without firing triggers", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const folder = await world.createFolder(alice, world.root(alice), "Notes");
  const document = await world.createDocument(alice, folder, "seed\n");
  const before = await databaseState(document.documentId);
  const snapshot = await snapshotDatabase();

  await world.register("bob");
  await world.editDocument(alice, document, "seed\nlater\n");
  const after = await databaseState(document.documentId);
  expect(after.users).toBe(before.users + 1);
  expect(after.updates).toBeGreaterThan(before.updates);
  expect(after.updateCount).not.toEqual(before.updateCount);
  expect(after.publication).not.toEqual(before.publication);
  expect(after.sequence).not.toEqual(before.sequence);

  await restoreDatabase(snapshot, { keep: true });
  expect(await databaseState(document.documentId)).toEqual(before);
  expect(await snapshotSchemaExists(snapshot.schema)).toBe(true);

  // The same snapshot restores again, as a backup can be restored twice, and
  // a restore without `keep` drops it.
  await world.register("carol");
  await restoreDatabase(snapshot);
  expect(await databaseState(document.documentId)).toEqual(before);
  expect(await snapshotSchemaExists(snapshot.schema)).toBe(false);
}, 120_000);
