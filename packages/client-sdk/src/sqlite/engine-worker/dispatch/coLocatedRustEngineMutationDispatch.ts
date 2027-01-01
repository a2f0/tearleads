import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineMutationCommand,
  CoLocatedRustEngineMutationResultPayload,
  ContainerMutationCommand,
  DeletionCommand,
} from "../protocol/coLocatedRustEngineMutationProtocol";
import {
  type DispatchEngineHost,
  editFolderThenKickAfterWrite,
} from "./coLocatedRustDispatchSync";
import { answer, pickDefined } from "./commandAnswers";

export function assertLocalSeedingAllowed(
  method: string,
  allowLocalSeeding: boolean | undefined,
): void {
  if (
    (method === "seedLocalContinuity" || method === "seedLocalSyncRefusals") &&
    allowLocalSeeding !== true
  ) {
    throw new Error(
      `Local seeding command '${method}' is disabled on this engine transport; opt in via allowLocalSeeding: true.`,
    );
  }
}

export type MutationDispatchResult =
  | CoLocatedRustEngineMutationResultPayload
  | { readonly kind: "syncStatus"; readonly status: EngineWasmSyncStatus };

type KickAsyncSync = () => Promise<void>;
type ApplySyncStatus = (status: EngineWasmSyncStatus) => void;

async function kickAndWrap<T>(
  call: Promise<T> | T,
  shouldKick: (result: T) => boolean,
  kickAsyncSync: KickAsyncSync,
  wrap: (result: T) => MutationDispatchResult,
): Promise<MutationDispatchResult> {
  // A move that is taken back leaves no entry, but releases what waited for it.
  const result = await call;
  if (shouldKick(result)) {
    await kickAsyncSync();
  }
  return wrap(result);
}

async function mapWithRemoteStatus<
  T extends
    | { readonly mode: "local" }
    | { readonly mode: "remote"; readonly syncStatus: EngineWasmSyncStatus },
>(
  call: Promise<T> | T,
  applyStatus: ApplySyncStatus,
  wrap: (result: T) => MutationDispatchResult,
): Promise<MutationDispatchResult> {
  const result = await call;
  if (result.mode === "remote") {
    applyStatus(result.syncStatus);
  }
  return wrap(result);
}

async function dispatchDeletePurgeMutation(
  engine: DispatchEngineHost,
  request: DeletionCommand,
  applyStatus: ApplySyncStatus,
): Promise<MutationDispatchResult> {
  switch (request.method) {
    case "deleteContainer":
      return mapWithRemoteStatus(
        engine.deleteContainer(request.containerId, request.requiredAncestorId),
        applyStatus,
        (result) => answer("containerDeleted", result),
      );
    case "purgeContainer":
      return mapWithRemoteStatus(
        engine.purgeContainer(request.containerId, request.continuation),
        applyStatus,
        (result) => answer("containerPurged", result),
      );
    case "emptyTrash":
      return mapWithRemoteStatus(
        engine.emptyTrash(request.trashContainerId, request.continuation),
        applyStatus,
        (result) => answer("containerPurged", result),
      );
    case "purgeDocument": {
      const expected = pickDefined(
        request,
        "expectedContainerId",
        "expectedTrashId",
      );
      return mapWithRemoteStatus(
        engine.purgeDocument(
          request.localId,
          request.documentId,
          Object.keys(expected).length > 0 ? expected : undefined,
        ),
        applyStatus,
        (result) => answer("documentPurged", result),
      );
    }
  }
}

async function dispatchContainerMutation(
  engine: DispatchEngineHost,
  request: ContainerMutationCommand | DeletionCommand,
  kickAsyncSync: KickAsyncSync,
  applyStatus: ApplySyncStatus,
): Promise<MutationDispatchResult> {
  switch (request.method) {
    case "createChildContainer":
      return kickAndWrap(
        engine.createChildContainer(request.params),
        (r) => r.intentEnqueued,
        kickAsyncSync,
        (result) => answer("childContainerCreated", result),
      );
    case "ensureSystemContainer":
      return kickAndWrap(
        engine.ensureSystemContainer(request.params),
        (r) =>
          r.intentEnqueued ||
          r.promoted ||
          r.metadataUpdated ||
          r.documentsMoved,
        kickAsyncSync,
        (result) => answer("systemContainerEnsured", result),
      );
    case "renameContainer":
      return answer(
        "containerMetadataUpdated",
        await editFolderThenKickAfterWrite(kickAsyncSync, () =>
          engine.renameContainer(request.params),
        ),
      );
    case "setContainerIcon":
      return answer(
        "containerMetadataUpdated",
        await editFolderThenKickAfterWrite(kickAsyncSync, () =>
          engine.setContainerIcon(request.params),
        ),
      );
    case "moveContainer":
      return kickAndWrap(
        engine.moveContainer(request.containerId, request.targetParentId),
        (r) => r.moved || r.intentEnqueued,
        kickAsyncSync,
        (result) => answer("containerMoved", result),
      );
    case "cancelContainerMove":
      return kickAndWrap(
        engine.cancelContainerMove(request.containerId),
        (r) => r.cancelled,
        kickAsyncSync,
        (result) => answer("containerMoveCancelled", result),
      );
    case "discardBlockedContainerCreate":
      return answer(
        "blockedContainerCreateDiscarded",
        await engine.discardBlockedContainerCreate(request.containerId),
      );
    default:
      return dispatchDeletePurgeMutation(engine, request, applyStatus);
  }
}

export async function dispatchAsyncMutationEngineShared(
  engine: DispatchEngineHost,
  request: CoLocatedRustEngineMutationCommand,
  kickAsyncSync: KickAsyncSync,
  applyStatus: ApplySyncStatus,
): Promise<MutationDispatchResult> {
  switch (request.method) {
    case "copyDocument":
      return kickAndWrap(
        engine.copyDocument(request.params),
        () => true,
        kickAsyncSync,
        (result) => answer("documentCopied", result),
      );
    case "relinkDocument":
      return kickAndWrap(
        engine.relinkDocument(request.params),
        (r) => r.changed || r.intentEnqueued,
        kickAsyncSync,
        (result) => answer("documentRelinked", result),
      );
    case "restoreDocumentContent":
      return kickAndWrap(
        engine.restoreDocumentContent(request.params),
        (r) => r.changed,
        kickAsyncSync,
        (result) => answer("documentContentRestored", result),
      );
    case "syncRefreshRootLane": {
      const status = await engine.syncRefreshRootLane(request.options);
      applyStatus(status);
      return { kind: "syncStatus", status };
    }
    case "seedLocalContinuity":
      return answer(
        "localContinuitySeeded",
        await engine.seedLocalContinuity(request.params),
      );
    case "seedLocalSyncRefusals":
      return answer(
        "localSyncRefusalsSeeded",
        await engine.seedLocalSyncRefusals(request.params),
      );
    case "seedVerifyLocal":
      return answer(
        "localSeedVerified",
        await engine.seedVerifyLocal(request.params),
      );
    default:
      return dispatchContainerMutation(
        engine,
        request,
        kickAsyncSync,
        applyStatus,
      );
  }
}
