import { discardBlockedLocalContainerCreate } from "../../../workflows/container-contents/containerPersistence";
import { getContainerContentsStoreLogLabel } from "../logLabel";
import { invalidateRemoteContainerWrites } from "../remoteWrites/remoteWriteGuards";
import { captureContainerWriteGeneration } from "../remoteWrites/writeGeneration";
import { updateContainerContentsSnapshot } from "../state";
import type {
  ContainerContentsStore,
  ContainerContentsStoreState,
} from "../types";

async function runSerializedContainerRecoveryWrite(
  state: ContainerContentsStoreState,
  changedId: string,
  work: (isCurrent: () => boolean) => Promise<boolean>,
): Promise<boolean> {
  const isCurrent = captureContainerWriteGeneration(state);
  invalidateRemoteContainerWrites(state, [changedId]);
  let result = false;
  const next = state.writeChain
    .catch(() => null)
    .then(async () => {
      if (!isCurrent()) return null;
      invalidateRemoteContainerWrites(state, [changedId]);
      result = await work(isCurrent);
      return null;
    });
  state.writeChain = next;
  await next;
  return isCurrent() && result;
}

function isCancellableContainerMoveIntent<
  T extends {
    readonly failureCode?: string | null | undefined;
    readonly previousParentContainerId: string | null;
    readonly syncStatus: string;
  },
>(
  intent: T | undefined,
): intent is T & { readonly previousParentContainerId: string } {
  if (!intent || intent.previousParentContainerId === null) return false;
  if (intent.syncStatus === "blocked") return true;
  return (
    intent.failureCode !== null &&
    intent.failureCode !== undefined &&
    intent.failureCode.length > 0 &&
    intent.failureCode !== "server_rejected"
  );
}

export function createContainerRecoveryMethods(
  state: ContainerContentsStoreState,
): Pick<
  ContainerContentsStore,
  "cancelContainerMove" | "discardBlockedContainerCreate"
> {
  return {
    cancelContainerMove: (containerId: string) =>
      runSerializedContainerRecoveryWrite(
        state,
        containerId,
        async (isCurrent) => {
          if (
            state.runtime.infra.dbStatus !== "ready" ||
            !state.snapshot.ready
          ) {
            return false;
          }
          const execSql = state.runtime.infra.execSql;
          const moveIntents =
            await state.persistence.listUnsyncedMoveIntents(execSql);
          const intent = moveIntents.find(
            (candidate) => candidate.containerId === containerId,
          );
          if (!isCancellableContainerMoveIntent(intent)) {
            return false;
          }
          const abandoned = await state.persistence.abandonMoveIntentRevision(
            execSql,
            {
              containerId: intent.containerId,
              expectedIntentId: intent.id,
              expectedUpdatedAt: intent.updatedAt,
              previousParentContainerId: intent.previousParentContainerId,
              stillCurrent: isCurrent,
            },
          );
          if (!abandoned || !isCurrent()) {
            return false;
          }
          const containerState = state.containersById.get(containerId);
          if (containerState) {
            containerState.container = {
              ...containerState.container,
              parentId: intent.previousParentContainerId,
            };
          }
          updateContainerContentsSnapshot(state);
          state.runtime.util.log(
            `${getContainerContentsStoreLogLabel(state)}: cancelled queued move of ${containerId}`,
          );
          return true;
        },
      ),
    discardBlockedContainerCreate: (containerId: string) =>
      runSerializedContainerRecoveryWrite(
        state,
        containerId,
        async (isCurrent) => {
          if (
            state.runtime.infra.dbStatus !== "ready" ||
            !state.snapshot.ready
          ) {
            return false;
          }
          const discarded = await discardBlockedLocalContainerCreate(
            state.runtime.infra.execSql,
            containerId,
          );
          if (!discarded || !isCurrent()) {
            return false;
          }
          state.containersById.delete(containerId);
          updateContainerContentsSnapshot(state);
          state.runtime.util.log(
            `${getContainerContentsStoreLogLabel(state)}: discarded blocked local folder ${containerId}`,
          );
          return true;
        },
      ),
  };
}
