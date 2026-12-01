import { documentPlacementIntentTables } from "../../sqlite/schema";
import { containerSyncWatermarkTables } from "../../sqlite/schema/containerSyncWatermarkSchema";
import {
  documentContainerProjectionTables,
  documentProjectionTables,
} from "../../sqlite/schema/documentProjectionSchema";
import {
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  ensureSqlTables,
  runSerializedSqlMutation,
} from "../../sqlite/sqlSchema";
import { ensureDocumentTables } from "../documents/records";
import type { ContainerContentsPersistence } from "./containerContentsPersistenceTypes";
import { reassignContainerDocumentsInTransaction } from "./containerDocumentReassignment";
import { ensureContainerTables } from "./containerPersistence";
import {
  deleteLocalContainerRows,
  reparentLocalContainerChildren,
  updateReparentedDescendantContainers,
} from "./containerStructuralRepair";

type ContainerReconcilePersistence = Pick<
  ContainerContentsPersistence,
  | "reassignContainerDocuments"
  | "reconcileLocalRootContainer"
  | "reconcileLocalSystemContainer"
>;

const DOCUMENT_REASSIGNMENT_TABLES = [
  ...documentContainerProjectionTables,
  ...documentPlacementIntentTables,
  ...documentProjectionTables,
];

async function ensureContainerReconcileTables(execSql: ExecSql): Promise<void> {
  await ensureSqlTables(execSql, DOCUMENT_REASSIGNMENT_TABLES);
  await ensureContainerTables(execSql);
  await ensureDocumentTables(execSql);
  await ensureSqlTables(execSql, containerSyncWatermarkTables);
}

interface ReconcileGuardOptions {
  stillCurrent?: (() => boolean) | undefined;
  updatedAt?: string | undefined;
}

type ReconcileWork = (
  tx: ClientSQLiteTransactionScope,
  updatedAt: string,
) => Promise<void>;

async function runSerializedReconcile(
  execSql: ExecSql,
  fromContainerId: string,
  toContainerId: string,
  options: ReconcileGuardOptions & {
    ensureTables: (lockedExecSql: ExecSql) => Promise<void>;
  },
  work: ReconcileWork,
): Promise<void> {
  if (fromContainerId === toContainerId || options.stillCurrent?.() === false) {
    return;
  }

  await runSerializedSqlMutation(execSql, async (lockedExecSql) => {
    const updatedAt = options.updatedAt ?? new Date().toISOString();
    await options.ensureTables(lockedExecSql);
    if (options.stillCurrent?.() === false) {
      return;
    }
    const runtime = getClientSQLitePersistenceRuntime(lockedExecSql);
    const runWork = (tx: ClientSQLiteTransactionScope) => work(tx, updatedAt);
    if (options.stillCurrent) {
      await runtime.guardedTransaction(runWork, options.stillCurrent);
    } else {
      await runtime.transaction(runWork);
    }
  });
}

function reconcileLocalContainer(
  execSql: ExecSql,
  fromContainerId: string,
  toContainerId: string,
  options: ReconcileGuardOptions,
  reparent: ReconcileWork,
): Promise<void> {
  return runSerializedReconcile(
    execSql,
    fromContainerId,
    toContainerId,
    {
      ensureTables: ensureContainerReconcileTables,
      stillCurrent: options.stillCurrent,
      updatedAt: options.updatedAt,
    },
    async (tx, updatedAt) => {
      await reparent(tx, updatedAt);
      await reassignContainerDocumentsInTransaction({
        fromContainerId,
        toContainerId,
        tx,
        updatedAt,
      });
      await deleteLocalContainerRows({ containerId: fromContainerId, tx });
    },
  );
}

export const containerReconcilePersistence: ContainerReconcilePersistence = {
  reassignContainerDocuments(execSql, input) {
    return runSerializedReconcile(
      execSql,
      input.fromContainerId,
      input.toContainerId,
      {
        ensureTables: (lockedExecSql) =>
          ensureSqlTables(lockedExecSql, DOCUMENT_REASSIGNMENT_TABLES),
        stillCurrent: input.stillCurrent,
        updatedAt: input.updatedAt,
      },
      (tx, updatedAt) =>
        reassignContainerDocumentsInTransaction({
          fromContainerId: input.fromContainerId,
          toContainerId: input.toContainerId,
          tx,
          updatedAt,
        }),
    );
  },
  reconcileLocalRootContainer(execSql, input) {
    return reconcileLocalContainer(
      execSql,
      input.localRootContainerId,
      input.remoteRootContainerId,
      input,
      (tx, updatedAt) =>
        updateReparentedDescendantContainers({
          descendantReparents: input.descendantReparents,
          remoteOrganizationId: input.remoteOrganizationId,
          tx,
          updatedAt,
        }),
    );
  },
  reconcileLocalSystemContainer(execSql, input) {
    return reconcileLocalContainer(
      execSql,
      input.localContainerId,
      input.remoteContainerId,
      input,
      (tx, updatedAt) =>
        reparentLocalContainerChildren({
          fromContainerId: input.localContainerId,
          remoteOrganizationId: input.remoteOrganizationId,
          toContainerId: input.remoteContainerId,
          tx,
          updatedAt,
        }),
    );
  },
};
