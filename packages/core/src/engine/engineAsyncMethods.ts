import { createAsyncEngineProtoMethods } from "../engine-proto/engineProtoMethods";
import type { EngineWasmSyncMethods } from "../engine-wasm/engineWasmSyncTypes";
import type { AsyncifyMethods, CoreAsyncTransport } from "../transport";
import type { EngineDomainMethods } from "./engineCommandTypes";
import type {
  EngineSliceId,
  EngineSliceMethods,
  EngineSliceParamsMap,
  EngineSliceSnapshot,
} from "./engineSliceTypes";

export interface AsyncEngineSliceMethods {
  listSliceRevisions(): Promise<
    ReturnType<EngineSliceMethods["listSliceRevisions"]>
  >;
  getSliceSnapshot<K extends EngineSliceId>(
    slice: K,
    params?: EngineSliceParamsMap[K],
  ): Promise<EngineSliceSnapshot<K>>;
}

export type AsyncEngineHost = AsyncifyMethods<EngineDomainMethods> &
  AsyncEngineSliceMethods &
  AsyncifyMethods<EngineWasmSyncMethods> & {
    protoTransport(): CoreAsyncTransport;
  };

/**
 * Creates a full async stateful engine host over a binary Protobuf
 * {@link CoreAsyncTransport} (used by remote bridges such as Electrobun and
 * Capacitor over `tearleads_native_engine_proto_call`).
 */
export function createAsyncEngineHost(
  protoTransport: CoreAsyncTransport,
  runtimePeerSeed?: string,
): AsyncEngineHost {
  const peerSeed =
    runtimePeerSeed && runtimePeerSeed.length > 0
      ? runtimePeerSeed
      : crypto.randomUUID();
  return {
    ...createAsyncEngineProtoMethods(protoTransport, peerSeed),
    protoTransport: () => protoTransport,
  };
}
