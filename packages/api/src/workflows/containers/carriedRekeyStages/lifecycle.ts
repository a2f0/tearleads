import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import {
  carriedRekeyStageEntries,
  carriedRekeyStages,
  groups,
  organizations,
} from "@tearleads/api-shared/schema";
import type {
  CreateCarriedRekeyStageRequest,
  UploadCarriedRekeyStageChunkRequest,
} from "@tearleads/validators/request";
import type { CarriedRekeyStageStatusResponse } from "@tearleads/validators/response";
import {
  CARRIED_REKEY_STAGE_TTL_MS,
  MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_ORG,
  MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_USER,
  MAX_STAGED_CARRIED_REKEYS,
} from "@tearleads/validators/util";
import { and, eq, gt, sql } from "drizzle-orm";
import {
  acquireTransactionLock,
  advisoryLockKey,
  advisoryLockPair,
} from "../../../utils/transactionLocks";
import { resolveContainerAccessProjection } from "../writerProjection";
import { ContainerWriterProjectionError } from "../writerProjection/types";
import {
  CarriedRekeyStageError,
  carriedRekeyStageExpired,
  carriedRekeyStageLimitReached,
  carriedRekeyStageNotFound,
} from "./errors";
import { extractStagedCarriedRekeyCitations } from "./extractCitations";
import {
  assertStageOrganizationAccess,
  loadStageEntryMetadata,
} from "./stageStore";
import {
  computeStaleStageContainerIds,
  type StagedCarriedRekeyEntryMetadata,
  type StagedCarriedRekeyStageHeader,
} from "./staleness";

export interface CreateCarriedRekeyStageInput {
  readonly now?: Date | undefined;
  readonly request: CreateCarriedRekeyStageRequest;
  readonly userId: string;
}

export interface GetCarriedRekeyStageInput {
  readonly now?: Date | undefined;
  readonly stageId: string;
  readonly userId: string;
}

export interface UploadCarriedRekeyStageChunkInput {
  readonly now?: Date | undefined;
  readonly request: UploadCarriedRekeyStageChunkRequest;
  readonly stageId: string;
  readonly userId: string;
}

async function buildStageStatusResponse(
  executor: DatabaseSession,
  stage: StagedCarriedRekeyStageHeader,
  entries: readonly StagedCarriedRekeyEntryMetadata[],
): Promise<CarriedRekeyStageStatusResponse> {
  const stagedSet = new Set(entries.map((entry) => entry.containerId));
  const stagedContainerIds = stage.expectedContainerIds.filter((id) =>
    stagedSet.has(id),
  );
  const missingContainerIds = stage.expectedContainerIds.filter(
    (id) => !stagedSet.has(id),
  );
  const staleContainerIds = await computeStaleStageContainerIds({
    entries,
    executor,
    mode: "inspect",
    stage,
  });

  return {
    expectedContainerIds: [...stage.expectedContainerIds],
    expiresAt: stage.expiresAt.toISOString(),
    missingContainerIds,
    organizationId: stage.organizationId,
    stageId: stage.id,
    stagedContainerIds,
    staleContainerIds,
    targetContainerId: stage.targetContainerId,
    targetKind: stage.targetKind,
    targetPrincipalId: stage.targetPrincipalId,
  };
}

function assertUniqueExpectedContainerIds(
  request: CreateCarriedRekeyStageRequest,
): void {
  const uniqueIds = new Set(request.expectedContainerIds);
  if (
    uniqueIds.size !== request.expectedContainerIds.length ||
    uniqueIds.size === 0 ||
    uniqueIds.size > MAX_STAGED_CARRIED_REKEYS
  ) {
    throw new CarriedRekeyStageError(
      "expectedContainerIds must contain unique container ids",
      400,
    );
  }
  if (
    request.targetKind === "container_rotation" &&
    uniqueIds.has(request.targetContainerId)
  ) {
    throw new CarriedRekeyStageError(
      "expectedContainerIds cannot include targetContainerId",
      400,
    );
  }
}

async function assertStageTargetAuthorizedInOrganization(
  executor: DatabaseSession,
  request: CreateCarriedRekeyStageRequest,
  userId: string,
): Promise<void> {
  if (request.targetKind === "container_rotation") {
    let access: Awaited<ReturnType<typeof resolveContainerAccessProjection>>;
    try {
      access = await resolveContainerAccessProjection({
        containerId: request.targetContainerId,
        executor,
        minimumAccessLevel: "write",
        userId,
      });
    } catch (cause) {
      if (cause instanceof ContainerWriterProjectionError) {
        const status =
          cause.status === 403 || cause.status === 404 ? cause.status : 409;
        throw new CarriedRekeyStageError(cause.message, status);
      }
      throw cause;
    }
    const targetManifest = access.verifiedPath[access.verifiedPath.length - 1];
    if (targetManifest?.state.organizationId !== request.organizationId) {
      throw new CarriedRekeyStageError(
        "Target container not found in organization",
        404,
      );
    }
    return;
  }

  const [row] = await executor
    .select({ id: groups.id })
    .from(groups)
    .where(
      and(
        eq(groups.id, request.targetPrincipalId),
        eq(groups.organizationId, request.organizationId),
      ),
    )
    .limit(1);
  if (!row) {
    throw new CarriedRekeyStageError(
      "Target group not found in organization",
      404,
    );
  }
}

async function assertActiveStageQuotas(
  executor: DatabaseSession,
  input: {
    readonly now: Date;
    readonly organizationId: string;
    readonly userId: string;
  },
): Promise<void> {
  const userActiveStages = await executor
    .select({ id: carriedRekeyStages.id })
    .from(carriedRekeyStages)
    .where(
      and(
        eq(carriedRekeyStages.ownerUserId, input.userId),
        eq(carriedRekeyStages.organizationId, input.organizationId),
        gt(carriedRekeyStages.expiresAt, input.now),
      ),
    )
    .limit(MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_USER);
  if (userActiveStages.length >= MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_USER) {
    throw carriedRekeyStageLimitReached("user");
  }

  const orgActiveStages = await executor
    .select({ id: carriedRekeyStages.id })
    .from(carriedRekeyStages)
    .where(
      and(
        eq(carriedRekeyStages.organizationId, input.organizationId),
        gt(carriedRekeyStages.expiresAt, input.now),
      ),
    )
    .limit(MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_ORG);
  if (orgActiveStages.length >= MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_ORG) {
    throw carriedRekeyStageLimitReached("organization");
  }
}

export async function createCarriedRekeyStageWorkflow(
  db: ApiDatabase,
  input: CreateCarriedRekeyStageInput,
): Promise<CarriedRekeyStageStatusResponse> {
  const { request, userId } = input;
  const now = input.now ?? new Date();
  assertUniqueExpectedContainerIds(request);

  const stage = await db.transaction(async (tx) => {
    // Share-lock the organization row so stage creation serializes cleanly
    // against organization purge (which updates `organizations` exclusively
    // before deleting carried-rekey stages), then serialize concurrent stage
    // creates for the same organization to keep the active stage cap exact.
    await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, request.organizationId))
      .limit(1)
      .for("share");
    const orgStageLock = await advisoryLockPair(
      `carried-rekey-stage-org:${request.organizationId}`,
    );
    await acquireTransactionLock(
      tx,
      advisoryLockKey(orgStageLock),
      "exclusive",
      () =>
        tx.execute(
          sql`select pg_advisory_xact_lock(${orgStageLock[0]}::int4, ${orgStageLock[1]}::int4)`,
        ),
    );

    await assertStageOrganizationAccess(tx, {
      organizationId: request.organizationId,
      requireAdmin: request.targetKind === "principal_policy",
      userId,
    });
    await assertStageTargetAuthorizedInOrganization(tx, request, userId);
    await assertActiveStageQuotas(tx, {
      now,
      organizationId: request.organizationId,
      userId,
    });

    const stageId = crypto.randomUUID();
    const expiresAt = new Date(now.getTime() + CARRIED_REKEY_STAGE_TTL_MS);
    const [inserted] = await tx
      .insert(carriedRekeyStages)
      .values({
        createdAt: now,
        expectedContainerIds: [...request.expectedContainerIds],
        expiresAt,
        id: stageId,
        organizationId: request.organizationId,
        ownerUserId: userId,
        targetContainerId:
          request.targetKind === "container_rotation"
            ? request.targetContainerId
            : null,
        targetKind: request.targetKind,
        targetPrincipalId:
          request.targetKind === "principal_policy"
            ? request.targetPrincipalId
            : null,
        updatedAt: now,
      })
      .returning();
    if (!inserted) {
      throw new Error("Failed to persist carried rekey stage");
    }
    return inserted;
  });

  return {
    expectedContainerIds: [...stage.expectedContainerIds],
    expiresAt: stage.expiresAt.toISOString(),
    missingContainerIds: [...stage.expectedContainerIds],
    organizationId: stage.organizationId,
    stageId: stage.id,
    stagedContainerIds: [],
    staleContainerIds: [],
    targetContainerId: stage.targetContainerId,
    targetKind: stage.targetKind,
    targetPrincipalId: stage.targetPrincipalId,
  };
}

export async function getCarriedRekeyStageWorkflow(
  db: ApiDatabase,
  input: GetCarriedRekeyStageInput,
): Promise<CarriedRekeyStageStatusResponse> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [stage] = await tx
      .select()
      .from(carriedRekeyStages)
      .where(eq(carriedRekeyStages.id, input.stageId))
      .limit(1);
    if (!stage || stage.ownerUserId !== input.userId) {
      throw carriedRekeyStageNotFound(404);
    }
    if (stage.expiresAt <= now) {
      throw carriedRekeyStageExpired();
    }
    await assertStageOrganizationAccess(tx, {
      organizationId: stage.organizationId,
      requireAdmin: stage.targetKind === "principal_policy",
      userId: input.userId,
    });
    const entries = await loadStageEntryMetadata(tx, stage.id);
    return buildStageStatusResponse(tx, stage, entries);
  });
}

function assertUniqueChunkContainerIds(
  entries: UploadCarriedRekeyStageChunkRequest["entries"],
): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.containerId)) {
      throw new CarriedRekeyStageError(
        "Chunk contains duplicate containerId entries",
        400,
      );
    }
    seen.add(entry.containerId);
  }
}

function buildPreparedChunkRows(input: {
  readonly entries: UploadCarriedRekeyStageChunkRequest["entries"];
  readonly now: Date;
  readonly stage: StagedCarriedRekeyStageHeader;
  readonly userId: string;
}) {
  const seqIndexByContainerId = new Map(
    input.stage.expectedContainerIds.map(
      (containerId, index) => [containerId, index] as const,
    ),
  );
  return input.entries.map((entry) => {
    const seqIndex = seqIndexByContainerId.get(entry.containerId);
    if (seqIndex === undefined) {
      throw new CarriedRekeyStageError(
        "Container id is not in stage expectedContainerIds",
        400,
      );
    }
    const citations = extractStagedCarriedRekeyCitations({
      entry,
      ownerUserId: input.userId,
      stageOrganizationId: input.stage.organizationId,
    });
    return {
      containerId: entry.containerId,
      createdAt: input.now,
      expectedKeyEpochId: citations.expectedKeyEpochId,
      expectedManifestHash: citations.expectedManifestHash,
      expectedParentContainerId: citations.expectedParentContainerId,
      expectedParentKeyEpochId: citations.expectedParentKeyEpochId,
      expectedParentManifestHash: citations.expectedParentManifestHash,
      expectedPreviousManifestHash: citations.expectedPreviousManifestHash,
      mutationRequest: entry.request,
      referencedDeviceHeads: [...citations.referencedDeviceHeads],
      referencedPolicyRefs: [...citations.referencedPolicyRefs],
      seqIndex,
      stageId: input.stage.id,
      updatedAt: input.now,
    };
  });
}

async function upsertStageChunkRows(
  executor: DatabaseSession,
  rows: ReturnType<typeof buildPreparedChunkRows>,
  now: Date,
): Promise<void> {
  for (const row of rows) {
    await executor
      .insert(carriedRekeyStageEntries)
      .values(row)
      .onConflictDoUpdate({
        set: {
          expectedKeyEpochId: row.expectedKeyEpochId,
          expectedManifestHash: row.expectedManifestHash,
          expectedParentContainerId: row.expectedParentContainerId,
          expectedParentKeyEpochId: row.expectedParentKeyEpochId,
          expectedParentManifestHash: row.expectedParentManifestHash,
          expectedPreviousManifestHash: row.expectedPreviousManifestHash,
          mutationRequest: row.mutationRequest,
          referencedDeviceHeads: row.referencedDeviceHeads,
          referencedPolicyRefs: row.referencedPolicyRefs,
          seqIndex: row.seqIndex,
          updatedAt: now,
        },
        target: [
          carriedRekeyStageEntries.stageId,
          carriedRekeyStageEntries.containerId,
        ],
      });
  }
}

export async function uploadCarriedRekeyStageChunkWorkflow(
  db: ApiDatabase,
  input: UploadCarriedRekeyStageChunkInput,
): Promise<CarriedRekeyStageStatusResponse> {
  const now = input.now ?? new Date();
  assertUniqueChunkContainerIds(input.request.entries);

  return db.transaction(async (tx) => {
    const [stage] = await tx
      .select()
      .from(carriedRekeyStages)
      .where(eq(carriedRekeyStages.id, input.stageId))
      .limit(1)
      .for("update");
    if (!stage || stage.ownerUserId !== input.userId) {
      throw carriedRekeyStageNotFound(404);
    }
    if (stage.expiresAt <= now) {
      throw carriedRekeyStageExpired();
    }
    await assertStageOrganizationAccess(tx, {
      organizationId: stage.organizationId,
      requireAdmin: stage.targetKind === "principal_policy",
      userId: input.userId,
    });

    const preparedRows = buildPreparedChunkRows({
      entries: input.request.entries,
      now,
      stage,
      userId: input.userId,
    });
    await upsertStageChunkRows(tx, preparedRows, now);
    await tx
      .update(carriedRekeyStages)
      .set({ updatedAt: now })
      .where(eq(carriedRekeyStages.id, stage.id));

    const entries = await loadStageEntryMetadata(tx, stage.id);
    return buildStageStatusResponse(tx, stage, entries);
  });
}
