import type {
  EngineContactSummary,
  EngineDeviceEnrollmentSummary,
  EngineDocumentHistoryItem,
  EngineLocalIntentSummary,
  EngineLocalSyncNoticeSummary,
  EngineOrgReadModelResult,
  EngineOrgSyncPausesResult,
  EngineSecurityIncidentSummary,
} from "./engineCommandTypes";
import {
  asArray,
  asRecord,
  decodeStringArray,
  optStringOrNull,
  prop,
  reqBoolean,
  reqNumber,
  reqString,
} from "./engineWasmDecoders";
import type { EngineWasmContainerSummary } from "./engineWasmTypes";

export function decodeContainerSummary(
  raw: unknown,
): EngineWasmContainerSummary {
  const c = asRecord(raw, "container");
  return {
    displayName: optStringOrNull(c, "displayName", "container"),
    effectiveAccessLevel: reqString(c, "effectiveAccessLevel", "container"),
    id: reqString(c, "id", "container"),
    localUpdatedAt: reqString(c, "localUpdatedAt", "container"),
    organizationId: reqString(c, "organizationId", "container"),
    parentId: optStringOrNull(c, "parentId", "container"),
    rootLaneMember: reqBoolean(c, "rootLaneMember", "container"),
    systemSlot: optStringOrNull(c, "systemSlot", "container"),
  };
}

export function decodeHistoryItems(
  res: Record<string, unknown>,
): ReadonlyArray<EngineDocumentHistoryItem> {
  return asArray(prop(res, "updates"), "listDocumentHistory").map((entry) => {
    const u = asRecord(entry, "historyItem");
    const updateData = optStringOrNull(u, "updateData", "historyItem");
    return {
      createdAt: reqString(u, "createdAt", "historyItem"),
      id: reqString(u, "id", "historyItem"),
      origin: optStringOrNull(u, "origin", "historyItem"),
      rekeyCount: reqNumber(u, "rekeyCount", "historyItem"),
      status: reqString(u, "status", "historyItem"),
      ...(updateData !== null ? { updateData } : {}),
      updateId: optStringOrNull(u, "updateId", "historyItem"),
    };
  });
}

export function decodeContacts(
  res: Record<string, unknown>,
): ReadonlyArray<EngineContactSummary> {
  return asArray(prop(res, "contacts"), "listContacts").map((entry) => {
    const c = asRecord(entry, "contact");
    return {
      birthday: reqString(c, "birthday", "contact"),
      containerId: optStringOrNull(c, "containerId", "contact"),
      documentId: optStringOrNull(c, "documentId", "contact"),
      encapsulationPublicKey: optStringOrNull(
        c,
        "encapsulationPublicKey",
        "contact",
      ),
      firstName: reqString(c, "firstName", "contact"),
      isSelf: reqBoolean(c, "isSelf", "contact"),
      lastName: reqString(c, "lastName", "contact"),
      localId: reqString(c, "localId", "contact"),
      nickname: reqString(c, "nickname", "contact"),
      updatedAt: reqString(c, "updatedAt", "contact"),
      userId: optStringOrNull(c, "userId", "contact"),
    };
  });
}

export function decodeOrgReadModel(
  res: Record<string, unknown>,
): EngineOrgReadModelResult {
  const rawState = prop(res, "state");
  const rawUsage = prop(res, "dataUsage");
  return {
    appliedCursor: optStringOrNull(res, "appliedCursor", "getOrgReadModel"),
    dataUsage:
      rawUsage === null || rawUsage === undefined
        ? null
        : asRecord(rawUsage, "getOrgReadModel.dataUsage"),
    directoryUsers: asArray(
      prop(res, "directoryUsers"),
      "getOrgReadModel.directoryUsers",
    ).map((e) => asRecord(e, "directoryUser")),
    grants: asArray(prop(res, "grants"), "getOrgReadModel.grants").map((e) =>
      asRecord(e, "grant"),
    ),
    groupMembers: asArray(
      prop(res, "groupMembers"),
      "getOrgReadModel.groupMembers",
    ).map((e) => asRecord(e, "groupMember")),
    groups: asArray(prop(res, "groups"), "getOrgReadModel.groups").map((e) =>
      asRecord(e, "group"),
    ),
    organizationId: reqString(res, "organizationId", "getOrgReadModel"),
    paused: reqBoolean(res, "paused", "getOrgReadModel"),
    state:
      rawState === null || rawState === undefined
        ? null
        : asRecord(rawState, "getOrgReadModel.state"),
  };
}

export function decodeOrgSyncPauses(
  res: Record<string, unknown>,
): EngineOrgSyncPausesResult {
  const rawResets = asRecord(
    prop(res, "resumeResets"),
    "listOrgSyncPauses.resumeResets",
  );
  const resumeResets: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawResets)) {
    if (typeof value !== "string") {
      throw new Error(
        `Invalid engine listOrgSyncPauses resumeResets['${key}']: expected string`,
      );
    }
    resumeResets[key] = value;
  }
  return {
    pausedOrganizationIds: decodeStringArray(
      res,
      "pausedOrganizationIds",
      "listOrgSyncPauses",
    ),
    resumeResets,
  };
}

export function decodeIntents(
  res: Record<string, unknown>,
): ReadonlyArray<EngineLocalIntentSummary> {
  return asArray(prop(res, "intents"), "listLocalIntents").map((entry) => {
    const r = asRecord(entry, "intent");
    return {
      createdAt: reqString(r, "createdAt", "intent"),
      failureCode: optStringOrNull(r, "failureCode", "intent"),
      holdKind: optStringOrNull(r, "holdKind", "intent"),
      holdSince: optStringOrNull(r, "holdSince", "intent"),
      id: reqString(r, "id", "intent"),
      intentType: reqString(r, "intentType", "intent"),
      lane: reqString(r, "lane", "intent"),
      lastError: optStringOrNull(r, "lastError", "intent"),
      localId: optStringOrNull(r, "localId", "intent"),
      sourceContainerId: optStringOrNull(r, "sourceContainerId", "intent"),
      subjectId: reqString(r, "subjectId", "intent"),
      syncStatus: reqString(r, "syncStatus", "intent"),
      targetContainerId: reqString(r, "targetContainerId", "intent"),
      updatedAt: reqString(r, "updatedAt", "intent"),
    };
  });
}

export function decodeNotices(
  res: Record<string, unknown>,
): ReadonlyArray<EngineLocalSyncNoticeSummary> {
  return asArray(prop(res, "notices"), "listLocalSyncNotices").map((entry) => {
    const n = asRecord(entry, "notice");
    return {
      createdAt: reqString(n, "createdAt", "notice"),
      id: reqString(n, "id", "notice"),
      kind: reqString(n, "kind", "notice"),
      message: reqString(n, "message", "notice"),
      objectId: reqString(n, "objectId", "notice"),
      organizationId: optStringOrNull(n, "organizationId", "notice"),
      refusalCode: reqString(n, "refusalCode", "notice"),
    };
  });
}

export function decodeIncidents(
  res: Record<string, unknown>,
): ReadonlyArray<EngineSecurityIncidentSummary> {
  return asArray(prop(res, "incidents"), "listSecurityIncidents").map(
    (entry) => {
      const i = asRecord(entry, "incident");
      return {
        code: reqString(i, "code", "incident"),
        detectedAt: reqString(i, "detectedAt", "incident"),
        evidenceHashesJson: reqString(i, "evidenceHashesJson", "incident"),
        id: reqString(i, "id", "incident"),
        lastDetectedAt: reqString(i, "lastDetectedAt", "incident"),
        objectId: optStringOrNull(i, "objectId", "incident"),
        objectKind: reqString(i, "objectKind", "incident"),
        occurrenceCount: reqNumber(i, "occurrenceCount", "incident"),
        operation: reqString(i, "operation", "incident"),
        organizationId: optStringOrNull(i, "organizationId", "incident"),
        trustDomain: optStringOrNull(i, "trustDomain", "incident"),
      };
    },
  );
}

export function decodeEnrollment(
  res: Record<string, unknown>,
): EngineDeviceEnrollmentSummary | null {
  const raw = prop(res, "enrollment");
  if (raw === null || raw === undefined) {
    return null;
  }
  const e = asRecord(raw, "enrollment");
  return {
    chainStateHash: reqString(e, "chainStateHash", "enrollment"),
    chainVersion: reqNumber(e, "chainVersion", "enrollment"),
    deviceId: reqString(e, "deviceId", "enrollment"),
    encapsulationPublicKey: reqString(
      e,
      "encapsulationPublicKey",
      "enrollment",
    ),
    identityTrustDomain: reqString(e, "identityTrustDomain", "enrollment"),
    signingPublicKey: reqString(e, "signingPublicKey", "enrollment"),
    status: reqString(e, "status", "enrollment"),
    updatedAt: reqString(e, "updatedAt", "enrollment"),
    userId: reqString(e, "userId", "enrollment"),
  };
}
