import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import {
  carriedRekeyStageEntries,
  carriedRekeyStages,
} from "@tearleads/api-shared/schema";
import {
  type ContainerMutationRequest,
  ContainerMutationRequestSchema,
} from "@tearleads/validators/request";
import { eq } from "drizzle-orm";
import {
  CarriedRekeyStageError,
  carriedRekeyStageExpired,
  carriedRekeyStageIncomplete,
  carriedRekeyStageNotFound,
  carriedRekeyStageTargetMismatch,
} from "./errors";
import { loadStageEntryMetadata } from "./stageStore";
import type {
  StagedCarriedRekeyEntryMetadata,
  StagedCarriedRekeyStageHeader,
} from "./staleness";

export interface StagedCarriedRekeyPrelockScope {
  readonly groupIds: readonly string[];
  readonly organizationId: string;
}

export type ExpectedStageTarget =
  | {
      readonly targetContainerId: string;
      readonly targetKind: "container_rotation";
    }
  | {
      readonly organizationId: string;
      readonly targetKind: "principal_policy";
      readonly targetPrincipalId: string;
    };

function assertStageMatchesTarget(
  stage: StagedCarriedRekeyStageHeader,
  expected: ExpectedStageTarget,
  expectedOrganizationId?: string,
): void {
  if (
    expectedOrganizationId !== undefined &&
    stage.organizationId !== expectedOrganizationId
  ) {
    throw carriedRekeyStageTargetMismatch();
  }
  if (stage.targetKind !== expected.targetKind) {
    throw carriedRekeyStageTargetMismatch();
  }
  if (expected.targetKind === "container_rotation") {
    if (stage.targetContainerId !== expected.targetContainerId) {
      throw carriedRekeyStageTargetMismatch();
    }
    return;
  }
  if (
    stage.targetPrincipalId !== expected.targetPrincipalId ||
    stage.organizationId !== expected.organizationId
  ) {
    throw carriedRekeyStageTargetMismatch();
  }
}

/**
 * Plain unlocked read used BEFORE `prelockContainerMutationBatch` so the
 * committing transaction acquires group -> organization locks in canonical
 * order before locking `carried_rekey_stages FOR UPDATE`.
 */
export async function loadStagedCarriedRekeyPrelockScope(
  executor: DatabaseTransaction,
  input: {
    readonly expectedTarget: ExpectedStageTarget;
    readonly now?: Date | undefined;
    readonly ownerUserId: string;
    readonly stageId: string;
  },
): Promise<StagedCarriedRekeyPrelockScope> {
  const now = input.now ?? new Date();
  const [stage] = await executor
    .select()
    .from(carriedRekeyStages)
    .where(eq(carriedRekeyStages.id, input.stageId))
    .limit(1);
  if (!stage || stage.ownerUserId !== input.ownerUserId) {
    throw carriedRekeyStageNotFound(409);
  }
  if (stage.expiresAt <= now) {
    throw carriedRekeyStageExpired();
  }
  assertStageMatchesTarget(stage, input.expectedTarget);

  const policyRefRows = await executor
    .select({
      referencedPolicyRefs: carriedRekeyStageEntries.referencedPolicyRefs,
    })
    .from(carriedRekeyStageEntries)
    .where(eq(carriedRekeyStageEntries.stageId, stage.id));
  const groupIds = new Set<string>();
  for (const row of policyRefRows) {
    for (const ref of row.referencedPolicyRefs) {
      if (ref.principalType === "group") {
        groupIds.add(ref.principalId);
      }
    }
  }
  return {
    groupIds: [...groupIds],
    organizationId: stage.organizationId,
  };
}

export async function lockAndValidateStageForPromotion(
  executor: DatabaseTransaction,
  input: {
    readonly expectedOrganizationId: string;
    readonly expectedTarget: ExpectedStageTarget;
    readonly now?: Date | undefined;
    readonly ownerUserId: string;
    readonly stageId: string;
  },
): Promise<{
  readonly entries: readonly StagedCarriedRekeyEntryMetadata[];
  readonly stage: StagedCarriedRekeyStageHeader;
}> {
  const now = input.now ?? new Date();
  const [stage] = await executor
    .select()
    .from(carriedRekeyStages)
    .where(eq(carriedRekeyStages.id, input.stageId))
    .limit(1)
    .for("update");
  if (!stage || stage.ownerUserId !== input.ownerUserId) {
    throw carriedRekeyStageNotFound(409);
  }
  if (stage.expiresAt <= now) {
    throw carriedRekeyStageExpired();
  }
  assertStageMatchesTarget(
    stage,
    input.expectedTarget,
    input.expectedOrganizationId,
  );

  const entries = await loadStageEntryMetadata(executor, stage.id);
  const stagedIds = new Set(entries.map((entry) => entry.containerId));
  const missingContainerIds = stage.expectedContainerIds.filter(
    (containerId) => !stagedIds.has(containerId),
  );
  if (missingContainerIds.length > 0) {
    throw carriedRekeyStageIncomplete(missingContainerIds);
  }
  return { entries, stage };
}

export function parseStagedMutationRequest(
  value: unknown,
): ContainerMutationRequest {
  const parsed = ContainerMutationRequestSchema.safeParse(value);
  if (!parsed.success) {
    throw new CarriedRekeyStageError(
      "Stored staged carried rekey request is invalid",
      409,
    );
  }
  return parsed.data;
}
