import {
  createPrincipalPolicyHistoryVerifier,
  type PrincipalPolicyHistoryInput,
  type PrincipalPolicyHistoryVerifier,
  restorePrincipalPolicyHistoryVerifier,
} from "@tearleads/crypto";
import type { PrincipalPolicyPageCurrent } from "@tearleads/validators/response";
import type { StoredPrincipalHistoryPrefix } from "../../../data/persistence/principalHistory/principalHistoryPrefixPersistence";
import { PrincipalHistoryRepository } from "../../../data/persistence/principalHistory/principalHistoryRepository";
import type { PrincipalHistoryStage } from "../../../data/persistence/principalHistory/principalHistoryStagePersistence";
import { principalHistoryEvidenceScopeId } from "../../../data/principals/principalHistoryPrefixProtection";
import {
  parsePrincipalHistoryStageCurrent,
  principalHistoryStageId,
  principalHistoryStageProtection,
} from "../../../data/principals/principalHistoryStageProtection";
import { currentSqlTableEpoch } from "../../../data/sqlite/readCache/execSqlTableReadCache";
import { restoreReusablePrincipalHistoryPrefix } from "./principalHistoryRecoveryPrefix";
import type { RecoverPrincipalPolicyHistoryOptions } from "./principalHistoryRecoveryTypes";

export interface PrincipalHistoryRecoveryStage {
  readonly id: string;
  readonly scopeId: string;
  readonly verifier: PrincipalPolicyHistoryVerifier;
  readonly initialAfterVersion: number;
  readonly fromCache: boolean;
  readonly reusedPrefix: StoredPrincipalHistoryPrefix | null;
  readonly reusedPrefixEpoch: number | null;
  complete: boolean;
  current: PrincipalPolicyPageCurrent | null;
  saved: PrincipalHistoryStage | null;
}

async function restorePrefixStage(
  input: RecoverPrincipalPolicyHistoryOptions,
  historyInput: PrincipalPolicyHistoryInput,
  scopeId: string,
  id: string,
): Promise<PrincipalHistoryRecoveryStage | null> {
  const reusedPrefixEpoch = currentSqlTableEpoch(
    input.execSql,
    "principal_history_prefixes",
  );
  const prefix = await restoreReusablePrincipalHistoryPrefix(
    input,
    historyInput,
    scopeId,
  );
  if (!prefix) return null;
  const complete = prefix.version === input.expectedHead.version;
  return {
    id,
    scopeId,
    verifier: prefix.verifier,
    current: complete ? prefix.current : null,
    saved: null,
    complete,
    initialAfterVersion: prefix.version - (complete ? 1 : 0),
    fromCache: true,
    reusedPrefix: complete ? prefix.stored : null,
    reusedPrefixEpoch: complete ? reusedPrefixEpoch : null,
  };
}

export async function restorePrincipalHistoryRecoveryStage(
  input: RecoverPrincipalPolicyHistoryOptions,
  historyInput: PrincipalPolicyHistoryInput,
  useReusablePrefix = true,
): Promise<PrincipalHistoryRecoveryStage> {
  const scopeId = await principalHistoryEvidenceScopeId({
    organizationId: input.organizationId,
    head: input.expectedHead,
    protection: input.protection,
  });
  const id = await principalHistoryStageId(
    input.organizationId,
    input.expectedHead,
    input.protection.context,
  );
  const saved = await new PrincipalHistoryRepository(
    input.execSql,
  ).loadPrincipalHistoryStage(id);
  if (saved) {
    const current = parsePrincipalHistoryStageCurrent(saved);
    if (current && saved.organizationId === input.organizationId) {
      const restored = await restorePrincipalPolicyHistoryVerifier(
        historyInput,
        saved.progress,
        await principalHistoryStageProtection(
          input.protection,
          input.expectedHead,
          saved,
        ),
      );
      if (restored.ok)
        return {
          id,
          scopeId,
          verifier: restored.value,
          current,
          saved,
          complete: saved.complete,
          initialAfterVersion: saved.afterVersion,
          fromCache: true,
          reusedPrefix: null,
          reusedPrefixEpoch: null,
        };
    }
    // Saved bytes are a disposable hint. Only a locally authenticated restore
    // can skip signed history; missing keys or changed inputs replay genesis.
    await new PrincipalHistoryRepository(
      input.execSql,
    ).discardPrincipalHistoryStage(
      saved,
      () => !input.signal?.aborted && input.stillCurrent(),
    );
  }
  const prefixStage = useReusablePrefix
    ? await restorePrefixStage(input, historyInput, scopeId, id)
    : null;
  if (prefixStage) return prefixStage;
  return {
    id,
    scopeId,
    verifier: createPrincipalPolicyHistoryVerifier(historyInput),
    current: null,
    saved: null,
    complete: false,
    initialAfterVersion: 0,
    fromCache: false,
    reusedPrefix: null,
    reusedPrefixEpoch: null,
  };
}
