import type { ApiClient } from "@tearleads/api-client";
import {
  compareCanonicalStrings,
  type PrincipalContainerGrant,
} from "@tearleads/crypto";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import { MAX_ROTATION_CONTAINER_REKEYS } from "@tearleads/validators/util";
import { isContainerNotFoundFailure } from "../../../data/containers/shared/mutationFailures";
import type {
  MaterializedContainerRekeyPlan,
  MaterializedContainerRevokePlan,
  MaterializedContainerSharePlan,
} from "../../../data/containers/shared/types";
import type { PrincipalPolicyCache } from "../../../data/keyingProjectionVerification";
import { referencedPrincipalPolicyKey } from "../../../data/keyingProjectionVerification/principalPolicy/principalPolicyCache";
import { assertProjectionVerificationCurrent } from "../../../data/keyingProjectionVerification/types";
import type { PrincipalPolicyCurrentEvidence } from "../../../data/principalContracts/principalPolicyEvidence";
import type { SpeculativePath } from "../child/rekey/carriedDescendantRekeys";

export type MaterializedPrincipalContainerMutationPlan =
  | MaterializedContainerRekeyPlan
  | MaterializedContainerRevokePlan
  | MaterializedContainerSharePlan;

/** Authored paths for chaining plans; only rotated is null for a grant. */
export interface PlannedRematerialization {
  /** The authored successor for either a grant or a rotation. */
  readonly nextProjection?: ContainerWriterProjectionResponse | undefined;
  /** A descendant rekey carried for a rotation above, not a rematerialization. */
  readonly carried: boolean;
  readonly planned: MaterializedPrincipalContainerMutationPlan;
  readonly rotated: SpeculativePath | null;
}

/**
 * One container a batch signs for: a group grant it rematerializes, or a
 * descendant rekey it carries for a rotation above (`grantRow` null).
 */
export interface RematerializationTarget {
  readonly grantRow: PrincipalContainerGrant | null;
  readonly projection: ContainerWriterProjectionResponse;
}

/**
 * Order a batch parent-first, by served depth. A group granted on a container
 * and on one of its descendants rotates both, and the lower rotation must be
 * signed against the epoch the upper one mints in this same batch, or it
 * extends a head the batch itself retires. A carried rekey sits below the
 * rotation it rides for the same reason. Ties keep id order for stability.
 */
export function orderRematerializationsParentFirst<
  T extends {
    readonly projection: {
      readonly containerId: string;
      readonly path: readonly unknown[];
    };
  },
>(batch: readonly T[]): T[] {
  return [...batch].sort(
    (left, right) =>
      left.projection.path.length - right.projection.path.length ||
      compareCanonicalStrings(
        left.projection.containerId,
        right.projection.containerId,
      ),
  );
}

interface ProjectionApi {
  getContainerWriterProjection(
    containerId: string,
    options?: { readonly stillCurrent?: (() => boolean) | undefined },
  ): Promise<ContainerWriterProjectionResponse | null>;
}

/** The served projection of a container the batch will sign for. */
export async function loadServedProjection(
  apiClient: ProjectionApi,
  containerId: string,
  stillCurrent: (() => boolean) | undefined,
): Promise<ContainerWriterProjectionResponse> {
  const projection = await apiClient.getContainerWriterProjection(containerId, {
    stillCurrent,
  });
  // A retired read is the cancellation verification would raise, not a gap.
  assertProjectionVerificationCurrent(stillCurrent);
  if (!projection) {
    throw new Error(
      `Container ${containerId} could not be prepared for principal rotation`,
    );
  }
  if (projection.containerId !== containerId) {
    throw new Error("Served projection describes another container");
  }
  return projection;
}

/**
 * Fetch what the batch signs for, parent-first. A named descendant the batch
 * already rematerializes is not fetched twice: its own rotation is re-planned
 * under whatever the batch carries above it. Names are a hint from the server,
 * never an authority; each is verified where it is planned.
 */
export async function loadRematerializationTargets(input: {
  readonly apiClient: Pick<ApiClient, "getContainerWriterProjectionResult">;
  readonly carriedContainerIds: readonly string[];
  readonly grants: readonly PrincipalContainerGrant[];
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<{
  targets: RematerializationTarget[];
  retiredContainerIds: string[];
}> {
  const grantByContainerId = new Map(
    input.grants.map((grant) => [grant.containerId, grant] as const),
  );
  const carried = [...new Set(input.carriedContainerIds)]
    .filter((containerId) => !grantByContainerId.has(containerId))
    .slice(0, MAX_ROTATION_CONTAINER_REKEYS);
  const targets: RematerializationTarget[] = [];
  const retiredContainerIds: string[] = [];
  for (const containerId of [...grantByContainerId.keys(), ...carried].sort(
    compareCanonicalStrings,
  )) {
    const grantRow = grantByContainerId.get(containerId) ?? null;
    const result = await input.apiClient.getContainerWriterProjectionResult(
      containerId,
      { reportErrors: false, stillCurrent: input.stillCurrent },
    );
    assertProjectionVerificationCurrent(input.stillCurrent);
    if (!result.ok) {
      // This is only a planning hint. Keep the signed grant intact; the API
      // independently requires every live grant under the organization lock.
      if (
        grantRow &&
        result.kind === "http" &&
        isContainerNotFoundFailure(result)
      ) {
        retiredContainerIds.push(containerId);
        continue;
      }
      result.report();
      throw new Error(
        `Container ${containerId} could not be prepared for principal rotation: ${result.message}`,
      );
    }
    if (result.data.containerId !== containerId)
      throw new Error("Served projection describes another container");
    targets.push({ grantRow, projection: result.data });
  }
  return {
    targets: orderRematerializationsParentFirst(targets),
    retiredContainerIds,
  };
}

/** An in-memory cache holding only the policy this batch is about to commit. */
export function seededPrincipalPolicyCache(
  nextPolicy: PrincipalPolicyCurrentEvidence,
): PrincipalPolicyCache {
  return new Map([
    [
      referencedPrincipalPolicyKey({
        keyEpoch: nextPolicy.keyEpoch,
        keyFingerprint: nextPolicy.state.keyFingerprint,
        principalId: nextPolicy.principalId,
        principalType: nextPolicy.principalType,
        stateHash: nextPolicy.stateHash,
        version: nextPolicy.version,
      }),
      nextPolicy,
    ],
  ]);
}
