import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { MAX_WRITER_PROJECTION_BATCH_ITEMS } from "@tearleads/validators/request";
import {
  type AccessManifestBundleWireResponse,
  CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE,
  type ContainerWriterProjectionBatchFailure,
  DOCUMENT_PROJECTION_ERROR_CODES,
  type DocumentWriterProjectionBatchFailure,
  type ProjectionPolicyEvidenceResponse,
} from "@tearleads/validators/response";
import { loadProjectionPolicyEvidence } from "./projectionPolicyEvidence";
import { projectionPolicyReferences } from "./projectionPolicyReferences";
import { PrincipalPolicyError } from "./shared";

/**
 * Accumulates an organization's cited bundles across authorized items in a
 * batch projection read. Every authorized object id in the batch is recorded in
 * the issued history grant so revoking one sibling never invalidates a grant
 * while another authorized sibling remains readable.
 */
export interface BatchOrgEvidenceAcc {
  readonly authorizedObjectIds: Set<string>;
  readonly bundles: AccessManifestBundleWireResponse[];
  readonly groupObjectIds: Map<string, Set<string>>;
  readonly primaryObjectId: string;
}

/**
 * Record an ALREADY-AUTHORIZED batch item's bundles for organization policy
 * loading. Callers MUST invoke this strictly after per-item access resolution
 * succeeds so unauthorized request IDs never enter `authorizedObjectIds` /
 * `additionalObjectIds`.
 */
export function recordBatchOrgBundles(
  byOrg: Map<string, BatchOrgEvidenceAcc>,
  organizationId: string,
  objectId: string,
  bundles: readonly AccessManifestBundleWireResponse[],
): void {
  let acc = byOrg.get(organizationId);
  if (!acc) {
    acc = {
      authorizedObjectIds: new Set([objectId]),
      bundles: [],
      groupObjectIds: new Map(),
      primaryObjectId: objectId,
    };
    byOrg.set(organizationId, acc);
  } else {
    acc.authorizedObjectIds.add(objectId);
  }
  acc.bundles.push(...bundles);
  for (const ref of projectionPolicyReferences(bundles, organizationId)) {
    if (ref.principalType === "group") {
      let ids = acc.groupObjectIds.get(ref.principalId);
      if (!ids) {
        ids = new Set();
        acc.groupObjectIds.set(ref.principalId, ids);
      }
      ids.add(objectId);
    }
  }
}

function classifyBatchOrgPolicyError(
  error: unknown,
): { readonly message: string; readonly status: 403 | 409 } | null {
  if (
    !(error instanceof PrincipalPolicyError) ||
    error.status === 500 ||
    error.status === 503
  ) {
    return null;
  }
  return {
    message: error.message,
    status: error.status === 403 ? 403 : 409,
  };
}

async function loadBatchOrgPolicyEvidenceWithMapper<F>(
  input: {
    readonly byOrg: ReadonlyMap<string, BatchOrgEvidenceAcc>;
    readonly objectKind: "container" | "document";
    readonly tx: DatabaseTransaction;
    readonly userId: string;
  },
  toFailure: (failure: {
    readonly message: string;
    readonly status: 403 | 409;
  }) => F,
): Promise<{
  readonly failedOrgs: ReadonlyMap<string, F>;
  readonly policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  >;
}> {
  const policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  > = {};
  const failedOrgs = new Map<string, F>();
  for (const [organizationId, acc] of input.byOrg) {
    const [, ...rawAdditional] = [...acc.authorizedObjectIds];
    const additionalObjectIds = rawAdditional.slice(
      0,
      MAX_WRITER_PROJECTION_BATCH_ITEMS - 1,
    );
    try {
      policyEvidenceByOrganization[organizationId] =
        await loadProjectionPolicyEvidence({
          bundles: acc.bundles,
          executor: input.tx,
          objectIdsByGroupId: new Map(
            [...acc.groupObjectIds].map(([groupId, ids]) => [
              groupId,
              [...ids],
            ]),
          ),
          scope: {
            ...(additionalObjectIds.length > 0 ? { additionalObjectIds } : {}),
            objectId: acc.primaryObjectId,
            objectKind: input.objectKind,
            organizationId,
            userId: input.userId,
          },
        });
    } catch (error) {
      const classified = classifyBatchOrgPolicyError(error);
      if (classified) {
        failedOrgs.set(organizationId, toFailure(classified));
        continue;
      }
      throw error;
    }
  }
  return { failedOrgs, policyEvidenceByOrganization };
}

export function loadBatchOrgPolicyEvidence(input: {
  readonly byOrg: ReadonlyMap<string, BatchOrgEvidenceAcc>;
  readonly objectKind: "container";
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<{
  readonly failedOrgs: ReadonlyMap<
    string,
    ContainerWriterProjectionBatchFailure
  >;
  readonly policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  >;
}>;
export function loadBatchOrgPolicyEvidence(input: {
  readonly byOrg: ReadonlyMap<string, BatchOrgEvidenceAcc>;
  readonly objectKind: "document";
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<{
  readonly failedOrgs: ReadonlyMap<
    string,
    DocumentWriterProjectionBatchFailure
  >;
  readonly policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  >;
}>;
export function loadBatchOrgPolicyEvidence(input: {
  readonly byOrg: ReadonlyMap<string, BatchOrgEvidenceAcc>;
  readonly objectKind: "container" | "document";
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<{
  readonly failedOrgs: ReadonlyMap<
    string,
    ContainerWriterProjectionBatchFailure | DocumentWriterProjectionBatchFailure
  >;
  readonly policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  >;
}> {
  if (input.objectKind === "container") {
    return loadBatchOrgPolicyEvidenceWithMapper(input, ({ message, status }) =>
      status === 403
        ? { error: message, status }
        : {
            code: CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE,
            error: message,
            status,
          },
    );
  }
  return loadBatchOrgPolicyEvidenceWithMapper(input, ({ message, status }) =>
    status === 403
      ? { error: message, status }
      : {
          code: DOCUMENT_PROJECTION_ERROR_CODES.stateInvalid,
          error: message,
          status,
        },
  );
}
