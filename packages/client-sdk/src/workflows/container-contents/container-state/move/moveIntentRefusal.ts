import type { ContainerMoveIntentSyncInput } from "../types";

/**
 * Settle a queued move whose request the server refused or could not take.
 *
 * The billing gate learns that an organization cannot sync only from a 402, so
 * the refused request may itself be that first one. The intent then stays
 * pending with no error, exactly as the preflight holds it on every later pass
 * (docs/sync/edge-cases.md row 19): a recorded error would replace the queue's
 * "billing paused" note and outlive the pause. Anything else is recorded.
 */
export async function settleRefusedContainerMove(
  input: ContainerMoveIntentSyncInput,
  organizationId: string,
): Promise<"blocked" | "failed"> {
  if (input.isRemoteSyncBlocked(organizationId)) return "blocked";
  const { intent, state } = input;
  await state.persistence.recordMoveIntentError(state.runtime.infra.execSql, {
    containerId: intent.containerId,
    expectedIntentId: intent.id,
    expectedUpdatedAt: intent.updatedAt,
    message: "Remote container move was rejected or unavailable",
    stillCurrent: input.isCurrent,
  });
  return "failed";
}

/**
 * A move refused for a structural bound (path length or carried-rekey cap) did
 * not apply on the server. Drop the queued move and restore the previous parent
 * so the local tree stays truthful and does not replay doomed 409s.
 */
export async function abandonStructuralRefusalMove(
  syncInput: ContainerMoveIntentSyncInput,
  reason: string,
): Promise<"abandoned" | "failed"> {
  const { host, intent, state } = syncInput;
  const previousParentId = intent.previousParentContainerId;
  if (previousParentId === null) {
    throw new Error("A queued container move must name its previous parent");
  }
  const abandoned = await state.persistence.abandonMoveIntentRevision(
    state.runtime.infra.execSql,
    {
      containerId: intent.containerId,
      expectedIntentId: intent.id,
      expectedUpdatedAt: intent.updatedAt,
      previousParentContainerId: previousParentId,
      stillCurrent: syncInput.isCurrent,
    },
  );
  if (!syncInput.isCurrent()) return "abandoned";
  if (!abandoned) return "failed";
  const containerState = state.containersById.get(intent.containerId);
  if (containerState) {
    containerState.container = {
      ...containerState.container,
      parentId: previousParentId,
    };
  }
  host.updateSnapshot();
  state.runtime.util.log(
    `Container contents: abandoned queued move of ${intent.containerId}; ${reason}`,
  );
  return "failed";
}
