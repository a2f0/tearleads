import {
  isEngineLocalIntentLane,
  isEngineLocalIntentStatus,
  isEngineSliceId,
} from "@tearleads/core/engine-wasm";
import {
  DEVICE_FIRST_ENGINE_METHODS,
  hasValidMutationMethodPayload,
} from "./coLocatedRustEngineMutationValidators";
import {
  hasValidQueryOrSyncExtraPayload,
  QUERY_AND_SYNC_EXTRA_METHODS,
} from "./coLocatedRustEngineQueryValidators";
import {
  hasValidWorkflowMethodPayload,
  WORKFLOW_ENGINE_METHODS,
} from "./coLocatedRustEngineWorkflowValidators";

const MAX_EXTRA_ID_LIST_ITEMS = 10_000;

export const EXTRA_ENGINE_METHODS = new Set<string>([
  "getContainer",
  "listChildContainers",
  "deleteContainers",
  "searchContainers",
  "recordContainerTombstone",
  "deleteDocument",
  "setDocumentContainerLinks",
  "listDocumentContainerLinks",
  "listDocumentHistory",
  "listContacts",
  "openDocumentSession",
  "applyDocumentSessionEdit",
  "closeDocumentSession",
  "inspectDocumentHistory",
  "runIndexBackfillBatch",
  "getOrgReadModel",
  "listOrgSyncPauses",
  "setOrgSyncPause",
  "listLocalIntents",
  "listLocalSyncNotices",
  "listSecurityIncidents",
  "recordSecurityIncident",
  "getDeviceEnrollment",
  "listSliceRevisions",
  "getSliceSnapshot",
  ...DEVICE_FIRST_ENGINE_METHODS,
  ...QUERY_AND_SYNC_EXTRA_METHODS,
  ...WORKFLOW_ENGINE_METHODS,
]);

function prop(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isOptStr(value: unknown): boolean {
  return value === undefined || isNonEmptyString(value);
}

function isOptBool(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isOptPosInt(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isInteger(value) && value > 0)
  );
}

function isBoundedStringIdList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= MAX_EXTRA_ID_LIST_ITEMS &&
    value.every(isNonEmptyString)
  );
}

function isOptNullableStr(value: unknown): boolean {
  return value === undefined || value === null || isNonEmptyString(value);
}

function isValidStopIndex(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= -1)
  );
}

const SESSION_ACTIONS = new Set<string>([
  "flush",
  "settleDeferredInitialUpdate",
  "markRelinkedElsewhere",
]);
const SESSION_COMMIT_MODES = new Set<string>([
  "immediate",
  "deferRemoteSync",
  "stageOnly",
]);
const SESSION_EDIT_KINDS = new Set<string>([
  "setText",
  "spliceText",
  "setField",
  "patchFields",
  "setIcon",
  "upsertRow",
  "deleteRow",
  "addAttachments",
  "replaceAttachment",
  "removeAttachments",
  "batch",
]);

function isValidOpenSessionParams(params: unknown): boolean {
  if (!isPlainRecord(params)) return false;
  if (prop(params, "runtimePeerSeed") !== undefined) return false;
  const initialText = prop(params, "initialText");
  const initialFields = prop(params, "initialFields");
  const validInitialFields =
    initialFields === undefined ||
    (isPlainRecord(initialFields) &&
      Object.values(initialFields).every((val) => typeof val === "string"));
  return (
    isNonEmptyString(prop(params, "localId")) &&
    isOptStr(prop(params, "userId")) &&
    isOptStr(prop(params, "appKind")) &&
    isOptNullableStr(prop(params, "documentId")) &&
    isOptNullableStr(prop(params, "containerId")) &&
    isOptNullableStr(prop(params, "organizationId")) &&
    isOptStr(prop(params, "documentKind")) &&
    isOptStr(prop(params, "effectiveAccessLevel")) &&
    isOptBool(prop(params, "createIfMissing")) &&
    isOptBool(prop(params, "deferInitialUpdate")) &&
    (initialText === undefined || typeof initialText === "string") &&
    validInitialFields &&
    isOptNullableStr(prop(params, "initialIcon")) &&
    isOptNullableStr(prop(params, "initialSeedTag"))
  );
}

function isValidApplySessionEditParams(params: unknown): boolean {
  if (!isPlainRecord(params) || !isNonEmptyString(prop(params, "localId"))) {
    return false;
  }
  const action = prop(params, "action");
  const edit = prop(params, "edit");
  if (action !== undefined) {
    return (
      typeof action === "string" &&
      SESSION_ACTIONS.has(action) &&
      edit === undefined
    );
  }
  if (!isPlainRecord(edit)) return false;
  const kind = prop(edit, "kind");
  if (typeof kind !== "string" || !SESSION_EDIT_KINDS.has(kind)) return false;
  const commitMode = prop(params, "commitMode");
  const validMode =
    commitMode === undefined ||
    (typeof commitMode === "string" && SESSION_COMMIT_MODES.has(commitMode));
  return (
    validMode &&
    isOptStr(prop(params, "userId")) &&
    isOptStr(prop(params, "blobKeyBase64")) &&
    isOptStr(prop(params, "blobNamespace"))
  );
}

function isValidInspectHistoryParams(params: unknown): boolean {
  if (!isPlainRecord(params) || !isNonEmptyString(prop(params, "localId"))) {
    return false;
  }
  const snapshotBase64 = prop(params, "snapshotBase64");
  const validSnapshot =
    snapshotBase64 === undefined || typeof snapshotBase64 === "string";
  const segments = prop(params, "attributionSegments");
  const validSegments =
    segments === undefined ||
    (Array.isArray(segments) && segments.every(isPlainRecord));
  return (
    isOptStr(prop(params, "appKind")) &&
    validSnapshot &&
    isValidStopIndex(prop(params, "stopIndex")) &&
    isOptBool(prop(params, "includeDiff")) &&
    isOptBool(prop(params, "includeFoundingUpdate")) &&
    isOptBool(prop(params, "includeBlame")) &&
    validSegments
  );
}

const EXTRA_METHOD_VALIDATORS: ReadonlyMap<
  string,
  (obj: Record<string, unknown>) => boolean
> = new Map<string, (obj: Record<string, unknown>) => boolean>([
  [
    "applyDocumentSessionEdit",
    (obj) => isValidApplySessionEditParams(prop(obj, "params")),
  ],
  [
    "closeDocumentSession",
    (obj) =>
      isNonEmptyString(prop(obj, "localId")) &&
      isOptBool(prop(obj, "discardUnsaved")),
  ],
  [
    "deleteContainers",
    (obj) =>
      isBoundedStringIdList(prop(obj, "ids")) && isOptBool(prop(obj, "force")),
  ],
  [
    "deleteDocument",
    (obj) =>
      isNonEmptyString(prop(obj, "localId")) &&
      isOptBool(prop(obj, "force")) &&
      isOptBool(prop(obj, "purgeBlobs")),
  ],
  ["getContainer", (obj) => isNonEmptyString(prop(obj, "containerId"))],
  [
    "getDeviceEnrollment",
    (obj) =>
      isNonEmptyString(prop(obj, "identityTrustDomain")) &&
      isNonEmptyString(prop(obj, "userId")),
  ],
  [
    "getOrgReadModel",
    (obj) =>
      isNonEmptyString(prop(obj, "organizationId")) &&
      isOptStr(prop(obj, "requesterUserId")),
  ],
  [
    "getSliceSnapshot",
    (obj) => {
      const params = prop(obj, "params");
      return (
        isEngineSliceId(prop(obj, "slice")) &&
        (params === undefined || isPlainRecord(params))
      );
    },
  ],
  [
    "inspectDocumentHistory",
    (obj) => isValidInspectHistoryParams(prop(obj, "params")),
  ],
  ["listChildContainers", (obj) => isNonEmptyString(prop(obj, "parentId"))],
  [
    "listContacts",
    (obj) =>
      isOptStr(prop(obj, "containerId")) && isOptPosInt(prop(obj, "limit")),
  ],
  [
    "listDocumentContainerLinks",
    (obj) => isNonEmptyString(prop(obj, "localId")),
  ],
  [
    "listDocumentHistory",
    (obj) =>
      isNonEmptyString(prop(obj, "localId")) &&
      isOptBool(prop(obj, "includePayloads")) &&
      isOptPosInt(prop(obj, "limit")),
  ],
  [
    "listLocalIntents",
    (obj) => {
      const lane = prop(obj, "lane");
      const status = prop(obj, "status");
      return (
        isOptPosInt(prop(obj, "limit")) &&
        (lane === undefined
          ? status === undefined
          : isEngineLocalIntentLane(lane) && isEngineLocalIntentStatus(status))
      );
    },
  ],
  ["listLocalSyncNotices", () => true],
  ["listOrgSyncPauses", () => true],
  ["listSecurityIncidents", (obj) => isOptPosInt(prop(obj, "limit"))],
  [
    "recordSecurityIncident",
    (obj) => {
      const input = prop(obj, "input");
      if (!isPlainRecord(input)) return false;
      const optNullableStr = (v: unknown) =>
        v === undefined || v === null || isNonEmptyString(v);
      const hashes = prop(input, "evidenceHashes");
      const hashesOk =
        hashes === undefined ||
        (isPlainRecord(hashes) &&
          Object.entries(hashes).every(
            ([k, v]) => k.length > 0 && typeof v === "string",
          ));
      return (
        isNonEmptyString(prop(input, "code")) &&
        isNonEmptyString(prop(input, "operation")) &&
        isNonEmptyString(prop(input, "objectKind")) &&
        optNullableStr(prop(input, "objectId")) &&
        optNullableStr(prop(input, "organizationId")) &&
        optNullableStr(prop(input, "trustDomain")) &&
        isOptStr(prop(input, "detectedAt")) &&
        isOptStr(prop(input, "lastDetectedAt")) &&
        isOptPosInt(prop(input, "occurrenceCount")) &&
        hashesOk
      );
    },
  ],
  ["listSliceRevisions", () => true],
  [
    "openDocumentSession",
    (obj) => isValidOpenSessionParams(prop(obj, "params")),
  ],
  [
    "recordContainerTombstone",
    (obj) => {
      const reason = prop(obj, "reason");
      return (
        isNonEmptyString(prop(obj, "containerId")) &&
        (reason === "deleted" || reason === "access_revoked") &&
        isOptStr(prop(obj, "updatedAt"))
      );
    },
  ],
  [
    "runIndexBackfillBatch",
    (obj) =>
      isOptPosInt(prop(obj, "batchLimit")) &&
      isOptBool(prop(obj, "readOnly")) &&
      isOptStr(prop(obj, "afterDocumentLocalId")),
  ],
  [
    "searchContainers",
    (obj) =>
      typeof prop(obj, "query") === "string" && isOptPosInt(prop(obj, "limit")),
  ],
  [
    "setDocumentContainerLinks",
    (obj) =>
      isNonEmptyString(prop(obj, "localId")) &&
      isBoundedStringIdList(prop(obj, "containerIds")),
  ],
  [
    "setOrgSyncPause",
    (obj) =>
      isNonEmptyString(prop(obj, "organizationId")) &&
      typeof prop(obj, "paused") === "boolean" &&
      isOptStr(prop(obj, "resumeNonce")),
  ],
]);

export function hasValidExtraMethodPayload(
  obj: Record<string, unknown>,
  method: string,
): boolean {
  if (DEVICE_FIRST_ENGINE_METHODS.has(method)) {
    return hasValidMutationMethodPayload(obj, method);
  }
  if (WORKFLOW_ENGINE_METHODS.has(method)) {
    return hasValidWorkflowMethodPayload(obj, method);
  }
  if (QUERY_AND_SYNC_EXTRA_METHODS.has(method)) {
    return hasValidQueryOrSyncExtraPayload(obj, method);
  }
  const validator = EXTRA_METHOD_VALIDATORS.get(method);
  return validator ? validator(obj) === true : false;
}
