import {
  createPrincipalPolicyHistoryVerifier,
  KeyingVerificationError,
  PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT,
  type PrincipalPolicyCheckpoint,
  type PrincipalPolicyHistoryInput,
  verifyPrincipalPolicyCheckpoint,
  verifyPrincipalPolicyCurrent,
} from "@tearleads/crypto";
import type {
  PrincipalPolicyPageCurrent,
  PrincipalPolicyPageResponse,
} from "@tearleads/validators/response";
import { assertProjectionVerificationCurrent } from "../../../data/keyingProjectionVerification/types";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { preparePrincipalHistoryEvidencePage } from "../../../data/persistence/principalHistory/principalHistoryEvidencePersistence";
import { PrincipalHistoryRepository } from "../../../data/persistence/principalHistory/principalHistoryRepository";
import {
  assertSelectedPolicyCommitments,
  publishAuthenticatedSigners,
} from "../../../data/principalContracts/principalIdentityCommitments";
import { ownPrincipalHistoryProtection } from "../../../data/principals/principalHistoryProtection";
import { principalHistoryStageProtection } from "../../../data/principals/principalHistoryStageProtection";
import { appendVerifiedHistoryPage } from "./principalHistoryPageAppend";
import { validatePrincipalHistoryRecoveryAuthority } from "./principalHistoryRecoveryAuthority";
import {
  isUnchangedReusedPrefix,
  publishReusablePrincipalHistoryPrefix,
} from "./principalHistoryRecoveryPrefix";
import {
  PrincipalHistoryEvidenceUnavailableError,
  type PrincipalHistorySelectionOptions,
  selectRecoveredPrincipalHistory,
} from "./principalHistoryRecoveryReferences";
import {
  type PrincipalHistoryRecoveryStage,
  restorePrincipalHistoryRecoveryStage,
} from "./principalHistoryRecoveryStage";
import {
  PrincipalHeadAdmittedDuringRecoveryError,
  PrincipalHistoryRecoveryRaceError,
  PrincipalPolicyHistoryReadError,
  type RecoveredPrincipalPolicyHistory,
  type RecoverPrincipalPolicyHistoryOptions,
} from "./principalHistoryRecoveryTypes";
import {
  assertPrincipalHistoryVerificationMode,
  principalHistoryVerificationContext,
} from "./principalHistoryRecoveryVerification";

class PrincipalHistoryPrefixDisconnectedError extends Error {
  constructor(readonly verificationError: KeyingVerificationError) {
    super(verificationError.message);
    this.name = "PrincipalHistoryPrefixDisconnectedError";
  }
}

/** Stored current artifacts of a completed stage failed their signed-history check. */
class StoredPrincipalCurrentRejectedError extends Error {
  constructor(readonly verificationError: KeyingVerificationError) {
    super(verificationError.message);
    this.name = "StoredPrincipalCurrentRejectedError";
  }
}

function currentArtifacts(
  page: PrincipalPolicyPageResponse,
): PrincipalPolicyPageCurrent {
  return {
    currentState: page.currentState,
    currentPayload: page.currentPayload,
    currentProjection: page.currentProjection,
    currentGrants: page.currentGrants,
    currentMemberEnvelopes: page.currentMemberEnvelopes,
  };
}

function recoveryIsCurrent(
  input: RecoverPrincipalPolicyHistoryOptions,
): boolean {
  return !input.signal?.aborted && input.stillCurrent();
}

function assertCurrent(input: RecoverPrincipalPolicyHistoryOptions): void {
  assertProjectionVerificationCurrent(() => recoveryIsCurrent(input));
}

function assertExpectedHead(
  current: PrincipalPolicyPageCurrent,
  expectedHead: RecoverPrincipalPolicyHistoryOptions["expectedHead"],
): void {
  for (const field of [
    "principalType",
    "principalId",
    "version",
    "stateHash",
    "keyEpoch",
    "keyFingerprint",
  ] as const) {
    if (current.currentState[field] !== expectedHead[field])
      throw new KeyingVerificationError(
        "object_mismatch",
        "Principal history page does not match its requested head",
      );
  }
}

async function acceptPage(
  input: RecoverPrincipalPolicyHistoryOptions,
  stage: PrincipalHistoryRecoveryStage,
  response: PrincipalPolicyPageResponse,
): Promise<void> {
  const page = structuredClone(response);
  assertCurrent(input);
  assertExpectedHead(page, input.expectedHead);
  if (stage.complete) {
    if (
      page.previousStates.length !== 0 ||
      page.historyPage.nextAfterVersion !== null
    )
      throw new KeyingVerificationError(
        "invalid_shape",
        "Completed history returned additional entries",
      );
    stage.current = currentArtifacts(page);
    return;
  }
  const complete = page.historyPage.nextAfterVersion === null;
  const current = currentArtifacts(page);
  const entries = [...page.previousStates];
  if (complete)
    entries.push({
      state: current.currentState,
      projection: current.currentProjection,
      grants: current.currentGrants,
    });
  assertPrincipalHistoryVerificationMode(input, entries);
  const verified = await appendVerifiedHistoryPage({
    options: input,
    stage,
    bundle: { ...current, previousStates: page.previousStates },
    entries,
  });
  if (!verified.ok) {
    if (verified.error.code === "stale_predecessor")
      throw new PrincipalHistoryPrefixDisconnectedError(verified.error);
    throw verified.error;
  }
  assertCurrent(input);
  const appended = verified.value;
  const next = {
    id: stage.id,
    organizationId: input.organizationId,
    currentJson: JSON.stringify(current),
    afterVersion: appended.throughVersion - (complete ? 1 : 0),
    complete,
  };
  const protectedProgress = await stage.verifier.exportProgress(
    await principalHistoryStageProtection(
      input.protection,
      input.expectedHead,
      next,
    ),
  );
  if (!protectedProgress.ok) throw protectedProgress.error;
  const saved = { ...next, progress: protectedProgress.value };
  await new PrincipalHistoryRepository(input.execSql).savePrincipalHistoryStage(
    {
      stage: saved,
      evidence: await preparePrincipalHistoryEvidencePage({
        indexRootHash: appended.indexRootHash,
        scopeId: stage.scopeId,
        organizationId: input.organizationId,
        entries,
        nodes: appended.indexNodes,
      }),
      previousProgress: stage.saved?.progress ?? null,
      stillCurrent: () => recoveryIsCurrent(input),
    },
  );
  stage.current = current;
  stage.saved = saved;
  stage.complete = complete;
}

async function finishRecovery(
  input: PrincipalHistorySelectionOptions,
  stage: PrincipalHistoryRecoveryStage,
  checkpoint: PrincipalPolicyCheckpoint | null,
  storedCurrent: boolean,
): Promise<RecoveredPrincipalPolicyHistory> {
  if (!stage.current || !stage.complete)
    throw new KeyingVerificationError(
      "missing_dependency",
      "Principal history ended before its pinned head",
    );
  const history = stage.verifier.finish(input.expectedHead);
  if (!history.ok) throw history.error;
  const selected = await selectRecoveredPrincipalHistory({
    options: input,
    scopeId: stage.scopeId,
    history: history.value,
    checkpoint,
  });
  const current = await verifyPrincipalPolicyCurrent({
    current: stage.current,
    history: selected,
  });
  if (!current.ok) {
    if (storedCurrent)
      throw new StoredPrincipalCurrentRejectedError(current.error);
    throw current.error;
  }
  await assertSelectedPolicyCommitments(
    [current.value],
    input.resolveTrustedUserIdentity,
    () => assertCurrent(input),
  );
  // The chain now reaches its expected head: pin the signers it accepted.
  await publishAuthenticatedSigners(
    history.value.signers,
    input.resolveTrustedUserIdentity,
    () => assertCurrent(input),
  );
  verifyPrincipalPolicyCheckpoint({
    chain: current.value.retainedHistory,
    currentState: current.value.state,
    localCheckpoint: checkpoint,
  });
  const latest = await new KeyingCheckpointRepository(
    input.execSql,
  ).loadPrincipalPolicyCheckpoint(
    input.expectedHead.principalType,
    input.expectedHead.principalId,
  );
  if (
    latest?.version !== checkpoint?.version ||
    latest?.stateHash !== checkpoint?.stateHash
  )
    throw latest?.version === input.expectedHead.version &&
      latest.stateHash === input.expectedHead.stateHash
      ? new PrincipalHeadAdmittedDuringRecoveryError(
          "Local principal checkpoint admitted this head during history recovery",
        )
      : new PrincipalHistoryRecoveryRaceError(
          "Local principal checkpoint changed during history recovery",
        );
  assertCurrent(input);
  if (
    !input.offline &&
    !isUnchangedReusedPrefix({
      execSql: input.execSql,
      organizationId: input.organizationId,
      expectedHead: input.expectedHead,
      reusedPrefix: stage.reusedPrefix,
      reusedPrefixEpoch: stage.reusedPrefixEpoch,
      hasSavedStage: stage.saved !== null,
      current: stage.current,
      indexRootHash: history.value.indexRootHash,
      storedCurrent,
    })
  )
    await publishReusablePrincipalHistoryPrefix(
      input,
      stage.scopeId,
      stage.verifier,
      stage.current,
    );
  assertCurrent(input);
  return { current: stage.current, policy: current.value };
}

function completedStageMatchesHead(
  stage: PrincipalHistoryRecoveryStage,
  expectedHead: RecoverPrincipalPolicyHistoryOptions["expectedHead"],
): boolean {
  if (!stage.complete || !stage.current) return false;
  try {
    assertExpectedHead(stage.current, expectedHead);
    return true;
  } catch {
    return false;
  }
}

/** Resume saved progress from its checked current; otherwise start fresh. */
function recoveryPagePosition(stage: PrincipalHistoryRecoveryStage) {
  return stage.saved && stage.current
    ? {
        resume: {
          current: stage.current,
          afterVersion: stage.saved.afterVersion,
        },
      }
    : { afterVersion: stage.initialAfterVersion };
}

/**
 * Returns whether the stage's current artifacts came from local storage. A
 * completed stage already authenticates every signed entry through the exact
 * pinned head, so an online read of that head could only return the pinned
 * bytes or refuse. Server-current freshness belongs to the caller's discovery.
 */
async function readRecoveryPages(
  input: RecoverPrincipalPolicyHistoryOptions,
  stage: PrincipalHistoryRecoveryStage,
): Promise<boolean> {
  if (input.offline) {
    if (!stage.complete || !stage.current)
      throw new KeyingVerificationError(
        "missing_dependency",
        "Completed principal history is unavailable offline",
      );
    assertExpectedHead(stage.current, input.expectedHead);
    return true;
  }
  if (completedStageMatchesHead(stage, input.expectedHead)) return true;
  let receivedFinalPage = false;
  for await (const result of input.historyReader.getPrincipalPolicyPages(
    input.expectedHead.principalType,
    input.expectedHead.principalId,
    {
      signal: input.signal,
      stateHash: input.expectedHead.stateHash,
      ...recoveryPagePosition(stage),
    },
  )) {
    if (!result.ok) {
      // A rejected transport pin cannot justify skipping history on retry.
      // Discard only this operation's progress, then let a new call replay it.
      if (result.kind === "shape" && stage.saved)
        await new PrincipalHistoryRepository(
          input.execSql,
        ).discardPrincipalHistoryStage(stage.saved, () =>
          recoveryIsCurrent(input),
        );
      throw new PrincipalPolicyHistoryReadError(result);
    }
    await acceptPage(input, stage, result.data);
    receivedFinalPage = result.data.historyPage.nextAfterVersion === null;
  }
  if (!receivedFinalPage)
    throw new KeyingVerificationError(
      "missing_dependency",
      "Principal history transport did not complete",
    );
  return false;
}

/** Disposable stored artifacts never refuse an online reader: replay them. */
function isDisposableStoredArtifactError(
  error: unknown,
): error is
  | PrincipalHistoryPrefixDisconnectedError
  | StoredPrincipalCurrentRejectedError {
  return (
    error instanceof PrincipalHistoryPrefixDisconnectedError ||
    error instanceof StoredPrincipalCurrentRejectedError
  );
}

/** An online reader rebuilds lost or cached evidence once. */
function canRebuildEvidence(
  input: PrincipalHistorySelectionOptions,
  allowEvidenceRebuild: boolean,
  lostEvidence: boolean,
  stage: { readonly fromCache: boolean },
): boolean {
  return (
    !input.offline && allowEvidenceRebuild && (lostEvidence || stage.fromCache)
  );
}

async function recover(
  input: PrincipalHistorySelectionOptions,
  allowEvidenceRebuild = true,
): Promise<RecoveredPrincipalPolicyHistory> {
  assertCurrent(input);
  const checkpoint = await new KeyingCheckpointRepository(
    input.execSql,
  ).loadPrincipalPolicyCheckpoint(
    input.expectedHead.principalType,
    input.expectedHead.principalId,
  );
  if (checkpoint && input.expectedHead.version < checkpoint.version)
    throw new KeyingVerificationError(
      input.offline ? "missing_dependency" : "rollback",
      "Requested principal history predates the local checkpoint",
    );
  // Validate the requested pin/selection before creating any disposable caches.
  createPrincipalPolicyHistoryVerifier({
    principalType: input.expectedHead.principalType,
    principalId: input.expectedHead.principalId,
    localCheckpoint: checkpoint,
    retainedReferences: input.retainedReferences ?? [],
  });
  const historyInput: PrincipalPolicyHistoryInput = {
    principalType: input.expectedHead.principalType,
    principalId: input.expectedHead.principalId,
  };
  const stage = await restorePrincipalHistoryRecoveryStage(
    input,
    historyInput,
    allowEvidenceRebuild,
  );
  try {
    if (stage.fromCache)
      await validatePrincipalHistoryRecoveryAuthority(input, stage.verifier);
    const stored = await readRecoveryPages(input, stage);
    return await finishRecovery(
      input,
      stage,
      checkpoint,
      stored && !input.offline,
    );
  } catch (error) {
    const lostEvidence =
      error instanceof PrincipalHistoryEvidenceUnavailableError;
    if (!lostEvidence && !isDisposableStoredArtifactError(error)) throw error;
    if (stage.saved)
      await new PrincipalHistoryRepository(
        input.execSql,
      ).discardPrincipalHistoryStage(stage.saved, () =>
        recoveryIsCurrent(input),
      );
    if (canRebuildEvidence(input, allowEvidenceRebuild, lostEvidence, stage))
      return recover(input, false);
    throw error.verificationError;
  }
}

/**
 * Recover one exact head with bounded retained history and durable checked progress.
 * The result is a sparse current-policy capability; this does not advance app checkpoints.
 * Retain organization version 1 when the result will establish founder binding.
 */
export function recoverPrincipalPolicyHistory(
  options: RecoverPrincipalPolicyHistoryOptions,
): Promise<RecoveredPrincipalPolicyHistory> {
  return recoverPrincipalPolicyHistoryWithVersions(options, []);
}

/** Internal bounded display selection; missing proof rows use the normal single rebuild. */
export async function recoverPrincipalPolicyHistoryWithVersions(
  options: RecoverPrincipalPolicyHistoryOptions,
  retainedVersions: readonly number[],
): Promise<RecoveredPrincipalPolicyHistory> {
  if (
    !Array.isArray(retainedVersions) ||
    retainedVersions.length + (options.retainedReferences?.length ?? 0) >
      PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT ||
    retainedVersions.some(
      (version) =>
        !Number.isSafeInteger(version) ||
        version < 1 ||
        version > options.expectedHead.version,
    )
  )
    throw new KeyingVerificationError(
      "invalid_shape",
      "Principal display history selection exceeds its bounded range",
    );
  if (options.offline !== undefined && typeof options.offline !== "boolean")
    throw new KeyingVerificationError(
      "invalid_shape",
      "Invalid principal history transport mode",
    );
  if (
    !options.organizationId ||
    (options.expectedHead.principalType === "organization" &&
      options.expectedHead.principalId !== options.organizationId)
  )
    throw new KeyingVerificationError(
      "object_mismatch",
      "Principal history organization scope is invalid",
    );
  if (
    options.retainedReferences?.some(
      (reference) => reference.version > options.expectedHead.version,
    )
  )
    throw new KeyingVerificationError(
      "missing_dependency",
      "Requested history reference is beyond the recovery head",
    );
  const input = {
    ...options,
    historyVerification: options.historyVerification ?? "standard",
    expectedHead: structuredClone(options.expectedHead),
    retainedReferences: structuredClone(options.retainedReferences ?? []),
    retainedVersions: [...retainedVersions],
    protection: ownPrincipalHistoryProtection(options.protection),
  };
  try {
    input.protection.context = principalHistoryVerificationContext(input);
    return await recover(input);
  } finally {
    input.protection.localKey.fill(0);
  }
}
