import {
  createPrincipalPolicyHistoryVerifier,
  KeyingVerificationError,
  restorePrincipalPolicyHistoryVerifier,
  serializeKeyingCanonicalJson,
  type VerifiedPrincipalPolicyHistory,
  verifyPrincipalPolicyHistoryReferences,
} from "@tearleads/crypto";
import { isReferencedPrincipalStateResponse } from "@tearleads/validators/response";
import type {
  PrincipalHistoryPrefix,
  StoredPrincipalHistoryPrefix,
} from "../../../data/persistence/principalHistory/principalHistoryPrefixPersistence";
import { PrincipalHistoryRepository } from "../../../data/persistence/principalHistory/principalHistoryRepository";
import type { PrincipalHistoryStage } from "../../../data/persistence/principalHistory/principalHistoryStagePersistence";
import { principalHeadMatchesReference } from "../../../data/principalContracts/organizationAuthorityDescriptor";
import {
  principalHistoryEvidenceScopeId,
  principalHistoryPrefixProtection,
} from "../../../data/principals/principalHistoryPrefixProtection";
import {
  principalHistoryStageId,
  principalHistoryStageProtection,
} from "../../../data/principals/principalHistoryStageProtection";
import { currentSqlTableEpoch } from "../../../data/sqlite/readCache/execSqlTableReadCache";
import {
  PublicHistoryAuthorityUnavailableError,
  parsePublicHistoryAuthority,
  publicHistoryAuthorityJson,
  validatePublicHistoryAuthority,
} from "./publicPrincipalHistoryAuthority";
import type {
  PublicPrincipalHistoryOptions,
  PublicPrincipalHistoryProgress,
} from "./publicPrincipalHistoryTypes";

function parsedJsonOrNull(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

async function restorePublicPrefix(
  input: PublicPrincipalHistoryOptions,
  scopeId: string,
  id: string,
  stored: StoredPrincipalHistoryPrefix | null,
  cachedPrefixEpoch: number | null,
): Promise<PublicPrincipalHistoryProgress | null> {
  if (!stored) return null;
  const head = input.source.head;
  const historyInput = {
    principalType: head.principalType,
    principalId: head.principalId,
  };
  const current = () => !input.signal?.aborted && input.stillCurrent();
  const { prefix } = stored;
  const authorityReference = parsePublicHistoryAuthority(
    input,
    prefix.currentJson,
  );
  const prefixHead = parsedJsonOrNull(prefix.headJson);
  if (
    prefix.organizationId === input.organizationId &&
    authorityReference !== undefined &&
    isReferencedPrincipalStateResponse(prefixHead) &&
    prefixHead.principalId === head.principalId &&
    prefixHead.principalType === head.principalType &&
    prefixHead.version === prefix.version
  ) {
    const restored = await restorePrincipalPolicyHistoryVerifier(
      historyInput,
      prefix.progress,
      await principalHistoryPrefixProtection(input.protection, prefix),
    );
    if (restored.ok && restored.value.finish(prefixHead).ok) {
      await validatePublicHistoryAuthority(input, authorityReference, prefix);
      return {
        id,
        scopeId,
        verifier: restored.value,
        completedHead: prefixHead.version >= head.version ? prefixHead : null,
        afterVersion: Math.min(prefixHead.version, head.version - 1),
        saved: null,
        cachedPrefix: prefix,
        cachedPrefixRootHash: stored.rootHash,
        cachedPrefixEpoch,
        authorityReference,
      };
    }
  }
  if (!input.offline)
    await new PrincipalHistoryRepository(
      input.execSql,
    ).discardPrincipalHistoryPrefix({
      prefix,
      stillCurrent: current,
    });
  return null;
}

type RestoredVerifier = Awaited<
  ReturnType<typeof restorePrincipalPolicyHistoryVerifier>
>;

/** A restored verifier is reusable when a completed stage still finishes. */
function finishesSavedHistory(
  restored: RestoredVerifier,
  complete: boolean,
  head: PublicPrincipalHistoryOptions["source"]["head"],
): restored is Extract<RestoredVerifier, { ok: true }> {
  return restored.ok && (!complete || restored.value.finish(head).ok);
}

async function loadReusablePublicPrefix(
  input: PublicPrincipalHistoryOptions,
  scopeId: string,
  id: string,
): Promise<PublicPrincipalHistoryProgress | null> {
  const cachedPrefixEpoch = currentSqlTableEpoch(
    input.execSql,
    "principal_history_prefixes",
  );
  const stored = await new PrincipalHistoryRepository(
    input.execSql,
  ).loadPrincipalHistoryPrefixWithRootHash(scopeId);
  return restorePublicPrefix(input, scopeId, id, stored, cachedPrefixEpoch);
}

/**
 * Resumes a saved stage that still verifies. One that does not is discarded
 * online, and the caller starts from a prefix or from nothing.
 */
async function resumePublicStage(
  input: PublicPrincipalHistoryOptions,
  allowReuse: boolean,
  saved: PrincipalHistoryStage,
  scopeId: string,
  id: string,
): Promise<PublicPrincipalHistoryProgress | null> {
  const head = input.source.head;
  const authorityReference = parsePublicHistoryAuthority(
    input,
    saved.currentJson,
  );
  if (
    allowReuse &&
    saved.organizationId === input.organizationId &&
    authorityReference !== undefined
  ) {
    const restored = await restorePrincipalPolicyHistoryVerifier(
      { principalType: head.principalType, principalId: head.principalId },
      saved.progress,
      await principalHistoryStageProtection(input.protection, head, saved),
    );
    if (finishesSavedHistory(restored, saved.complete, head)) {
      await validatePublicHistoryAuthority(input, authorityReference);
      return {
        id,
        scopeId,
        verifier: restored.value,
        completedHead: saved.complete ? head : null,
        afterVersion: saved.afterVersion,
        saved,
        cachedPrefix: null,
        cachedPrefixRootHash: null,
        cachedPrefixEpoch: null,
        authorityReference,
      };
    }
  }
  if (!input.offline)
    await new PrincipalHistoryRepository(
      input.execSql,
    ).discardPrincipalHistoryStage(
      saved,
      () => !input.signal?.aborted && input.stillCurrent(),
    );
  return null;
}

export async function restorePublicPrincipalHistoryProgress(
  input: PublicPrincipalHistoryOptions,
  allowReuse: boolean,
): Promise<PublicPrincipalHistoryProgress> {
  const head = input.source.head;
  const scopeId = await principalHistoryEvidenceScopeId({
    organizationId: input.organizationId,
    head,
    protection: input.protection,
  });
  const id = await principalHistoryStageId(
    input.organizationId,
    head,
    input.protection.context,
  );
  const repository = new PrincipalHistoryRepository(input.execSql);
  // A reusing reader finds no stage far more often than one, so its prefix
  // is read with the stage, under the table epoch captured before the read.
  const cachedPrefixEpoch = allowReuse
    ? currentSqlTableEpoch(input.execSql, "principal_history_prefixes")
    : null;
  const { stage: saved, stored } = allowReuse
    ? await repository.loadPrincipalHistoryStageAndPrefix(id, scopeId)
    : { stage: await repository.loadPrincipalHistoryStage(id), stored: null };
  if (saved) {
    const resumed = await resumePublicStage(
      input,
      allowReuse,
      saved,
      scopeId,
      id,
    );
    if (resumed) return resumed;
  }
  // A stage that was not resumed was restored, and discarded online, since
  // the read above: its prefix is read again, as it was before that read
  // carried one.
  const prefix = !allowReuse
    ? null
    : saved
      ? await loadReusablePublicPrefix(input, scopeId, id)
      : await restorePublicPrefix(
          input,
          scopeId,
          id,
          stored,
          cachedPrefixEpoch,
        );
  if (prefix) return prefix;
  return {
    id,
    scopeId,
    verifier: createPrincipalPolicyHistoryVerifier({
      principalType: head.principalType,
      principalId: head.principalId,
    }),
    completedHead: null,
    afterVersion: 0,
    saved: null,
    cachedPrefix: null,
    cachedPrefixRootHash: null,
    cachedPrefixEpoch: null,
    authorityReference: null,
  };
}

/** A resumed stage may finish after the reader that rejected the prefix exits. */
async function rejectedCompletedPrefix(
  input: PublicPrincipalHistoryOptions,
  progress: PublicPrincipalHistoryProgress,
  history: VerifiedPrincipalPolicyHistory,
): Promise<PrincipalHistoryPrefix | null> {
  const stored = await new PrincipalHistoryRepository(
    input.execSql,
  ).loadPrincipalHistoryPrefixWithRootHash(progress.scopeId);
  const candidate = stored?.prefix ?? null;
  if (!candidate || candidate.version <= history.currentEntry.state.version)
    return null;
  try {
    const cached = await restorePublicPrefix(
      input,
      progress.scopeId,
      progress.id,
      stored,
      null,
    );
    if (!cached?.completedHead) return null;
    const finished = cached.verifier.finish(cached.completedHead);
    if (!finished.ok) throw finished.error;
    const proof = await new PrincipalHistoryRepository(
      input.execSql,
    ).loadPrincipalHistoryReference({
      scopeId: progress.scopeId,
      history: finished.value,
      version: input.source.head.version,
    });
    const verified = await verifyPrincipalPolicyHistoryReferences({
      history: finished.value,
      references: [proof],
    });
    if (!verified.ok) throw verified.error;
    return principalHeadMatchesReference(proof.entry.state, input.source.head)
      ? null
      : candidate;
  } catch (error) {
    if (
      error instanceof KeyingVerificationError ||
      error instanceof PublicHistoryAuthorityUnavailableError
    )
      return candidate;
    throw error;
  }
}

export async function publishPublicPrincipalHistoryPrefix(
  input: PublicPrincipalHistoryOptions,
  progress: PublicPrincipalHistoryProgress,
  history: VerifiedPrincipalPolicyHistory,
  rejectedPrefix: PrincipalHistoryPrefix | null,
): Promise<void> {
  const state = history.currentEntry.state;
  const head = {
    principalType: state.principalType,
    principalId: state.principalId,
    version: state.version,
    stateHash: state.stateHash,
    keyEpoch: state.keyEpoch,
    keyFingerprint: state.keyFingerprint,
  };
  const prefix = {
    scopeId: progress.scopeId,
    organizationId: input.organizationId,
    version: head.version,
    headJson: serializeKeyingCanonicalJson(head),
    currentJson: publicHistoryAuthorityJson(progress.authorityReference),
  };
  const sealed = await progress.verifier.exportProgress(
    await principalHistoryPrefixProtection(input.protection, prefix),
  );
  if (!sealed.ok) throw sealed.error;
  const rejected =
    rejectedPrefix ??
    (progress.cachedPrefix
      ? null
      : await rejectedCompletedPrefix(input, progress, history));
  const stillCurrent = () => !input.signal?.aborted && input.stillCurrent();
  await new PrincipalHistoryRepository(
    input.execSql,
  ).savePrincipalHistoryPrefix({
    indexRootHash: history.indexRootHash,
    prefix: { ...prefix, progress: sealed.value },
    stillCurrent,
    rejectedPrefix: rejected,
  });
  if (progress.saved)
    await new PrincipalHistoryRepository(
      input.execSql,
    ).discardPrincipalHistoryStage(progress.saved, stillCurrent);
}
