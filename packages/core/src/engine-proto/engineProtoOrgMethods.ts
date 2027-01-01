import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import {
  buildAbandonPolicyJournalRequest,
  buildDiscardUnreadablePolicyJournalRequest,
  buildGetPolicyJournalStatusRequest,
  mapOrgDeviceDataUsageResponse,
  mapPolicyJournalStatusResponse,
} from "./engineProtoOrgJournalMappers";
import {
  buildGetOrganizationRootRequest,
  buildLimitOnlyRequest,
  buildListLocalIntentsRequest,
  buildRecordSecurityIncidentRequest,
  buildResolveDisplayIdentitiesRequest,
  buildSetIdentityAccountBindingRequest,
  mapDeviceEnrollment,
  mapIdentityAccountBindingResponse,
  mapLocalIntent,
  mapLocalOrganizationsResponse,
  mapLocalSyncNotice,
  mapOrganizationRootResponse,
  mapOrgReadModelResponse,
  mapOrgSyncPausesResponse,
  mapResolveDisplayIdentitiesResponse,
  mapSecurityIncident,
} from "./engineProtoOrgMappers";
import {
  buildGetLocalPolicyHistoryPageRequest,
  mapLocalPolicyHistoryPageResponse,
} from "./engineProtoPolicyHistoryMappers";
import { createServiceRpcBinder } from "./engineProtoRpc";

type OrgReadMethodKey =
  | "getBoundUserId"
  | "getDeviceEnrollment"
  | "getLocalPolicyHistoryPage"
  | "getOrganizationRoot"
  | "getOrgReadModel"
  | "getPolicyJournalStatus"
  | "listLocalIntents"
  | "listLocalOrganizations"
  | "listLocalSyncNotices"
  | "listOrgSyncPauses"
  | "listSecurityIncidents"
  | "measureOrgDeviceDataUsage"
  | "resolveDisplayIdentities";

type OrgWriteMethodKey =
  | "abandonPolicyJournal"
  | "discardUnreadablePolicyJournal"
  | "recordSecurityIncident"
  | "setIdentityAccountBinding"
  | "setOrgSyncPause";

export type EngineProtoOrgMethodKey = OrgReadMethodKey | OrgWriteMethodKey;

type SyncOrgProtoMethods = Pick<EngineDomainMethods, EngineProtoOrgMethodKey>;

function buildSetOrgSyncPauseRequest(
  organizationId: string,
  paused: boolean,
  resumeNonce: string | undefined,
) {
  return {
    organizationId,
    paused,
    ...(resumeNonce !== undefined ? { resumeNonce } : {}),
  };
}

function mapSetOrgSyncPauseResponse(res: {
  organizationId: string;
  paused: boolean;
  pausedCount: bigint;
}) {
  return {
    organizationId: res.organizationId,
    paused: res.paused,
    pausedCount: Number(res.pausedCount),
  };
}

export function createOrgProtoBindings() {
  const org = createServiceRpcBinder("org");
  return org.bind<SyncOrgProtoMethods>()({
    abandonPolicyJournal: [
      buildAbandonPolicyJournalRequest,
      (res) => ({ abandoned: res.abandoned }),
    ],
    discardUnreadablePolicyJournal: [
      buildDiscardUnreadablePolicyJournalRequest,
      (res) => ({ discarded: res.discarded }),
    ],
    getBoundUserId: [
      (identityTrustDomain, signingKeyFingerprint) => ({
        identityTrustDomain,
        signingKeyFingerprint,
      }),
      (res) => res.userId ?? null,
    ],
    getDeviceEnrollment: [
      (identityTrustDomain, userId) => ({ identityTrustDomain, userId }),
      (res) => (res.enrollment ? mapDeviceEnrollment(res.enrollment) : null),
    ],
    getLocalPolicyHistoryPage: [
      buildGetLocalPolicyHistoryPageRequest,
      mapLocalPolicyHistoryPageResponse,
    ],
    getOrgReadModel: [
      (organizationId, requesterUserId) => ({
        organizationId,
        ...(requesterUserId !== undefined ? { requesterUserId } : {}),
      }),
      mapOrgReadModelResponse,
    ],
    getOrganizationRoot: [
      buildGetOrganizationRootRequest,
      mapOrganizationRootResponse,
    ],
    getPolicyJournalStatus: [
      buildGetPolicyJournalStatusRequest,
      mapPolicyJournalStatusResponse,
    ],
    listLocalIntents: [
      buildListLocalIntentsRequest,
      (res) => res.intents.map(mapLocalIntent),
    ],
    listLocalOrganizations: [() => ({}), mapLocalOrganizationsResponse],
    listLocalSyncNotices: [
      () => ({}),
      (res) => res.notices.map(mapLocalSyncNotice),
    ],
    listOrgSyncPauses: [() => ({}), mapOrgSyncPausesResponse],
    listSecurityIncidents: [
      buildLimitOnlyRequest,
      (res) => res.incidents.map(mapSecurityIncident),
    ],
    measureOrgDeviceDataUsage: [
      (organizationId) => ({ organizationId }),
      mapOrgDeviceDataUsageResponse,
    ],
    recordSecurityIncident: [
      buildRecordSecurityIncidentRequest,
      (res) => (res.incident ? mapSecurityIncident(res.incident) : null),
    ],
    resolveDisplayIdentities: [
      buildResolveDisplayIdentitiesRequest,
      mapResolveDisplayIdentitiesResponse,
    ],
    setIdentityAccountBinding: [
      buildSetIdentityAccountBindingRequest,
      mapIdentityAccountBindingResponse,
    ],
    setOrgSyncPause: [buildSetOrgSyncPauseRequest, mapSetOrgSyncPauseResponse],
  });
}
