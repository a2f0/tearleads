import {
  type PrincipalPolicyHistoryInput,
  type PrincipalPolicyHistoryVerifier,
  type ReferencedPrincipalHead,
  restorePrincipalPolicyHistoryVerifier,
  serializeKeyingCanonicalJson,
} from "@tearleads/crypto";
import {
  isReferencedPrincipalStateResponse,
  type PrincipalPolicyPageCurrent,
} from "@tearleads/validators/response";
import type { StoredPrincipalHistoryPrefix } from "../../../data/persistence/principalHistory/principalHistoryPrefixPersistence";
import { PrincipalHistoryRepository } from "../../../data/persistence/principalHistory/principalHistoryRepository";
import { principalHistoryPrefixProtection } from "../../../data/principals/principalHistoryPrefixProtection";
import { parsePrincipalHistoryStageCurrent } from "../../../data/principals/principalHistoryStageProtection";
import { currentSqlTableEpoch } from "../../../data/sqlite/readCache/execSqlTableReadCache";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { RecoverPrincipalPolicyHistoryOptions } from "./principalHistoryRecoveryTypes";

export async function loadVerifiedPrincipalHistoryPrefix(
  options: Omit<RecoverPrincipalPolicyHistoryOptions, "expectedHead">,
  historyInput: PrincipalPolicyHistoryInput,
  scopeId: string,
): Promise<{
  verifier: PrincipalPolicyHistoryVerifier;
  head: ReferencedPrincipalHead;
  current: PrincipalPolicyPageCurrent;
  stored: StoredPrincipalHistoryPrefix;
} | null> {
  const stored = await new PrincipalHistoryRepository(
    options.execSql,
  ).loadPrincipalHistoryPrefixWithRootHash(scopeId);
  if (!stored) return null;
  const saved = stored.prefix;
  let head: unknown;
  try {
    head = JSON.parse(saved.headJson);
  } catch {
    head = null;
  }
  if (
    saved.organizationId === options.organizationId &&
    isReferencedPrincipalStateResponse(head) &&
    head.principalType === historyInput.principalType &&
    head.principalId === historyInput.principalId &&
    head.version === saved.version
  ) {
    const restored = await restorePrincipalPolicyHistoryVerifier(
      historyInput,
      saved.progress,
      await principalHistoryPrefixProtection(options.protection, saved),
    );
    const current = parsePrincipalHistoryStageCurrent({
      currentJson: saved.currentJson,
      afterVersion: saved.version - 1,
    });
    if (restored.ok && restored.value.finish(head).ok && current)
      return { verifier: restored.value, head, current, stored };
  }
  await new PrincipalHistoryRepository(
    options.execSql,
  ).discardPrincipalHistoryPrefix({
    prefix: saved,
    stillCurrent: () => !options.signal?.aborted && options.stillCurrent(),
  });
  return null;
}

export async function restoreReusablePrincipalHistoryPrefix(
  options: RecoverPrincipalPolicyHistoryOptions,
  historyInput: PrincipalPolicyHistoryInput,
  scopeId: string,
) {
  const prefix = await loadVerifiedPrincipalHistoryPrefix(
    options,
    historyInput,
    scopeId,
  );
  if (!prefix || prefix.head.version > options.expectedHead.version)
    return null;
  if (
    prefix.head.version < options.expectedHead.version ||
    prefix.verifier.finish(options.expectedHead).ok
  )
    return { ...prefix, version: prefix.head.version };
  // An incompatible target cannot erase an independently valid local hint.
  return null;
}

export function isUnchangedReusedPrefix(input: {
  readonly execSql: ExecSql;
  readonly organizationId: string;
  readonly expectedHead: RecoverPrincipalPolicyHistoryOptions["expectedHead"];
  readonly reusedPrefix: StoredPrincipalHistoryPrefix | null;
  readonly reusedPrefixEpoch: number | null;
  readonly hasSavedStage: boolean;
  readonly current: PrincipalPolicyPageCurrent | null;
  readonly indexRootHash: string;
  readonly storedCurrent: boolean;
}): boolean {
  const reused = input.reusedPrefix;
  if (!input.storedCurrent || input.hasSavedStage || !reused || !input.current)
    return false;
  if (
    currentSqlTableEpoch(input.execSql, "principal_history_prefixes") !==
    input.reusedPrefixEpoch
  )
    return false;
  return (
    reused.rootHash === input.indexRootHash &&
    reused.prefix.organizationId === input.organizationId &&
    reused.prefix.version === input.expectedHead.version &&
    reused.prefix.headJson ===
      serializeKeyingCanonicalJson({ ...input.expectedHead }) &&
    reused.prefix.currentJson === JSON.stringify(input.current)
  );
}

/** The verifier must use stable empty selection/checkpoint inputs. */
export async function publishReusablePrincipalHistoryPrefix(
  options: RecoverPrincipalPolicyHistoryOptions,
  scopeId: string,
  verifier: PrincipalPolicyHistoryVerifier,
  current: PrincipalPolicyPageCurrent,
): Promise<void> {
  const prefix = {
    scopeId,
    organizationId: options.organizationId,
    version: options.expectedHead.version,
    headJson: serializeKeyingCanonicalJson({ ...options.expectedHead }),
    currentJson: JSON.stringify(current),
  };
  const sealed = await verifier.exportProgress(
    await principalHistoryPrefixProtection(options.protection, prefix),
  );
  if (!sealed.ok) throw sealed.error;
  const history = verifier.finish(options.expectedHead);
  if (!history.ok) throw history.error;
  await new PrincipalHistoryRepository(
    options.execSql,
  ).savePrincipalHistoryPrefix({
    indexRootHash: history.value.indexRootHash,
    prefix: { ...prefix, progress: sealed.value },
    stillCurrent: () => !options.signal?.aborted && options.stillCurrent(),
  });
}
