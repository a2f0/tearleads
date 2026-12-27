import { afterEach, expect, test } from "bun:test";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { restoreDatabase, snapshotDatabase } from "../harness/databaseSnapshot";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// Gap (#3625): an account registered after the backup point is gone. Its
// device keeps its identity and local data, but the API no longer knows the
// identity's fingerprint, so the device cannot sign in again.
test("gap (#3625): an account registered after the backup point cannot sign in", async () => {
  world = await World.create();
  await world.register("alice");
  const backup = await snapshotDatabase();
  const carol = await world.register("carol", { persistent: true });
  await restoreDatabase(backup);

  await expect(world.restartDevice(carol)).rejects.toThrow(
    "could not log in after restart",
  );
}, 120_000);
