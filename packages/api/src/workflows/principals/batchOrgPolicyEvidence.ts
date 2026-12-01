import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import type {
  AccessManifestBundleWireResponse,
  ProjectionPolicyEvidenceResponse,
} from "@tearleads/validators/response";
import { loadProjectionPolicyEvidence } from "./projectionPolicyEvidence";
import { projectionPolicyReferences } from "./projectionPolicyReferences";
import { PrincipalPolicyError } from "./shared";

/**
 * Accumulates an organization's cited bundles across authorized items in a
 * batch projection read. `primaryObjectId` and `groupObjectIds` record the
 * first authorized object that cited each head so historical
 * `GET /principals/history` pages recheck live access on that object; if that
 * object's access is later revoked independently of a sibling item, re-reading
 * the sibling's singular projection mints a fresh grant scoped to the sibling.
 */
export interface BatchOrgEvidenceAcc {
  readonly bundles: AccessManifestBundleWireResponse[];
  readonly groupObjectIds: Map<string, string>;
  readonly primaryObjectId: string;
}

export interface BatchOrgPolicyFailure {
  readonly error: string;
  readonly status: 403 | 409;
}

export function recordBatchOrgBundles(
  byOrg: Map<string, BatchOrgEvidenceAcc>,
  organizationId: string,
  objectId: string,
  bundles: readonly AccessManifestBundleWireResponse[],
): void {
  let acc = byOrg.get(organizationId);
  if (!acc) {
    acc = {
      bundles: [],
      groupObjectIds: new Map(),
      primaryObjectId: objectId,
    };
    byOrg.set(organizationId, acc);
  }
  acc.bundles.push(...bundles);
  for (const ref of projectionPolicyReferences(bundles, organizationId)) {
    if (
      ref.principalType === "group" &&
      !acc.groupObjectIds.has(ref.principalId)
    ) {
      acc.groupObjectIds.set(ref.principalId, objectId);
    }
  }
}

export async function loadBatchOrgPolicyEvidence(input: {
  readonly byOrg: ReadonlyMap<string, BatchOrgEvidenceAcc>;
  readonly objectKind: "container" | "document";
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<{
  readonly failedOrgs: ReadonlyMap<string, BatchOrgPolicyFailure>;
  readonly policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  >;
}> {
  const policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  > = {};
  const failedOrgs = new Map<string, BatchOrgPolicyFailure>();
  for (const [organizationId, acc] of input.byOrg) {
    try {
      policyEvidenceByOrganization[organizationId] =
        await loadProjectionPolicyEvidence({
          bundles: acc.bundles,
          executor: input.tx,
          objectIdByGroupId: acc.groupObjectIds,
          scope: {
            objectId: acc.primaryObjectId,
            objectKind: input.objectKind,
            organizationId,
            userId: input.userId,
          },
        });
    } catch (error) {
      if (error instanceof PrincipalPolicyError && error.status !== 500) {
        failedOrgs.set(organizationId, {
          error: error.message,
          status: error.status === 403 ? 403 : 409,
        });
        continue;
      }
      throw error;
    }
  }
  return { failedOrgs, policyEvidenceByOrganization };
}
