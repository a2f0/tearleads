import { and, eq, inArray, or, sql } from "drizzle-orm";
import { uniqueSortedStrings } from "../../documents/shared/readers";
import {
  inLocalIntentLane,
  LOCAL_INTENT_LANES,
  localIntents,
} from "../../sqlite/schema";
import { documentIntentLinkTargets } from "../../sqlite/schema/documentPlacementIntentSchema";
import { documentContainerProjection } from "../../sqlite/schema/documentProjectionSchema";
import type { ClientSQLiteTransactionScope } from "../../sqlite/sqlitePersistenceRuntime";
import {
  deleteContainerDocumentTombstoneHoldRowsForLinks,
  deleteContainerDocumentTombstoneHoldsForContainers,
} from "../documents/containerDocumentTombstoneHoldsPersistence";
import { reassignDocumentProjectionContainerInTransaction } from "../documents/documentProjectionContainers";
import {
  DOCUMENT_LINK_INTENT_TYPE,
  DOCUMENT_MOVE_INTENT_TYPE,
} from "./documentMoveIntentPersistence";

interface ContainerDocumentReassignmentInput {
  readonly fromContainerId: string;
  readonly toContainerId: string;
  readonly tx: ClientSQLiteTransactionScope;
  readonly updatedAt: string;
}

async function reassignDocumentLinksForContainer(
  input: ContainerDocumentReassignmentInput,
): Promise<void> {
  const { fromContainerId, toContainerId, tx, updatedAt } = input;
  await tx.run(sql`
    INSERT INTO ${documentContainerProjection} (
      ${sql.raw("document_id")},
      ${sql.raw("container_id")},
      ${sql.raw("updated_at")}
    )
    SELECT
      ${documentContainerProjection.documentId},
      ${toContainerId},
      max(${documentContainerProjection.updatedAt}, ${updatedAt})
    FROM ${documentContainerProjection}
    WHERE ${documentContainerProjection.containerId} = ${fromContainerId}
    ON CONFLICT (
      ${sql.raw("document_id")},
      ${sql.raw("container_id")}
    ) DO UPDATE SET
      ${sql.raw("updated_at")} = max(
        ${sql.raw("updated_at")},
        excluded.${sql.raw("updated_at")}
      )
  `);

  // The reassigned placements are asserted locally: a stale hold on the
  // destination would hide them, and holds on the vacated container have
  // nothing left to hide.
  const movedDocumentIds = (
    await tx
      .select({ documentId: documentContainerProjection.documentId })
      .from(documentContainerProjection)
      .where(eq(documentContainerProjection.containerId, fromContainerId))
  ).map((row) => row.documentId);
  await deleteContainerDocumentTombstoneHoldRowsForLinks(
    tx,
    movedDocumentIds.map((documentId) => ({
      containerIds: [toContainerId],
      documentId,
    })),
  );
  await deleteContainerDocumentTombstoneHoldsForContainers(tx, [
    fromContainerId,
  ]);
  await tx
    .delete(documentContainerProjection)
    .where(eq(documentContainerProjection.containerId, fromContainerId))
    .run();
}

async function reassignPrimaryDocumentsForContainer(
  input: ContainerDocumentReassignmentInput,
): Promise<void> {
  const { fromContainerId, toContainerId, tx, updatedAt } = input;
  await reassignDocumentProjectionContainerInTransaction(tx, {
    fromContainerId,
    toContainerId,
    updatedAt,
  });
}

const RETARGETED_TARGET_OPERATIONS = ["link", "keep"] as const;

function retargetLinkTargets(
  targets: ReadonlyArray<typeof documentIntentLinkTargets.$inferSelect>,
  fromContainerId: string,
  toContainerId: string,
  intentId: string,
) {
  const retained = new Map(
    targets.map((target) => [target.containerId, target.operation]),
  );
  const operation = retained.get(fromContainerId);
  if (operation === "link" || operation === "keep") {
    retained.delete(fromContainerId);
    retained.set(toContainerId, "link");
  }
  return uniqueSortedStrings([...retained.keys()]).map((containerId) => ({
    intentId,
    containerId,
    operation: retained.get(containerId) ?? "link",
  }));
}

async function reassignDocumentMoveIntentsForContainer(
  input: ContainerDocumentReassignmentInput,
): Promise<void> {
  const { fromContainerId, toContainerId, tx, updatedAt } = input;
  const affectedIntents = await tx
    .select({
      documentId: localIntents.subjectId,
      id: localIntents.id,
    })
    .from(localIntents)
    .where(
      and(
        inLocalIntentLane(LOCAL_INTENT_LANES.documentPlacement),
        inArray(localIntents.intentType, [
          DOCUMENT_MOVE_INTENT_TYPE,
          DOCUMENT_LINK_INTENT_TYPE,
        ]),
        or(
          eq(localIntents.sourceContainerId, fromContainerId),
          eq(localIntents.targetContainerId, fromContainerId),
          inArray(
            localIntents.id,
            tx
              .select({ id: documentIntentLinkTargets.intentId })
              .from(documentIntentLinkTargets)
              .where(
                and(
                  eq(documentIntentLinkTargets.containerId, fromContainerId),
                  inArray(
                    documentIntentLinkTargets.operation,
                    RETARGETED_TARGET_OPERATIONS,
                  ),
                ),
              ),
          ),
        ),
      ),
    );
  for (const intent of affectedIntents) {
    const id = crypto.randomUUID();
    const targets = await tx
      .select()
      .from(documentIntentLinkTargets)
      .where(eq(documentIntentLinkTargets.intentId, intent.id ?? ""));
    await tx
      .delete(documentIntentLinkTargets)
      .where(eq(documentIntentLinkTargets.intentId, intent.id ?? ""))
      .run();
    const nextTargets = retargetLinkTargets(
      targets,
      fromContainerId,
      toContainerId,
      id,
    );
    if (nextTargets.length)
      await tx.insert(documentIntentLinkTargets).values(nextTargets).run();
    await tx
      .update(localIntents)
      .set({
        id,
        lastAttemptedAt: null,
        failureCode: null,
        lastError: null,
        sourceContainerId: sql`CASE
          WHEN ${localIntents.sourceContainerId} = ${fromContainerId}
          THEN ${toContainerId}
          ELSE ${localIntents.sourceContainerId}
        END`,
        syncStatus: "pending",
        targetContainerId: sql`CASE
          WHEN ${localIntents.targetContainerId} = ${fromContainerId}
          THEN ${toContainerId}
          ELSE ${localIntents.targetContainerId}
        END`,
        updatedAt: sql`max(${localIntents.updatedAt}, ${updatedAt})`,
      })
      .where(
        and(
          inLocalIntentLane(LOCAL_INTENT_LANES.documentPlacement),
          eq(localIntents.subjectId, intent.documentId),
        ),
      )
      .run();
  }
}

export async function reassignContainerDocumentsInTransaction(
  input: ContainerDocumentReassignmentInput,
): Promise<void> {
  await reassignDocumentLinksForContainer(input);
  await reassignPrimaryDocumentsForContainer(input);
  await reassignDocumentMoveIntentsForContainer(input);
}
