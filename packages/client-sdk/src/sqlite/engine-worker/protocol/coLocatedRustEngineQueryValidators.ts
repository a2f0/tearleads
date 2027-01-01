import type { CoLocatedRustEngineQueryRequest } from "./coLocatedRustEngineQueryProtocol";
import {
  each,
  isListOf,
  isNonEmptyString,
  isNullableString,
  isOneOf,
  isOptional,
  isOptionalBoolean,
  isOptionalNullableString,
  isOptionalPositiveInt,
  isOptionalString,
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
const isOptionalStringList = isOptional(
  isListOf(isNonEmptyString, MAX_QUERY_ID_LIST_ITEMS),
);

const isScope = isRecord(
  each(isOneOf("global", "folder"), "kind"),
  each(isOptionalString, "containerId"),
  each(isOptionalBoolean, "includeSubfolders", "includeTrash"),
  each(isOptionalStringList, "trashContainerIds"),
  each(isOptionalNullableString, "organizationId"),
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
    isOptionalString,
    "containerId",
    "organizationId",
    "currentOrganizationId",
  ),
  each(isOptionalBoolean, "includeSubfolders", "includeTrash"),
  each(isOptionalStringList, "trashContainerIds", "visibleSystemSlots"),
];

const QUERY_PAYLOAD_CHECKS = payloadChecks<
  CoLocatedRustEngineQueryRequest["method"]
>({
  bootstrapLocalRootContainer: [
    each(isOptionalString, "containerId", "organizationId"),
  ],
  getBoundUserId: [
    each(isNonEmptyString, "identityTrustDomain", "signingKeyFingerprint"),
  ],
  getOrganizationRoot: [
    within(
      "input",
      each(isNonEmptyString, "identityTrustDomain"),
      each(isNullableString, "organizationId", "ownerUserId"),
      each(isOptionalNullableString, "rootSigningPublicKey"),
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
      each(isOptionalString, "firstSeenAt"),
    ),
  ],
  getDatabaseCharacteristics: [],
  listLocalOrganizations: [],
  listAllDocuments: [
    withinOptional(
      "options",
      each(
        isOptionalString,
        "containerId",
        "documentKind",
        "organizationId",
        "sort",
      ),
      each(isOptionalCount, "offset"),
      each(isOptionalPositiveInt, "limit"),
      each(isOptionalBoolean, "requireHydrated"),
      each(isOptionalStringList, "shards"),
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
      each(isNullableString, "containerId"),
      each(isSafeIntFrom(0, MAX_UINT32), "limit"),
      each(isSafeIntFrom(0), "offset"),
      each(
        isOptionalStringList,
        "accessibleOrganizationIds",
        "visibleForeignNames",
        "visibleSystemSlots",
      ),
      each(isOptionalNullableString, "currentOrganizationId"),
      each(isOptionalString, "documentKind"),
      each(isOptionalBoolean, "documentsOnly"),
    ),
  ],
  digestDocuments: [
    withinOptional(
      "options",
      each(isOptionalString, "containerId", "documentKind"),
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
      each(isOptionalString, "containerId"),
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
      each(isOptionalStringList, "documentKinds", "itemKinds"),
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
        isOptionalStringList,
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
      each(isOptionalStringList, "documentKinds"),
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
    each(isOptionalNullableString, "after"),
    each(isOptionalPositiveInt, "limit"),
    each(isOptionalCount, "rendererVersion"),
  ],
  listContactIdentityCandidates: [
    withinOptional(
      "options",
      each(isOptionalString, "userId", "alias", "documentId"),
      each(isOptionalStringList, "localIds"),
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
