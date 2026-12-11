import { isEngineSliceId } from "@tearleads/core/engine-wasm";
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
  "getOrgReadModel",
  "listOrgSyncPauses",
  "setOrgSyncPause",
  "listLocalIntents",
  "listLocalSyncNotices",
  "listSecurityIncidents",
  "getDeviceEnrollment",
  "listSliceRevisions",
  "getSliceSnapshot",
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

const EXTRA_METHOD_VALIDATORS: ReadonlyMap<
  string,
  (obj: Record<string, unknown>) => boolean
> = new Map<string, (obj: Record<string, unknown>) => boolean>([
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
    (obj) =>
      isOptStr(prop(obj, "lane")) &&
      isOptStr(prop(obj, "status")) &&
      isOptPosInt(prop(obj, "limit")),
  ],
  ["listLocalSyncNotices", () => true],
  ["listOrgSyncPauses", () => true],
  ["listSecurityIncidents", (obj) => isOptPosInt(prop(obj, "limit"))],
  ["listSliceRevisions", () => true],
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
  if (WORKFLOW_ENGINE_METHODS.has(method)) {
    return hasValidWorkflowMethodPayload(obj, method);
  }
  const validator = EXTRA_METHOD_VALIDATORS.get(method);
  return validator ? validator(obj) === true : false;
}
