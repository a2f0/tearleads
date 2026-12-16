import type { EngineDomainMethods } from "./engineCommandTypes";
import { createEngineMutationMethods } from "./engineMutationMethods";
import { createEngineProtoMethods } from "./engineProtoMethods";
import { decodeSliceSnapshot } from "./engineSliceDecoders";
import type {
  EngineSliceId,
  EngineSliceMethods,
  EngineSliceParamsMap,
  EngineSliceSnapshot,
} from "./engineSliceTypes";
import { createEngineWorkflowMethods } from "./engineWorkflowMethods";
import type { CoreWasmTransport } from "./transport";

type EngineCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Record<string, unknown>;

export function createEngineDomainMethods(
  callJson: EngineCallJson,
  runtimePeerSeed: string,
  protoTransport: CoreWasmTransport,
): EngineDomainMethods & EngineSliceMethods {
  return {
    ...createEngineMutationMethods(callJson),
    ...createEngineWorkflowMethods(callJson),
    getSliceSnapshot<K extends EngineSliceId>(
      slice: K,
      params?: EngineSliceParamsMap[K],
    ): EngineSliceSnapshot<K> {
      return decodeSliceSnapshot(
        slice,
        callJson("getSliceSnapshot", {
          slice,
          ...(params !== undefined ? { params: { ...params } } : {}),
        }),
      );
    },
    ...createEngineProtoMethods(protoTransport, runtimePeerSeed),
  };
}
