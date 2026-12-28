import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import {
  carriedRekeyStageEntries,
  carriedRekeyStages,
} from "@tearleads/api-shared/schema";
import type { ContainerMutationResponse } from "@tearleads/validators/response";
import { MAX_STAGED_CARRIED_REKEYS_CHUNK } from "@tearleads/validators/util";
import { and, asc, eq, gte, lt } from "drizzle-orm";
import { ContainerMutationError } from "../mutations/errors";
import { rekeyContainerOutcome } from "../mutations/rekeyContainer";
import { assertCarriedRekeysBelowRotations } from "../mutations/shared/carriedRekeyAncestry";
import type { ContainerMutationContext } from "../mutations/types";
import { carriedRekeyStageStale } from "./errors";
import {
  lockAndValidateStageForPromotion,
  parseStagedMutationRequest,
} from "./promoteShared";
import {
  type CommittingParentHead,
  computeStaleStageContainerIds,
} from "./staleness";

/**
 * Promotes a locked carried-rekey stage inside an active container rotation
 * transaction (`rekey`, `revoke`, `move`), streaming entries in bounded
 * `MAX_STAGED_CARRIED_REKEYS_CHUNK`-row pages and deleting the stage row
 * atomically inside the same transaction.
 */
export async function promoteStagedCarriedRekeysForRotationInTransaction(input: {
  readonly context: ContainerMutationContext;
  readonly executor: DatabaseTransaction;
  readonly fingerprint: string;
  readonly now?: Date | undefined;
  readonly rotatedResponse: ContainerMutationResponse;
  readonly stageId: string;
  readonly userId: string;
}): Promise<{
  readonly carriedAncestorIdsByContainerId: Readonly<
    Record<string, readonly string[]>
  >;
  readonly carriedResponses: ContainerMutationResponse[];
}> {
  const { context, executor, fingerprint, rotatedResponse, stageId, userId } =
    input;
  const { entries, stage } = await lockAndValidateStageForPromotion(executor, {
    expectedOrganizationId: rotatedResponse.organizationId,
    expectedTarget: {
      targetContainerId: rotatedResponse.containerId,
      targetKind: "container_rotation",
    },
    now: input.now,
    ownerUserId: userId,
    stageId,
  });

  if (stage.expectedContainerIds.includes(rotatedResponse.containerId)) {
    throw new ContainerMutationError(
      "Carried container rekey is not below the rotated container",
      409,
    );
  }
  await assertCarriedRekeysBelowRotations({
    carriedContainerIds: stage.expectedContainerIds,
    executor,
    rotatedContainerIds: [rotatedResponse.containerId],
  });

  const committingParents = new Map<string, CommittingParentHead>([
    [
      rotatedResponse.containerId,
      {
        keyEpochId: rotatedResponse.containerKek.containerKeyEpochId,
        manifestHash: rotatedResponse.manifestHead.manifestHash,
      },
    ],
  ]);
  const staleContainerIds = await computeStaleStageContainerIds({
    committingParents,
    entries,
    executor,
    mode: "promote",
    stage,
  });
  if (staleContainerIds.length > 0) {
    throw carriedRekeyStageStale(staleContainerIds);
  }

  const carriedResponses: ContainerMutationResponse[] = [];
  const carriedAncestorIdsByContainerId: Record<string, readonly string[]> = {};
  const totalEntries = stage.expectedContainerIds.length;
  for (
    let start = 0;
    start < totalEntries;
    start += MAX_STAGED_CARRIED_REKEYS_CHUNK
  ) {
    const end = start + MAX_STAGED_CARRIED_REKEYS_CHUNK;
    const pageRows = await executor
      .select({
        containerId: carriedRekeyStageEntries.containerId,
        mutationRequest: carriedRekeyStageEntries.mutationRequest,
      })
      .from(carriedRekeyStageEntries)
      .where(
        and(
          eq(carriedRekeyStageEntries.stageId, stage.id),
          gte(carriedRekeyStageEntries.seqIndex, start),
          lt(carriedRekeyStageEntries.seqIndex, end),
        ),
      )
      .orderBy(asc(carriedRekeyStageEntries.seqIndex));
    for (const row of pageRows) {
      const request = parseStagedMutationRequest(row.mutationRequest);
      const outcome = await rekeyContainerOutcome({
        context,
        expectedContainerId: row.containerId,
        executor,
        fingerprint,
        request,
        userId,
      });
      carriedResponses.push(outcome.response);
      carriedAncestorIdsByContainerId[outcome.response.containerId] =
        outcome.ancestorIds;
    }
  }

  await executor
    .delete(carriedRekeyStages)
    .where(eq(carriedRekeyStages.id, stage.id));

  return { carriedAncestorIdsByContainerId, carriedResponses };
}
