import { test } from "bun:test";
import {
  runConcurrentGrantRaceScenario,
  useScenarioWorld,
} from "./scenarioSetup.testUtils";

const scenario = useScenarioWorld();

test.each(["share", "revoke"] as const)(
  "a stale %s retries and preserves exactly the concurrent grant changes",
  async (operation) => {
    const world = await scenario.create();
    await runConcurrentGrantRaceScenario({
      grantRevokedSubject: async ({ alice, bob, folder }) => {
        await world.shareWithUser(alice, folder, bob);
        return {
          matchesOperation: (request) =>
            request.method === "POST" &&
            request.path.endsWith(`/containers/${folder.id}/${operation}`),
          revokedSubject: bob,
        };
      },
      operation,
      world,
    });
  },
  180_000,
);
