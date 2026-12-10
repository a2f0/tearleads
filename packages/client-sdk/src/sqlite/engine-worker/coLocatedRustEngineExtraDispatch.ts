import {
  dispatchEngineSliceSnapshot,
  type EngineDomainMethods,
  type EngineSliceMethods,
  isEngineSliceId,
} from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineExtraCommand,
  CoLocatedRustEngineExtraResultPayload,
} from "./coLocatedRustEngineExtraProtocol";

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

function isNonEmptyStringArray(value: unknown, allowEmpty: boolean): boolean {
  return (
    Array.isArray(value) &&
    (allowEmpty || value.length > 0) &&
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
      isNonEmptyStringArray(prop(obj, "ids"), true) &&
      isOptBool(prop(obj, "force")),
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
      isNonEmptyStringArray(prop(obj, "containerIds"), true),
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
  const validator = EXTRA_METHOD_VALIDATORS.get(method);
  return validator ? validator(obj) === true : false;
}

type ExtraDispatchResult =
  | CoLocatedRustEngineExtraResultPayload
  | {
      readonly kind: "containers";
      readonly containers: ReturnType<EngineDomainMethods["listContainers"]>;
    };

type ContainerDocExtraRequest = Extract<
  CoLocatedRustEngineExtraCommand,
  {
    readonly method:
      | "getContainer"
      | "listChildContainers"
      | "deleteContainers"
      | "searchContainers"
      | "recordContainerTombstone"
      | "deleteDocument"
      | "setDocumentContainerLinks"
      | "listDocumentContainerLinks"
      | "listDocumentHistory"
      | "listContacts";
  }
>;

type OrgSliceExtraRequest = Exclude<
  CoLocatedRustEngineExtraCommand,
  ContainerDocExtraRequest
>;

function dispatchContainerDocExtra(
  engine: EngineDomainMethods,
  request: ContainerDocExtraRequest,
): ExtraDispatchResult {
  switch (request.method) {
    case "getContainer":
      return {
        container: engine.getContainer(request.containerId),
        kind: "container",
      };
    case "listChildContainers":
      return {
        containers: engine.listChildContainers(request.parentId),
        kind: "containers",
      };
    case "deleteContainers":
      return {
        deletedCount: engine.deleteContainers(
          request.ids,
          request.force !== undefined ? { force: request.force } : undefined,
        ).deletedCount,
        kind: "containersDeleted",
      };
    case "searchContainers":
      return {
        containerIds: engine.searchContainers(request.query, request.limit),
        kind: "containerSearchResults",
      };
    case "recordContainerTombstone":
      return {
        kind: "containerTombstone",
        tombstone: engine.recordContainerTombstone(
          request.containerId,
          request.reason,
          request.updatedAt,
        ),
      };
    case "deleteDocument":
      return {
        kind: "documentDeleted",
        result: engine.deleteDocument(request.localId, {
          ...(request.force !== undefined ? { force: request.force } : {}),
          ...(request.purgeBlobs !== undefined
            ? { purgeBlobs: request.purgeBlobs }
            : {}),
        }),
      };
    case "setDocumentContainerLinks":
      return {
        containerIds: engine.setDocumentContainerLinks(
          request.localId,
          request.containerIds,
        ),
        kind: "documentContainerLinks",
      };
    case "listDocumentContainerLinks":
      return {
        containerIds: engine.listDocumentContainerLinks(request.localId),
        kind: "documentContainerLinks",
      };
    case "listDocumentHistory":
      return {
        kind: "documentHistory",
        updates: engine.listDocumentHistory(request.localId, {
          ...(request.includePayloads !== undefined
            ? { includePayloads: request.includePayloads }
            : {}),
          ...(request.limit !== undefined ? { limit: request.limit } : {}),
        }),
      };
    case "listContacts":
      return {
        contacts: engine.listContacts(request.containerId, request.limit),
        kind: "contacts",
      };
  }
}

function dispatchOrgSliceExtra(
  engine: EngineDomainMethods & EngineSliceMethods,
  request: OrgSliceExtraRequest,
): ExtraDispatchResult {
  switch (request.method) {
    case "getOrgReadModel":
      return {
        kind: "orgReadModel",
        readModel: engine.getOrgReadModel(
          request.organizationId,
          request.requesterUserId,
        ),
      };
    case "listOrgSyncPauses":
      return { kind: "orgSyncPauses", pauses: engine.listOrgSyncPauses() };
    case "setOrgSyncPause": {
      const updated = engine.setOrgSyncPause(
        request.organizationId,
        request.paused,
        request.resumeNonce,
      );
      return {
        kind: "orgSyncPauseUpdated",
        organizationId: updated.organizationId,
        paused: updated.paused,
        pausedCount: updated.pausedCount,
      };
    }
    case "listLocalIntents":
      return {
        intents: engine.listLocalIntents({
          ...(request.lane !== undefined ? { lane: request.lane } : {}),
          ...(request.limit !== undefined ? { limit: request.limit } : {}),
          ...(request.status !== undefined ? { status: request.status } : {}),
        }),
        kind: "localIntents",
      };
    case "listLocalSyncNotices":
      return {
        kind: "localSyncNotices",
        notices: engine.listLocalSyncNotices(),
      };
    case "listSecurityIncidents":
      return {
        incidents: engine.listSecurityIncidents(request.limit),
        kind: "securityIncidents",
      };
    case "getDeviceEnrollment":
      return {
        enrollment: engine.getDeviceEnrollment(
          request.identityTrustDomain,
          request.userId,
        ),
        kind: "deviceEnrollment",
      };
    case "listSliceRevisions":
      return {
        kind: "sliceRevisions",
        revisions: engine.listSliceRevisions(),
      };
    case "getSliceSnapshot":
      return {
        kind: "sliceSnapshot",
        snapshot: dispatchEngineSliceSnapshot(engine, request),
      };
    default: {
      const exhaustive: never = request;
      throw new Error(
        `Unsupported Rust engine command: ${String(Reflect.get(exhaustive, "method"))}`,
      );
    }
  }
}

export function dispatchExtraEngineCommand(
  engine: EngineDomainMethods & EngineSliceMethods,
  request: CoLocatedRustEngineExtraCommand,
): ExtraDispatchResult {
  switch (request.method) {
    case "getContainer":
    case "listChildContainers":
    case "deleteContainers":
    case "searchContainers":
    case "recordContainerTombstone":
    case "deleteDocument":
    case "setDocumentContainerLinks":
    case "listDocumentContainerLinks":
    case "listDocumentHistory":
    case "listContacts":
      return dispatchContainerDocExtra(engine, request);
    default:
      return dispatchOrgSliceExtra(engine, request);
  }
}
