import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import type { ManagedRecipientPrincipalType } from "@tearleads/crypto";
import type { PrincipalPolicyPageQuery } from "@tearleads/validators/operation";
import type { PrincipalPolicyReadResponse } from "@tearleads/validators/response";
import {
  getCurrentPrincipalState,
  getPrincipalStatesForReferences,
  principalStateReferenceKey,
  type StoredPrincipalState,
} from "../../access/read/principalStateStore";
import { getVerifiedPrincipalPolicyForStateWithExecutor } from "./getCurrentPrincipalPolicy";
import { runPrincipalHistoryTransaction } from "./principalHistoryTransaction";
import { buildPrincipalPolicyPage } from "./principalPolicyPage";
import { assertPrincipalPolicyReadable } from "./principalPolicyReadAuthorization";
import { PrincipalPolicyError } from "./shared";

function unchangedHeadReply(
  input: Pick<PrincipalPolicyPageQuery, "ifStateHash" | "ifVersion">,
  currentState: Awaited<ReturnType<typeof getCurrentPrincipalState>>,
) {
  if (
    !currentState ||
    input.ifStateHash === undefined ||
    input.ifVersion !== currentState.version ||
    input.ifStateHash !== currentState.stateHash
  ) {
    return null;
  }
  return {
    unchanged: true as const,
    head: {
      principalType: currentState.principalType,
      principalId: currentState.principalId,
      version: currentState.version,
      stateHash: currentState.stateHash,
      keyEpoch: currentState.keyEpoch,
      keyFingerprint: currentState.keyFingerprint,
    },
  };
}

/**
 * Opt-in conditional resume: when the live head strictly advanced past
 * `(ifVersion, ifStateHash)` and the stored chain still contains that exact
 * state at `ifVersion`, serve only versions after `ifVersion`. On any mismatch
 * or rollback, return `0` so the client receives the full chain from genesis.
 */
async function resolveResumeAfterVersion(
  tx: DatabaseSession,
  input: PrincipalPolicyPageQuery & {
    readonly principalId: string;
    readonly principalType: ManagedRecipientPrincipalType;
  },
  currentState: StoredPrincipalState,
): Promise<number> {
  const resume = input.resume === true || input.resume === "true";
  if (
    !resume ||
    input.ifVersion === undefined ||
    input.ifStateHash === undefined ||
    currentState.version <= input.ifVersion
  ) {
    return 0;
  }
  const baseRef = {
    principalType: input.principalType,
    principalId: input.principalId,
    stateHash: input.ifStateHash,
  };
  const baseState = (await getPrincipalStatesForReferences([baseRef], tx)).get(
    principalStateReferenceKey(baseRef),
  );
  return baseState?.version === input.ifVersion ? input.ifVersion : 0;
}

async function resolvePinnedState(
  tx: DatabaseSession,
  currentState: StoredPrincipalState,
  stateHash: string | undefined,
): Promise<StoredPrincipalState> {
  if (stateHash === undefined || stateHash === currentState.stateHash) {
    return currentState;
  }
  const reference = { ...currentState, stateHash };
  const pinned = (await getPrincipalStatesForReferences([reference], tx)).get(
    principalStateReferenceKey(reference),
  );
  if (!pinned) {
    throw new PrincipalPolicyError(
      "Principal history head is unavailable",
      409,
    );
  }
  return pinned;
}

/**
 * The authenticated HTTP read of one pinned principal policy page. Kept apart from
 * `getCurrentPrincipalPolicy.ts`, which the container writer projection
 * imports while it resolves referenced policies: the authorization here reads
 * container access back through that projection, so folding it in would close
 * an import cycle. Server-side callers that already hold a verified access
 * path use the internal verified policy loaders without this HTTP check.
 */
export async function runReadCurrentPrincipalPolicyWorkflow(
  db: ApiDatabase,
  input: PrincipalPolicyPageQuery & {
    readonly principalId: string;
    readonly principalType: ManagedRecipientPrincipalType;
    readonly requesterUserId: string;
  },
): Promise<PrincipalPolicyReadResponse> {
  const conditional =
    input.ifVersion !== undefined ||
    input.ifStateHash !== undefined ||
    input.resume !== undefined;
  if (
    conditional &&
    (input.ifVersion === undefined ||
      input.ifStateHash === undefined ||
      input.stateHash !== undefined ||
      input.afterVersion !== undefined)
  )
    throw new PrincipalPolicyError(
      "A conditional head read names one whole unpinned head",
      400,
    );
  return runPrincipalHistoryTransaction(db, async (tx) => {
    const currentState = await getCurrentPrincipalState(
      input.principalType,
      input.principalId,
      tx,
    );
    if (!currentState) {
      throw new PrincipalPolicyError("Principal policy access denied", 403);
    }
    await assertPrincipalPolicyReadable({
      currentState,
      executor: tx,
      requesterUserId: input.requesterUserId,
    });
    // Authorization always uses the live policy, even when delivery is pinned
    // to an earlier immutable head. A forged current projection cannot grant
    // historical access by borrowing the validity of an older policy.
    const verifiedLive = await getVerifiedPrincipalPolicyForStateWithExecutor(
      tx,
      currentState,
    );
    // A conditional discovery read whose named head is still live gets that
    // head alone, after the same authorization and verification. The client
    // holds and authenticates the artifacts; this reply only proves freshness.
    const unchanged = unchangedHeadReply(input, currentState);
    if (unchanged) return unchanged;
    if ((input.afterVersion ?? 0) > 0 && !input.stateHash)
      throw new PrincipalPolicyError(
        "Principal history cursor requires a pinned head",
        400,
      );
    const afterVersion =
      input.afterVersion ??
      (await resolveResumeAfterVersion(tx, input, currentState));
    const pinned = await resolvePinnedState(tx, currentState, input.stateHash);
    return buildPrincipalPolicyPage(
      tx,
      pinned,
      afterVersion,
      pinned === currentState ? verifiedLive.bundle : undefined,
    );
  });
}
