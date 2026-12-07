import { throwVerification } from "../core/shared";
import {
  normalizePrincipalPolicyStateChainEntry,
  verifyInitialPrincipalPolicyChainEntry,
  verifyPrincipalPolicyChainEntryIdentity,
  verifySuccessorPrincipalPolicyChainEntry,
} from "../principalPolicy/principalPolicyChainEntry";
import {
  createPrincipalPolicyExternalAuthorityVerifier,
  verifyPrincipalPolicyExternalAuthorityProgress,
} from "../principalPolicy/principalPolicyExternalAuthority";
import { principalPolicyStateMatchesReference } from "../principalPolicy/principalPolicyReference";
import { verifyPrincipalPolicyChainSignatures } from "../principalPolicy/principalPolicySignatures";
import { buildPrincipalPolicySignerKeyMap } from "../principalPolicy/principalPolicySignerKeys";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicyCheckpoint,
} from "../principalPolicy/principalPolicyTypes";
import { appendPrincipalHistoryIndex } from "./principalPolicyHistoryIndex";
import type {
  PrincipalHistoryPageInput,
  VerifiedPrincipalHistoryPage,
} from "./principalPolicyHistoryPageTypes";

function assertPageCheckpoint(
  entries: readonly NormalizedPrincipalPolicyStateChainEntry[],
  checkpoint: PrincipalPolicyCheckpoint | null,
): void {
  if (!checkpoint) return;
  const entry = entries.find(
    (candidate) => candidate.state.version === checkpoint.version,
  );
  if (entry && entry.state.stateHash !== checkpoint.stateHash)
    throwVerification(
      "equivocation",
      "principal history conflicts with the local checkpoint",
    );
}

function committedBundle(
  entry: NormalizedPrincipalPolicyStateChainEntry | undefined,
  userId: string,
): string | undefined {
  return entry?.projection.find((member) => member.userId === userId)
    ?.identityBundleFingerprint;
}

/**
 * For each entry, the identity bundle its predecessor's signed projection
 * commits for its signer or, with no predecessor listing it (a founder), the
 * bundle its own signed projection commits; null for a signer in neither.
 */
function signerBundles(
  previous: NormalizedPrincipalPolicyStateChainEntry | undefined,
  entries: readonly NormalizedPrincipalPolicyStateChainEntry[],
): (string | null)[] {
  let predecessor = previous;
  return entries.map((entry) => {
    const userId = entry.state.signerUserId;
    const bundle =
      committedBundle(predecessor, userId) ??
      committedBundle(entry, userId) ??
      null;
    predecessor = entry;
    return bundle;
  });
}

/**
 * A history page that cannot cross into `@tearleads/core` in runs, verified
 * by the TypeScript the core replaced for every page that can: one of its
 * states is longer than a state may be, or an entry does not fit one keying
 * request with the entry before it (two entries of about 1,500 members
 * each). Each entry is still normalized by the core, in parts, and the
 * checks between entries run here. A principal has no limit on its members,
 * so such a page is one an honest server can serve, and it must verify.
 */
export async function verifyOversizedPrincipalHistoryPage(
  input: PrincipalHistoryPageInput,
): Promise<VerifiedPrincipalHistoryPage> {
  const owned = input.page;
  const signerKeys = await buildPrincipalPolicySignerKeyMap(
    owned.signerPublicKeys,
  );
  const authority = createPrincipalPolicyExternalAuthorityVerifier({
    authority: owned.externalAuthority,
  });
  authority.latestReference = input.latestAuthority;
  let previous = input.previous;
  const entries: NormalizedPrincipalPolicyStateChainEntry[] = [];
  for (const entry of owned.entries) {
    const current = await normalizePrincipalPolicyStateChainEntry(entry);
    verifyPrincipalPolicyChainEntryIdentity({
      currentState: {
        principalId: input.principalId,
        principalType: input.principalType,
      },
      expectedVersion: (previous?.state.version ?? 0) + 1,
      normalizedEntry: current,
    });
    if (previous)
      verifySuccessorPrincipalPolicyChainEntry({
        authorityVerifier: authority,
        normalizedEntry: current,
        previousEntry: previous,
      });
    else
      verifyInitialPrincipalPolicyChainEntry({
        authorityVerifier: authority,
        normalizedEntry: current,
      });
    verifyPrincipalPolicyExternalAuthorityProgress({
      entry: current,
      verifier: authority,
    });
    if (
      input.references.some(
        (reference) =>
          reference.version === current.state.version &&
          !principalPolicyStateMatchesReference(current.state, reference),
      )
    )
      throwVerification(
        "hash_mismatch",
        "principal history reference mismatch",
      );
    entries.push(current);
    previous = current;
  }
  await verifyPrincipalPolicyChainSignatures({
    chain: entries,
    signerPublicKeyByUserAndFingerprint: signerKeys,
  });
  assertPageCheckpoint(entries, input.checkpoint);
  if (!previous)
    throwVerification("missing_dependency", "principal history page is empty");
  return {
    entries,
    last: previous,
    latestAuthority: authority.latestReference,
    signerBundles: signerBundles(input.previous, entries),
    index:
      input.indexFrontier === undefined
        ? null
        : await appendPrincipalHistoryIndex(
            input.indexFrontier,
            entries.map((entry) => entry.state),
          ),
  };
}
