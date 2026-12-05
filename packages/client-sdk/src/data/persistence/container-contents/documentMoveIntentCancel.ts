import { and, eq, inArray } from "drizzle-orm";
import { uniqueSortedStrings } from "../../documents/shared/readers";
import {
  containers,
  documentPlacementIntentTables,
  inLocalIntentLane,
  LOCAL_INTENT_LANES,
  localIntents,
} from "../../sqlite/schema";
import { documentIntentLinkTargets } from "../../sqlite/schema/documentPlacementIntentSchema";
import {
  documentContainerProjection,
  documentContainerProjectionTables,
} from "../../sqlite/schema/documentProjectionSchema";
import { getClientSQLitePersistenceRuntime } from "../../sqlite/sqlitePersistenceRuntime";
import { type ExecSql, ensureSqlTables } from "../../sqlite/sqlSchema";
import { replaceDocumentLinksInTransaction } from "./documentContainerProjectionPersistence";
import {
  DOCUMENT_LINK_INTENT_TYPE,
  DOCUMENT_MOVE_INTENT_TYPE,
} from "./documentMoveIntentPersistence";

const DOCUMENT_PLACEMENT_TYPES = [
  DOCUMENT_MOVE_INTENT_TYPE,
  DOCUMENT_LINK_INTENT_TYPE,
] as const;

interface SelectedPlacementIntent {
  readonly documentId: string;
  readonly failureCode: string | null;
  readonly id: string | null;
  readonly intentType: string;
  readonly sourceContainerId: string | null;
  readonly targetContainerId: string | null;
}

export interface PendingDocumentMoveCancellationPlan {
  readonly documentId: string;
  readonly intentIds: ReadonlyArray<string>;
  readonly linkedContainerIds: ReadonlyArray<string>;
  readonly mode: "reverted" | "reconciled_partial";
  readonly restoredContainerId: string | null;
}

function collectCandidateContainerIds(input: {
  readonly addedTargets: ReadonlyArray<string>;
  readonly currentLinks: ReadonlyArray<string>;
  readonly intentRows: ReadonlyArray<SelectedPlacementIntent>;
  readonly isPartial: boolean;
  readonly primary: SelectedPlacementIntent;
  readonly removedTargets: ReadonlyArray<string>;
}): string[] {
  const candidates = new Set<string>(input.currentLinks);
  if (input.isPartial) {
    if (input.primary.targetContainerId) {
      candidates.add(input.primary.targetContainerId);
    }
    if (input.primary.sourceContainerId) {
      candidates.add(input.primary.sourceContainerId);
    }
    for (const removed of input.removedTargets) candidates.add(removed);
    return Array.from(candidates);
  }
  for (const added of input.addedTargets) candidates.delete(added);
  for (const row of input.intentRows) {
    if (
      row.targetContainerId &&
      row.targetContainerId !== row.sourceContainerId
    ) {
      candidates.delete(row.targetContainerId);
    }
    if (row.sourceContainerId) {
      candidates.add(row.sourceContainerId);
    }
  }
  for (const removed of input.removedTargets) candidates.add(removed);
  return Array.from(candidates);
}

async function loadExistingContainerIds(
  execSql: ExecSql,
  candidateIds: ReadonlyArray<string>,
): Promise<Set<string>> {
  if (candidateIds.length === 0) return new Set();
  const rows = await getClientSQLitePersistenceRuntime(execSql)
    .db.select({ id: containers.id })
    .from(containers)
    .where(inArray(containers.id, [...candidateIds]));
  return new Set(rows.flatMap((row) => (row.id !== null ? [row.id] : [])));
}

async function loadIntentLinkTargetsByOperation(
  execSql: ExecSql,
  intentIds: ReadonlyArray<string>,
) {
  if (intentIds.length === 0) {
    return { addedTargets: [] as string[], removedTargets: [] as string[] };
  }
  const rows = await getClientSQLitePersistenceRuntime(execSql)
    .db.select({
      containerId: documentIntentLinkTargets.containerId,
      operation: documentIntentLinkTargets.operation,
    })
    .from(documentIntentLinkTargets)
    .where(inArray(documentIntentLinkTargets.intentId, [...intentIds]));
  return {
    addedTargets: rows
      .filter((row) => row.operation === "link")
      .map((row) => row.containerId),
    removedTargets: rows
      .filter((row) => row.operation === "unlink")
      .map((row) => row.containerId),
  };
}

/**
 * Inspects active placement intent(s) for `localId` and computes the rollback
 * or partial-move reconciliation link set without mutating SQLite yet.
 */
export async function planDocumentPlacementIntentCancellation(
  execSql: ExecSql,
  localId: string,
): Promise<PendingDocumentMoveCancellationPlan | null> {
  await ensureSqlTables(execSql, [
    ...documentPlacementIntentTables,
    ...documentContainerProjectionTables,
  ]);
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  const intentRows = await db
    .select({
      documentId: localIntents.subjectId,
      failureCode: localIntents.failureCode,
      id: localIntents.id,
      intentType: localIntents.intentType,
      sourceContainerId: localIntents.sourceContainerId,
      targetContainerId: localIntents.targetContainerId,
    })
    .from(localIntents)
    .where(
      and(
        inLocalIntentLane(LOCAL_INTENT_LANES.documentPlacement),
        eq(localIntents.localId, localId),
        inArray(localIntents.intentType, [...DOCUMENT_PLACEMENT_TYPES]),
      ),
    );
  const primary = intentRows[0];
  if (!primary) return null;

  const intentIds = intentRows.flatMap((row) =>
    row.id !== null ? [row.id] : [],
  );
  const { addedTargets, removedTargets } =
    await loadIntentLinkTargetsByOperation(execSql, intentIds);
  const isPartial = intentRows.some(
    (row) => row.failureCode === "move_partially_applied",
  );
  const currentLinks = (
    await db
      .select({ containerId: documentContainerProjection.containerId })
      .from(documentContainerProjection)
      .where(eq(documentContainerProjection.documentId, primary.documentId))
  ).map((row) => row.containerId);

  const candidateList = collectCandidateContainerIds({
    addedTargets,
    currentLinks,
    intentRows,
    isPartial,
    primary,
    removedTargets,
  });
  const existingContainers = await loadExistingContainerIds(
    execSql,
    candidateList,
  );
  const linkedContainerIds = uniqueSortedStrings(
    candidateList.filter((id) => existingContainers.has(id)),
  );
  const preferredContainerId = isPartial
    ? (primary.targetContainerId ?? primary.sourceContainerId)
    : primary.sourceContainerId;
  const restoredContainerId =
    preferredContainerId && existingContainers.has(preferredContainerId)
      ? preferredContainerId
      : (linkedContainerIds[0] ?? null);

  return {
    documentId: primary.documentId,
    intentIds,
    linkedContainerIds,
    mode: isPartial ? "reconciled_partial" : "reverted",
    restoredContainerId,
  };
}

/**
 * Deletes the cancelled placement intent(s) and reconciles
 * `document_container_projection` inside the caller's relink transaction.
 */
export async function applyDocumentPlacementIntentCancellationInTransaction(
  execSql: ExecSql,
  plan: PendingDocumentMoveCancellationPlan,
): Promise<void> {
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  await db
    .delete(documentIntentLinkTargets)
    .where(inArray(documentIntentLinkTargets.intentId, [...plan.intentIds]))
    .run();
  await db
    .delete(localIntents)
    .where(inArray(localIntents.id, [...plan.intentIds]))
    .run();
  await replaceDocumentLinksInTransaction(
    execSql,
    plan.documentId,
    plan.linkedContainerIds,
  );
}
