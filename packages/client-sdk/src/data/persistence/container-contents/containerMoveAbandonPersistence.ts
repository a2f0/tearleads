import { eq } from "drizzle-orm";
import { containers } from "../../sqlite/schema";
import { getClientSQLitePersistenceRuntime } from "../../sqlite/sqlitePersistenceRuntime";
import type { ExecSql } from "../../sqlite/sqlSchema";
import type { ContainerMoveIntentRevisionInput } from "./containerContentsPersistenceTypes";
import { deleteContainerMoveIntentRevision } from "./containerIntentPersistence";
import { clampSettledContainerLocalUpdatedAtById } from "./containerMutationClock";
import {
  type RecordLocalSyncNoticeInput,
  recordLocalSyncNoticeInTransaction,
} from "./localSyncNoticePersistence";

/**
 * Drop a queued move the server will never accept and put the folder back
 * under the parent it left, atomically (along with any user-facing local sync
 * notice). The server row never changed, so no listing would ever restore the
 * placement. Returns false, changing nothing, when a newer local move
 * superseded the revision.
 */
export async function abandonStoredMoveIntentRevision(
  execSql: ExecSql,
  input: ContainerMoveIntentRevisionInput & {
    notice?: RecordLocalSyncNoticeInput | undefined;
    previousParentContainerId: string;
  },
): Promise<boolean> {
  const outcome = await getClientSQLitePersistenceRuntime(
    execSql,
  ).guardedTransaction(
    async (tx) => {
      if (!(await deleteContainerMoveIntentRevision({ ...input, tx })))
        return false;
      await tx
        .update(containers)
        .set({ parentId: input.previousParentContainerId })
        .where(eq(containers.id, input.containerId))
        .run();
      await clampSettledContainerLocalUpdatedAtById(tx, input.containerId);
      if (input.notice) {
        await recordLocalSyncNoticeInTransaction(tx, input.notice);
      }
      return true;
    },
    input.stillCurrent,
    { behavior: "immediate" },
  );
  return outcome.committed && outcome.result === true;
}
