import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { gatherWithExecutor } from "@tearleads/api-shared/postgres";
import type { ContainerAccessLevel } from "@tearleads/crypto";
import type { ContainerKeyingPathResponse } from "@tearleads/validators/response";
import {
  buildContainerKeyingPathFromAccess,
  type ContainerAccessProjectionResult,
  type ContainerWriterProjectionContext,
  ContainerWriterProjectionError,
  resolveContainerReaderKeyingPathWithAccess,
} from "../containers/writerProjection";

interface AuthorizingContainerPathCandidates {
  readonly hasWriteAccess: boolean;
  readonly paths: ContainerKeyingPathResponse[];
}

export async function resolveAuthorizingContainerPathCandidates(input: {
  readonly containerIds: readonly string[];
  readonly context: ContainerWriterProjectionContext;
  readonly executor: DatabaseSession;
  /**
   * Read-level access this request's batch resolution already decided for
   * `userId`, by container. A container without an entry is resolved here.
   */
  readonly readerAccessByContainerId?:
    | ReadonlyMap<string, ContainerAccessProjectionResult>
    | undefined;
  readonly userId: string;
}): Promise<AuthorizingContainerPathCandidates> {
  const results = await gatherWithExecutor(
    input.executor,
    input.containerIds,
    async (
      containerId,
    ): Promise<{
      readonly accessLevel: ContainerAccessLevel;
      readonly path: ContainerKeyingPathResponse;
    } | null> => {
      try {
        const held = input.readerAccessByContainerId?.get(containerId);
        if (held?.status === "rejected") throw held.reason;
        if (held) {
          return {
            accessLevel: held.value.accessLevel,
            path: await buildContainerKeyingPathFromAccess({
              access: held.value,
              containerId,
              context: input.context,
            }),
          };
        }
        // Document sync also uses this projection for read-only pulls. Mutations
        // still verify write access before accepting document updates.
        return await resolveContainerReaderKeyingPathWithAccess({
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

  const authorized = results.filter(
    (entry): entry is NonNullable<typeof entry> => entry !== null,
  );
  return {
    hasWriteAccess: authorized.some(
      (entry) => entry.accessLevel === "write" || entry.accessLevel === "admin",
    ),
    paths: authorized.map((entry) => entry.path),
  };
}
