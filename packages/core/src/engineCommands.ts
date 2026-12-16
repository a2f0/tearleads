import {
  decodeContacts,
  decodeEnrollment,
  decodeIncidents,
  decodeIntents,
  decodeNotices,
  decodeOrgReadModel,
  decodeOrgSyncPauses,
  decodeRecordedIncident,
} from "./engineCommandDecoders";
import type {
  EngineDomainMethods,
  EngineRecordSecurityIncidentInput,
} from "./engineCommandTypes";
import { createEngineMutationMethods } from "./engineMutationMethods";
import { createEngineProtoMethods } from "./engineProtoMethods";
import { createEngineQueryMethods } from "./engineQueryMethods";
import { decodeSliceSnapshot } from "./engineSliceDecoders";
import type {
  EngineSliceId,
  EngineSliceMethods,
  EngineSliceParamsMap,
  EngineSliceSnapshot,
} from "./engineSliceTypes";
import {
  decodeCalendarItems,
  decodeStringArray,
  reqBoolean,
  reqNumber,
  reqString,
} from "./engineWasmDecoders";
import { createEngineWorkflowMethods } from "./engineWorkflowMethods";
import type { CoreWasmTransport } from "./transport";

type EngineCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Record<string, unknown>;

function createProjectionQueryMethods(callJson: EngineCallJson) {
  return {
    listContacts(containerId?: string, limit?: number) {
      return decodeContacts(
        callJson("listContacts", {
          ...(containerId !== undefined ? { containerId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
    },
    queryCalendar(startDate: string, endDate: string) {
      return decodeCalendarItems(
        callJson("queryCalendar", { endDate, startDate }),
      );
    },
    searchDocuments(query: string, limit?: number) {
      return decodeStringArray(
        callJson("searchDocuments", {
          query,
          ...(limit !== undefined ? { limit } : {}),
        }),
        "localIds",
        "searchDocuments",
      );
    },
  };
}

function createOrgAndRuntimeMethods(callJson: EngineCallJson) {
  return {
    getDeviceEnrollment(identityTrustDomain: string, userId: string) {
      return decodeEnrollment(
        callJson("getDeviceEnrollment", { identityTrustDomain, userId }),
      );
    },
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
    getOrgReadModel(organizationId: string, requesterUserId?: string) {
      return decodeOrgReadModel(
        callJson("getOrgReadModel", {
          organizationId,
          ...(requesterUserId !== undefined ? { requesterUserId } : {}),
        }),
      );
    },
    listLocalIntents(options?: {
      readonly lane?: string;
      readonly status?: string;
      readonly limit?: number;
    }) {
      return decodeIntents(
        callJson("listLocalIntents", options ? { ...options } : {}),
      );
    },
    listLocalSyncNotices() {
      return decodeNotices(callJson("listLocalSyncNotices", {}));
    },
    listOrgSyncPauses() {
      return decodeOrgSyncPauses(callJson("listOrgSyncPauses", {}));
    },
    listSecurityIncidents(limit?: number) {
      return decodeIncidents(
        callJson("listSecurityIncidents", limit !== undefined ? { limit } : {}),
      );
    },
    recordSecurityIncident(input: EngineRecordSecurityIncidentInput) {
      return decodeRecordedIncident(
        callJson("recordSecurityIncident", { ...input }),
      );
    },
    setOrgSyncPause(
      organizationId: string,
      paused: boolean,
      resumeNonce?: string,
    ) {
      const res = callJson("setOrgSyncPause", {
        organizationId,
        paused,
        ...(resumeNonce !== undefined ? { resumeNonce } : {}),
      });
      return {
        organizationId: reqString(res, "organizationId", "setOrgSyncPause"),
        paused: reqBoolean(res, "paused", "setOrgSyncPause"),
        pausedCount: reqNumber(res, "pausedCount", "setOrgSyncPause"),
      };
    },
  };
}

export function createEngineDomainMethods(
  callJson: EngineCallJson,
  runtimePeerSeed: string,
  protoTransport: CoreWasmTransport,
): EngineDomainMethods & EngineSliceMethods {
  return {
    ...createEngineMutationMethods(callJson),
    ...createEngineQueryMethods(callJson),
    ...createEngineWorkflowMethods(callJson),
    ...createOrgAndRuntimeMethods(callJson),
    ...createProjectionQueryMethods(callJson),
    ...createEngineProtoMethods(protoTransport, runtimePeerSeed),
  };
}
