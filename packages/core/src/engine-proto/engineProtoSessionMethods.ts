import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import { createServiceRpcBinder } from "./engineProtoRpc";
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

export function createSessionProtoBindings(runtimePeerSeed: string) {
  const sessions = createServiceRpcBinder("sessions");
  return sessions.bind<EngineSessionProtoMethods>()({
    applyDocumentSessionEdit: [
      buildApplyDocumentSessionEditRequest,
      (res) =>
        mapSessionSnapshotResponse(res.snapshot, "applyDocumentSessionEdit"),
    ],
    closeDocumentSession: [
      (localId, options) => ({
        discardUnsaved: options?.discardUnsaved === true,
        localId,
      }),
      (res) => ({
        closed: res.closed,
        discardedUnsavedEdits: res.discardedUnsavedEdits,
        localId: res.localId,
      }),
    ],
    inspectDocumentHistory: [
      buildInspectDocumentHistoryRequest,
      mapInspectDocumentHistoryResponse,
    ],
    openDocumentSession: [
      (params) => buildOpenDocumentSessionRequest(params, runtimePeerSeed),
      (res) => mapSessionSnapshotResponse(res.snapshot, "openDocumentSession"),
    ],
  });
}
