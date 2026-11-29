import {
  type AccessObjectKind,
  KeyingVerificationError,
  verifyAccessManifestLocalCheckpoint,
} from "@tearleads/crypto";
import {
  accessManifestObjectKey,
  loadAccessManifestCheckpointRows,
} from "../../data/persistence/keyingCheckpoints/keyingCheckpointPersistence";
import { KeyingCheckpointRepository } from "../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import type { LocallyAcknowledgedAccessManifestHead } from "../../data/persistence/keyingCheckpoints/locallyAcknowledgedCheckpointPersistence";
import { loadContainerRetirementCheck } from "../../data/persistence/principalContracts/principalGrantRetirementPersistence";
import { keyingCheckpointTables } from "../../data/sqlite/schema/keyingCheckpointSchema";
import { getClientSQLitePersistenceRuntime } from "../../data/sqlite/sqlitePersistenceRuntime";
import { type ExecSql, ensureSqlTables } from "../../data/sqlite/sqlSchema";

function assertGenesisHead(
  head: LocallyAcknowledgedAccessManifestHead,
  organizationId: string,
): void {
  if (
    head.checkpoint.epoch !== 1 ||
    head.previousManifestHash !== null ||
    head.checkpoint.organizationId !== organizationId
  ) {
    throw new KeyingVerificationError(
      "invalid_shape",
      "Registration must acknowledge this organization's genesis heads",
    );
  }
}

/**
 * Genesis acknowledgements may fill absent pins, never replace newer ones.
 * Runs within the caller's guarded bootstrap transaction. Equal epochs still
 * go through normal fork verification; ordinary mutation rollback rules do not
 * change. The returned predicate also prevents stale bodies/keys/cache seeding.
 */
export async function seedRegistrationAccessHeads(input: {
  execSql: ExecSql;
  heads: readonly LocallyAcknowledgedAccessManifestHead[];
  organizationId: string;
}): Promise<(kind: AccessObjectKind, id: string) => boolean> {
  await ensureSqlTables(input.execSql, keyingCheckpointTables);
  const newer = new Set<string>();
  const seen = new Set<string>();
  const pending: LocallyAcknowledgedAccessManifestHead[] = [];
  await getClientSQLitePersistenceRuntime(input.execSql).transaction(
    async (tx) => {
      // Set reads first: one retirement read per organization and one pin
      // read per object kind. The checks then replay in head order, so the
      // same head fails first with the same error.
      const checkpoints = input.heads.map((head) => head.checkpoint);
      const assertNotRetired = await loadContainerRetirementCheck(
        tx,
        checkpoints,
      );
      const stored = await loadAccessManifestCheckpointRows(tx, checkpoints);
      for (const head of input.heads) {
        const key = accessManifestObjectKey(head.checkpoint);
        if (seen.has(key)) {
          throw new KeyingVerificationError(
            "equivocation",
            "Registration repeats an access head",
          );
        }
        seen.add(key);
        assertGenesisHead(head, input.organizationId);
        assertNotRetired(head.checkpoint);
        const row = stored.get(key);
        const local = row ? { ...head.checkpoint, ...row } : null;
        if (local && local.epoch > head.checkpoint.epoch) {
          // Validate the retained pin's shape without treating genesis as a
          // successor. Nothing from the response advances or overwrites this pin.
          verifyAccessManifestLocalCheckpoint({
            current: { ...local, previousManifestHash: null },
            localCheckpoint: local,
            checkpointPredecessors: [],
          });
          newer.add(key);
        } else {
          pending.push(head);
        }
      }
      await new KeyingCheckpointRepository(
        input.execSql,
      ).advanceLocallyAcknowledgedAccessManifestHeadsAtomically({
        heads: pending,
      });
    },
  );
  return (objectKind, objectId) =>
    !newer.has(
      accessManifestObjectKey({
        objectKind,
        objectId,
        organizationId: input.organizationId,
      }),
    );
}
