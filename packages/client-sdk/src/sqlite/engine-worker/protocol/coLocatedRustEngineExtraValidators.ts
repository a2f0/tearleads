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

export const EXTRA_ENGINE_METHODS = new Set<string>([
  "getContainer",
  "deleteDocument",
  "checkDocumentFiles",
  "listDocumentContainerLinks",
  "listDocumentHistory",
  "listContacts",
  "openDocumentSession",
  "applyDocumentSessionEdit",
  "closeDocumentSession",
  "inspectDocumentHistory",
  "runIndexBackfillBatch",
  "getOrgReadModel",
  "resolveDisplayIdentities",
  "getLocalPolicyHistoryPage",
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

function isOptLocalCopyCondition(value: unknown): boolean {
  return (
    value === undefined || value === "never-sent" || value === "without-folder"
  );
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
    isOptStr(prop(params, "baseVersion")) &&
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
  return (
    isOptStr(prop(params, "appKind")) &&
    validSnapshot &&
    isValidStopIndex(prop(params, "stopIndex")) &&
    isOptBool(prop(params, "includeDiff")) &&
    isOptBool(prop(params, "includeFoundingUpdate")) &&
    isOptBool(prop(params, "includeBlame"))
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
    "checkDocumentFiles",
    (obj) => {
      const files = prop(obj, "files");
      return (
        isNonEmptyString(prop(obj, "localId")) &&
        Array.isArray(files) &&
        files.every(
          (file) =>
            isPlainRecord(file) &&
            isNonEmptyString(prop(file, "slotId")) &&
            isNonEmptyString(prop(file, "contentSha256")),
        )
      );
    },
  ],
  [
    "closeDocumentSession",
    (obj) =>
      isNonEmptyString(prop(obj, "localId")) &&
      isOptBool(prop(obj, "discardUnsaved")),
  ],
  [
    "deleteDocument",
    (obj) =>
      isNonEmptyString(prop(obj, "localId")) &&
      isOptBool(prop(obj, "force")) &&
      isOptLocalCopyCondition(prop(obj, "onlyIf")) &&
      isOptBool(prop(obj, "purgeBlobs")),
  ],
  ["getContainer", (obj) => isNonEmptyString(prop(obj, "containerId"))],
  [
    "getDeviceEnrollment",
    (obj) =>
      isNonEmptyString(prop(obj, "identityTrustDomain")) &&
      // Rust accepts an empty userId to read this identity's enrolled device.
      typeof prop(obj, "userId") === "string",
  ],
  [
    "getOrgReadModel",
    (obj) =>
      isNonEmptyString(prop(obj, "organizationId")) &&
      isOptStr(prop(obj, "requesterUserId")),
  ],
  [
    "resolveDisplayIdentities",
    (obj) => {
      const input = prop(obj, "input");
      if (!isPlainRecord(input)) return false;
      const userIds = prop(input, "userIds");
      const deviceIds = prop(input, "deviceIds");
      const isOptStrArr = (v: unknown) =>
        v === undefined ||
        (Array.isArray(v) && v.every((item) => typeof item === "string"));
      return (
        isOptNullableStr(prop(input, "organizationId")) &&
        isOptNullableStr(prop(input, "identityTrustDomain")) &&
        isOptNullableStr(prop(input, "requesterUserId")) &&
        isOptStrArr(userIds) &&
        isOptStrArr(deviceIds)
      );
    },
  ],
  [
    "getLocalPolicyHistoryPage",
    (obj) => {
      const input = prop(obj, "input");
      if (!isPlainRecord(input)) return false;
      const principalType = prop(input, "principalType");
      const beforeVersion = prop(input, "beforeVersion");
      return (
        isNonEmptyString(prop(input, "organizationId")) &&
        (principalType === "organization" || principalType === "group") &&
        isNonEmptyString(prop(input, "principalId")) &&
        isNonEmptyString(prop(input, "pinnedStateHash")) &&
        (beforeVersion === undefined ||
          (typeof beforeVersion === "number" &&
            Number.isSafeInteger(beforeVersion) &&
            beforeVersion >= 2))
      );
    },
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
    "runIndexBackfillBatch",
    (obj) =>
      isOptPosInt(prop(obj, "batchLimit")) &&
      isOptBool(prop(obj, "readOnly")) &&
      isOptStr(prop(obj, "afterDocumentLocalId")),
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
