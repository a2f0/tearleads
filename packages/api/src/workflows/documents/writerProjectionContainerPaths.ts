import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { gatherWithExecutor } from "@tearleads/api-shared/postgres";
import type { ContainerKeyingPathResponse } from "@tearleads/validators/response";
import {
  type ContainerWriterProjectionContext,
  ContainerWriterProjectionError,
  resolveContainerReaderKeyingPathWithPolicies,
} from "../containers/writerProjection";
import { ExecutorVerifiedPrincipalPolicies } from "../principals/projectionPolicyEvidence";

interface AuthorizingContainerPathCandidates {
  readonly paths: ContainerKeyingPathResponse[];
  readonly verifiedPolicies: ExecutorVerifiedPrincipalPolicies;
}

export async function resolveAuthorizingContainerPathCandidates(input: {
  readonly containerIds: readonly string[];
  readonly context: ContainerWriterProjectionContext;
  readonly executor: DatabaseSession;
  readonly userId: string;
}): Promise<AuthorizingContainerPathCandidates> {
  const results = await gatherWithExecutor(
    input.executor,
    input.containerIds,
    async (containerId) => {
      try {
        // Document sync also uses this projection for read-only pulls. Mutations
        // still verify write access before accepting document updates.
        return await resolveContainerReaderKeyingPathWithPolicies({
          containerId,
          context: input.context,
          executor: input.executor,
          userId: input.userId,
        });
      } catch (error) {
        if (
          error instanceof ContainerWriterProjectionError &&
          error.status === 403
        ) {
          return null;
        }
        throw error;
      }
    },
  );

  const paths: ContainerKeyingPathResponse[] = [];
  const policyGroups: ExecutorVerifiedPrincipalPolicies[] = [];
  for (const projection of results) {
    if (!projection) continue;
    paths.push(projection.keyingPath);
    policyGroups.push(projection.verifiedPolicies);
  }
  return {
    paths,
    verifiedPolicies: ExecutorVerifiedPrincipalPolicies.merge(
      input.executor,
      policyGroups,
    ),
  };
}
