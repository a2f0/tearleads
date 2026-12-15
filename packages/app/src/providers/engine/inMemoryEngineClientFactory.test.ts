import { afterEach, expect, test } from "bun:test";
import {
  clearInMemoryTestEngineVaults,
  createInMemoryEngineClientFactory,
} from "../../../test/helpers/inMemoryEngineClientFactory";

afterEach(() => {
  clearInMemoryTestEngineVaults();
});

test("clearInMemoryTestEngineVaults drops unnamespaced vaults so reopened factories get a fresh database", async () => {
  const factory = createInMemoryEngineClientFactory();
  const openOptions = {
    dbName: "/unnamespaced-cleanup-test.db",
    key: "k-test",
    persistence: "memory" as const,
    scopeKey: "scope-test",
  };

  const firstClient = await factory.createEngineClient(openOptions);
  const firstMigrate = await firstClient.dispatch({ method: "migrateSchema" });
  expect(firstMigrate.kind).toBe("migrated");
  await firstClient.close();

  clearInMemoryTestEngineVaults();

  const secondClient = await factory.createEngineClient(openOptions);
  try {
    const secondMigrate = await secondClient.dispatch({
      method: "migrateSchema",
    });
    expect(secondMigrate.kind).toBe("migrated");
  } finally {
    await secondClient.close();
  }
});
