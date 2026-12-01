import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import { gatherWithExecutor } from "@tearleads/api-shared/postgres";
import type {
  ContainerAccessLevel,
  PrincipalPolicyAuthorization,
} from "@tearleads/crypto";
import {
  CONTAINER_NOT_FOUND_ERROR_CODE,
  CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE,
  type ContainerKeyingPathResponse,
  type ContainerWriterProjectionResponse,
} from "@tearleads/validators/response";
import { uniqueSortedStrings } from "../../utils/array";
import { runPrincipalHistoryTransaction } from "../principals/principalHistoryTransaction";
import {
  ExecutorVerifiedPrincipalPolicies,
  loadProjectionPolicyEvidence,
} from "../principals/projectionPolicyEvidence";
import { PrincipalPolicyError } from "../principals/shared";
import {
  asContainerWriterProjectionError,
  buildContainerAccessProjection,
  loadContainerAccessPath,
  prefetchContainerAccessPaths,
  principalPoliciesForAccessPath,
  resolveSingleContainerAccessProjection,
} from "./writerProjection/accessPaths";
import { createContainerWriterProjectionContext } from "./writerProjection/context";
import { loadContainerKekState } from "./writerProjection/kek";
import { prefetchContainerKeyingPath } from "./writerProjection/keyingPrefetch";
import { loadContainerKekKeyring } from "./writerProjection/keyringDelivery";
import {
  loadPrincipalPoliciesForAccessPaths,
  verifiedPrincipalPolicyReferenceCacheKeys,
} from "./writerProjection/principalPolicies";
import { containerKekResponse } from "./writerProjection/records";
import {
  type ContainerAccessPath,
  type ContainerAccessProjection,
  type ContainerAccessProjectionResult,
  type ContainerKekProjection,
  type ContainerWriterProjectionContext,
  ContainerWriterProjectionError,
} from "./writerProjection/types";
import { flushVerificationMarkersAfterRead } from "./writerProjection/verificationMarkers";

export type {
  ContainerAccessProjection,
  ContainerAccessProjectionResult,
  ContainerWriterProjectionContext,
};
export {
  ContainerWriterProjectionError,
  createContainerWriterProjectionContext,
};

async function resolveContainerProjectionWithAccess(input: {
  readonly context?: ContainerWriterProjectionContext;
  readonly containerId: string;
  readonly executor: DatabaseSession;
  readonly minimumAccessLevel: ContainerAccessLevel;
  readonly userId: string;
}): Promise<{
  readonly keyingPath: ContainerKeyingPathResponse;
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
}> {
  const context =
    input.context ?? createContainerWriterProjectionContext(input.executor);
  const access = await resolveContainerAccessProjection({
    ...input,
    context,
  });

  await prefetchContainerKeyingPath(context, access.verifiedPath);
  const containerKekStates: ContainerKekProjection[] = [];
  for (const manifest of access.verifiedPath) {
    containerKekStates.push(
      await loadContainerKekState(context, manifest, {
        parentKekState: containerKekStates.at(-1)?.state ?? null,
        principalPolicies: access.principalPolicies,
      }),
    );
  }
  const targetManifest = access.verifiedPath.at(-1);
  if (!targetManifest) {
    throw new ContainerWriterProjectionError(
      "Container not found",
      404,
      CONTAINER_NOT_FOUND_ERROR_CODE,
    );
  }

  // Current access is history-inclusive. Each path KEK carries the sealed
  // keyring for its epoch; opening it under the current KEK yields every
  // retained historical KEK without a chain walk. Signed manifest history
  // verifies a descendant's historical parent pin without exposing keys to
  // the API. The client opens that pin using the parent's sealed keyring.
  // New writes still require current parent epochs throughout the path.
  const containerKeks: ContainerWriterProjectionResponse["containerKeks"] = [];
  for (const index of access.verifiedPath.keys()) {
    const kekState = containerKekStates[index];
    if (!kekState) {
      throw new ContainerWriterProjectionError("Container KEK missing", 409);
    }
    const keyring = await loadContainerKekKeyring({
      containerKeyEpochId: kekState.state.containerKeyEpochId,
      context,
    });
    containerKeks.push(containerKekResponse(kekState, keyring));
  }

  return {
    keyingPath: {
      containerId: input.containerId,
      organizationId: targetManifest.state.organizationId,
      path: access.path,
      containerKeks,
    },
    principalPolicies: access.principalPolicies,
  };
}

export async function resolveContainerReaderKeyingPathWithPolicies(input: {
  readonly context?: ContainerWriterProjectionContext;
  readonly containerId: string;
  readonly executor: DatabaseSession;
  readonly userId: string;
}): Promise<{
  readonly keyingPath: ContainerKeyingPathResponse;
  readonly verifiedPolicies: ExecutorVerifiedPrincipalPolicies;
}> {
  const { keyingPath, principalPolicies } =
    await resolveContainerProjectionWithAccess({
      ...input,
      minimumAccessLevel: "read",
    });
  return {
    keyingPath,
    verifiedPolicies: ExecutorVerifiedPrincipalPolicies.fromAccessVerification(
      input.executor,
      principalPolicies,
    ),
  };
}

async function resolveContainerReaderProjection(
  input: Parameters<typeof resolveContainerReaderKeyingPathWithPolicies>[0],
): Promise<ContainerWriterProjectionResponse> {
  const context =
    input.context ?? createContainerWriterProjectionContext(input.executor);
  const { keyingPath: path, verifiedPolicies } =
    await resolveContainerReaderKeyingPathWithPolicies({ ...input, context });
  try {
    return {
      ...path,
      policyEvidence: await loadProjectionPolicyEvidence({
        executor: input.executor,
        scope: {
          organizationId: path.organizationId,
          userId: input.userId,
          objectKind: "container",
          objectId: input.containerId,
        },
        bundles: [
          ...path.path,
          ...path.containerKeks.flatMap((kek) => kek.containerManifestHistory),
        ],
        verifiedPolicies,
      }),
    };
  } catch (error) {
    if (error instanceof PrincipalPolicyError)
      throw new ContainerWriterProjectionError(
        error.message,
        409,
        CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE,
      );
    throw error;
  }
}

export async function resolveContainerAccessProjection(input: {
  readonly context?: ContainerWriterProjectionContext;
  readonly containerId: string;
  readonly executor: DatabaseSession;
  readonly minimumAccessLevel: ContainerAccessLevel;
  readonly userId: string;
}): Promise<ContainerAccessProjection> {
  const context =
    input.context ?? createContainerWriterProjectionContext(input.executor);

  const projection = await resolveSingleContainerAccessProjection({
    ...input,
    context,
  });
  return projection;
}

async function loadAccessPathPrincipalPolicies(
  context: ContainerWriterProjectionContext,
  accessPath: ContainerAccessPath,
  evidence: readonly PrincipalPolicyAuthorization[],
): Promise<PrincipalPolicyAuthorization[]> {
  const policies = await loadPrincipalPoliciesForAccessPaths(
    context.executor,
    [accessPath.verifiedPath],
    evidence,
    context.principalPolicyByReference,
  );
  if (evidence.length === 0) return policies;
  // Evidence can cover principals this path never cites; keep only its own.
  return principalPoliciesForAccessPath(
    new Map(
      policies.flatMap((policy) =>
        verifiedPrincipalPolicyReferenceCacheKeys(policy).map(
          (referenceKey) => [referenceKey, policy] as const,
        ),
      ),
    ),
    accessPath,
  );
}

/**
 * One policy load shared by every path, keyed by reference; null when there
 * are no paths or the shared load fails, so each path then loads its own.
 */
async function loadSharedPrincipalPoliciesByReference(
  context: ContainerWriterProjectionContext,
  accessPaths: ReadonlyMap<string, ContainerAccessPath>,
  evidence: readonly PrincipalPolicyAuthorization[],
): Promise<Map<string, PrincipalPolicyAuthorization> | null> {
  if (accessPaths.size === 0) return null;
  try {
    const sharedPrincipalPolicies = await loadPrincipalPoliciesForAccessPaths(
      context.executor,
      Array.from(accessPaths.values(), (accessPath) => accessPath.verifiedPath),
      evidence,
      context.principalPolicyByReference,
    );
    return new Map(
      sharedPrincipalPolicies.flatMap((policy) =>
        verifiedPrincipalPolicyReferenceCacheKeys(policy).map(
          (referenceKey) => [referenceKey, policy] as const,
        ),
      ),
    );
  } catch (error) {
    const projectionError = asContainerWriterProjectionError(error);
    if (!projectionError) {
      throw error;
    }
    return null;
  }
}

export async function resolveContainerAccessProjectionBatch(input: {
  readonly context?: ContainerWriterProjectionContext;
  readonly containerIds: readonly string[];
  /** Policies this request already verified, reused instead of reloaded. */
  readonly evidence?: readonly PrincipalPolicyAuthorization[];
  readonly executor: DatabaseSession;
  readonly minimumAccessLevel: ContainerAccessLevel;
  readonly userId: string;
}): Promise<Map<string, ContainerAccessProjectionResult>> {
  const context =
    input.context ?? createContainerWriterProjectionContext(input.executor);
  const evidence = input.evidence ?? [];
  const containerIds = uniqueSortedStrings(input.containerIds);
  const results = new Map<string, ContainerAccessProjectionResult>();
  const accessPaths = new Map<string, ContainerAccessPath>();

  await prefetchContainerAccessPaths(context, containerIds);
  const pathResults = await gatherWithExecutor(
    context.executor,
    containerIds,
    async (containerId) => {
      try {
        return {
          accessPath: await loadContainerAccessPath(context, containerId),
          containerId,
        };
      } catch (error) {
        const projectionError = asContainerWriterProjectionError(error);
        if (projectionError) {
          return { containerId, error: projectionError };
        }
        throw error;
      }
    },
  );

  for (const pathResult of pathResults) {
    if ("error" in pathResult) {
      results.set(pathResult.containerId, {
        reason: pathResult.error,
        status: "rejected",
      });
      continue;
    }

    accessPaths.set(pathResult.containerId, pathResult.accessPath);
  }

  const sharedPrincipalPoliciesByReference =
    await loadSharedPrincipalPoliciesByReference(
      context,
      accessPaths,
      evidence,
    );

  for (const [containerId, accessPath] of accessPaths) {
    try {
      const principalPolicies = sharedPrincipalPoliciesByReference
        ? principalPoliciesForAccessPath(
            sharedPrincipalPoliciesByReference,
            accessPath,
          )
        : await loadAccessPathPrincipalPolicies(context, accessPath, evidence);
      results.set(containerId, {
        status: "fulfilled",
        value: buildContainerAccessProjection({
          accessPath,
          minimumAccessLevel: input.minimumAccessLevel,
          principalPolicies,
          userId: input.userId,
        }),
      });
    } catch (error) {
      const projectionError = asContainerWriterProjectionError(error);
      if (projectionError) {
        results.set(containerId, {
          reason: projectionError,
          status: "rejected",
        });
        continue;
      }
      throw error;
    }
  }

  return results;
}

export async function runContainerWriterProjectionWorkflow(
  db: ApiDatabase,
  input: {
    readonly containerId: string;
    readonly userId: string;
  },
): Promise<ContainerWriterProjectionResponse> {
  const { markers, projection } = await runPrincipalHistoryTransaction(
    db,
    async (tx) => {
      const context = createContainerWriterProjectionContext(tx);
      return {
        markers: context.verificationMarkers,
        projection: await resolveContainerReaderProjection({
          containerId: input.containerId,
          context,
          executor: tx,
          userId: input.userId,
        }),
      };
    },
  );
  await flushVerificationMarkersAfterRead(markers, db);
  return projection;
}
