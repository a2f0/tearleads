import type {
  EngineContactSummary,
  EngineDeviceEnrollmentSummary,
  EngineDocumentHistoryItem,
  EngineLocalIntentSummary,
  EngineLocalSyncNoticeSummary,
  EngineOrgContainerGrantSummary,
  EngineOrgDataUsageSummary,
  EngineOrgDirectoryUserSummary,
  EngineOrgGroupMemberSummary,
  EngineOrgGroupSummary,
  EngineOrgReadModelResult,
  EngineOrgStateSummary,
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

function optNumberOrNull(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): number | null {
  const value = prop(obj, key);
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid engine ${label}: '${key}' must be number or null`);
  }
  return value;
}

function decodeOrgState(raw: unknown): EngineOrgStateSummary {
  const s = asRecord(raw, "orgState");
  return {
    cursor: optStringOrNull(s, "cursor", "orgState"),
    memberGroupId: optStringOrNull(s, "memberGroupId", "orgState"),
    memberGroupStateHash: optStringOrNull(
      s,
      "memberGroupStateHash",
      "orgState",
    ),
    organizationId: reqString(s, "organizationId", "orgState"),
    organizationKeyEpoch: optNumberOrNull(
      s,
      "organizationKeyEpoch",
      "orgState",
    ),
    organizationKeyFingerprint: optStringOrNull(
      s,
      "organizationKeyFingerprint",
      "orgState",
    ),
    organizationMemberCount: optNumberOrNull(
      s,
      "organizationMemberCount",
      "orgState",
    ),
    organizationStateHash: optStringOrNull(
      s,
      "organizationStateHash",
      "orgState",
    ),
    organizationStateVersion: optNumberOrNull(
      s,
      "organizationStateVersion",
      "orgState",
    ),
    profileDocumentId: optStringOrNull(s, "profileDocumentId", "orgState"),
    updatedAt: reqString(s, "updatedAt", "orgState"),
  };
}

function decodeOrgDirectoryUser(raw: unknown): EngineOrgDirectoryUserSummary {
  const u = asRecord(raw, "orgDirectoryUser");
  return {
    disabledAt: optStringOrNull(u, "disabledAt", "orgDirectoryUser"),
    disabledByUserId: optStringOrNull(
      u,
      "disabledByUserId",
      "orgDirectoryUser",
    ),
    encapsulationKeyFingerprint: optStringOrNull(
      u,
      "encapsulationKeyFingerprint",
      "orgDirectoryUser",
    ),
    isPersonalOrganizationOwner: reqBoolean(
      u,
      "isPersonalOrganizationOwner",
      "orgDirectoryUser",
    ),
    joinedAt: optStringOrNull(u, "joinedAt", "orgDirectoryUser"),
    leaveRequest: optStringOrNull(u, "leaveRequest", "orgDirectoryUser"),
    profileDocumentId: optStringOrNull(
      u,
      "profileDocumentId",
      "orgDirectoryUser",
    ),
    signingKeyFingerprint: optStringOrNull(
      u,
      "signingKeyFingerprint",
      "orgDirectoryUser",
    ),
    sortOrder: reqNumber(u, "sortOrder", "orgDirectoryUser"),
    status: reqString(u, "status", "orgDirectoryUser"),
    twoFactorRequired: reqBoolean(u, "twoFactorRequired", "orgDirectoryUser"),
    updatedAt: reqString(u, "updatedAt", "orgDirectoryUser"),
    userId: reqString(u, "userId", "orgDirectoryUser"),
  };
}

function decodeOrgGroup(raw: unknown): EngineOrgGroupSummary {
  const g = asRecord(raw, "orgGroup");
  return {
    groupId: reqString(g, "groupId", "orgGroup"),
    isBuiltin: reqBoolean(g, "isBuiltin", "orgGroup"),
    keyEpoch: optNumberOrNull(g, "keyEpoch", "orgGroup"),
    keyFingerprint: optStringOrNull(g, "keyFingerprint", "orgGroup"),
    memberCount: optNumberOrNull(g, "memberCount", "orgGroup"),
    membersStateHash: optStringOrNull(g, "membersStateHash", "orgGroup"),
    name: reqString(g, "name", "orgGroup"),
    sortOrder: reqNumber(g, "sortOrder", "orgGroup"),
    stateHash: optStringOrNull(g, "stateHash", "orgGroup"),
    stateVersion: optNumberOrNull(g, "stateVersion", "orgGroup"),
  };
}

function decodeOrgGroupMember(raw: unknown): EngineOrgGroupMemberSummary {
  const m = asRecord(raw, "orgGroupMember");
  return {
    groupId: reqString(m, "groupId", "orgGroupMember"),
    role: reqString(m, "role", "orgGroupMember"),
    sortOrder: reqNumber(m, "sortOrder", "orgGroupMember"),
    stateHash: optStringOrNull(m, "stateHash", "orgGroupMember"),
    userId: reqString(m, "userId", "orgGroupMember"),
  };
}

function decodeOrgGrant(raw: unknown): EngineOrgContainerGrantSummary {
  const g = asRecord(raw, "orgGrant");
  return {
    accessLevel: reqString(g, "accessLevel", "orgGrant"),
    containerId: reqString(g, "containerId", "orgGrant"),
    depth: reqNumber(g, "depth", "orgGrant"),
    isBuiltin: reqBoolean(g, "isBuiltin", "orgGrant"),
    parentId: optStringOrNull(g, "parentId", "orgGrant"),
    signingKeyFingerprint: optStringOrNull(
      g,
      "signingKeyFingerprint",
      "orgGrant",
    ),
    subjectId: reqString(g, "subjectId", "orgGrant"),
    subjectType: reqString(g, "subjectType", "orgGrant"),
    updatedAt: reqString(g, "updatedAt", "orgGrant"),
  };
}

function decodeOrgDataUsage(raw: unknown): EngineOrgDataUsageSummary {
  const u = asRecord(raw, "orgDataUsage");
  return {
    blobByteLength: reqNumber(u, "blobByteLength", "orgDataUsage"),
    blobCount: reqNumber(u, "blobCount", "orgDataUsage"),
    categoryBreakdownJson: reqString(
      u,
      "categoryBreakdownJson",
      "orgDataUsage",
    ),
    documentByteLength: reqNumber(u, "documentByteLength", "orgDataUsage"),
    documentCount: reqNumber(u, "documentCount", "orgDataUsage"),
    documentUpdateCount: reqNumber(u, "documentUpdateCount", "orgDataUsage"),
    projectionVersion: reqNumber(u, "projectionVersion", "orgDataUsage"),
    refreshedAt: reqString(u, "refreshedAt", "orgDataUsage"),
    totalByteLength: reqNumber(u, "totalByteLength", "orgDataUsage"),
  };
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
        : decodeOrgDataUsage(rawUsage),
    directoryUsers: asArray(
      prop(res, "directoryUsers"),
      "getOrgReadModel.directoryUsers",
    ).map(decodeOrgDirectoryUser),
    grants: asArray(prop(res, "grants"), "getOrgReadModel.grants").map(
      decodeOrgGrant,
    ),
    groupMembers: asArray(
      prop(res, "groupMembers"),
      "getOrgReadModel.groupMembers",
    ).map(decodeOrgGroupMember),
    groups: asArray(prop(res, "groups"), "getOrgReadModel.groups").map(
      decodeOrgGroup,
    ),
    organizationId: reqString(res, "organizationId", "getOrgReadModel"),
    paused: reqBoolean(res, "paused", "getOrgReadModel"),
    state:
      rawState === null || rawState === undefined
        ? null
        : decodeOrgState(rawState),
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

function decodeIncidentEntry(entry: unknown): EngineSecurityIncidentSummary {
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
}

export function decodeIncidents(
  res: Record<string, unknown>,
): ReadonlyArray<EngineSecurityIncidentSummary> {
  return asArray(prop(res, "incidents"), "listSecurityIncidents").map(
    decodeIncidentEntry,
  );
}

export function decodeRecordedIncident(
  res: Record<string, unknown>,
): EngineSecurityIncidentSummary | null {
  const raw = prop(res, "incident");
  if (raw === null || raw === undefined) {
    return null;
  }
  return decodeIncidentEntry(raw);
}

export function decodeEnrollment(
  res: Record<string, unknown>,
): EngineDeviceEnrollmentSummary | null {
  const raw = prop(res, "enrollment");
  if (raw === null || raw === undefined) {
    return null;
  }
  const e = asRecord(raw, "enrollment");
  const keyEpochCountRaw = prop(e, "keyEpochCount");
  const keyEpochCount =
    typeof keyEpochCountRaw === "number" ? keyEpochCountRaw : undefined;
  const contactsSlotRaw = prop(e, "contactsSystemSlotV2");
  const contactsSystemSlotV2 =
    typeof contactsSlotRaw === "string" || contactsSlotRaw === null
      ? contactsSlotRaw
      : undefined;
  return {
    chainStateHash: reqString(e, "chainStateHash", "enrollment"),
    chainVersion: reqNumber(e, "chainVersion", "enrollment"),
    ...(contactsSystemSlotV2 !== undefined ? { contactsSystemSlotV2 } : {}),
    deviceId: reqString(e, "deviceId", "enrollment"),
    encapsulationPublicKey: reqString(
      e,
      "encapsulationPublicKey",
      "enrollment",
    ),
    identityTrustDomain: reqString(e, "identityTrustDomain", "enrollment"),
    ...(keyEpochCount !== undefined ? { keyEpochCount } : {}),
    signingPublicKey: reqString(e, "signingPublicKey", "enrollment"),
    status: reqString(e, "status", "enrollment"),
    updatedAt: reqString(e, "updatedAt", "enrollment"),
    userId: reqString(e, "userId", "enrollment"),
  };
}
