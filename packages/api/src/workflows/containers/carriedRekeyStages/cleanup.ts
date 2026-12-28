import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import { carriedRekeyStages } from "@tearleads/api-shared/schema";
import { and, asc, eq, inArray, lte } from "drizzle-orm";
import { CarriedRekeyStageError, carriedRekeyStageNotFound } from "./errors";

export interface AbandonCarriedRekeyStageInput {
  readonly stageId: string;
  readonly userId: string;
}

export interface CleanupExpiredCarriedRekeyStagesInput {
  readonly limit?: number | undefined;
  readonly now?: Date | undefined;
}

export interface CleanupExpiredCarriedRekeyStagesResult {
  readonly deletedStages: number;
}

const DEFAULT_STAGE_CLEANUP_LIMIT = 100;

export async function abandonCarriedRekeyStageWorkflow(
  db: ApiDatabase,
  input: AbandonCarriedRekeyStageInput,
): Promise<void> {
  const deleted = await db
    .delete(carriedRekeyStages)
    .where(
      and(
        eq(carriedRekeyStages.id, input.stageId),
        eq(carriedRekeyStages.ownerUserId, input.userId),
      ),
    )
    .returning({ id: carriedRekeyStages.id });
  if (deleted.length === 0) {
    throw carriedRekeyStageNotFound(404);
  }
}

export async function cleanupExpiredCarriedRekeyStagesWorkflow(
  db: ApiDatabase,
  input: CleanupExpiredCarriedRekeyStagesInput = {},
): Promise<CleanupExpiredCarriedRekeyStagesResult> {
  const limit = input.limit ?? DEFAULT_STAGE_CLEANUP_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new CarriedRekeyStageError(
      "Carried rekey stage cleanup limit must be a positive integer",
      400,
    );
  }
  const now = input.now ?? new Date();
  const deletedStages = await db.transaction(async (tx) => {
    const expiredRows = await tx
      .select({ id: carriedRekeyStages.id })
      .from(carriedRekeyStages)
      .where(lte(carriedRekeyStages.expiresAt, now))
      .orderBy(asc(carriedRekeyStages.expiresAt), asc(carriedRekeyStages.id))
      .limit(limit)
      .for("update", { skipLocked: true });
    if (expiredRows.length === 0) {
      return 0;
    }
    const deleted = await tx
      .delete(carriedRekeyStages)
      .where(
        inArray(
          carriedRekeyStages.id,
          expiredRows.map((row) => row.id),
        ),
      )
      .returning({ id: carriedRekeyStages.id });
    return deleted.length;
  });

  return { deletedStages };
}
