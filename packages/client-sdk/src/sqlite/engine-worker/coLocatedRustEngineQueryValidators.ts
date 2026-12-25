const MAX_QUERY_ID_LIST_ITEMS = 10_000;
const MAX_PROJECTION_QUERY_CONTAINERS = 1_000;

export const QUERY_AND_SYNC_EXTRA_METHODS = new Set<string>([
  "bootstrapLocalRootContainer",
  "getBoundUserId",
  "getOrganizationRoot",
  "setIdentityAccountBinding",
  "getDatabaseCharacteristics",
  "listLocalOrganizations",
  "listAllDocuments",
  "listItemWindow",
  "digestDocuments",
  "digestDocumentFolders",
  "loadDocumentSummary",
  "findDocumentSummary",
  "listDocumentFinalVoidUpdateIds",
  "searchDocumentsDetailed",
  "queryCalendarDetailed",
  "listCalendarSources",
  "listPendingWrites",
  "confirmHeldPlace",
  "dismissLocalSyncNotice",
  "getBlobThumbnail",
  "recordBlobThumbnail",
  "deleteBlobThumbnail",
  "listBlobsNeedingThumbnails",
  "listContactIdentityCandidates",
  "syncRequestDocumentSync",
  "syncRequestAttachmentSync",
  "syncWantGroupNames",
  "syncPullDocumentPage",
  "syncFetchPurgeProof",
  "syncQueryContainerProjections",
  "syncListDocumentAttachments",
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

function isNullableStr(value: unknown): boolean {
  return value === null || isNonEmptyString(value);
}

function isOptNullableStr(value: unknown): boolean {
  return value === undefined || value === null || isNonEmptyString(value);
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

function isNonNegInt(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isUint32(value: unknown): boolean {
  return isNonNegInt(value) && (value as number) <= 0xffff_ffff;
}

function isOptNonNegInt(value: unknown): boolean {
  return value === undefined || isNonNegInt(value);
}

function isOptStringList(
  value: unknown,
  maxLen = MAX_QUERY_ID_LIST_ITEMS,
): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length <= maxLen &&
      value.every(isNonEmptyString))
  );
}

const VALID_PROVENANCE = new Set<string>(["observed", "link", "self"]);
const VALID_THUMBNAIL_STATUS = new Set<string>(["ready", "unrenderable"]);

function isValidIdentityBindingInput(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const prov = prop(value, "provenance");
  return (
    isNonEmptyString(prop(value, "identityTrustDomain")) &&
    isNonEmptyString(prop(value, "userId")) &&
    isNonEmptyString(prop(value, "signingPublicKeyBase64")) &&
    isNonEmptyString(prop(value, "encapsulationPublicKeyBase64")) &&
    (prov === undefined ||
      (typeof prov === "string" && VALID_PROVENANCE.has(prov))) &&
    isOptStr(prop(value, "firstSeenAt"))
  );
}

const VALID_ITEM_SORT = new Set<unknown>([
  "created",
  "modified",
  "name",
  "type",
]);

function isValidItemWindowInput(input: unknown): boolean {
  if (!isPlainRecord(input)) return false;
  const sort = prop(input, "sort");
  return (
    isPlainRecord(sort) &&
    VALID_ITEM_SORT.has(prop(sort, "key")) &&
    (prop(sort, "direction") === "asc" || prop(sort, "direction") === "desc") &&
    isNullableStr(prop(input, "containerId")) &&
    isUint32(prop(input, "limit")) &&
    isNonNegInt(prop(input, "offset")) &&
    isOptStringList(prop(input, "accessibleOrganizationIds")) &&
    isOptNullableStr(prop(input, "currentOrganizationId")) &&
    isOptStr(prop(input, "documentKind")) &&
    isOptBool(prop(input, "documentsOnly")) &&
    isOptStringList(prop(input, "visibleForeignNames")) &&
    isOptStringList(prop(input, "visibleSystemSlots"))
  );
}

function isValidScopeFields(obj: Record<string, unknown>): boolean {
  const scope = prop(obj, "scope");
  const validScope =
    scope === undefined ||
    scope === "global" ||
    scope === "folder" ||
    (isPlainRecord(scope) &&
      (prop(scope, "kind") === "global" || prop(scope, "kind") === "folder") &&
      isOptStr(prop(scope, "containerId")) &&
      isOptBool(prop(scope, "includeSubfolders")) &&
      isOptBool(prop(scope, "includeTrash")) &&
      isOptStringList(prop(scope, "trashContainerIds")) &&
      isOptNullableStr(prop(scope, "organizationId")));
  return (
    validScope &&
    isOptStr(prop(obj, "containerId")) &&
    isOptBool(prop(obj, "includeSubfolders")) &&
    isOptBool(prop(obj, "includeTrash")) &&
    isOptStringList(prop(obj, "trashContainerIds")) &&
    isOptStr(prop(obj, "organizationId")) &&
    isOptStr(prop(obj, "currentOrganizationId")) &&
    isOptStringList(prop(obj, "visibleSystemSlots"))
  );
}

const VALID_HELD_PLACE_APP_KINDS = new Set<string>([
  "documents",
  "container-metadata",
]);

function isValidConfirmHeldPlaceInput(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const appKind = prop(value, "appKind");
  return (
    typeof appKind === "string" &&
    VALID_HELD_PLACE_APP_KINDS.has(appKind) &&
    isNonEmptyString(prop(value, "localId")) &&
    isNonEmptyString(prop(value, "heldPath"))
  );
}

function isValidOrganizationRootInput(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    isNonEmptyString(prop(value, "identityTrustDomain")) &&
    isNullableStr(prop(value, "organizationId")) &&
    isNullableStr(prop(value, "ownerUserId"))
  );
}

function isValidPullFrontier(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const epoch = prop(value, "contentKeyEpoch");
  return (
    isNonEmptyString(prop(value, "documentId")) &&
    typeof epoch === "number" &&
    Number.isInteger(epoch) &&
    epoch >= 0 &&
    epoch <= 0xffffffff &&
    isNonEmptyString(prop(value, "expectedLinkSetManifestHash")) &&
    isNonEmptyString(prop(value, "expectedTargetHash")) &&
    isOptStr(prop(value, "localVersionVector")) &&
    isOptNonNegInt(prop(value, "maxPageUpdates")) &&
    isOptStr(prop(value, "minLsn")) &&
    isOptStr(prop(value, "processedThroughUpdateId")) &&
    isOptStr(prop(value, "pullCursor"))
  );
}

const QUERY_AND_SYNC_VALIDATORS: ReadonlyMap<
  string,
  (obj: Record<string, unknown>) => boolean
> = new Map<string, (obj: Record<string, unknown>) => boolean>([
  [
    "bootstrapLocalRootContainer",
    (obj) =>
      isOptStr(prop(obj, "containerId")) &&
      isOptStr(prop(obj, "organizationId")),
  ],
  [
    "getBoundUserId",
    (obj) =>
      isNonEmptyString(prop(obj, "identityTrustDomain")) &&
      isNonEmptyString(prop(obj, "signingKeyFingerprint")),
  ],
  [
    "getOrganizationRoot",
    (obj) => isValidOrganizationRootInput(prop(obj, "input")),
  ],
  [
    "setIdentityAccountBinding",
    (obj) => isValidIdentityBindingInput(prop(obj, "input")),
  ],
  ["getDatabaseCharacteristics", () => true],
  ["listLocalOrganizations", (obj) => isOptStr(prop(obj, "requesterUserId"))],
  [
    "listAllDocuments",
    (obj) => {
      const opts = prop(obj, "options");
      if (opts === undefined) return true;
      return (
        isPlainRecord(opts) &&
        isOptStr(prop(opts, "containerId")) &&
        isOptStr(prop(opts, "documentKind")) &&
        isOptStr(prop(opts, "organizationId")) &&
        isOptStr(prop(opts, "sort")) &&
        isOptNonNegInt(prop(opts, "offset")) &&
        isOptPosInt(prop(opts, "limit")) &&
        isOptBool(prop(opts, "requireHydrated")) &&
        isOptStringList(prop(opts, "shards"))
      );
    },
  ],
  ["listItemWindow", (obj) => isValidItemWindowInput(prop(obj, "input"))],
  [
    "digestDocuments",
    (obj) => {
      const opts = prop(obj, "options");
      return (
        opts === undefined ||
        (isPlainRecord(opts) &&
          isOptStr(prop(opts, "containerId")) &&
          isOptStr(prop(opts, "documentKind")))
      );
    },
  ],
  ["digestDocumentFolders", () => true],
  [
    "loadDocumentSummary",
    (obj) =>
      isNonEmptyString(prop(obj, "localId")) &&
      isOptBool(prop(obj, "requireHydrated")),
  ],
  [
    "findDocumentSummary",
    (obj) => {
      const opts = prop(obj, "options");
      return (
        isNonEmptyString(prop(obj, "documentId")) &&
        (opts === undefined ||
          (isPlainRecord(opts) &&
            isOptStr(prop(opts, "containerId")) &&
            isOptBool(prop(opts, "requireHydrated"))))
      );
    },
  ],
  [
    "listDocumentFinalVoidUpdateIds",
    (obj) => isNonEmptyString(prop(obj, "documentId")),
  ],
  [
    "searchDocumentsDetailed",
    (obj) => {
      const opts = prop(obj, "options");
      if (!isPlainRecord(opts)) return false;
      const sort = prop(opts, "sort");
      const validSort =
        sort === undefined || typeof sort === "string" || isPlainRecord(sort);
      return (
        typeof prop(opts, "query") === "string" &&
        isValidScopeFields(opts) &&
        isOptPosInt(prop(opts, "limit")) &&
        isOptNonNegInt(prop(opts, "offset")) &&
        isOptBool(prop(opts, "allowEmptyQuery")) &&
        isOptStringList(prop(opts, "documentKinds")) &&
        isOptStringList(prop(opts, "itemKinds")) &&
        validSort
      );
    },
  ],
  [
    "queryCalendarDetailed",
    (obj) => {
      const opts = prop(obj, "options");
      return (
        isPlainRecord(opts) &&
        isNonEmptyString(prop(opts, "startDate")) &&
        isNonEmptyString(prop(opts, "endDate")) &&
        isValidScopeFields(opts) &&
        isOptStringList(prop(opts, "documentKinds")) &&
        isOptStringList(prop(opts, "categories")) &&
        isOptStringList(prop(opts, "sourceLocalIds")) &&
        isOptStringList(prop(opts, "excludedSourceLocalIds"))
      );
    },
  ],
  [
    "listCalendarSources",
    (obj) => {
      const opts = prop(obj, "options");
      if (opts === undefined) return true;
      return (
        isPlainRecord(opts) &&
        isValidScopeFields(opts) &&
        isOptStringList(prop(opts, "documentKinds"))
      );
    },
  ],
  [
    "listPendingWrites",
    (obj) =>
      isOptPosInt(prop(obj, "limit")) && isOptBool(prop(obj, "withLeavers")),
  ],
  [
    "confirmHeldPlace",
    (obj) => isValidConfirmHeldPlaceInput(prop(obj, "input")),
  ],
  ["dismissLocalSyncNotice", (obj) => isNonEmptyString(prop(obj, "noticeId"))],
  ["getBlobThumbnail", (obj) => isNonEmptyString(prop(obj, "storageKey"))],
  [
    "recordBlobThumbnail",
    (obj) => {
      const status = prop(obj, "status");
      const mimeType = prop(obj, "mimeType");
      const validMime =
        status === "ready" ? isNonEmptyString(mimeType) : mimeType === null;
      return (
        isNonEmptyString(prop(obj, "storageKey")) &&
        typeof status === "string" &&
        VALID_THUMBNAIL_STATUS.has(status) &&
        validMime
      );
    },
  ],
  ["deleteBlobThumbnail", (obj) => isNonEmptyString(prop(obj, "storageKey"))],
  [
    "listBlobsNeedingThumbnails",
    (obj) =>
      isOptNullableStr(prop(obj, "after")) && isOptPosInt(prop(obj, "limit")),
  ],
  [
    "listContactIdentityCandidates",
    (obj) => {
      const opts = prop(obj, "options");
      if (opts === undefined) return true;
      return (
        isPlainRecord(opts) &&
        isOptStr(prop(opts, "userId")) &&
        isOptStr(prop(opts, "alias")) &&
        isOptStr(prop(opts, "documentId")) &&
        isOptStringList(prop(opts, "localIds")) &&
        isOptPosInt(prop(opts, "limit"))
      );
    },
  ],
  [
    "syncRequestDocumentSync",
    (obj) =>
      isNonEmptyString(prop(obj, "localId")) &&
      isNonEmptyString(prop(obj, "documentId")) &&
      isOptBool(prop(obj, "ifNeeded")),
  ],
  [
    "syncRequestAttachmentSync",
    (obj) =>
      isNonEmptyString(prop(obj, "localId")) &&
      isNonEmptyString(prop(obj, "documentId")),
  ],
  [
    "syncWantGroupNames",
    (obj) => isNonEmptyString(prop(obj, "organizationId")),
  ],
  ["syncPullDocumentPage", (obj) => isValidPullFrontier(prop(obj, "frontier"))],
  [
    "syncFetchPurgeProof",
    (obj) =>
      isNonEmptyString(prop(obj, "documentId")) &&
      isOptStr(prop(obj, "checkpointManifestHash")),
  ],
  [
    "syncQueryContainerProjections",
    (obj) => {
      const ids = prop(obj, "containerIds");
      return (
        Array.isArray(ids) &&
        ids.length > 0 &&
        ids.length <= MAX_PROJECTION_QUERY_CONTAINERS &&
        ids.every(isNonEmptyString) &&
        isOptBool(prop(obj, "includeMetadataDocument"))
      );
    },
  ],
  [
    "syncListDocumentAttachments",
    (obj) => isNonEmptyString(prop(obj, "documentId")),
  ],
]);

export function hasValidQueryOrSyncExtraPayload(
  obj: Record<string, unknown>,
  method: string,
): boolean {
  const validator = QUERY_AND_SYNC_VALIDATORS.get(method);
  return validator ? validator(obj) === true : false;
}
