import {
  classifySyncSubmitRefusal,
  type SyncFailureClassificationInput,
  type SyncRefusalCode,
} from "../../../../data/sync/syncAttention";
import type {
  ContainerMoveIntentSyncInput,
  ContainerMoveIntentSyncState,
} from "../types";

export async function recordPendingMoveIntentError(input: {
  blocked?: boolean | undefined;
  code?: SyncRefusalCode | null | undefined;
  containerId: string;
  expectedIntentId: string;
  expectedUpdatedAt: string;
  isCurrent: () => boolean;
  message: string;
  state: ContainerMoveIntentSyncState;
}): Promise<boolean> {
  if (!input.isCurrent()) {
    return false;
  }
  const execSql = input.state.runtime.infra.execSql;
  await input.state.persistence.recordMoveIntentError(execSql, {
    blocked: input.blocked,
    code: input.code,
    containerId: input.containerId,
    expectedIntentId: input.expectedIntentId,
    expectedUpdatedAt: input.expectedUpdatedAt,
    message: input.message,
    stillCurrent: input.isCurrent,
  });
  return input.isCurrent();
}

function classifyRefusedContainerMove(
  failure?: SyncFailureClassificationInput | null,
): SyncRefusalCode {
  if (!failure) return "server_rejected";
  const classified = classifySyncSubmitRefusal(failure);
  return classified === "write_access_denied"
    ? "move_access_denied"
    : classified;
}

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
  failure?: SyncFailureClassificationInput | null,
): Promise<"blocked" | "failed"> {
  if (input.isRemoteSyncBlocked(organizationId)) return "blocked";
  const { intent, state } = input;
  const code = classifyRefusedContainerMove(failure);
  await state.persistence.recordMoveIntentError(state.runtime.infra.execSql, {
    code,
    containerId: intent.containerId,
    expectedIntentId: intent.id,
    expectedUpdatedAt: intent.updatedAt,
    message:
      code === "two_factor_required"
        ? "The organization requires two-factor sign-in (403)"
        : "Remote container move was rejected or unavailable",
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
  refusalCode: "path_too_deep" | "carried_rekey_limit_reached",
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
  await state.persistence.recordLocalSyncNotice?.(state.runtime.infra.execSql, {
    kind: "container_move_reverted",
    message: `Folder move was reverted because ${reason}.`,
    objectId: intent.containerId,
    organizationId: containerState?.container.organizationId ?? null,
    refusalCode,
  });
  if (!syncInput.isCurrent()) return "abandoned";
  host.updateSnapshot();
  state.runtime.util.log(
    `Container contents: abandoned queued move of ${intent.containerId}; ${reason}`,
  );
  return "failed";
}
