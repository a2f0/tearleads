import type { ContainerContentsPersistence } from "./containerPersistence";
import type { ContainerMetadataWriter } from "./metadata/containerMetadataDocument";
import type { ContainerState } from "./remoteHydration";
import { hydrateOfflineSessionRoles } from "./remoteHydration/destination/destinationRoleCache";
import type { ContainerContentsWorkflowSqlRuntime } from "./runtime";
import { hydrateStoredContainerState } from "./storedContainerState";

type LocalContainerStateRuntime = ContainerContentsWorkflowSqlRuntime &
  ContainerMetadataWriter & {
    readonly util?:
      | {
          readonly log?: ((message: string) => void) | undefined;
          readonly logError?:
            | ((message: string | Error, cause?: unknown) => void)
            | undefined;
        }
      | undefined;
  };

export async function loadLocalContainerStates(input: {
  isCurrent?: (() => boolean) | undefined;
  persistence: ContainerContentsPersistence;
  runtime: LocalContainerStateRuntime;
}): Promise<ReadonlyArray<ContainerState>> {
  const { persistence, runtime } = input;
  const execSql = runtime.infra.execSql;
  await persistence.ensureSchema(execSql);
  const storedContainers = await persistence.loadContainers(execSql);

  const containerStates: ContainerState[] = [];
  for (const storedContainer of storedContainers) {
    if (input.isCurrent?.() === false) break;
    containerStates.push(
      await hydrateStoredContainerState({
        execSql,
        isCurrent: input.isCurrent,
        persistence,
        storedContainer,
        writer: runtime,
      }),
    );
  }
  if (input.isCurrent?.() !== false) {
    try {
      await hydrateOfflineSessionRoles(execSql);
    } catch (error) {
      const message =
        "Container contents: failed to load offline verified session roles";
      if (runtime.util?.logError) {
        runtime.util.logError(message, error);
      } else {
        runtime.util?.log?.(message);
      }
    }
  }

  return containerStates;
}
