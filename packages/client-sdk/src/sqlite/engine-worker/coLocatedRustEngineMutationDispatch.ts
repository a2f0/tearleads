import type {
  AsyncEngineHost,
  EngineDomainMethods,
  EngineMutationMethods,
  EngineWasmSyncMethods,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { editFolderThenKickAfterWrite } from "./coLocatedRustDispatchSync";
import type {
  CoLocatedRustEngineMutationCommand,
  CoLocatedRustEngineMutationResultPayload,
} from "./coLocatedRustEngineMutationProtocol";
import {
  editFolderThenKickSync,
  kickActiveSyncAfterWrite,
} from "./coLocatedRustSyncDispatch";
import type { CoLocatedRustSyncEffectRunner } from "./coLocatedRustSyncRunner";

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

type MutationAndSyncMethods = EngineMutationMethods & EngineWasmSyncMethods;
type ModeVal<M extends "sync" | "async", T> = M extends "async"
  ? Promise<T>
  : T;
type ModeEngine<M extends "sync" | "async"> = {
  readonly [K in keyof MutationAndSyncMethods]: (
    ...args: Parameters<MutationAndSyncMethods[K]>
  ) => ModeVal<M, ReturnType<MutationAndSyncMethods[K]>>;
};
interface MutationOps<M extends "sync" | "async"> {
  readonly chain: <A, B>(
    val: ModeVal<M, A>,
    next: (resolved: A) => ModeVal<M, B>,
  ) => ModeVal<M, B>;
  readonly map: <T>(
    val: ModeVal<M, T>,
    wrap: (resolved: T) => MutationDispatchResult,
  ) => ModeVal<M, MutationDispatchResult>;
  readonly editFolder: <T>(edit: () => ModeVal<M, T>) => ModeVal<M, T>;
  readonly kick: () => ModeVal<M, void>;
  readonly noop: ModeVal<M, void>;
  readonly applyStatus: (status: EngineWasmSyncStatus) => void;
}

function kickAndWrap<M extends "sync" | "async", T>(
  ops: MutationOps<M>,
  call: ModeVal<M, T>,
  shouldKick: (result: T) => boolean,
  wrap: (result: T) => MutationDispatchResult,
): ModeVal<M, MutationDispatchResult> {
  // A move that is taken back leaves no entry, but releases what waited for it.
  return ops.chain(call, (result) =>
    ops.map(shouldKick(result) ? ops.kick() : ops.noop, () => wrap(result)),
  );
}

function mapWithRemoteStatus<
  M extends "sync" | "async",
  T extends
    | { readonly mode: "local" }
    | { readonly mode: "remote"; readonly syncStatus: EngineWasmSyncStatus },
>(
  ops: MutationOps<M>,
  call: ModeVal<M, T>,
  wrap: (result: T) => MutationDispatchResult,
): ModeVal<M, MutationDispatchResult> {
  return ops.map(call, (result) => {
    if (result.mode === "remote") {
      ops.applyStatus(result.syncStatus);
    }
    return wrap(result);
  });
}

type ContainerMutationCommand = Extract<
  CoLocatedRustEngineMutationCommand,
  {
    readonly method:
      | "createChildContainer"
      | "ensureSystemContainer"
      | "renameContainer"
      | "setContainerIcon"
      | "moveContainer"
      | "cancelContainerMove"
      | "discardBlockedContainerCreate"
      | "deleteContainer"
      | "purgeContainer"
      | "emptyTrash"
      | "purgeDocument";
  }
>;

type DeletePurgeMutationCommand = Extract<
  ContainerMutationCommand,
  {
    readonly method:
      | "deleteContainer"
      | "purgeContainer"
      | "emptyTrash"
      | "purgeDocument";
  }
>;

function purgeDocumentOptions(
  request: Extract<
    DeletePurgeMutationCommand,
    { readonly method: "purgeDocument" }
  >,
) {
  if (
    request.expectedContainerId === undefined &&
    request.expectedTrashId === undefined
  ) {
    return undefined;
  }
  return {
    ...(request.expectedContainerId !== undefined
      ? { expectedContainerId: request.expectedContainerId }
      : {}),
    ...(request.expectedTrashId !== undefined
      ? { expectedTrashId: request.expectedTrashId }
      : {}),
  };
}

function dispatchDeletePurgeMutation<M extends "sync" | "async">(
  engine: ModeEngine<M>,
  request: DeletePurgeMutationCommand,
  ops: MutationOps<M>,
): ModeVal<M, MutationDispatchResult> {
  switch (request.method) {
    case "deleteContainer":
      return mapWithRemoteStatus(
        ops,
        engine.deleteContainer(request.containerId, request.requiredAncestorId),
        (result) => ({ kind: "containerDeleted", result }),
      );
    case "purgeContainer":
      return mapWithRemoteStatus(
        ops,
        engine.purgeContainer(request.containerId, request.continuation),
        (result) => ({ kind: "containerPurged", result }),
      );
    case "emptyTrash":
      return mapWithRemoteStatus(
        ops,
        engine.emptyTrash(request.trashContainerId, request.continuation),
        (result) => ({ kind: "containerPurged", result }),
      );
    case "purgeDocument":
      return mapWithRemoteStatus(
        ops,
        engine.purgeDocument(
          request.localId,
          request.documentId,
          purgeDocumentOptions(request),
        ),
        (result) => ({ kind: "documentPurged", result }),
      );
  }
}

function dispatchContainerMutation<M extends "sync" | "async">(
  engine: ModeEngine<M>,
  request: ContainerMutationCommand,
  ops: MutationOps<M>,
): ModeVal<M, MutationDispatchResult> {
  switch (request.method) {
    case "createChildContainer":
      return kickAndWrap(
        ops,
        engine.createChildContainer(request.params),
        (r) => r.intentEnqueued,
        (result) => ({ kind: "childContainerCreated", result }),
      );
    case "ensureSystemContainer":
      return kickAndWrap(
        ops,
        engine.ensureSystemContainer(request.params),
        (r) =>
          r.intentEnqueued ||
          r.promoted ||
          r.metadataUpdated ||
          r.documentsMoved,
        (result) => ({ kind: "systemContainerEnsured", result }),
      );
    case "renameContainer":
      return ops.map(
        ops.editFolder(() => engine.renameContainer(request.params)),
        (result) => ({ kind: "containerMetadataUpdated", result }),
      );
    case "setContainerIcon":
      return ops.map(
        ops.editFolder(() => engine.setContainerIcon(request.params)),
        (result) => ({ kind: "containerMetadataUpdated", result }),
      );
    case "moveContainer":
      return kickAndWrap(
        ops,
        engine.moveContainer(request.containerId, request.targetParentId),
        (r) => r.moved || r.intentEnqueued,
        (result) => ({ kind: "containerMoved", result }),
      );
    case "cancelContainerMove":
      return kickAndWrap(
        ops,
        engine.cancelContainerMove(request.containerId),
        (r) => r.cancelled,
        (result) => ({ kind: "containerMoveCancelled", result }),
      );
    case "discardBlockedContainerCreate":
      return ops.map(
        engine.discardBlockedContainerCreate(request.containerId),
        (result) => ({ kind: "blockedContainerCreateDiscarded", result }),
      );
    default:
      return dispatchDeletePurgeMutation(engine, request, ops);
  }
}

function dispatchMutationShared<M extends "sync" | "async">(
  engine: ModeEngine<M>,
  request: CoLocatedRustEngineMutationCommand,
  ops: MutationOps<M>,
): ModeVal<M, MutationDispatchResult> {
  switch (request.method) {
    case "copyDocument":
      return kickAndWrap(
        ops,
        engine.copyDocument(request.params),
        () => true,
        (result) => ({ kind: "documentCopied", result }),
      );
    case "relinkDocument":
      return kickAndWrap(
        ops,
        engine.relinkDocument(request.params),
        (r) => r.changed || r.intentEnqueued,
        (result) => ({ kind: "documentRelinked", result }),
      );
    case "restoreDocumentContent":
      return kickAndWrap(
        ops,
        engine.restoreDocumentContent(request.params),
        (r) => r.changed,
        (result) => ({ kind: "documentContentRestored", result }),
      );
    case "syncRefreshRootLane":
      return ops.map(engine.syncRefreshRootLane(request.options), (status) => {
        ops.applyStatus(status);
        return { kind: "syncStatus", status };
      });
    case "seedLocalContinuity":
      return ops.map(engine.seedLocalContinuity(request.params), (result) => ({
        kind: "localContinuitySeeded",
        result,
      }));
    case "seedLocalSyncRefusals":
      return ops.map(
        engine.seedLocalSyncRefusals(request.params),
        (result) => ({
          kind: "localSyncRefusalsSeeded",
          result,
        }),
      );
    case "seedVerifyLocal":
      return ops.map(engine.seedVerifyLocal(request.params), (result) => ({
        kind: "localSeedVerified",
        result,
      }));
    default:
      return dispatchContainerMutation(engine, request, ops);
  }
}

export function dispatchMutationEngineCommand(
  engine: EngineDomainMethods & EngineWasmSyncMethods,
  request: CoLocatedRustEngineMutationCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): MutationDispatchResult {
  return dispatchMutationShared<"sync">(engine, request, {
    chain: (val, next) => next(val),
    map: (val, wrap) => wrap(val),
    editFolder: (edit) => editFolderThenKickSync(engine, syncRunner, edit),
    kick: () => {
      kickActiveSyncAfterWrite(engine, syncRunner);
    },
    noop: undefined,
    applyStatus: (status) => {
      syncRunner?.applyStatus(status);
    },
  });
}

export function dispatchAsyncMutationEngineShared(
  engine: AsyncEngineHost,
  request: CoLocatedRustEngineMutationCommand,
  kickAsyncSync: () => Promise<void>,
  applyStatus: (status: EngineWasmSyncStatus) => void,
): Promise<MutationDispatchResult> {
  return dispatchMutationShared<"async">(engine, request, {
    chain: async (val, next) => next(await val),
    map: async (val, wrap) => wrap(await val),
    editFolder: (edit) => editFolderThenKickAfterWrite(kickAsyncSync, edit),
    kick: kickAsyncSync,
    noop: Promise.resolve(),
    applyStatus,
  });
}
