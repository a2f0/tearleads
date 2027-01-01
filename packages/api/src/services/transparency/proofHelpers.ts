import {
  principalStates,
  userDeviceStates,
} from "@tearleads/api-shared/schema";
import type { ProjectionPolicyEvidenceWireResponse } from "@tearleads/validators/response";
import { and, eq, inArray, type SQL } from "drizzle-orm";

export interface PrincipalPolicyTransparencyRef {
  readonly principalId: string;
  readonly principalType: "group" | "organization";
  readonly stateHash: string;
}

export const USER_DEVICE_STATE_LEAF_COLUMNS = (() => {
  const {
    keyEpoch,
    prevStateHash,
    stateHash,
    userEncryptionKeyFingerprint,
    userId,
    version,
  } = userDeviceStates;
  return {
    keyEpoch,
    prevStateHash,
    stateHash,
    userEncryptionKeyFingerprint,
    userId,
    version,
  } as const;
})();

export const PRINCIPAL_STATE_LEAF_COLUMNS = (() => {
  const {
    keyEpoch,
    keyFingerprint,
    prevStateHash,
    principalId,
    principalType,
    stateHash,
    version,
  } = principalStates;
  return {
    keyEpoch,
    keyFingerprint,
    prevStateHash,
    principalId,
    principalType,
    stateHash,
    version,
  } as const;
})();

export function principalRefKey(ref: PrincipalPolicyTransparencyRef): string {
  return `${ref.principalType}:${ref.principalId}:${ref.stateHash}`;
}

// Query per principalType with (principalType, principalId, stateHash) so
// Postgres uses principal_states_principal_state_hash_idx instead of a scan.
export async function queryPrincipalStateRowsByRef<TRow>(
  uniqueRefs: readonly PrincipalPolicyTransparencyRef[],
  queryBatch: (whereClause: SQL | undefined) => Promise<readonly TRow[]>,
): Promise<TRow[]> {
  if (uniqueRefs.length === 0) return [];
  const principalTypes = [...new Set(uniqueRefs.map((r) => r.principalType))];
  const batches = await Promise.all(
    principalTypes.map((principalType) => {
      const forType = uniqueRefs.filter(
        (r) => r.principalType === principalType,
      );
      return queryBatch(
        and(
          eq(principalStates.principalType, principalType),
          inArray(principalStates.principalId, [
            ...new Set(forType.map((r) => r.principalId)),
          ]),
          inArray(principalStates.stateHash, [
            ...new Set(forType.map((r) => r.stateHash)),
          ]),
        ),
      );
    }),
  );
  return batches.flat();
}

export function createLeafBudget(initialBudget: number) {
  let remaining = initialBudget;
  return <T>(items: readonly T[]): readonly T[] => {
    const taken = items.slice(0, remaining);
    remaining -= taken.length;
    return taken;
  };
}

export function collectOrderedPolicyRefs(
  evidences: Iterable<ProjectionPolicyEvidenceWireResponse>,
): {
  readonly historicalPolicyRefs: PrincipalPolicyTransparencyRef[];
  readonly primaryPolicyRefs: PrincipalPolicyTransparencyRef[];
} {
  const seen = new Set<string>();
  const primaryPolicyRefs: PrincipalPolicyTransparencyRef[] = [];
  const historicalPolicyRefs: PrincipalPolicyTransparencyRef[] = [];
  const add = (
    target: PrincipalPolicyTransparencyRef[],
    ref: PrincipalPolicyTransparencyRef,
  ) => {
    const key = principalRefKey(ref);
    if (seen.has(key)) return;
    seen.add(key);
    target.push(ref);
  };
  const evidenceList = [...evidences];
  for (const evidence of evidenceList) {
    if (evidence.organization) {
      add(primaryPolicyRefs, evidence.organization.head);
    }
    for (const group of evidence.groups) {
      add(primaryPolicyRefs, group.head);
    }
  }
  for (const evidence of evidenceList) {
    for (const payload of evidence.organizationPayloads) {
      add(historicalPolicyRefs, payload.reference);
    }
  }
  return { historicalPolicyRefs, primaryPolicyRefs };
}
