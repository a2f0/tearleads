import { expect, test } from "bun:test";
import { getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { createTestUser } from "@tearleads/test-utils";
import {
  CONTAINER_MUTATION_ERROR_CODES,
  type ContainerMutationResponse,
} from "@tearleads/validators/response";
import { manifestHeadHash } from "../../../../test/helpers/containers/carriedRekeyCapSeed";
import { postContainerAction } from "../../../../test/helpers/containers/carriedRekeyStages";
import { buildRootContainerRekeyMutation } from "../../../../test/helpers/containers/containerRekey";
import { bootstrapRoot } from "../../../../test/helpers/keyingWriterProjectionKit";
import { queueBehindAccessManifestHead } from "../../../../test/helpers/postgresConcurrency";
import { registerAndAuthenticate } from "../../../../test/helpers/registerUser";

const concurrencyTimeoutMs = 30_000;
const RACE_ROUNDS = 3;
type RekeyFixture = Parameters<
  typeof buildRootContainerRekeyMutation
>[0]["previous"];

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "concurrent container rotations commit exactly one winner",
  async () => {
    const owner = createTestUser();
    await registerAndAuthenticate(owner);
    let current: RekeyFixture = await bootstrapRoot(owner);

    for (let round = 0; round < RACE_ROUNDS; round += 1) {
      const candidates = await Promise.all([
        buildRootContainerRekeyMutation({ previous: current, signer: owner }),
        buildRootContainerRekeyMutation({ previous: current, signer: owner }),
      ]);
      const responses = await queueBehindAccessManifestHead({
        objectId: current.kekState.containerId,
        objectKind: "container",
        queryFragments: [
          "access_manifest_heads",
          "organization_read_model_heads",
        ],
        requests: candidates.map(
          (candidate) => () =>
            postContainerAction(
              owner.token,
              current.kekState.containerId,
              "rekey",
              candidate.request,
            ),
        ),
      });
      expect(responses.map((response) => response.status).sort()).toEqual([
        200, 409,
      ]);
      const winnerIndex = responses.findIndex(
        (response) => response.status === 200,
      );
      const loserIndex = winnerIndex === 0 ? 1 : 0;
      const winner = candidates[winnerIndex];
      const loserResponse = responses[loserIndex];
      if (!winner || !loserResponse) {
        throw new Error("Expected one rotation winner and one loser");
      }
      expect(await loserResponse.json()).toEqual({
        code: CONTAINER_MUTATION_ERROR_CODES.stateStale,
        error: "previousContainerPathRefs[0] manifest head is stale",
      });
      const winnerResponse = (await responses[winnerIndex]?.json()) as
        | ContainerMutationResponse
        | undefined;
      expect(winnerResponse?.manifestHead.manifestHash).toBe(
        winner.request.expectedManifestHash,
      );
      expect(
        await manifestHeadHash("container", current.kekState.containerId),
      ).toBe(winner.request.expectedManifestHash);
      current = winner.container;
    }
  },
  concurrencyTimeoutMs,
);
