import {
  EXTRA_ENGINE_METHODS,
  hasValidExtraMethodPayload,
} from "./coLocatedRustEngineExtraValidators";

const MAX_WORKER_PAYLOAD_BYTES = 256 * 1024 * 1024;
const MAX_SAVE_DOC_TEXT_CHARS = 32 * 1024 * 1024;
const MAX_SAVE_DOC_FIELDS = 1_000;
const MAX_SAVE_DOC_FIELD_CHARS = 1_024 * 1_024;
const MAX_SAVE_DOC_ROWS = 50_000;
const MAX_SAVE_DOC_ATTACHMENTS = 5_000;

export const KNOWN_ENGINE_METHODS = new Set<string>([
  "open",
  "version",
  "migrateSchema",
  "upsertContainer",
  "listContainers",
  "saveDocument",
  "readDocument",
  "listDocuments",
  "searchDocuments",
  "queryCalendar",
  "writeBlob",
  "readBlob",
  "deleteBlob",
  "exportBackup",
  "inspectBackup",
  "restoreBackup",
  "syncStart",
  "syncSetSession",
  "syncInstallCredentials",
  "syncNow",
  "syncStatus",
  "syncLogout",
  "syncSetOnline",
  "close",
  "delete",
  ...EXTRA_ENGINE_METHODS,
]);

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function prop(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isOptionalNonEmptyString(value: unknown): boolean {
  return value === undefined || isNonEmptyString(value);
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isBoundedBytes(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array && value.byteLength <= MAX_WORKER_PAYLOAD_BYTES
  );
}

function isOptionalPositiveInt(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isInteger(value) && value > 0)
  );
}

function isValidOpenOptions(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  const cipher = prop(value, "cipher");
  const validCipher =
    cipher === "sqlcipher" ||
    cipher === "chacha20" ||
    cipher === "aes128cbc" ||
    cipher === "aes256cbc" ||
    cipher === "ascon128";
  const persistence = prop(value, "persistence");
  const validPersistence =
    persistence === "memory" || persistence === "opfs-sahpool";
  return (
    isNonEmptyString(prop(value, "dbName")) &&
    isNonEmptyString(prop(value, "scopeKey")) &&
    isNonEmptyString(prop(value, "key")) &&
    isOptionalNonEmptyString(prop(value, "runtimePeerSeed")) &&
    validCipher &&
    validPersistence
  );
}

function isValidBackupExportOptions(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  const password = prop(value, "password");
  const allowUnencrypted = prop(value, "allowUnencrypted");
  const kdf = prop(value, "kdfIterations");
  const validAuth =
    password !== undefined
      ? isNonEmptyString(password) && allowUnencrypted !== true
      : allowUnencrypted === true;
  const validKdf =
    kdf === undefined ||
    (typeof kdf === "number" &&
      Number.isInteger(kdf) &&
      kdf > 0 &&
      kdf <= 0xffffffff);
  return (
    validAuth &&
    validKdf &&
    isOptionalBoolean(allowUnencrypted) &&
    isOptionalBoolean(prop(value, "includeBlobs")) &&
    isOptionalNonEmptyString(prop(value, "databaseId")) &&
    isOptionalNonEmptyString(prop(value, "signingFingerprint")) &&
    isOptionalNonEmptyString(prop(value, "userAgent"))
  );
}

function isValidBackupRestoreOptions(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isOptionalNonEmptyString(prop(value, "password")) &&
    isOptionalBoolean(prop(value, "allowUnencrypted")) &&
    isOptionalNonEmptyString(prop(value, "trustDomain"))
  );
}

function isValidContainerParams(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    isNonEmptyString(prop(value, "id")) &&
    typeof prop(value, "organizationId") === "string" &&
    isOptionalNonEmptyString(prop(value, "parentId")) &&
    isOptionalNonEmptyString(prop(value, "metadataDocumentId")) &&
    isOptionalNonEmptyString(prop(value, "systemSlot")) &&
    isOptionalNonEmptyString(prop(value, "displayName")) &&
    isOptionalNonEmptyString(prop(value, "icon")) &&
    isOptionalNonEmptyString(prop(value, "effectiveAccessLevel")) &&
    isOptionalNonEmptyString(prop(value, "localCreatedAt")) &&
    isOptionalNonEmptyString(prop(value, "localUpdatedAt")) &&
    isOptionalNonEmptyString(prop(value, "serverCreatedAt")) &&
    isOptionalNonEmptyString(prop(value, "serverUpdatedAt")) &&
    isOptionalBoolean(prop(value, "rootLaneMember"))
  );
}

function isValidSaveDocRow(row: unknown): boolean {
  return (
    isPlainRecord(row) &&
    isNonEmptyString(prop(row, "id")) &&
    isValidSaveDocFields(prop(row, "fields"), false)
  );
}

function isValidSaveDocAttachment(att: unknown): boolean {
  if (!isPlainRecord(att)) {
    return false;
  }
  const byteLength = prop(att, "byteLength");
  return (
    isNonEmptyString(prop(att, "slotId")) &&
    isNonEmptyString(prop(att, "name")) &&
    isNonEmptyString(prop(att, "contentSha256")) &&
    isOptionalNonEmptyString(prop(att, "storageKey")) &&
    isOptionalNonEmptyString(prop(att, "blobId")) &&
    isOptionalNonEmptyString(prop(att, "mimeType")) &&
    typeof byteLength === "number" &&
    Number.isInteger(byteLength) &&
    byteLength >= 0
  );
}

function hasValidSaveDocOptionals(value: Record<string, unknown>): boolean {
  return (
    isOptionalNonEmptyString(prop(value, "documentId")) &&
    isOptionalNonEmptyString(prop(value, "containerId")) &&
    isOptionalNonEmptyString(prop(value, "organizationId")) &&
    isOptionalNonEmptyString(prop(value, "documentKind")) &&
    isOptionalNonEmptyString(prop(value, "userId")) &&
    isOptionalNonEmptyString(prop(value, "icon")) &&
    isOptionalNonEmptyString(prop(value, "effectiveAccessLevel"))
  );
}

function isValidSaveDocFields(fields: unknown, allowNull = true): boolean {
  if (!isPlainRecord(fields)) {
    return false;
  }
  const entries = Object.entries(fields);
  if (entries.length > MAX_SAVE_DOC_FIELDS) {
    return false;
  }
  for (const [, val] of entries) {
    if (
      !(allowNull && val === null) &&
      (typeof val !== "string" || val.length > MAX_SAVE_DOC_FIELD_CHARS)
    ) {
      return false;
    }
  }
  return true;
}

function isValidSyncSession(session: unknown): boolean {
  if (!isPlainRecord(session)) {
    return false;
  }
  const ticket = prop(session, "loginWsTicket");
  const validTicket =
    ticket === undefined ||
    (isPlainRecord(ticket) &&
      isNonEmptyString(prop(ticket, "ticket")) &&
      typeof prop(ticket, "issuedAtMs") === "number" &&
      Number.isFinite(prop(ticket, "issuedAtMs")));
  return (
    isNonEmptyString(prop(session, "userId")) &&
    isNonEmptyString(prop(session, "token")) &&
    typeof prop(session, "issuedAtMs") === "number" &&
    Number.isFinite(prop(session, "issuedAtMs")) &&
    validTicket
  );
}

function isValidSyncCredentials(credentials: unknown): boolean {
  if (!isPlainRecord(credentials)) {
    return false;
  }
  if (
    prop(credentials, "runtimePeerSeed") !== undefined ||
    prop(credentials, "peerId") !== undefined
  ) {
    return false;
  }
  const author = prop(credentials, "author");
  if (
    !isPlainRecord(author) ||
    !isNonEmptyString(prop(author, "organizationId")) ||
    !isNonEmptyString(prop(author, "signerUserId"))
  ) {
    return false;
  }
  const useEnrolledDeviceSigner = prop(author, "useEnrolledDeviceSigner");
  const validAuthorKeys =
    useEnrolledDeviceSigner === true
      ? isOptionalNonEmptyString(prop(author, "signerDeviceId"))
      : isNonEmptyString(prop(author, "signerDeviceId")) &&
        isNonEmptyString(prop(author, "signerPublicKeyBase64")) &&
        isNonEmptyString(prop(author, "signerSecretKeyBase64"));
  if (!validAuthorKeys) {
    return false;
  }
  const callerKeys = prop(credentials, "callerKeys");
  const knownKeks = prop(credentials, "knownKeks");
  const userTargets = prop(credentials, "userTargets");
  const groupPolicies = prop(credentials, "groupPolicies");
  const signerPublicKeys = prop(credentials, "signerPublicKeys");
  return (
    (callerKeys === undefined || isPlainRecord(callerKeys)) &&
    (knownKeks === undefined || isPlainRecord(knownKeks)) &&
    (userTargets === undefined || Array.isArray(userTargets)) &&
    (groupPolicies === undefined || Array.isArray(groupPolicies)) &&
    (signerPublicKeys === undefined || Array.isArray(signerPublicKeys))
  );
}

function isValidSyncStartPayload(obj: Record<string, unknown>): boolean {
  const config = prop(obj, "config");
  const session = prop(obj, "session");
  if (!isPlainRecord(config)) {
    return false;
  }
  const configUserId = prop(config, "userId");
  if (
    !isNonEmptyString(prop(config, "apiOrigin")) ||
    !isOptionalNonEmptyString(prop(config, "appKind")) ||
    !isNonEmptyString(configUserId) ||
    !isNonEmptyString(prop(config, "deviceId")) ||
    !isOptionalBoolean(prop(obj, "initialCrawl"))
  ) {
    return false;
  }
  if (session === undefined) {
    return true;
  }
  return (
    isPlainRecord(session) &&
    isValidSyncSession(session) &&
    prop(session, "userId") === configUserId
  );
}

function isValidSaveDocParams(value: unknown): boolean {
  if (
    !isPlainRecord(value) ||
    !isNonEmptyString(prop(value, "localId")) ||
    !hasValidSaveDocOptionals(value)
  ) {
    return false;
  }
  const text = prop(value, "text");
  if (
    text !== undefined &&
    (typeof text !== "string" || text.length > MAX_SAVE_DOC_TEXT_CHARS)
  ) {
    return false;
  }
  if (prop(value, "runtimePeerSeed") !== undefined) {
    return false;
  }
  const fields = prop(value, "fields");
  if (fields !== undefined && !isValidSaveDocFields(fields)) {
    return false;
  }
  const rows = prop(value, "rows");
  if (
    rows !== undefined &&
    (!Array.isArray(rows) ||
      rows.length > MAX_SAVE_DOC_ROWS ||
      !rows.every(isValidSaveDocRow))
  ) {
    return false;
  }
  const attachments = prop(value, "attachments");
  if (
    attachments !== undefined &&
    (!Array.isArray(attachments) ||
      attachments.length > MAX_SAVE_DOC_ATTACHMENTS ||
      !attachments.every(isValidSaveDocAttachment))
  ) {
    return false;
  }
  return true;
}

export function hasValidMethodPayload(
  obj: Record<string, unknown>,
  method: string,
): boolean {
  switch (method) {
    case "open":
      return isValidOpenOptions(prop(obj, "options"));
    case "version":
    case "migrateSchema":
    case "syncStatus":
    case "close":
      return true;
    case "syncLogout":
      return isOptionalBoolean(prop(obj, "revokeSession"));
    case "syncSetOnline":
      return typeof prop(obj, "online") === "boolean";
    case "syncStart":
      return isValidSyncStartPayload(obj);
    case "syncSetSession":
      return isValidSyncSession(prop(obj, "session"));
    case "syncInstallCredentials":
      return isValidSyncCredentials(prop(obj, "credentials"));
    case "syncNow": {
      const parentId = prop(obj, "parentId");
      const containerId = prop(obj, "containerId");
      const resetBackoff = prop(obj, "resetBackoff");
      return (
        !(parentId !== undefined && containerId !== undefined) &&
        isOptionalNonEmptyString(parentId) &&
        isOptionalNonEmptyString(containerId) &&
        (resetBackoff === undefined || typeof resetBackoff === "boolean")
      );
    }
    case "delete": {
      const opts = prop(obj, "options");
      return opts === undefined || isValidOpenOptions(opts);
    }
    case "upsertContainer":
      return isValidContainerParams(prop(obj, "params"));
    case "listContainers":
      return isOptionalNonEmptyString(prop(obj, "organizationId"));
    case "saveDocument":
      return isValidSaveDocParams(prop(obj, "params"));
    case "readDocument":
      return isNonEmptyString(prop(obj, "localId"));
    case "listDocuments":
      return isNonEmptyString(prop(obj, "containerId"));
    case "searchDocuments":
      return (
        typeof prop(obj, "query") === "string" &&
        isOptionalPositiveInt(prop(obj, "limit"))
      );
    case "queryCalendar":
      return (
        isNonEmptyString(prop(obj, "startDate")) &&
        isNonEmptyString(prop(obj, "endDate"))
      );
    case "writeBlob":
      return (
        isNonEmptyString(prop(obj, "storageKey")) &&
        isBoundedBytes(prop(obj, "bytes"))
      );
    case "readBlob":
    case "deleteBlob":
      return isNonEmptyString(prop(obj, "storageKey"));
    case "exportBackup":
      return isValidBackupExportOptions(prop(obj, "options"));
    case "inspectBackup":
      return (
        isBoundedBytes(prop(obj, "archiveBytes")) &&
        isOptionalNonEmptyString(prop(obj, "password"))
      );
    case "restoreBackup":
      return (
        isBoundedBytes(prop(obj, "archiveBytes")) &&
        isValidBackupRestoreOptions(prop(obj, "options"))
      );
    default:
      return hasValidExtraMethodPayload(obj, method);
  }
}
