import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import type { AsyncifyMethods } from "../transport";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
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
type AsyncOrgProtoMethods = AsyncifyMethods<SyncOrgProtoMethods>;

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

function createOrgReadMethods(
  clients: EngineProtoClients,
): Pick<EngineDomainMethods, OrgReadMethodKey> {
  return {
    getBoundUserId(identityTrustDomain, signingKeyFingerprint) {
      return (
        clients.org.getBoundUserId({
          identityTrustDomain,
          signingKeyFingerprint,
        }).userId ?? null
      );
    },
    getDeviceEnrollment(identityTrustDomain, userId) {
      const res = clients.org.getDeviceEnrollment({
        identityTrustDomain,
        userId,
      });
      return res.enrollment ? mapDeviceEnrollment(res.enrollment) : null;
    },
    getLocalPolicyHistoryPage(input) {
      return mapLocalPolicyHistoryPageResponse(
        clients.org.getLocalPolicyHistoryPage(
          buildGetLocalPolicyHistoryPageRequest(input),
        ),
      );
    },
    getOrganizationRoot(input) {
      return mapOrganizationRootResponse(
        clients.org.getOrganizationRoot(buildGetOrganizationRootRequest(input)),
      );
    },
    getOrgReadModel(organizationId, requesterUserId) {
      return mapOrgReadModelResponse(
        clients.org.getOrgReadModel({
          organizationId,
          ...(requesterUserId !== undefined ? { requesterUserId } : {}),
        }),
      );
    },
    getPolicyJournalStatus(scope, signingPublicKeyBase64) {
      return mapPolicyJournalStatusResponse(
        clients.org.getPolicyJournalStatus(
          buildGetPolicyJournalStatusRequest(scope, signingPublicKeyBase64),
        ),
      );
    },
    listLocalIntents(options) {
      return clients.org
        .listLocalIntents(buildListLocalIntentsRequest(options))
        .intents.map(mapLocalIntent);
    },
    listLocalOrganizations() {
      return mapLocalOrganizationsResponse(
        clients.org.listLocalOrganizations({}),
      );
    },
    listLocalSyncNotices() {
      return clients.org
        .listLocalSyncNotices({})
        .notices.map(mapLocalSyncNotice);
    },
    listOrgSyncPauses() {
      return mapOrgSyncPausesResponse(clients.org.listOrgSyncPauses({}));
    },
    listSecurityIncidents(limit) {
      return clients.org
        .listSecurityIncidents(buildLimitOnlyRequest(limit))
        .incidents.map(mapSecurityIncident);
    },
    measureOrgDeviceDataUsage(organizationId) {
      return mapOrgDeviceDataUsageResponse(
        clients.org.measureOrgDeviceDataUsage({ organizationId }),
      );
    },
    resolveDisplayIdentities(input) {
      return mapResolveDisplayIdentitiesResponse(
        clients.org.resolveDisplayIdentities(
          buildResolveDisplayIdentitiesRequest(input),
        ),
      );
    },
  };
}

function createOrgWriteMethods(
  clients: EngineProtoClients,
): Pick<EngineDomainMethods, OrgWriteMethodKey> {
  return {
    abandonPolicyJournal(params) {
      const res = clients.org.abandonPolicyJournal(
        buildAbandonPolicyJournalRequest(params),
      );
      return { abandoned: res.abandoned };
    },
    discardUnreadablePolicyJournal(params) {
      const res = clients.org.discardUnreadablePolicyJournal(
        buildDiscardUnreadablePolicyJournalRequest(params),
      );
      return { discarded: res.discarded };
    },
    recordSecurityIncident(input) {
      const res = clients.org.recordSecurityIncident(
        buildRecordSecurityIncidentRequest(input),
      );
      return res.incident ? mapSecurityIncident(res.incident) : null;
    },
    setIdentityAccountBinding(input) {
      return mapIdentityAccountBindingResponse(
        clients.org.setIdentityAccountBinding(
          buildSetIdentityAccountBindingRequest(input),
        ),
      );
    },
    setOrgSyncPause(organizationId, paused, resumeNonce) {
      return mapSetOrgSyncPauseResponse(
        clients.org.setOrgSyncPause(
          buildSetOrgSyncPauseRequest(organizationId, paused, resumeNonce),
        ),
      );
    },
  };
}

export function createOrgProtoMethods(
  clients: EngineProtoClients,
): SyncOrgProtoMethods {
  return {
    ...createOrgReadMethods(clients),
    ...createOrgWriteMethods(clients),
  };
}

function createAsyncOrgReadMethods(
  clients: AsyncEngineProtoClients,
): AsyncifyMethods<Pick<EngineDomainMethods, OrgReadMethodKey>> {
  return {
    async getBoundUserId(identityTrustDomain, signingKeyFingerprint) {
      const res = await clients.org.getBoundUserId({
        identityTrustDomain,
        signingKeyFingerprint,
      });
      return res.userId ?? null;
    },
    async getDeviceEnrollment(identityTrustDomain, userId) {
      const res = await clients.org.getDeviceEnrollment({
        identityTrustDomain,
        userId,
      });
      return res.enrollment ? mapDeviceEnrollment(res.enrollment) : null;
    },
    async getLocalPolicyHistoryPage(input) {
      return mapLocalPolicyHistoryPageResponse(
        await clients.org.getLocalPolicyHistoryPage(
          buildGetLocalPolicyHistoryPageRequest(input),
        ),
      );
    },
    async getOrganizationRoot(input) {
      return mapOrganizationRootResponse(
        await clients.org.getOrganizationRoot(
          buildGetOrganizationRootRequest(input),
        ),
      );
    },
    async getOrgReadModel(organizationId, requesterUserId) {
      return mapOrgReadModelResponse(
        await clients.org.getOrgReadModel({
          organizationId,
          ...(requesterUserId !== undefined ? { requesterUserId } : {}),
        }),
      );
    },
    async getPolicyJournalStatus(scope, signingPublicKeyBase64) {
      return mapPolicyJournalStatusResponse(
        await clients.org.getPolicyJournalStatus(
          buildGetPolicyJournalStatusRequest(scope, signingPublicKeyBase64),
        ),
      );
    },
    async listLocalIntents(options) {
      const res = await clients.org.listLocalIntents(
        buildListLocalIntentsRequest(options),
      );
      return res.intents.map(mapLocalIntent);
    },
    async listLocalOrganizations() {
      return mapLocalOrganizationsResponse(
        await clients.org.listLocalOrganizations({}),
      );
    },
    async listLocalSyncNotices() {
      const res = await clients.org.listLocalSyncNotices({});
      return res.notices.map(mapLocalSyncNotice);
    },
    async listOrgSyncPauses() {
      return mapOrgSyncPausesResponse(await clients.org.listOrgSyncPauses({}));
    },
    async listSecurityIncidents(limit) {
      const res = await clients.org.listSecurityIncidents(
        buildLimitOnlyRequest(limit),
      );
      return res.incidents.map(mapSecurityIncident);
    },
    async measureOrgDeviceDataUsage(organizationId) {
      return mapOrgDeviceDataUsageResponse(
        await clients.org.measureOrgDeviceDataUsage({ organizationId }),
      );
    },
    async resolveDisplayIdentities(input) {
      return mapResolveDisplayIdentitiesResponse(
        await clients.org.resolveDisplayIdentities(
          buildResolveDisplayIdentitiesRequest(input),
        ),
      );
    },
  };
}

function createAsyncOrgWriteMethods(
  clients: AsyncEngineProtoClients,
): AsyncifyMethods<Pick<EngineDomainMethods, OrgWriteMethodKey>> {
  return {
    async abandonPolicyJournal(params) {
      const res = await clients.org.abandonPolicyJournal(
        buildAbandonPolicyJournalRequest(params),
      );
      return { abandoned: res.abandoned };
    },
    async discardUnreadablePolicyJournal(params) {
      const res = await clients.org.discardUnreadablePolicyJournal(
        buildDiscardUnreadablePolicyJournalRequest(params),
      );
      return { discarded: res.discarded };
    },
    async recordSecurityIncident(input) {
      const res = await clients.org.recordSecurityIncident(
        buildRecordSecurityIncidentRequest(input),
      );
      return res.incident ? mapSecurityIncident(res.incident) : null;
    },
    async setIdentityAccountBinding(input) {
      return mapIdentityAccountBindingResponse(
        await clients.org.setIdentityAccountBinding(
          buildSetIdentityAccountBindingRequest(input),
        ),
      );
    },
    async setOrgSyncPause(organizationId, paused, resumeNonce) {
      return mapSetOrgSyncPauseResponse(
        await clients.org.setOrgSyncPause(
          buildSetOrgSyncPauseRequest(organizationId, paused, resumeNonce),
        ),
      );
    },
  };
}

export function createAsyncOrgProtoMethods(
  clients: AsyncEngineProtoClients,
): AsyncOrgProtoMethods {
  return {
    ...createAsyncOrgReadMethods(clients),
    ...createAsyncOrgWriteMethods(clients),
  };
}
