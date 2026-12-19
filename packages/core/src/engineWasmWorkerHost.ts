import { mapSliceRevisionsResponse } from "./engineProtoSliceMappers";
import { createSyncProtoMethods } from "./engineProtoSyncMethods";
import type { EngineSliceRevisionEntry } from "./engineSliceTypes";
import { EngineWasmHostImpl } from "./engineWasmHostImpl";
import type { EngineWasmHostState } from "./engineWasmState";
import type { EngineWasmSyncMethods } from "./engineWasmSyncTypes";
import type {
  CreateEngineWasmHostOptions,
  EngineWasmVersionInfo,
} from "./engineWasmTypes";
import { createEngineSliceServiceClient } from "./generated/tearleads/engine/v1/slices_client";
import { createEngineSyncServiceClient } from "./generated/tearleads/engine/v1/sync_client";
import { createEngineSystemServiceClient } from "./generated/tearleads/engine/v1/system_client";

/** The sync calls a host makes itself to drive the engine's sync runtime. */
export type EngineWasmWorkerSyncMethods = Pick<
  EngineWasmSyncMethods,
  | "syncInit"
  | "syncSetSession"
  | "syncInstallCredentials"
  | "syncRequestCrawl"
  | "syncStep"
  | "syncDeliverHttpResponse"
  | "syncDeliverHttpError"
  | "syncOnWsOpen"
  | "syncOnWsFrame"
  | "syncOnWsClose"
  | "syncOnTimer"
  | "syncLogout"
  | "syncSetOnline"
  | "syncStatus"
>;

/**
 * `tearleads_engine_wasm.wasm` as the browser engine worker holds it: encoded
 * `RpcRequest` frames pass through {@link EngineWasmWorkerHost.callRawProto}
 * untouched, and the host itself encodes only the calls it makes on its own
 * account (the engine version, sync control, and sync effect delivery).
 */
export interface EngineWasmWorkerHost extends EngineWasmWorkerSyncMethods {
  /**
   * Runs one encoded `tearleads.core.v1.RpcRequest` and returns the encoded
   * `RpcResponse` in a buffer the caller owns. The host keeps no reference to
   * either buffer; the caller zeroes them.
   */
  callRawProto(requestBytes: Uint8Array): Uint8Array;
  version(): EngineWasmVersionInfo;
  listSliceRevisions(): ReadonlyArray<EngineSliceRevisionEntry>;
  dispose(): void;
  readonly state: EngineWasmHostState;
}

/**
 * Instantiates `tearleads_engine_wasm.wasm` for a host that forwards encoded
 * requests instead of building them, so its bundle carries the sync, slice
 * revision, and system messages but none of the other generated clients or
 * mappers. {@link createEngineWasmHost} is the same engine with every typed
 * method.
 */
export function createEngineWasmWorkerHost(
  options: CreateEngineWasmHostOptions,
): EngineWasmWorkerHost {
  const core = new EngineWasmHostImpl(options);
  const transport = core.protoTransport();
  const slices = createEngineSliceServiceClient(transport);
  const system = createEngineSystemServiceClient(transport);
  const sync = createSyncProtoMethods(
    { sync: createEngineSyncServiceClient(transport) },
    core.peerSeed,
  );
  return {
    callRawProto: (requestBytes) => core.callRawProto(requestBytes),
    dispose: () => core.dispose(),
    listSliceRevisions: () =>
      mapSliceRevisionsResponse(slices.listSliceRevisions({})),
    get state() {
      return core.state;
    },
    syncDeliverHttpError: sync.syncDeliverHttpError,
    syncDeliverHttpResponse: sync.syncDeliverHttpResponse,
    syncInit: sync.syncInit,
    syncInstallCredentials: sync.syncInstallCredentials,
    syncLogout: sync.syncLogout,
    syncOnTimer: sync.syncOnTimer,
    syncOnWsClose: sync.syncOnWsClose,
    syncOnWsFrame: sync.syncOnWsFrame,
    syncOnWsOpen: sync.syncOnWsOpen,
    syncRequestCrawl: sync.syncRequestCrawl,
    syncSetOnline: sync.syncSetOnline,
    syncSetSession: sync.syncSetSession,
    syncStatus: sync.syncStatus,
    syncStep: sync.syncStep,
    version() {
      const res = system.getVersion({});
      return {
        registeredKinds: [...res.registeredKinds],
        schemaVersion: res.schemaVersion,
        tableCount: res.tableCount,
        version: res.version,
      };
    },
  };
}
