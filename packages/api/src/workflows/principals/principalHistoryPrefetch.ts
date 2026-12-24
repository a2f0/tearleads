import {
  type DatabaseSession,
  isDatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  type PrincipalPolicyHistoryInput,
  type ReferencedPrincipalHead,
  restorePrincipalPolicyHistoryVerifier,
} from "@tearleads/crypto";
import { isUuidV4String } from "@tearleads/validators/util";
import type { PrincipalHistoryEntryKey } from "../../access/read/principalHistoryProgress";
import { beginPrincipalHistoryVerification } from "../../utils/principalHistoryWork";
import {
  prefetchBufferedPrincipalHistoryProgress,
  selectBufferedPrincipalHistoryProgress,
} from "./principalHistoryCache";
import {
  type PrincipalHistoryProofTree,
  readPrincipalHistoryProofNodes,
} from "./principalHistoryProofNodes";
import { principalHistoryProtection } from "./principalHistoryProtection";
import {
  type PrincipalHistoryReads,
  prefetchPrincipalHistoryEntries,
  principalHistoryHead,
} from "./principalHistoryRecords";

type Protection = ReturnType<typeof principalHistoryProtection>;
type SavedProgress = NonNullable<
  Awaited<ReturnType<typeof selectBufferedPrincipalHistoryProgress>>
>;

/** The saved prefix's index, or null when it does not cover the head. */
async function savedProofTree(
  input: PrincipalPolicyHistoryInput,
  local: Protection,
  saved: SavedProgress,
  versions: readonly number[],
): Promise<PrincipalHistoryProofTree | null> {
  const restored = await restorePrincipalPolicyHistoryVerifier(
    input,
    saved.progress,
    local.protection,
  );
  if (!restored.ok) return null;
  const finished = restored.value.finish(principalHistoryHead(saved));
  if (!finished.ok) return null;
  return {
    rootHash: finished.value.indexRootHash,
    treeSize: finished.value.currentEntry.state.version,
    versions,
  };
}

/**
 * Read what verifying these principals' saved histories needs, in a number of
 * statements that does not grow with the number of principals. This decides
 * and refuses nothing: each history is still verified alone and in order,
 * reads for itself whatever is absent here, and raises its own errors.
 *
 * Outside a transaction each read could see a different snapshot and a
 * discarded hint is deleted at once, so every history reads for itself.
 */
export async function prefetchPrincipalHistories(
  executor: DatabaseSession,
  selections: readonly {
    readonly head: ReferencedPrincipalHead;
    readonly grouped: readonly ReferencedPrincipalHead[];
  }[],
): Promise<PrincipalHistoryReads> {
  if (!isDatabaseTransaction(executor)) return {};
  beginPrincipalHistoryVerification();
  const requests = selections
    // PostgreSQL refuses a malformed id. Leave that to the id's own turn.
    .filter(({ head }) => isUuidV4String(head.principalId))
    .map(({ head, grouped }) => {
      const input: PrincipalPolicyHistoryInput = {
        principalType: head.principalType,
        principalId: head.principalId,
        retainedReferences: [],
      };
      const local = principalHistoryProtection(input, "policy");
      return {
        input,
        local,
        lookup: { ...local.scope, throughVersion: head.version },
        cited: grouped
          .map(({ version }) => version)
          .filter((version) => version !== head.version),
      };
    });
  try {
    await prefetchBufferedPrincipalHistoryProgress(
      executor,
      requests.map(({ lookup }) => lookup),
    );
    const keys: PrincipalHistoryEntryKey[] = [];
    const trees: PrincipalHistoryProofTree[] = [];
    for (const { input, local, lookup, cited } of requests) {
      const saved = await selectBufferedPrincipalHistoryProgress(
        executor,
        lookup,
      );
      // Unprepared history is walked entry by entry, or refused.
      if (saved?.version !== lookup.throughVersion) continue;
      const { principalType, principalId } = input;
      for (const version of [saved.version, ...cited])
        keys.push({ principalType, principalId, version });
      if (cited.length === 0) continue;
      const tree = await savedProofTree(input, local, saved, cited);
      if (tree) trees.push(tree);
    }
    // These stay in the transaction's node cache.
    await readPrincipalHistoryProofNodes(executor, trees);
    return { entries: await prefetchPrincipalHistoryEntries(executor, keys) };
  } finally {
    for (const { local } of requests) local.protection.localKey.fill(0);
  }
}
