import type { EngineDocumentSyncState } from "@tearleads/core/engine-wasm";
import type { ContainerDocumentQueries } from "../../client";
import type { SyncRefusalCode } from "../../data/sync/syncAttention";
import type { EngineClient } from "../../engine";
import {
  type ContainerDocumentObjectSyncState,
  syncedContainerDocumentObjectSyncState,
} from "../../workflows/container-contents/syncState";
import {
  parseSyncAttentionCategory,
  parseSyncRefusalCode,
} from "./engineDocumentQueryMappers";

interface StoredRefusal {
  readonly lastError: string | null;
  readonly refusalCode: SyncRefusalCode | null;
}

export function storedRefusal(
  code: string | null | undefined,
  lastError?: string | null,
): StoredRefusal {
  return {
    lastError: lastError ?? null,
    refusalCode: parseSyncRefusalCode(code),
  };
}

function mapEngineDocumentSyncState(
  state: EngineDocumentSyncState,
): ContainerDocumentObjectSyncState {
  return {
    category: parseSyncAttentionCategory(state.category),
    ...(state.heldPlace !== undefined ? { heldPlace: state.heldPlace } : {}),
    lastError: state.lastError,
    pendingAttachmentBytes: state.pendingAttachmentBytes,
    pendingAttachmentCount: state.pendingAttachmentCount,
    pendingUpdateCount: state.pendingUpdateCount,
    refusalCode: parseSyncRefusalCode(state.refusalCode),
    ...(state.refusedMove !== undefined
      ? { refusedMove: state.refusedMove }
      : {}),
    status: state.status,
  };
}

export async function loadEngineDocumentSyncState(
  client: EngineClient,
  localId: string,
): Promise<ContainerDocumentObjectSyncState> {
  const response = await client.dispatch({
    localId,
    method: "loadDocumentSyncState",
  });
  return response.kind === "documentSyncState"
    ? mapEngineDocumentSyncState(response.state)
    : syncedContainerDocumentObjectSyncState;
}

export async function confirmEngineHeldPlace(
  client: EngineClient,
  input: Parameters<ContainerDocumentQueries["confirmHeldPlace"]>[0],
): Promise<boolean> {
  const appKind =
    input.objectKind === "container"
      ? "container-metadata"
      : input.objectKind === "document"
        ? "documents"
        : null;
  if (appKind === null) return false;
  const response = await client.dispatch({
    input: {
      appKind,
      heldPath: input.heldPath,
      localId: input.localId,
    },
    method: "confirmHeldPlace",
  });
  if (response.kind !== "heldPlaceConfirmed" || !response.result.confirmed) {
    return false;
  }
  void client
    .dispatch({ method: "syncNow", resetBackoff: true })
    .catch(() => undefined);
  return true;
}
