import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import type { AsyncifyMethods } from "../transport";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
import {
  buildApplyDocumentSessionEditRequest,
  buildInspectDocumentHistoryRequest,
  buildOpenDocumentSessionRequest,
  mapInspectDocumentHistoryResponse,
  mapSessionSnapshotResponse,
} from "./engineProtoSessionMappers";

export type EngineProtoSessionMethodKey =
  | "openDocumentSession"
  | "applyDocumentSessionEdit"
  | "closeDocumentSession"
  | "inspectDocumentHistory";

type EngineSessionProtoMethods = Pick<
  EngineDomainMethods,
  EngineProtoSessionMethodKey
>;

type AsyncSessionProtoMethods = AsyncifyMethods<EngineSessionProtoMethods>;

export function createSessionProtoMethods(
  clients: EngineProtoClients,
  runtimePeerSeed: string,
): EngineSessionProtoMethods {
  return {
    applyDocumentSessionEdit(params) {
      return mapSessionSnapshotResponse(
        clients.sessions.applyDocumentSessionEdit(
          buildApplyDocumentSessionEditRequest(params),
        ).snapshot,
        "applyDocumentSessionEdit",
      );
    },
    closeDocumentSession(localId, options) {
      const res = clients.sessions.closeDocumentSession({
        discardUnsaved: options?.discardUnsaved === true,
        localId,
      });
      return {
        closed: res.closed,
        discardedUnsavedEdits: res.discardedUnsavedEdits,
        localId: res.localId,
      };
    },
    inspectDocumentHistory(params) {
      return mapInspectDocumentHistoryResponse(
        clients.sessions.inspectDocumentHistory(
          buildInspectDocumentHistoryRequest(params),
        ),
      );
    },
    openDocumentSession(params) {
      return mapSessionSnapshotResponse(
        clients.sessions.openDocumentSession(
          buildOpenDocumentSessionRequest(params, runtimePeerSeed),
        ).snapshot,
        "openDocumentSession",
      );
    },
  };
}

export function createAsyncSessionProtoMethods(
  clients: AsyncEngineProtoClients,
  runtimePeerSeed: string,
): AsyncSessionProtoMethods {
  return {
    async applyDocumentSessionEdit(params) {
      return mapSessionSnapshotResponse(
        (
          await clients.sessions.applyDocumentSessionEdit(
            buildApplyDocumentSessionEditRequest(params),
          )
        ).snapshot,
        "applyDocumentSessionEdit",
      );
    },
    async closeDocumentSession(localId, options) {
      const res = await clients.sessions.closeDocumentSession({
        discardUnsaved: options?.discardUnsaved === true,
        localId,
      });
      return {
        closed: res.closed,
        discardedUnsavedEdits: res.discardedUnsavedEdits,
        localId: res.localId,
      };
    },
    async inspectDocumentHistory(params) {
      return mapInspectDocumentHistoryResponse(
        await clients.sessions.inspectDocumentHistory(
          buildInspectDocumentHistoryRequest(params),
        ),
      );
    },
    async openDocumentSession(params) {
      return mapSessionSnapshotResponse(
        (
          await clients.sessions.openDocumentSession(
            buildOpenDocumentSessionRequest(params, runtimePeerSeed),
          )
        ).snapshot,
        "openDocumentSession",
      );
    },
  };
}
