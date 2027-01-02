import {
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import { settleKeyingOutcome } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import { throwVerification } from "../core/shared";
import { verifyCurrentInCore } from "../principalPolicyCurrent/principalPolicyCurrentCrossing";
import { walkHistoryPageInCore } from "../principalPolicyHistory/principalPolicyHistoryPageCrossing";
import {
  compactExternalAuthorityInCore,
  streamDetachedSignerKeys,
} from "./principalPolicyArtifactStreamCrossing";
import { verifyPrincipalPolicyCheckpoint } from "./principalPolicyCheckpoint";
import type { PolicyChainToCross } from "./principalPolicyCrossing";
import { principalPolicyStateMatchesReference } from "./principalPolicyReference";
import { dischargePrincipalPolicySignatures } from "./principalPolicySignatures";
import { isObject } from "./principalPolicyStateCrossing";
import { STEP_BOUND } from "./principalPolicyStreamCrossing";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicySignedState,
  PrincipalPolicyStateChainEntry,
  ReferencedPrincipalHead,
} from "./principalPolicyTypes";

/*
 * Oversized whole-chain verification (`verifyPrincipalPolicyBundle` and
 * `verifyPrincipalPolicySnapshot`): chain shape, signer keys, entries,
 * transitions, external authority (via bounded `VerifyPrincipalPolicyHistoryPage`
 * runs and `StepPrincipalPolicy` detached handles when artifacts exceed 512 KiB),
 * and bundle payload/member envelopes (`VerifyPrincipalPolicyCurrent`) verify in
 * `@tearleads/core`; signature discharge and whole-chain `expectedReference` /
 * `localCheckpoint` checks run in TypeScript after signatures pass.
 */

function refuseChainShapeInCore(
  chain: PolicyChainToCross,
  previousStates: unknown,
  version: unknown,
  includeAuthority: boolean,
): never {
  const detachedSignerKeys = streamDetachedSignerKeys(chain.signerPublicKeys);
  const externalAuthority = includeAuthority
    ? compactExternalAuthorityInCore(chain.externalAuthority, [])
    : undefined;
  const artifact = encodeArtifactJson(
    {
      previousStates,
      currentState: { version },
      currentProjection: [],
      currentGrants: [],
      signers: [],
      detachedSignerKeys,
      ...(externalAuthority === undefined ? {} : { externalAuthority }),
    },
    STEP_BOUND,
  );
  const { outcome } = principalKeyingClient.verifyPrincipalPolicyChain({
    policy: artifact,
    signerPublicKeys: [],
    currentArtifacts: false,
  });
  return throwCoreRefusal(
    outcome.case === "refusal" ? outcome.value : undefined,
  );
}

function verifyExpectedReference(
  chain: readonly NormalizedPrincipalPolicyStateChainEntry[],
  currentState: PrincipalPolicySignedState,
  expectedReference: ReferencedPrincipalHead | undefined,
): void {
  if (!expectedReference) return;
  if (
    expectedReference.principalType !== currentState.principalType ||
    expectedReference.principalId !== currentState.principalId
  ) {
    throwVerification(
      "object_mismatch",
      "principal policy bundle does not match referenced principal",
    );
  }
  const matched = chain.some((entry) =>
    principalPolicyStateMatchesReference(entry.state, expectedReference),
  );
  if (!matched) {
    throwVerification(
      "hash_mismatch",
      "principal policy bundle does not match referenced principal head",
    );
  }
}

function chainPrincipalScope(currentState: PrincipalPolicySignedState): {
  readonly principalType: string;
  readonly principalId: string;
} {
  // Pass well-formed string scope to match `verify_chain`; non-string values
  // pass empty/mismatched scope that refuses every entry as `object_mismatch`.
  const principalType =
    isObject(currentState) && typeof currentState.principalType === "string"
      ? currentState.principalType
      : "";
  const principalId =
    isObject(currentState) && typeof currentState.principalId === "string"
      ? currentState.principalId
      : "";
  return { principalType, principalId };
}

/**
 * Verifies a policy chain that did not fit one `VerifyPrincipalPolicyChain`
 * request, preserving exact `verify_principal_policy` refusal ordering inside
 * `@tearleads/core`.
 */
export async function verifyOversizedPolicyChainInCore(
  chain: PolicyChainToCross,
): Promise<NormalizedPrincipalPolicyStateChainEntry[]> {
  const { previousStates, currentState } = chain;
  const version = isObject(currentState) ? currentState.version : undefined;

  // Non-array `previousStates`: refuse via core with `invalid_shape`.
  if (!Array.isArray(previousStates)) {
    return refuseChainShapeInCore(chain, previousStates, version, false);
  }
  // Length != `currentState.version`: pass mismatched shape so core refuses
  // with `missing_dependency` after checking signer keys.
  if (typeof version !== "number" || previousStates.length + 1 !== version) {
    const wrongPrevious = version === 1 ? [null] : [];
    return refuseChainShapeInCore(chain, wrongPrevious, version, false);
  }

  // Missing entry at index 0: pass `[null]` at version 2 so core validates
  // signer keys and external authority before refusing with `missing_dependency`.
  const missingIndex = previousStates.findIndex((entry) => !entry);
  if (missingIndex === 0) {
    return refuseChainShapeInCore(chain, [null], 2, true);
  }

  const { principalType, principalId } = chainPrincipalScope(currentState);
  const currentEntry: PrincipalPolicyStateChainEntry = {
    state: currentState,
    projection: chain.currentProjection,
    grants: chain.currentGrants,
  };
  const entriesToWalk: readonly PrincipalPolicyStateChainEntry[] =
    missingIndex > 0
      ? previousStates.slice(0, missingIndex)
      : [...previousStates, currentEntry];

  const walked = walkHistoryPageInCore(
    {
      page: {
        entries: entriesToWalk,
        signerPublicKeys: chain.signerPublicKeys,
        ...(chain.externalAuthority === undefined
          ? {}
          : { externalAuthority: chain.externalAuthority }),
      },
      principalId,
      principalType,
      previous: undefined,
      latestAuthority: null,
      references: [],
      checkpoint: null,
      indexFrontier: undefined,
    },
    MAX_KEYING_ARTIFACT_JSON_LENGTH,
  );

  // Structural refusal at `missingIndex` precedes any `unsigned` refusal from
  // earlier entries, matching `verify_principal_policy`.
  if (missingIndex > 0) {
    throwVerification(
      "missing_dependency",
      "principal policy chain entry is missing",
    );
  }
  if (walked.status !== "accepted") {
    return throwCoreRefusal(walked.refusal);
  }

  // Post-signature order matches `verify_principal_policy`: discharge
  // signatures first, then expectedReference, localCheckpoint, currentArtifacts.
  const normalizedChain = await settleKeyingOutcome(
    walked.obligations,
    { case: "value", value: walked.page.entries },
    dischargePrincipalPolicySignatures,
  );
  const current = normalizedChain.at(-1);
  if (!current) {
    throwVerification("missing_dependency", "principal policy chain is empty");
  }
  verifyExpectedReference(
    normalizedChain,
    current.state,
    chain.expectedReference,
  );
  verifyPrincipalPolicyCheckpoint({
    chain: normalizedChain,
    currentState: current.state,
    localCheckpoint: chain.localCheckpoint,
  });
  if (chain.currentArtifacts !== undefined) {
    verifyCurrentInCore({
      current: {
        currentState: chain.currentState,
        currentProjection: chain.currentProjection,
        currentGrants: chain.currentGrants,
        currentPayload: { ciphertext: chain.currentArtifacts.ciphertext },
        currentMemberEnvelopes: chain.currentArtifacts.memberEnvelopes,
      },
      expected: current.state,
    });
  }
  return normalizedChain;
}
