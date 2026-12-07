import { throwVerification } from "../core/shared";
import {
  normalizePrincipalPolicyStateChainEntry,
  verifyInitialPrincipalPolicyChainEntry,
  verifyPrincipalPolicyChainEntryIdentity,
  verifySuccessorPrincipalPolicyChainEntry,
} from "./principalPolicyChainEntry";
import { verifyPrincipalPolicyCheckpoint } from "./principalPolicyCheckpoint";
import {
  createPrincipalPolicyExternalAuthorityVerifier,
  verifyPrincipalPolicyExternalAuthorityProgress,
} from "./principalPolicyExternalAuthority";
import { principalPolicyStateMatchesReference } from "./principalPolicyReference";
import { verifyPrincipalPolicyChainSignatures } from "./principalPolicySignatures";
import { buildPrincipalPolicySignerKeyMap } from "./principalPolicySignerKeys";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicyCheckpoint,
  PrincipalPolicySignedState,
  PrincipalPolicySignerPublicKey,
  PrincipalPolicySnapshot,
  ReferencedPrincipalHead,
  VerifyPrincipalPolicyBundleInput,
} from "./principalPolicyTypes";

function verifyPrincipalPolicyReference(input: {
  readonly chain: readonly NormalizedPrincipalPolicyStateChainEntry[];
  readonly expectedReference: ReferencedPrincipalHead | undefined;
  readonly currentState: PrincipalPolicySignedState;
}): void {
  const { currentState, expectedReference } = input;

  if (!expectedReference) {
    return;
  }

  if (
    expectedReference.principalType !== currentState.principalType ||
    expectedReference.principalId !== currentState.principalId
  ) {
    throwVerification(
      "object_mismatch",
      "principal policy bundle does not match referenced principal",
    );
  }

  const matchingEntry = input.chain.find((entry) =>
    principalPolicyStateMatchesReference(entry.state, expectedReference),
  );

  if (!matchingEntry) {
    throwVerification(
      "hash_mismatch",
      "principal policy bundle does not match referenced principal head",
    );
  }
}

function verifyPrincipalPolicyChainShape(input: {
  readonly chainLength: number;
  readonly currentState: PrincipalPolicySignedState;
}): void {
  if (input.chainLength !== input.currentState.version) {
    throwVerification(
      "missing_dependency",
      "principal policy chain length does not match current state version",
    );
  }
}

async function verifyPrincipalPolicyChain(input: {
  readonly bundle: PrincipalPolicySnapshot;
  readonly externalAuthority: VerifyPrincipalPolicyBundleInput["externalAuthority"];
  readonly signerPublicKeyByUserAndFingerprint: ReadonlyMap<string, Uint8Array>;
}): Promise<NormalizedPrincipalPolicyStateChainEntry[]> {
  const chain = [
    ...input.bundle.previousStates,
    {
      state: input.bundle.currentState,
      projection: input.bundle.currentProjection,
      grants: input.bundle.currentGrants,
    },
  ];

  verifyPrincipalPolicyChainShape({
    chainLength: chain.length,
    currentState: input.bundle.currentState,
  });

  const normalizedChain: NormalizedPrincipalPolicyStateChainEntry[] = [];
  const authorityVerifier = createPrincipalPolicyExternalAuthorityVerifier({
    authority: input.externalAuthority,
  });

  for (let index = 0; index < chain.length; index += 1) {
    const entry = chain[index];
    if (!entry) {
      throwVerification(
        "missing_dependency",
        "principal policy chain entry is missing",
      );
    }

    const normalizedEntry =
      await normalizePrincipalPolicyStateChainEntry(entry);

    verifyPrincipalPolicyChainEntryIdentity({
      currentState: input.bundle.currentState,
      expectedVersion: index + 1,
      normalizedEntry,
    });

    const previousEntry = normalizedChain[index - 1];
    if (previousEntry) {
      verifySuccessorPrincipalPolicyChainEntry({
        authorityVerifier,
        normalizedEntry,
        previousEntry,
      });
    } else {
      verifyInitialPrincipalPolicyChainEntry({
        authorityVerifier,
        normalizedEntry,
      });
    }

    verifyPrincipalPolicyExternalAuthorityProgress({
      entry: normalizedEntry,
      verifier: authorityVerifier,
    });

    normalizedChain.push(normalizedEntry);
  }

  await verifyPrincipalPolicyChainSignatures({
    chain: normalizedChain,
    signerPublicKeyByUserAndFingerprint:
      input.signerPublicKeyByUserAndFingerprint,
  });
  return normalizedChain;
}

/**
 * A policy chain too long for one keying request, verified by the
 * TypeScript that `@tearleads/core` replaced for every chain that fits one:
 * each entry is still normalized by the core, one at a time, and the checks
 * between entries run here. A principal has no limit on its members or its
 * history, so such a chain is one an honest server can serve, and it must
 * verify.
 *
 * The principal-policy history port (#3682) carries a chain in bounded parts
 * and removes this file with the helpers it calls.
 */
export async function verifyOversizedPrincipalPolicyChain(input: {
  readonly bundle: PrincipalPolicySnapshot;
  readonly externalAuthority: VerifyPrincipalPolicyBundleInput["externalAuthority"];
  readonly expectedReference: ReferencedPrincipalHead | undefined;
  readonly localCheckpoint: PrincipalPolicyCheckpoint | null | undefined;
  readonly signerPublicKeys: readonly PrincipalPolicySignerPublicKey[];
}): Promise<{
  readonly currentEntry: NormalizedPrincipalPolicyStateChainEntry;
  readonly normalizedChain: NormalizedPrincipalPolicyStateChainEntry[];
}> {
  const signerPublicKeyByUserAndFingerprint =
    await buildPrincipalPolicySignerKeyMap(input.signerPublicKeys);
  const normalizedChain = await verifyPrincipalPolicyChain({
    bundle: input.bundle,
    externalAuthority: input.externalAuthority,
    signerPublicKeyByUserAndFingerprint,
  });
  const currentEntry = normalizedChain.at(-1);
  if (!currentEntry) {
    throwVerification("missing_dependency", "principal policy chain is empty");
  }
  verifyPrincipalPolicyReference({
    chain: normalizedChain,
    currentState: currentEntry.state,
    expectedReference: input.expectedReference,
  });
  verifyPrincipalPolicyCheckpoint({
    chain: normalizedChain,
    currentState: currentEntry.state,
    localCheckpoint: input.localCheckpoint,
  });
  return { currentEntry, normalizedChain };
}
