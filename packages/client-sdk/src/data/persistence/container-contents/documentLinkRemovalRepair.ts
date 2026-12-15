import { and, asc, eq, inArray, or } from "drizzle-orm";
import {
  inLocalIntentLane,
  LOCAL_INTENT_LANES,
  localIntents,
} from "../../sqlite/schema";
import { documentIntentLinkTargets } from "../../sqlite/schema/documentPlacementIntentSchema";
import { documentContainerProjection } from "../../sqlite/schema/documentProjectionSchema";
import type { ClientSQLiteTransactionScope } from "../../sqlite/sqlitePersistenceRuntime";
import { containerRemovalBatches } from "./containerRemovalBatches";
import {
  DOCUMENT_LINK_INTENT_TYPE,
  DOCUMENT_MOVE_INTENT_TYPE,
} from "./documentMoveIntentPersistence";

const placementLane = inLocalIntentLane(LOCAL_INTENT_LANES.documentPlacement);

async function loadAffectedIntents(
  tx: ClientSQLiteTransactionScope,
  containerIds: ReadonlyArray<string>,
  includePrimaryMoves: boolean,
) {
  // This query selects one lane. Its non-null subject is unique within it;
  // the nullable revision token is not the identity of a stored intent.
  const rows = new Map<string, typeof localIntents.$inferSelect>();
  for (const batch of containerRemovalBatches(containerIds)) {
    for (const row of await tx
      .select()
      .from(localIntents)
      .where(
        and(
          placementLane,
          inArray(localIntents.intentType, [
            DOCUMENT_LINK_INTENT_TYPE,
            DOCUMENT_MOVE_INTENT_TYPE,
          ]),
          or(
            and(
              includePrimaryMoves
                ? undefined
                : eq(localIntents.intentType, DOCUMENT_LINK_INTENT_TYPE),
              inArray(localIntents.targetContainerId, batch),
            ),
            inArray(
              localIntents.id,
              tx
                .select({ id: documentIntentLinkTargets.intentId })
                .from(documentIntentLinkTargets)
                .where(inArray(documentIntentLinkTargets.containerId, batch)),
            ),
          ),
        ),
      ))
      rows.set(row.subjectId, row);
  }
  return [...rows.values()];
}

async function survivingIntentTarget(input: {
  tx: ClientSQLiteTransactionScope;
  intent: typeof localIntents.$inferSelect;
  intentType: string;
  removed: ReadonlySet<string>;
  targets: ReadonlyArray<typeof documentIntentLinkTargets.$inferSelect>;
}): Promise<string> {
  const { tx, intent, intentType, removed, targets } = input;
  if (
    intentType !== DOCUMENT_LINK_INTENT_TYPE ||
    !removed.has(intent.targetContainerId)
  )
    return intent.targetContainerId;
  const [remaining] = await tx
    .select()
    .from(documentContainerProjection)
    .where(eq(documentContainerProjection.documentId, intent.subjectId))
    .orderBy(asc(documentContainerProjection.containerId))
    .limit(1);
  return (
    remaining?.containerId ??
    targets.find((target) => target.operation === "link")?.containerId ??
    intent.targetContainerId
  );
}

function repairedIntentStatus(unavailable: boolean) {
  return unavailable
    ? {
        failureCode: "destination_deleted",
        lastError: "Document placement has no surviving destination container",
        syncStatus: "unavailable",
      }
    : { failureCode: null, lastError: null, syncStatus: "pending" };
}

/** Runs after removed containers have been dropped from local link projections. */
async function repairRemovedLinks(input: {
  containerIds: ReadonlyArray<string>;
  discardPrimaryMoves: boolean;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { containerIds, tx } = input;
  const removed = new Set(containerIds);
  const affected = await loadAffectedIntents(
    tx,
    containerIds,
    input.discardPrimaryMoves,
  );
  for (const intent of affected) {
    const discardedMove =
      input.discardPrimaryMoves &&
      intent.intentType === DOCUMENT_MOVE_INTENT_TYPE &&
      removed.has(intent.targetContainerId);
    const intentType = discardedMove
      ? DOCUMENT_LINK_INTENT_TYPE
      : intent.intentType;
    // Cancel both halves of a discarded move; unrelated link edits survive.
    const targets = (
      await tx
        .select()
        .from(documentIntentLinkTargets)
        .where(eq(documentIntentLinkTargets.intentId, intent.id ?? ""))
    ).filter((target) => {
      if (target.operation === "unlink") {
        return !(
          discardedMove && target.containerId === intent.sourceContainerId
        );
      }
      if (
        target.operation === "keep" &&
        (discardedMove || intentType === DOCUMENT_LINK_INTENT_TYPE)
      ) {
        return false;
      }
      return !removed.has(target.containerId);
    });
    await tx
      .delete(documentIntentLinkTargets)
      .where(eq(documentIntentLinkTargets.intentId, intent.id ?? ""))
      .run();
    if (intentType === DOCUMENT_LINK_INTENT_TYPE && targets.length === 0) {
      await tx
        .delete(localIntents)
        .where(and(placementLane, eq(localIntents.subjectId, intent.subjectId)))
        .run();
      continue;
    }
    const targetContainerId = await survivingIntentTarget({
      tx,
      intent,
      intentType,
      removed,
      targets,
    });
    // A removed preferred link is only a routing hint for an additive intent.
    // Keep explicit operations for surviving containers, and invalidate any
    // replay that captured the old target set before this transaction.
    const id = crypto.randomUUID();
    if (targets.length)
      await tx
        .insert(documentIntentLinkTargets)
        .values(targets.map((target) => ({ ...target, intentId: id })))
        .run();
    await tx
      .update(localIntents)
      .set({
        id,
        intentType,
        replaceLinkedContainers: discardedMove
          ? false
          : intent.replaceLinkedContainers,
        targetContainerId,
        // The source records what the user moved. Clearing it would make
        // replay fall back to the active link and remove that link instead.
        sourceContainerId: intent.sourceContainerId,
        lastAttemptedAt: null,
        ...repairedIntentStatus(removed.has(targetContainerId)),
        updatedAt: new Date().toISOString(),
      })
      .where(and(placementLane, eq(localIntents.subjectId, intent.subjectId)))
      .run();
  }
}

export function repairLinkIntentsForRemovedContainers(input: {
  containerIds: ReadonlyArray<string>;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  return repairRemovedLinks({ ...input, discardPrimaryMoves: false });
}

/** Explicit discard cancels placement into these folders, retaining unrelated operations. */
export function discardLinkIntentsForRemovedContainers(input: {
  containerIds: ReadonlyArray<string>;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  return repairRemovedLinks({ ...input, discardPrimaryMoves: true });
}

/** An unsigned absence hint must not let an old 404 strand queued placement. */
export async function refreshPlacementIntentsAfterRemoval(input: {
  containerIds: ReadonlyArray<string>;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { tx } = input;
  for (const intent of await loadAffectedIntents(
    tx,
    input.containerIds,
    true,
  )) {
    // Rotate the revision to refuse completion from a pass that parked the old intent.
    const id = crypto.randomUUID();
    await tx
      .update(documentIntentLinkTargets)
      .set({ intentId: id })
      .where(eq(documentIntentLinkTargets.intentId, intent.id ?? ""))
      .run();
    await tx
      .update(localIntents)
      .set({
        id,
        syncStatus:
          intent.syncStatus === "unavailable" ? "pending" : intent.syncStatus,
        lastError:
          intent.syncStatus === "unavailable" ? null : intent.lastError,
        lastAttemptedAt:
          intent.syncStatus === "unavailable" ? null : intent.lastAttemptedAt,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(localIntents.id, intent.id ?? ""))
      .run();
  }
}
