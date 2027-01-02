import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  createBunSqliteAdapter,
  createMemoryEngineBlobStore,
} from "./bunSqliteEngineHost";

test("counts the rows a write changed, and no rows for a read", () => {
  const db = new Database(":memory:");
  const adapter = createBunSqliteAdapter(db);
  adapter.exec("CREATE TABLE notes (id INTEGER, body TEXT)");
  adapter.exec("INSERT INTO notes VALUES (?, ?), (?, ?)", {
    bind: [1, "one", 2, null],
  });
  expect(adapter.changes()).toBe(2);
  const columnNames: string[] = [];
  const resultRows: unknown[][] = [];
  adapter.exec("SELECT id, body FROM notes ORDER BY id", {
    columnNames,
    resultRows,
  });
  expect(columnNames).toEqual(["id", "body"]);
  expect(resultRows).toEqual([
    [1, "one"],
    [2, null],
  ]);
  expect(adapter.changes()).toBe(0);
  expect(adapter.changes(true)).toBe(2);
  db.close();
});

test("runs a statement whose rows nobody asked for", () => {
  const db = new Database(":memory:");
  const adapter = createBunSqliteAdapter(db);
  adapter.exec("CREATE TABLE notes (id INTEGER)");
  adapter.exec("INSERT INTO notes VALUES (1) RETURNING id");
  expect(db.query("SELECT id FROM notes").values()).toEqual([[1]]);
  db.close();
});

test("keeps its own copy of a blob until it is deleted", () => {
  const blobs = new Map<string, Uint8Array>();
  const store = createMemoryEngineBlobStore(blobs);
  const bytes = new Uint8Array([1, 2]);
  store.writeBlob("a", bytes);
  bytes[0] = 9;
  expect(store.readBlob("a")).toEqual(new Uint8Array([1, 2]));
  expect([...blobs.keys()]).toEqual(["a"]);
  store.deleteBlob("a");
  expect(store.readBlob("a")).toBeNull();
});
