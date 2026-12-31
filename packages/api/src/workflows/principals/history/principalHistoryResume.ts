import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  createPrincipalPolicyHistoryVerifier,
  type PrincipalPolicyHistoryInput,
  type PrincipalPolicyHistoryVerifier,
  type ReferencedPrincipalHead,
  restorePrincipalPolicyHistoryVerifier,
  type VerifiedPrincipalPolicyHistory,
} from "@tearleads/crypto";
import type { PrincipalPolicyArtifactRead } from "../../../access/read/principalPolicyArtifacts";
import type { SignerCache } from "../../signerPublicKey";
import {
  discardBufferedPrincipalHistoryProgress,
  saveBufferedPrincipalHistoryProgress,
  selectBufferedPrincipalHistoryProgress,
} from "./principalHistoryCache";
import type { principalHistoryProtection } from "./principalHistoryProtection";
import {
  assertPrincipalHistoryEntryUnchanged,
  type PrefetchedPrincipalHistoryEntries,
  principalHistoryError,
  principalHistoryHead,
} from "./principalHistoryRecords";

type Protection = ReturnType<typeof principalHistoryProtection>;

export type SavedPrincipalHistory = NonNullable<
  Awaited<ReturnType<typeof selectBufferedPrincipalHistoryProgress>>
>;

export interface RestoredPrincipalHistory {
  readonly verifier: PrincipalPolicyHistoryVerifier;
  readonly history: VerifiedPrincipalPolicyHistory;
}

/**
 * What one verification call hands to, or takes from, its reads. Never both:
 * a prefetched entry carries no payload or envelopes for `artifactRead`.
 */
export type PrincipalHistoryReads =
  | {
      readonly artifactRead?: PrincipalPolicyArtifactRead;
      readonly entries?: undefined;
      readonly restored?: undefined;
    }
  | {
      readonly artifactRead?: undefined;
      readonly entries: PrefetchedPrincipalHistoryEntries;
      /**
       * Hints this call already restored. Each covers the head it is resumed
       * for, so nothing is appended to its verifier.
       */
      readonly restored: ReadonlyMap<
        SavedPrincipalHistory,
        RestoredPrincipalHistory
      >;
    };

/** Authenticate a saved hint, or null when it cannot be used. */
export async function restoreStoredPrincipalHistory(
  input: PrincipalPolicyHistoryInput,
  saved: SavedPrincipalHistory,
  local: Protection,
): Promise<RestoredPrincipalHistory | null> {
  const restored = await restorePrincipalPolicyHistoryVerifier(
    input,
    saved.progress,
    local.protection,
  );
  if (!restored.ok) return null;
  // Authenticate the untrusted lookup metadata with the verifier's exact
  // six-field head check before it can influence the next SQL range.
  const finished = restored.value.finish(principalHistoryHead(saved));
  return finished.ok
    ? { verifier: restored.value, history: finished.value }
    : null;
}

export async function resumeStoredPrincipalHistory(
  executor: DatabaseSession,
  input: PrincipalPolicyHistoryInput,
  throughVersion: number,
  local: Protection,
  signers: SignerCache,
  reads: PrincipalHistoryReads,
): Promise<{
  readonly verifier: PrincipalPolicyHistoryVerifier;
  readonly throughVersion: number;
  readonly discarded: boolean;
}> {
  // Validate server-owned scope/reference input even if there is no saved row.
  const initial = createPrincipalPolicyHistoryVerifier(input);
  const saved = await selectBufferedPrincipalHistoryProgress(executor, {
    ...local.scope,
    throughVersion,
  });
  if (saved) {
    const restored =
      reads.restored?.get(saved) ??
      (await restoreStoredPrincipalHistory(input, saved, local));
    if (restored) {
      const { currentEntry } = restored.history;
      await assertPrincipalHistoryEntryUnchanged(
        executor,
        currentEntry,
        local.scope.verificationKind,
        signers,
        reads,
      );
      return {
        verifier: restored.verifier,
        throughVersion: currentEntry.state.version,
        discarded: false,
      };
    }
    await discardBufferedPrincipalHistoryProgress(executor, saved);
  }
  return { verifier: initial, throughVersion: 0, discarded: saved !== null };
}

export async function saveStoredPrincipalHistory(
  executor: DatabaseSession,
  verifier: PrincipalPolicyHistoryVerifier,
  head: ReferencedPrincipalHead,
  local: Protection,
): Promise<void> {
  const finished = verifier.finish(principalHistoryHead(head));
  if (!finished.ok)
    throw principalHistoryError(
      local.scope.verificationKind,
      finished.error.message,
    );
  const exported = await verifier.exportProgress(local.protection);
  if (!exported.ok)
    throw principalHistoryError(
      local.scope.verificationKind,
      exported.error.message,
    );
  await saveBufferedPrincipalHistoryProgress(executor, {
    ...local.scope,
    principalType: head.principalType,
    principalId: head.principalId,
    version: head.version,
    keyEpoch: head.keyEpoch,
    stateHash: head.stateHash,
    keyFingerprint: head.keyFingerprint,
    progress: exported.value,
  });
}
