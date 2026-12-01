import {
  type DatabaseSession,
  gatherWithExecutor,
  isDatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type {
  PrincipalPolicyAuthorization,
  ReferencedPrincipalHead,
  VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import {
  compareCanonicalStrings,
  principalPolicyMatchesReference,
} from "@tearleads/crypto";
import {
  getCurrentPrincipalStatesFor,
  principalCurrentStateKey,
  principalStateReferenceKey,
} from "../../access/read/principalStateStore";
import { loadPrincipalPolicyReferenceBatches } from "./principalPolicyReferenceBatches";
import { loadPrincipalPolicySelections } from "./principalPolicySelections";
import { PrincipalPolicyError, PrincipalPolicyReferenceError } from "./shared";

export class PrincipalPolicyProjectionError extends Error {
  readonly status = 409;

  constructor(message: string) {
    super(message);
    this.name = "PrincipalPolicyProjectionError";
  }
}

/**
 * Module-private per-transaction memo of policies cryptographically verified
 * against live `principal_heads` inside this transaction (`isDatabaseTransaction`
 * only; root executors never record or read entries).
 */
const transactionVerifiedPolicies = new WeakMap<
  DatabaseSession,
  Map<string, PrincipalPolicyAuthorization>
>();

export function memoizedTransactionPrincipalPolicies(
  executor: DatabaseSession,
): readonly PrincipalPolicyAuthorization[] {
  if (!isDatabaseTransaction(executor)) return [];
  const memo = transactionVerifiedPolicies.get(executor);
  return memo ? [...memo.values()] : [];
}

function principalIdentityKey(input: {
  readonly principalId: string;
  readonly principalType: string;
}): string {
  return `${input.principalType}:${input.principalId}`;
}

export function collectReferencedPrincipalHeads(
  paths: readonly (readonly VerifiedContainerAccessManifest[])[],
): ReferencedPrincipalHead[] {
  const headsByReference = new Map<string, ReferencedPrincipalHead>();

  for (const path of paths) {
    for (const manifest of path) {
      for (const principalHead of manifest.state.referencedPrincipalHeads) {
        headsByReference.set(principalStateReferenceKey(principalHead), {
          ...principalHead,
        });
      }
    }
  }

  return Array.from(headsByReference.values()).sort((left, right) =>
    compareCanonicalStrings(
      principalStateReferenceKey(left),
      principalStateReferenceKey(right),
    ),
  );
}

function dedupeReferencedPrincipalHeads(
  references: readonly ReferencedPrincipalHead[],
): ReferencedPrincipalHead[] {
  const headsByReference = new Map<string, ReferencedPrincipalHead>();
  for (const reference of references) {
    headsByReference.set(principalStateReferenceKey(reference), {
      ...reference,
    });
  }
  return Array.from(headsByReference.values()).sort((left, right) =>
    compareCanonicalStrings(
      principalStateReferenceKey(left),
      principalStateReferenceKey(right),
    ),
  );
}

export async function loadPrincipalPoliciesForContainerPaths(
  executor: DatabaseSession,
  paths: readonly (readonly VerifiedContainerAccessManifest[])[],
  evidence: readonly PrincipalPolicyAuthorization[] = [],
): Promise<PrincipalPolicyAuthorization[]> {
  const missing = collectReferencedPrincipalHeads(paths).filter(
    (reference) =>
      !evidence.some((policy) =>
        principalPolicyMatchesReference({ policy, reference }),
      ),
  );
  return [
    ...evidence,
    ...(await loadPrincipalPoliciesForReferences(executor, missing)),
  ];
}

export async function loadPrincipalAuthorizationPoliciesForReferences(
  executor: DatabaseSession,
  references: readonly ReferencedPrincipalHead[],
  evidence: readonly PrincipalPolicyAuthorization[],
): Promise<PrincipalPolicyAuthorization[]> {
  const missing = references.filter(
    (reference) =>
      !evidence.some((policy) =>
        principalPolicyMatchesReference({ policy, reference }),
      ),
  );
  if (missing.length === 0) return [...evidence];
  try {
    const policies = await loadPrincipalPolicySelections(executor, missing);
    return [...evidence, ...policies];
  } catch (error) {
    if (error instanceof PrincipalPolicyError) {
      throw new PrincipalPolicyProjectionError(
        `Principal policy failed integrity verification: ${error.message}`,
      );
    }
    throw error;
  }
}

export async function loadPrincipalAuthorizationPoliciesForContainerPaths(
  executor: DatabaseSession,
  paths: readonly (readonly VerifiedContainerAccessManifest[])[],
  evidence: readonly PrincipalPolicyAuthorization[],
): Promise<PrincipalPolicyAuthorization[]> {
  return loadPrincipalAuthorizationPoliciesForReferences(
    executor,
    collectReferencedPrincipalHeads(paths),
    evidence,
  );
}

export async function loadPrincipalPoliciesForReferences(
  executor: DatabaseSession,
  references: readonly ReferencedPrincipalHead[],
): Promise<PrincipalPolicyAuthorization[]> {
  const referencedPrincipalHeads = dedupeReferencedPrincipalHeads(references);

  if (referencedPrincipalHeads.length === 0) {
    return [];
  }

  const currentStates = await getCurrentPrincipalStatesFor(
    referencedPrincipalHeads,
    executor,
  );
  for (const reference of referencedPrincipalHeads) {
    if (!currentStates.has(principalCurrentStateKey(reference))) {
      throw new PrincipalPolicyProjectionError(
        "Principal policy state is stale",
      );
    }
  }

  const resolvedPolicies = await gatherWithExecutor(
    executor,
    Array.from(currentStates.values()),
    async (currentState) => {
      const referencesForPrincipal = referencedPrincipalHeads.filter(
        (reference) =>
          principalIdentityKey(reference) ===
          principalIdentityKey(currentState),
      );
      try {
        const batches = await loadPrincipalPolicyReferenceBatches(
          executor,
          currentState,
          referencesForPrincipal,
        );
        return batches.map(({ policy }) => policy);
      } catch (error) {
        if (error instanceof PrincipalPolicyReferenceError)
          throw new PrincipalPolicyProjectionError(error.message);
        if (error instanceof PrincipalPolicyError) {
          throw new PrincipalPolicyProjectionError(
            `Principal policy failed integrity verification: ${error.message}`,
          );
        }
        throw error;
      }
    },
  );

  const policies: PrincipalPolicyAuthorization[] = resolvedPolicies.flat();
  if (isDatabaseTransaction(executor)) {
    let memo = transactionVerifiedPolicies.get(executor);
    if (!memo) {
      memo = new Map();
      transactionVerifiedPolicies.set(executor, memo);
    }
    for (const policy of policies) {
      memo.set(principalStateReferenceKey(policy), policy);
    }
  }

  return policies.sort((left, right) =>
    compareCanonicalStrings(
      principalStateReferenceKey(left),
      principalStateReferenceKey(right),
    ),
  );
}
