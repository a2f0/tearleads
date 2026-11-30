import { afterAll, afterEach, expect, mock, test } from "bun:test";
import * as realFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Records which paths are flushed, by following descriptors back to the
// paths they were opened from. Everything still goes to the real file system.
const flushed: string[] = [];
const paths = new Map<number, string>();
const real = { ...realFs };
mock.module("node:fs", () => ({
  ...real,
  closeSync(descriptor: number) {
    paths.delete(descriptor);
    real.closeSync(descriptor);
  },
  fsyncSync(descriptor: number) {
    flushed.push(paths.get(descriptor) ?? "unknown");
    real.fsyncSync(descriptor);
  },
  openSync(...args: Parameters<typeof realFs.openSync>) {
    const descriptor = real.openSync(...args);
    paths.set(descriptor, String(args[0]));
    return descriptor;
  },
}));

const { openPersistentDatabase } = await import("./persistentDatabase");

// Test files can share a process; later ones get the real module back.
afterAll(() => {
  mock.module("node:fs", () => real);
});

const created: string[] = [];
afterEach(() => {
  for (const directory of created.splice(0)) {
    real.rmSync(directory, { force: true, recursive: true });
  }
});

test("a new journal's directory entry is flushed before pages are overwritten", async () => {
  const directory = real.mkdtempSync(join(tmpdir(), "tearleads-cli-vfs-"));
  created.push(directory);
  const databaseFile = join(directory, "state.db");
  const database = await openPersistentDatabase({
    databaseFile,
    key: new Uint8Array(32).fill(1),
    lock: { assertHeld() {}, release() {} },
  });
  await database.client.exec({ sql: "CREATE TABLE notes (body TEXT)" });
  await database.client.exec({ sql: "INSERT INTO notes VALUES ('first')" });

  // An update of existing pages: the journal must be durable, directory
  // entry included, before the database file is written.
  flushed.length = 0;
  await database.client.exec({ sql: "UPDATE notes SET body = 'second'" });
  database.close();

  const journal = `${databaseFile}-journal`;
  expect(flushed).toContain(journal);
  expect(flushed.indexOf(directory)).toBeGreaterThan(flushed.indexOf(journal));
  expect(flushed.indexOf(directory)).toBeLessThan(
    flushed.lastIndexOf(databaseFile),
  );
});
