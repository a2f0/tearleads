import { test } from "bun:test";
import {
  runConcurrentGrantRaceScenario,
  useScenarioWorld,
} from "./scenarioSetup.testUtils";

const scenario = useScenarioWorld();

test.each(["share", "revoke"] as const)(
  "a stale %s retries and preserves concurrent group grant changes",
  async (operation) => {
    const world = await scenario.create();
    await runConcurrentGrantRaceScenario({
      grantRevokedSubject: async ({ alice, bob, folder }) => {
        const revokedSubject = await world.createGroup(alice, "Bob's editors");
        await world.addToGroup(alice, revokedSubject, bob);
        await world.shareWithGroup(alice, folder, revokedSubject, "write");
        return {
          matchesOperation: (request) =>
            operation === "revoke"
              ? request.method === "PUT" &&
                request.path.endsWith(
                  `/groups/${revokedSubject.id}/policy-commit`,
                )
              : request.method === "POST" &&
                request.path.endsWith(`/containers/${folder.id}/${operation}`),
          revokedSubject,
        };
      },
      operation,
      world,
    });
  },
  180_000,
);
