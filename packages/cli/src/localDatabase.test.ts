import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { openLocalDatabase } from "./localDatabase";

test("the in-memory database runs statements", async () => {
  const database = await openLocalDatabase();
  try {
    const result = await database.client.exec({
      sql: "select 1 as one",
      rowMode: "object",
    });
    expect(result.rows).toEqual([{ one: 1 }]);
  } finally {
    database.close();
  }
});

test("opening the native in-memory database emits no OPFS warnings", async () => {
  const modulePath = fileURLToPath(
    new URL("./localDatabase.ts", import.meta.url),
  );
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { openLocalDatabase } = await import(${JSON.stringify(modulePath)});
       const db = await openLocalDatabase();
       await db.client.exec({ sql: "select 1 as one", rowMode: "object" });
       db.close();`,
    ],
    { stderr: "pipe", stdout: "pipe" },
  );
  const [stderr, exitCode] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);

  expect(exitCode).toBe(0);
  expect(stderr).toBe("");
});
