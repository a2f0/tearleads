import {
  isEngineLocalIntentLane,
  isEngineLocalIntentStatus,
  isEngineSliceId,
} from "@tearleads/core/engine-wasm";
import type {
  DocumentCommand,
  OrgCommand,
  SessionCommand,
} from "./coLocatedRustEngineExtraProtocol";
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
import {
  each,
  isAbsent,
  isBoolean,
  isListOf,
  isMapOf,
  isNonEmptyString,
  isOneOf,
  isOptional,
  isOptionalBoolean,
  isOptionalNonEmptyString,
  isOptionalNullableNonEmptyString,
  isOptionalPositiveInt,
  isPlainRecord,
  isRecord,
  isSafeIntFrom,
  isString,
  passesPayloadChecks,
  payloadChecks,
  prop,
  within,
} from "./payloadChecks";

const isSessionAction = isOneOf(
  "flush",
  "settleDeferredInitialUpdate",
  "markRelinkedElsewhere",
);

const isSessionEdit = isRecord(
  each(
    isOneOf(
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
    ),
    "kind",
  ),
);

const isEditedSession = isRecord(
  each(isSessionEdit, "edit"),
  each(
    isOptional(isOneOf("immediate", "deferRemoteSync", "stageOnly")),
    "commitMode",
  ),
  each(
    isOptionalNonEmptyString,
    "baseVersion",
    "userId",
    "blobKeyBase64",
    "blobNamespace",
  ),
);

const isOptionalStringList = isOptional(isListOf(isString));

function isHashesByName(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.entries(value).every(
      ([name, hash]) => name.length > 0 && isString(hash),
    )
  );
}

const EXTRA_PAYLOAD_CHECKS = payloadChecks<
  (DocumentCommand | OrgCommand | SessionCommand)["method"]
>({
  getContainer: [each(isNonEmptyString, "containerId")],
  deleteDocument: [
    each(isNonEmptyString, "localId"),
    each(isOptionalBoolean, "force", "purgeBlobs"),
    each(isOptional(isOneOf("never-sent", "without-folder")), "onlyIf"),
  ],
  checkDocumentFiles: [
    each(isNonEmptyString, "localId"),
    each(
      isListOf(isRecord(each(isNonEmptyString, "slotId", "contentSha256"))),
      "files",
    ),
  ],
  listDocumentContainerLinks: [each(isNonEmptyString, "localId")],
  listDocumentHistory: [
    each(isNonEmptyString, "localId"),
    each(isOptionalBoolean, "includePayloads"),
    each(isOptionalPositiveInt, "limit"),
  ],
  listContacts: [
    each(isOptionalNonEmptyString, "containerId"),
    each(isOptionalPositiveInt, "limit"),
  ],
  openDocumentSession: [
    within(
      "params",
      each(isAbsent, "runtimePeerSeed"),
      each(isNonEmptyString, "localId"),
      each(
        isOptionalNonEmptyString,
        "userId",
        "appKind",
        "documentKind",
        "effectiveAccessLevel",
      ),
      each(
        isOptionalNullableNonEmptyString,
        "documentId",
        "containerId",
        "organizationId",
        "initialIcon",
        "initialSeedTag",
      ),
      each(isOptionalBoolean, "createIfMissing", "deferInitialUpdate"),
      each(isOptional(isString), "initialText"),
      each(isOptional(isMapOf(isString)), "initialFields"),
    ),
  ],
  applyDocumentSessionEdit: [
    within("params", each(isNonEmptyString, "localId"), (params) =>
      prop(params, "action") === undefined
        ? isEditedSession(params)
        : isSessionAction(prop(params, "action")) &&
          prop(params, "edit") === undefined,
    ),
  ],
  closeDocumentSession: [
    each(isNonEmptyString, "localId"),
    each(isOptionalBoolean, "discardUnsaved"),
  ],
  inspectDocumentHistory: [
    within(
      "params",
      each(isNonEmptyString, "localId"),
      each(isOptionalNonEmptyString, "appKind"),
      each(isOptional(isString), "snapshotBase64"),
      each(isOptional(isSafeIntFrom(-1)), "stopIndex"),
      each(
        isOptionalBoolean,
        "includeDiff",
        "includeFoundingUpdate",
        "includeBlame",
      ),
    ),
  ],
  runIndexBackfillBatch: [
    each(isOptionalPositiveInt, "batchLimit"),
    each(isOptionalBoolean, "readOnly"),
    each(isOptionalNonEmptyString, "afterDocumentLocalId"),
  ],
  getOrgReadModel: [
    each(isNonEmptyString, "organizationId"),
    each(isOptionalNonEmptyString, "requesterUserId"),
  ],
  resolveDisplayIdentities: [
    within(
      "input",
      each(
        isOptionalNullableNonEmptyString,
        "organizationId",
        "identityTrustDomain",
        "requesterUserId",
      ),
      each(isOptionalStringList, "userIds", "deviceIds"),
    ),
  ],
  getLocalPolicyHistoryPage: [
    within(
      "input",
      each(
        isNonEmptyString,
        "organizationId",
        "principalId",
        "pinnedStateHash",
      ),
      each(isOneOf("organization", "group"), "principalType"),
      each(isOptional(isSafeIntFrom(2)), "beforeVersion"),
    ),
  ],
  listOrgSyncPauses: [],
  setOrgSyncPause: [
    each(isNonEmptyString, "organizationId"),
    each(isBoolean, "paused"),
    each(isOptionalNonEmptyString, "resumeNonce"),
  ],
  listLocalIntents: [
    each(isOptionalPositiveInt, "limit"),
    // A lane and a status come together or not at all.
    (options) =>
      prop(options, "lane") === undefined
        ? prop(options, "status") === undefined
        : isEngineLocalIntentLane(prop(options, "lane")) &&
          isEngineLocalIntentStatus(prop(options, "status")),
  ],
  listLocalSyncNotices: [],
  listSecurityIncidents: [each(isOptionalPositiveInt, "limit")],
  recordSecurityIncident: [
    within(
      "input",
      each(isNonEmptyString, "code", "operation", "objectKind"),
      each(
        isOptionalNullableNonEmptyString,
        "objectId",
        "organizationId",
        "trustDomain",
      ),
      each(isOptionalNonEmptyString, "detectedAt", "lastDetectedAt"),
      each(isOptionalPositiveInt, "occurrenceCount"),
      each(isOptional(isHashesByName), "evidenceHashes"),
    ),
  ],
  getDeviceEnrollment: [
    each(isNonEmptyString, "identityTrustDomain"),
    // Rust accepts an empty userId to read this identity's enrolled device.
    each(isString, "userId"),
  ],
  listSliceRevisions: [],
  getSliceSnapshot: [
    each(isEngineSliceId, "slice"),
    each(isOptional(isPlainRecord), "params"),
  ],
});

export const EXTRA_ENGINE_METHODS: ReadonlySet<string> = new Set([
  ...EXTRA_PAYLOAD_CHECKS.keys(),
  ...DEVICE_FIRST_ENGINE_METHODS,
  ...QUERY_AND_SYNC_EXTRA_METHODS,
  ...WORKFLOW_ENGINE_METHODS,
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
  return passesPayloadChecks(EXTRA_PAYLOAD_CHECKS, obj, method);
}
