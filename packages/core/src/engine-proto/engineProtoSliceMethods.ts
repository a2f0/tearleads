import type {
  EngineSliceId,
  EngineSliceMethods,
  EngineSliceParamsMap,
  EngineSliceRevisionEntry,
  EngineSliceSnapshot,
} from "../engine/engineSliceTypes";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
import {
  buildGetSliceSnapshotRequest,
  mapGetSliceSnapshotResponse,
  mapSliceRevisionsResponse,
} from "./engineProtoSliceMappers";

export type EngineProtoSliceMethodKey =
  "getSliceSnapshot" | "listSliceRevisions";

export interface AsyncProtoSliceMethods {
  listSliceRevisions(): Promise<ReadonlyArray<EngineSliceRevisionEntry>>;
  getSliceSnapshot<K extends EngineSliceId>(
    slice: K,
    params?: EngineSliceParamsMap[K],
  ): Promise<EngineSliceSnapshot<K>>;
}

export function createSliceProtoMethods(
  clients: EngineProtoClients,
): EngineSliceMethods {
  return {
    getSliceSnapshot<K extends EngineSliceId>(
      slice: K,
      params?: EngineSliceParamsMap[K],
    ): EngineSliceSnapshot<K> {
      return mapGetSliceSnapshotResponse(
        slice,
        clients.slices.getSliceSnapshot(
          buildGetSliceSnapshotRequest(slice, params),
        ),
      );
    },
    listSliceRevisions() {
      return mapSliceRevisionsResponse(clients.slices.listSliceRevisions({}));
    },
  };
}

export function createAsyncSliceProtoMethods(
  clients: AsyncEngineProtoClients,
): AsyncProtoSliceMethods {
  return {
    async getSliceSnapshot<K extends EngineSliceId>(
      slice: K,
      params?: EngineSliceParamsMap[K],
    ): Promise<EngineSliceSnapshot<K>> {
      return mapGetSliceSnapshotResponse(
        slice,
        await clients.slices.getSliceSnapshot(
          buildGetSliceSnapshotRequest(slice, params),
        ),
      );
    },
    async listSliceRevisions() {
      return mapSliceRevisionsResponse(
        await clients.slices.listSliceRevisions({}),
      );
    },
  };
}
