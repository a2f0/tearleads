import { inArray } from "drizzle-orm";
import { documentAvatarProjection } from "../../../sqlite/schema/documentProjectionSchema";
import {
  sqliteBatches,
  sqliteInsertBatchSize,
  sqliteRowsPerStatement,
} from "../../../sqlite/sqliteBindBudget";
import type { ClientSQLiteTransactionScope } from "../../../sqlite/sqlitePersistenceRuntime";
import { excludedValue } from "../../../sqlite/sqliteUpsert";
import type { StoredDocumentRecord } from "../types";

/**
 * Records each saved document's avatar slot in `document_avatar_projection`,
 * removing the row of one that has none. A record whose `avatarSlotId` is
 * undefined (a kind without avatars, or a save that did not project) writes
 * nothing, so its save costs no statement here. A document that turns into a
 * kind without avatars records null, so the row its old kind left is removed.
 */
export async function saveDocumentAvatarProjections(
  tx: ClientSQLiteTransactionScope,
  documents: ReadonlyArray<Pick<StoredDocumentRecord, "avatarSlotId" | "id">>,
): Promise<void> {
  const rows: Array<{ localId: string; slotId: string }> = [];
  const cleared: string[] = [];
  for (const { avatarSlotId, id } of documents) {
    if (avatarSlotId === undefined) continue;
    if (avatarSlotId === null) cleared.push(id);
    else rows.push({ localId: id, slotId: avatarSlotId });
  }
  // One bind per id in the IN list.
  for (const chunk of sqliteBatches(cleared, sqliteRowsPerStatement(1))) {
    await tx
      .delete(documentAvatarProjection)
      .where(inArray(documentAvatarProjection.localId, chunk))
      .run();
  }
  const batch = sqliteInsertBatchSize(documentAvatarProjection);
  for (const chunk of sqliteBatches(rows, batch)) {
    await tx
      .insert(documentAvatarProjection)
      .values(chunk)
      .onConflictDoUpdate({
        target: documentAvatarProjection.localId,
        set: { slotId: excludedValue(documentAvatarProjection.slotId) },
      })
      .run();
  }
}
