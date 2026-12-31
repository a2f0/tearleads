import {
  type DatabaseSession,
  isDatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type {
  PrincipalPolicyHistoryInput,
  ReferencedPrincipalHead,
} from "@tearleads/crypto";
import { isUuidV4String } from "@tearleads/validators/util";
import { beginPrincipalHistoryVerification } from "../../../utils/principalHistoryWork";
import {
  prefetchBufferedPrincipalHistoryProgress,
  selectBufferedPrincipalHistoryProgress,
} from "./principalHistoryCache";
import {
  type PrincipalHistoryProofTree,
  readPrincipalHistoryProofNodes,
} from "./principalHistoryProofNodes";
import { principalHistoryProtection } from "./principalHistoryProtection";
import { prefetchPrincipalHistoryEntries } from "./principalHistoryRecords";
import {
  type PrincipalHistoryReads,
  type RestoredPrincipalHistory,
  restoreStoredPrincipalHistory,
  type SavedPrincipalHistory,
} from "./principalHistoryResume";

/** PostgreSQL refuses other values, which would fail the whole batch. */
function isReadable({ principalId, version }: ReferencedPrincipalHead) {
  return (
    isUuidV4String(principalId) && Number.isSafeInteger(version) && version > 0
  );
}

/**
 * Read what verifying these distinct principals' saved histories needs, in a
 * number of statements that does not grow with each principal. This decides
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
  const readable = selections.filter(({ grouped }) =>
    grouped.every(isReadable),
  );
  if (readable.length === 0 || !isDatabaseTransaction(executor)) return {};
  beginPrincipalHistoryVerification();
  const requests = readable.map(({ head, grouped }) => {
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
      cited: grouped.map(({ principalType, principalId, version }) => ({
        principalType,
        principalId,
        version,
      })),
    };
  });
  try {
    await prefetchBufferedPrincipalHistoryProgress(
      executor,
      requests.map(({ lookup }) => lookup),
    );
    const restored = new Map<SavedPrincipalHistory, RestoredPrincipalHistory>();
    const keys: (typeof requests)[number]["cited"] = [];
    const trees: PrincipalHistoryProofTree[] = [];
    for (const { input, local, lookup, cited } of requests) {
      const saved = await selectBufferedPrincipalHistoryProgress(
        executor,
        lookup,
      );
      // Unprepared history is walked entry by entry, or refused.
      if (saved?.version !== lookup.throughVersion) continue;
      const usable = await restoreStoredPrincipalHistory(input, saved, local);
      if (!usable) continue;
      restored.set(saved, usable);
      keys.push(...cited);
      trees.push({
        rootHash: usable.history.indexRootHash,
        treeSize: usable.history.currentEntry.state.version,
        versions: cited.map(({ version }) => version),
      });
    }
    // These stay in the transaction's node cache.
    await readPrincipalHistoryProofNodes(executor, trees);
    const entries = await prefetchPrincipalHistoryEntries(executor, keys);
    return { entries, restored };
  } finally {
    for (const { local } of requests) local.protection.localKey.fill(0);
  }
}
