import { expect, test } from "bun:test";
import type { SQLiteRuntime } from "@tearleads/client-sdk/sqlite";
import { bootSQLiteRuntime } from "./bootSQLiteRuntime";

const OWNER_CHANGED_MESSAGE =
  "The database owner tab changed; retry the request.";

function createRuntime(init: SQLiteRuntime["client"]["init"]): SQLiteRuntime {
  const client: SQLiteRuntime["client"] = {
    close: async () => ({ ok: true }),
    delete: async () => ({ ok: true }),
    destroy() {},
    exec: async () => ({ ok: true, rows: [] }),
    init,
    ping: async () => ({ ok: true, message: "pong" }),
    wipeStorage: async () => ({ ok: true }),
  };

  return {
    client,
    deleteData: async () => client.destroy(),
    destroy: () => client.destroy(),
    id: "test-runtime",
    terminateNow: () => client.destroy(),
  };
}

test("bootSQLiteRuntime retries init when the cross-tab owner changes during reload", async () => {
  let attempts = 0;
  const logs: string[] = [];
  const runtime = createRuntime(async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new Error(OWNER_CHANGED_MESSAGE);
    }
    return { ok: true };
  });

  await bootSQLiteRuntime(
    runtime,
    "test-db",
    "memory",
    async () => "test-key",
    (message) => logs.push(message),
  );

  expect(attempts).toBe(2);
  expect(logs).toContain(
    "Database owner tab changed during initialization; retrying against the new owner.",
  );
});

test("bootSQLiteRuntime stops retrying owner-change errors once the retry budget is spent", async () => {
  let attempts = 0;
  const runtime = createRuntime(async () => {
    attempts += 1;
    throw new Error(OWNER_CHANGED_MESSAGE);
  });

  await expect(
    bootSQLiteRuntime(
      runtime,
      "test-db",
      "memory",
      async () => "test-key",
      () => {},
    ),
  ).rejects.toThrow(OWNER_CHANGED_MESSAGE);

  expect(attempts).toBe(3);
});

test("bootSQLiteRuntime does not retry an owner-change error after boot is superseded", async () => {
  let attempts = 0;
  let current = true;
  const runtime = createRuntime(async () => {
    attempts += 1;
    current = false;
    throw new Error(OWNER_CHANGED_MESSAGE);
  });

  await expect(
    bootSQLiteRuntime(
      runtime,
      "test-db",
      "memory",
      async () => "test-key",
      () => {},
      { isCurrent: () => current },
    ),
  ).rejects.toThrow(OWNER_CHANGED_MESSAGE);

  expect(attempts).toBe(1);
});
