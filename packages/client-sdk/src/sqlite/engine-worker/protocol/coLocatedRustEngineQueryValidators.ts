import type { CoLocatedRustEngineQueryRequest } from "./coLocatedRustEngineQueryProtocol";
import {
  each,
  isListOf,
  isNonEmptyString,
  isNullableNonEmptyString,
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
  withinOptional,
} from "./payloadChecks";

const MAX_QUERY_ID_LIST_ITEMS = 10_000;
const MAX_UINT32 = 0xffff_ffff;

const isOptionalCount = isOptional(isSafeIntFrom(0));
const isOptionalIdList = isOptional(
  isListOf(isNonEmptyString, MAX_QUERY_ID_LIST_ITEMS),
);

const isScope = isRecord(
  each(isOneOf("global", "folder"), "kind"),
  each(isOptionalNonEmptyString, "containerId"),
  each(isOptionalBoolean, "includeSubfolders", "includeTrash"),
  each(isOptionalIdList, "trashContainerIds"),
  each(isOptionalNullableNonEmptyString, "organizationId"),
);

/** Where a search or a calendar looks, named or spelled out. */
const SCOPE_FIELDS = [
  each(
    isOptional(
      (scope) => scope === "global" || scope === "folder" || isScope(scope),
    ),
    "scope",
  ),
  each(
    isOptionalNonEmptyString,
    "containerId",
    "organizationId",
    "currentOrganizationId",
  ),
  each(isOptionalBoolean, "includeSubfolders", "includeTrash"),
  each(isOptionalIdList, "trashContainerIds", "visibleSystemSlots"),
];

const QUERY_PAYLOAD_CHECKS = payloadChecks<
  CoLocatedRustEngineQueryRequest["method"]
>({
  bootstrapLocalRootContainer: [
    each(isOptionalNonEmptyString, "containerId", "organizationId"),
  ],
  getBoundUserId: [
    each(isNonEmptyString, "identityTrustDomain", "signingKeyFingerprint"),
  ],
  getOrganizationRoot: [
    within(
      "input",
      each(isNonEmptyString, "identityTrustDomain"),
      each(isNullableNonEmptyString, "organizationId", "ownerUserId"),
      each(isOptionalNullableNonEmptyString, "rootSigningPublicKey"),
    ),
  ],
  setIdentityAccountBinding: [
    within(
      "input",
      each(
        isNonEmptyString,
        "identityTrustDomain",
        "userId",
        "signingPublicKeyBase64",
        "encapsulationPublicKeyBase64",
      ),
      each(isOptional(isOneOf("observed", "link", "self")), "provenance"),
      each(isOptionalNonEmptyString, "firstSeenAt"),
    ),
  ],
  getDatabaseCharacteristics: [],
  listLocalOrganizations: [],
  listAllDocuments: [
    withinOptional(
      "options",
      each(
        isOptionalNonEmptyString,
        "containerId",
        "documentKind",
        "organizationId",
        "sort",
      ),
      each(isOptionalCount, "offset"),
      each(isOptionalPositiveInt, "limit"),
      each(isOptionalBoolean, "requireHydrated"),
      each(isOptionalIdList, "shards"),
    ),
  ],
  listItemWindow: [
    within(
      "input",
      within(
        "sort",
        each(isOneOf("created", "modified", "name", "type"), "key"),
        each(isOneOf("asc", "desc"), "direction"),
      ),
      each(isNullableNonEmptyString, "containerId"),
      each(isSafeIntFrom(0, MAX_UINT32), "limit"),
      each(isSafeIntFrom(0), "offset"),
      each(
        isOptionalIdList,
        "accessibleOrganizationIds",
        "visibleForeignNames",
        "visibleSystemSlots",
      ),
      each(isOptionalNullableNonEmptyString, "currentOrganizationId"),
      each(isOptionalNonEmptyString, "documentKind"),
      each(isOptionalBoolean, "documentsOnly"),
    ),
  ],
  digestDocuments: [
    withinOptional(
      "options",
      each(isOptionalNonEmptyString, "containerId", "documentKind"),
    ),
  ],
  digestDocumentFolders: [],
  loadDocumentSummary: [
    each(isNonEmptyString, "localId"),
    each(isOptionalBoolean, "requireHydrated"),
  ],
  findDocumentSummary: [
    each(isNonEmptyString, "documentId"),
    withinOptional(
      "options",
      each(isOptionalNonEmptyString, "containerId"),
      each(isOptionalBoolean, "requireHydrated"),
    ),
  ],
  listDocumentFinalVoidUpdateIds: [each(isNonEmptyString, "documentId")],
  searchDocumentsDetailed: [
    within(
      "options",
      each(isString, "query"),
      ...SCOPE_FIELDS,
      each(isOptionalPositiveInt, "limit"),
      each(isOptionalCount, "offset"),
      each(isOptionalBoolean, "allowEmptyQuery"),
      each(isOptionalIdList, "documentKinds", "itemKinds"),
      each(
        isOptional((sort) => isString(sort) || isPlainRecord(sort)),
        "sort",
      ),
    ),
  ],
  queryCalendarDetailed: [
    within(
      "options",
      each(isNonEmptyString, "startDate", "endDate"),
      ...SCOPE_FIELDS,
      each(
        isOptionalIdList,
        "documentKinds",
        "categories",
        "sourceLocalIds",
        "excludedSourceLocalIds",
      ),
    ),
  ],
  listCalendarSources: [
    withinOptional(
      "options",
      ...SCOPE_FIELDS,
      each(isOptionalIdList, "documentKinds"),
    ),
  ],
  listPendingWrites: [
    each(isOptionalPositiveInt, "limit"),
    each(isOptionalBoolean, "withLeavers"),
  ],
  loadDocumentSyncState: [each(isNonEmptyString, "localId")],
  confirmHeldPlace: [
    within(
      "input",
      each(isOneOf("documents", "container-metadata"), "appKind"),
      each(isNonEmptyString, "localId", "heldPath"),
    ),
  ],
  dismissLocalSyncNotice: [each(isNonEmptyString, "noticeId")],
  getBlobThumbnail: [each(isNonEmptyString, "storageKey")],
  recordBlobThumbnail: [
    each(isNonEmptyString, "storageKey"),
    each(isOneOf("ready", "unrenderable", "retryable"), "status"),
    // Only a thumbnail that was made has a type.
    (record) =>
      prop(record, "status") === "ready"
        ? isNonEmptyString(prop(record, "mimeType"))
        : prop(record, "mimeType") === null,
    each(isOptionalCount, "rendererVersion"),
  ],
  deleteBlobThumbnail: [each(isNonEmptyString, "storageKey")],
  clearBlobThumbnails: [],
  listBlobsNeedingThumbnails: [
    each(isOptionalNullableNonEmptyString, "after"),
    each(isOptionalPositiveInt, "limit"),
    each(isOptionalCount, "rendererVersion"),
  ],
  listContactIdentityCandidates: [
    withinOptional(
      "options",
      each(isOptionalNonEmptyString, "userId", "alias", "documentId"),
      each(isOptionalIdList, "localIds"),
      each(isOptionalPositiveInt, "limit"),
    ),
  ],
  syncRequestDocumentSync: [
    each(isNonEmptyString, "localId", "documentId"),
    each(isOptionalBoolean, "ifNeeded"),
  ],
  syncRequestAttachmentSync: [each(isNonEmptyString, "localId", "documentId")],
  syncWantGroupNames: [each(isNonEmptyString, "organizationId")],
});

export const QUERY_AND_SYNC_EXTRA_METHODS: ReadonlySet<string> = new Set(
  QUERY_PAYLOAD_CHECKS.keys(),
);

export function hasValidQueryOrSyncExtraPayload(
  obj: Record<string, unknown>,
  method: string,
): boolean {
  return passesPayloadChecks(QUERY_PAYLOAD_CHECKS, obj, method);
}
