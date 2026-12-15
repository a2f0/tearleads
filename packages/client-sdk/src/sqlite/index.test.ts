import { expect, test } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  createBrowserRustEngineCoordinator,
  DEFAULT_RUST_ENGINE_WORKER_URL,
  defineSqlTableSchema,
  type ExecSql,
  getSQLitePersistenceRuntime,
} from "./index";

test("SQLite facade exposes typed persistence DSL and co-located engine worker helpers", () => {
  const exampleProjection = sqliteTable("example_projection", {
    count: integer("count").notNull().default(0),
    id: text("id").primaryKey(),
  });
  const execSql: ExecSql = async () => [];

  expect(defineSqlTableSchema(exampleProjection)).toMatchObject({
    name: "example_projection",
  });
  expect(getSQLitePersistenceRuntime(execSql).execSql).toBe(execSql);
  expect(typeof createBrowserRustEngineCoordinator).toBe("function");
  expect(DEFAULT_RUST_ENGINE_WORKER_URL).toBe("/engine-worker.js");
});
