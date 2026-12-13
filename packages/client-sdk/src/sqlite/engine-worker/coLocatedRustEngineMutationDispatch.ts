import type {
  AsyncEngineHost,
  EngineDomainMethods,
  EngineMutationMethods,
  EngineWasmSyncMethods,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineMutationCommand,
  CoLocatedRustEngineMutationResultPayload,
} from "./coLocatedRustEngineMutationProtocol";
import { kickActiveSyncAfterWrite } from "./coLocatedRustSyncDispatch";
import type { CoLocatedRustSyncEffectRunner } from "./coLocatedRustSyncRunner";

export type MutationDispatchResult =
  | CoLocatedRustEngineMutationResultPayload
  | { readonly kind: "syncStatus"; readonly status: EngineWasmSyncStatus };

type MutationAndSyncMethods = EngineMutationMethods & EngineWasmSyncMethods;
type DispatchMode = "sync" | "async";
type ModeValue<M extends DispatchMode, T> = M extends "async" ? Promise<T> : T;
type EngineForMode<M extends DispatchMode> = {
  readonly [K in keyof MutationAndSyncMethods]: (
    ...args: Parameters<MutationAndSyncMethods[K]>
  ) => ModeValue<M, ReturnType<MutationAndSyncMethods[K]>>;
};
type ModeChain<M extends DispatchMode> = <A, B>(
  val: ModeValue<M, A>,
  next: (resolved: A) => ModeValue<M, B>,
) => ModeValue<M, B>;
type MutationFinisher<M extends DispatchMode> = <T>(
  val: ModeValue<M, T>,
  wrap: (resolved: T) => MutationDispatchResult,
) => ModeValue<M, MutationDispatchResult>;

const finishSync: MutationFinisher<"sync"> = (value, wrap) => wrap(value);
const finishAsync: MutationFinisher<"async"> = async (value, wrap) =>
  wrap(await value);
const chainSync: ModeChain<"sync"> = (value, next) => next(value);
const chainAsync: ModeChain<"async"> = async (value, next) => next(await value);

type SyncKickFn<M extends DispatchMode> = () => ModeValue<M, void>;

type ContainerMutationSubCommand = Extract<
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
      | "emptyTrash";
  }
>;

type DocSeedSyncSubCommand = Exclude<
  CoLocatedRustEngineMutationCommand,
  ContainerMutationSubCommand
>;

function dispatchContainerMutationShared<M extends DispatchMode>(
  engine: EngineForMode<M>,
  request: ContainerMutationSubCommand,
  chain: ModeChain<M>,
  finish: MutationFinisher<M>,
  kickSync: SyncKickFn<M>,
  noop: ModeValue<M, void>,
  applyStatus: (status: EngineWasmSyncStatus) => void,
): ModeValue<M, MutationDispatchResult> {
  switch (request.method) {
    case "createChildContainer":
      return chain(engine.createChildContainer(request.params), (result) =>
        finish(result.intentEnqueued ? kickSync() : noop, () => ({
          kind: "childContainerCreated",
          result,
        })),
      );
    case "ensureSystemContainer":
      return chain(engine.ensureSystemContainer(request.params), (result) =>
        finish(
          result.intentEnqueued || !result.created ? kickSync() : noop,
          () => ({
            kind: "systemContainerEnsured",
            result,
          }),
        ),
      );
    case "renameContainer":
      return chain(engine.renameContainer(request.params), (result) =>
        finish(kickSync(), () => ({
          kind: "containerMetadataUpdated",
          result,
        })),
      );
    case "setContainerIcon":
      return chain(engine.setContainerIcon(request.params), (result) =>
        finish(kickSync(), () => ({
          kind: "containerMetadataUpdated",
          result,
        })),
      );
    case "moveContainer":
      return chain(
        engine.moveContainer(request.containerId, request.targetParentId),
        (result) =>
          finish(result.intentEnqueued ? kickSync() : noop, () => ({
            kind: "containerMoved",
            result,
          })),
      );
    case "cancelContainerMove":
      return finish(engine.cancelContainerMove(request.containerId), (res) => ({
        kind: "containerMoveCancelled",
        result: res,
      }));
    case "discardBlockedContainerCreate":
      return finish(
        engine.discardBlockedContainerCreate(request.containerId),
        (result) => ({ kind: "blockedContainerCreateDiscarded", result }),
      );
    case "deleteContainer":
      return finish(
        engine.deleteContainer(request.containerId, request.requiredAncestorId),
        (result) => {
          if (result.mode === "remote") {
            applyStatus(result.syncStatus);
          }
          return { kind: "containerDeleted", result };
        },
      );
    case "purgeContainer":
      return finish(engine.purgeContainer(request.containerId), (result) => {
        if (result.mode === "remote") {
          applyStatus(result.syncStatus);
        }
        return { kind: "containerPurged", result };
      });
    case "emptyTrash":
      return finish(engine.emptyTrash(request.trashContainerId), (result) => {
        if (result.mode === "remote") {
          applyStatus(result.syncStatus);
        }
        return { kind: "containerPurged", result };
      });
  }
}

function dispatchDocSeedSyncShared<M extends DispatchMode>(
  engine: EngineForMode<M>,
  request: DocSeedSyncSubCommand,
  chain: ModeChain<M>,
  finish: MutationFinisher<M>,
  kickSync: SyncKickFn<M>,
  noop: ModeValue<M, void>,
  applyStatus: (status: EngineWasmSyncStatus) => void,
): ModeValue<M, MutationDispatchResult> {
  switch (request.method) {
    case "relinkDocument":
      return chain(engine.relinkDocument(request.params), (result) =>
        finish(result.intentEnqueued ? kickSync() : noop, () => ({
          kind: "documentRelinked",
          result,
        })),
      );
    case "restoreDocumentContent":
      return chain(engine.restoreDocumentContent(request.params), (result) =>
        finish(result.changed ? kickSync() : noop, () => ({
          kind: "documentContentRestored",
          result,
        })),
      );
    case "syncRefreshRootLane":
      return finish(engine.syncRefreshRootLane(request.options), (status) => {
        applyStatus(status);
        return { kind: "syncStatus", status };
      });
    case "seedLocalContinuity":
      return finish(engine.seedLocalContinuity(request.params), (result) => ({
        kind: "localContinuitySeeded",
        result,
      }));
    case "seedLocalSyncRefusals":
      return finish(engine.seedLocalSyncRefusals(request.params), (result) => ({
        kind: "localSyncRefusalsSeeded",
        result,
      }));
    case "seedVerifyLocal":
      return finish(engine.seedVerifyLocal(request.params), (result) => ({
        kind: "localSeedVerified",
        result,
      }));
  }
}

function dispatchMutationShared<M extends DispatchMode>(
  engine: EngineForMode<M>,
  request: CoLocatedRustEngineMutationCommand,
  chain: ModeChain<M>,
  finish: MutationFinisher<M>,
  kickSync: SyncKickFn<M>,
  noop: ModeValue<M, void>,
  applyStatus: (status: EngineWasmSyncStatus) => void,
): ModeValue<M, MutationDispatchResult> {
  switch (request.method) {
    case "relinkDocument":
    case "restoreDocumentContent":
    case "syncRefreshRootLane":
    case "seedLocalContinuity":
    case "seedLocalSyncRefusals":
    case "seedVerifyLocal":
      return dispatchDocSeedSyncShared(
        engine,
        request,
        chain,
        finish,
        kickSync,
        noop,
        applyStatus,
      );
    default:
      return dispatchContainerMutationShared(
        engine,
        request,
        chain,
        finish,
        kickSync,
        noop,
        applyStatus,
      );
  }
}

export function dispatchMutationEngineCommand(
  engine: EngineDomainMethods & EngineWasmSyncMethods,
  request: CoLocatedRustEngineMutationCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
): MutationDispatchResult {
  return dispatchMutationShared<"sync">(
    engine,
    request,
    chainSync,
    finishSync,
    () => {
      kickActiveSyncAfterWrite(engine, syncRunner);
    },
    undefined,
    (status) => {
      syncRunner?.applyStatus(status);
    },
  );
}

export function dispatchAsyncMutationEngineShared(
  engine: AsyncEngineHost,
  request: CoLocatedRustEngineMutationCommand,
  kickAsyncSync: () => Promise<void>,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
): Promise<MutationDispatchResult> {
  return dispatchMutationShared<"async">(
    engine,
    request,
    chainAsync,
    finishAsync,
    kickAsyncSync,
    Promise.resolve(),
    (status) => {
      if (!isClosed?.()) {
        syncRunner?.applyStatus(status);
      }
    },
  );
}
