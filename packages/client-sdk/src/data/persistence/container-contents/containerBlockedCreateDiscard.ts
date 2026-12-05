import { and, eq, isNull } from "drizzle-orm";
import { CREATE_INTENT_HOLD_KINDS } from "../../containers/shared/createIntentHoldMachine";
import {
  CONTAINER_CREATE_INTENT_TYPE,
  containers,
  inLocalIntentLane,
  LOCAL_INTENT_LANES,
  localIntents,
} from "../../sqlite/schema";
import {
  documentContainerProjection,
  documentProjection,
} from "../../sqlite/schema/documentProjectionSchema";
import {
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../sqlite/sqlitePersistenceRuntime";
import { type ExecSql, runSerializedSqlMutation } from "../../sqlite/sqlSchema";
import { sqlContainerContentsPersistence } from "./containerContentsPersistence";
import { deleteLocalContainerRows } from "./containerStructuralRepair";

async function hasRefusedOrHeldCreateIntent(
  tx: ClientSQLiteTransactionScope,
  containerId: string,
): Promise<boolean> {
  const [intent] = await tx
    .select({
      failureCode: localIntents.failureCode,
      holdKind: localIntents.holdKind,
    })
    .from(localIntents)
    .where(
      and(
        inLocalIntentLane(LOCAL_INTENT_LANES.containerCreate),
        eq(localIntents.subjectId, containerId),
        eq(localIntents.intentType, CONTAINER_CREATE_INTENT_TYPE),
      ),
    )
    .limit(1);
  if (!intent) return false;
  const hasTerminalHold =
    intent.holdKind !== null &&
    intent.holdKind !== CREATE_INTENT_HOLD_KINDS.awaitingParentListing;
  const hasTypedRefusal =
    intent.failureCode !== null &&
    intent.failureCode.length > 0 &&
    intent.failureCode !== "server_rejected";
  return hasTerminalHold || hasTypedRefusal;
}

async function hasContainerChildrenOrDocuments(
  tx: ClientSQLiteTransactionScope,
  containerId: string,
): Promise<boolean> {
  const checks = await Promise.all([
    tx
      .select({ id: containers.id })
      .from(containers)
      .where(eq(containers.parentId, containerId))
      .limit(1),
    tx
      .select({ id: documentProjection.localId })
      .from(documentProjection)
      .where(eq(documentProjection.containerId, containerId))
      .limit(1),
    tx
      .select({ id: documentContainerProjection.documentId })
      .from(documentContainerProjection)
      .where(eq(documentContainerProjection.containerId, containerId))
      .limit(1),
    tx
      .select({ id: localIntents.id })
      .from(localIntents)
      .where(eq(localIntents.targetContainerId, containerId))
      .limit(1),
  ]);
  return checks.some((rows) => rows.length > 0);
}

/**
 * Discards a blocked or refused local-only folder creation (`server_created_at
 * IS NULL`, pending `container.create` intent with a refusal code or hold)
 * when the folder holds no child containers and no placed documents.
 */
export async function discardBlockedLocalContainerCreate(
  execSql: ExecSql,
  containerId: string,
): Promise<boolean> {
  await sqlContainerContentsPersistence.ensureSchema(execSql);
  return runSerializedSqlMutation(execSql, async (lockedExecSql) =>
    getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      async (tx) => {
        const [containerRow] = await tx
          .select({ id: containers.id })
          .from(containers)
          .where(
            and(
              eq(containers.id, containerId),
              isNull(containers.serverCreatedAt),
            ),
          )
          .limit(1);
        if (!containerRow) return false;
        if (!(await hasRefusedOrHeldCreateIntent(tx, containerId))) {
          return false;
        }
        if (await hasContainerChildrenOrDocuments(tx, containerId)) {
          return false;
        }
        await deleteLocalContainerRows({ containerId, tx });
        return true;
      },
      { behavior: "immediate" },
    ),
  );
}
