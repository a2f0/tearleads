import { ENGINE_WORKFLOW_POLICIES } from "./coLocatedRustEngineWorkflowPolicies";

const MAX_STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_IDENTITY_KEY_BYTES = 8 * 1024;
const MAX_ORG_IDS = 1_000;

export const WORKFLOW_ENGINE_METHODS = new Set<string>([
  "openIdentity",
  "closeIdentity",
  "beginBackupExport",
  "readBackupExportChunk",
  "finishBackupExport",
  "beginBackupRestore",
  "appendBackupRestoreChunk",
  "finishBackupRestore",
  "abortBackupSession",
  "setContainerPrimaryDocument",
  "listRecoveryFolders",
  "discardRecoveryFolder",
  "listPendingDownloads",
  "listDownloadHistory",
  "clearDownloadHistory",
  "listBlobInfo",
  "listBlobAttribution",
  "listContainerAttribution",
  "listDocumentAttribution",
  "inspectDocumentBlame",
  "inspectFieldHistory",
  "inspectRowHistory",
  "inspectDeletedRegions",
  "inspectDeletedRows",
  "measureOrgDeviceDataUsage",
  "clearRemoteSyncState",
  "getPolicyJournalStatus",
  "abandonPolicyJournal",
  "discardUnreadablePolicyJournal",
  "remoteContainerMutation",
  "remoteAuthWorkflow",
  "remoteOrgWorkflow",
  "remoteRootAdmin",
  "remoteBillingWorkflow",
  "remoteRootBillingAdmin",
  "takeRemoteWorkflowResult",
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

function isOplogInspectionParams(
  obj: Record<string, unknown>,
  options?: {
    readonly allowMaxCharacters?: boolean;
    readonly requiredKey?: string;
  },
): boolean {
  const params = prop(obj, "params");
  if (!isPlainRecord(params)) return false;
  return (
    isNonEmptyString(prop(params, "localId")) &&
    (options?.requiredKey === undefined ||
      isNonEmptyString(prop(params, options.requiredKey))) &&
    (!options?.allowMaxCharacters ||
      isOptPosInt(prop(params, "maxCharacters"))) &&
    isOptStr(prop(params, "appKind")) &&
    isValidStopIndex(prop(params, "stopIndex"))
  );
}

function isOptBool(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isOptNonNegInt(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isInteger(value) && value >= 0)
  );
}

function isPosInt(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

const CLAIM_TOKEN_ASCII_PATTERN = /^[!-~]{16,256}$/;

const SECRET_AUTH_OPS = new Set<string>([
  "login",
  "startDevicePairing",
  "exportPairingSession",
  "finishDevicePairing",
  "recoverWithSeedPhrase",
  "twoFactorSetup",
  "twoFactorEnable",
  "twoFactorRegenerateRecoveryCodes",
]);

function isValidClaimToken(value: unknown): boolean {
  return typeof value === "string" && CLAIM_TOKEN_ASCII_PATTERN.test(value);
}

function isOptClaimToken(value: unknown): boolean {
  return value === undefined || isValidClaimToken(value);
}

function isOptPosInt(value: unknown): boolean {
  return value === undefined || isPosInt(value);
}

function isValidJournalScope(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const ds = prop(value, "deviceSigner");
  const validDs =
    ds === undefined ||
    ds === null ||
    (isPlainRecord(ds) &&
      isNonEmptyString(prop(ds, "deviceId")) &&
      isNonEmptyString(prop(ds, "fingerprint")));
  return (
    validDs &&
    isNonEmptyString(prop(value, "identityTrustDomain")) &&
    isNonEmptyString(prop(value, "organizationId")) &&
    isNonEmptyString(prop(value, "userId")) &&
    isNonEmptyString(prop(value, "signingFingerprint"))
  );
}

function operationsOf(
  method: keyof typeof ENGINE_WORKFLOW_POLICIES,
): ReadonlySet<string> {
  return new Set(Object.keys(ENGINE_WORKFLOW_POLICIES[method]));
}

const REMOTE_CONTAINER_OPS = operationsOf("remoteContainerMutation");
const REMOTE_AUTH_OPS = operationsOf("remoteAuthWorkflow");
const REMOTE_ORG_OPS = operationsOf("remoteOrgWorkflow");
const REMOTE_ROOT_OPS = operationsOf("remoteRootAdmin");
const REMOTE_BILLING_ACTIONS = operationsOf("remoteBillingWorkflow");
const REMOTE_ROOT_BILLING_OPS = operationsOf("remoteRootBillingAdmin");

function isValidStopIndex(v: unknown): boolean {
  return (
    v === undefined ||
    (typeof v === "number" && Number.isSafeInteger(v) && v >= -1)
  );
}

function isKnownOperation(op: unknown, allowed: ReadonlySet<string>): boolean {
  return typeof op === "string" && allowed.has(op);
}

function validateRemoteOpInput(
  obj: Record<string, unknown>,
  allowedOps: ReadonlySet<string>,
  secretOps?: ReadonlySet<string>,
): boolean {
  const input = prop(obj, "input");
  if (!isPlainRecord(input)) return false;
  const op = prop(input, "operation");
  if (!isKnownOperation(op, allowedOps)) return false;
  const token = prop(input, "claimToken");
  return secretOps?.has(String(op))
    ? isValidClaimToken(token)
    : isOptClaimToken(token);
}

function validateRootAdminInput(
  obj: Record<string, unknown>,
  allowedOps: ReadonlySet<string>,
): boolean {
  const input = prop(obj, "input");
  return (
    isPlainRecord(input) &&
    typeof prop(input, "isRoot") === "boolean" &&
    isKnownOperation(prop(input, "operation"), allowedOps) &&
    isOptClaimToken(prop(input, "claimToken"))
  );
}

function isBoundedKeyBytes(value: unknown): boolean {
  return (
    value instanceof Uint8Array &&
    value.byteLength > 0 &&
    value.byteLength <= MAX_IDENTITY_KEY_BYTES
  );
}

const WORKFLOW_METHOD_VALIDATORS: ReadonlyMap<
  string,
  (obj: Record<string, unknown>) => boolean
> = new Map<string, (obj: Record<string, unknown>) => boolean>([
  [
    "openIdentity",
    (obj) => {
      const keyPairs = prop(obj, "keyPairs");
      return (
        isPlainRecord(keyPairs) &&
        isBoundedKeyBytes(prop(keyPairs, "signingPublicKey")) &&
        isBoundedKeyBytes(prop(keyPairs, "signingSecretKey")) &&
        isBoundedKeyBytes(prop(keyPairs, "encapsulationPublicKey")) &&
        isBoundedKeyBytes(prop(keyPairs, "encapsulationSecretKey"))
      );
    },
  ],
  ["closeIdentity", () => true],
  [
    "beginBackupExport",
    (obj) => {
      const opts = prop(obj, "options");
      if (!isPlainRecord(opts)) return false;
      const password = prop(opts, "password");
      const allowUnencrypted = prop(opts, "allowUnencrypted");
      const validAuth =
        password !== undefined
          ? isNonEmptyString(password) && allowUnencrypted !== true
          : allowUnencrypted === true;
      return (
        validAuth &&
        isOptPosInt(prop(opts, "chunkSizeBytes")) &&
        isOptBool(allowUnencrypted) &&
        isOptBool(prop(opts, "includeBlobs"))
      );
    },
  ],
  [
    "readBackupExportChunk",
    (obj) =>
      isNonEmptyString(prop(obj, "sessionId")) &&
      isOptNonNegInt(prop(obj, "chunkIndex")),
  ],
  ["finishBackupExport", (obj) => isNonEmptyString(prop(obj, "sessionId"))],
  [
    "beginBackupRestore",
    (obj) => {
      const opts = prop(obj, "options");
      if (opts === undefined) return true;
      return (
        isPlainRecord(opts) &&
        isOptStr(prop(opts, "password")) &&
        isOptBool(prop(opts, "allowUnencrypted")) &&
        isOptStr(prop(opts, "trustDomain")) &&
        isOptPosInt(prop(opts, "totalBytes"))
      );
    },
  ],
  [
    "appendBackupRestoreChunk",
    (obj) => {
      const bytes = prop(obj, "bytes");
      return (
        isNonEmptyString(prop(obj, "sessionId")) &&
        bytes instanceof Uint8Array &&
        bytes.byteLength > 0 &&
        bytes.byteLength <= MAX_STREAM_CHUNK_BYTES &&
        isOptNonNegInt(prop(obj, "chunkIndex"))
      );
    },
  ],
  ["finishBackupRestore", (obj) => isNonEmptyString(prop(obj, "sessionId"))],
  ["abortBackupSession", (obj) => isNonEmptyString(prop(obj, "sessionId"))],
  [
    "setContainerPrimaryDocument",
    (obj) => {
      const params = prop(obj, "params");
      if (!isPlainRecord(params)) return false;
      if (prop(params, "runtimePeerSeed") !== undefined) return false;
      const docId = prop(params, "documentId");
      return (
        isNonEmptyString(prop(params, "containerId")) &&
        (docId === undefined || docId === null || isNonEmptyString(docId)) &&
        isOptStr(prop(params, "userId"))
      );
    },
  ],
  [
    "listRecoveryFolders",
    (obj) => {
      const orgIds = prop(obj, "accessibleOrganizationIds");
      return (
        isOptStr(prop(obj, "currentOrganizationId")) &&
        (orgIds === undefined ||
          (Array.isArray(orgIds) &&
            orgIds.length <= MAX_ORG_IDS &&
            orgIds.every(isNonEmptyString)))
      );
    },
  ],
  [
    "discardRecoveryFolder",
    (obj) =>
      isNonEmptyString(prop(obj, "containerId")) &&
      isNonEmptyString(prop(obj, "organizationId")) &&
      isNonEmptyString(prop(obj, "expectedRevision")),
  ],
  ["listPendingDownloads", () => true],
  ["listDownloadHistory", () => true],
  ["clearDownloadHistory", () => true],
  [
    "listBlobInfo",
    (obj) => {
      const input = prop(obj, "input");
      if (input === undefined) return true;
      if (!isPlainRecord(input)) return false;
      const query = prop(input, "query");
      const sort = prop(input, "sort");
      const validQuery = query === undefined || typeof query === "string";
      const validSort =
        sort === undefined ||
        (isPlainRecord(sort) &&
          (prop(sort, "direction") === "asc" ||
            prop(sort, "direction") === "desc") &&
          (prop(sort, "key") === "byteLength" ||
            prop(sort, "key") === "mimeType" ||
            prop(sort, "key") === "updated"));
      return (
        validQuery &&
        validSort &&
        isOptNonNegInt(prop(input, "limit")) &&
        isOptNonNegInt(prop(input, "offset"))
      );
    },
  ],
  [
    "listBlobAttribution",
    (obj) => {
      const params = prop(obj, "params");
      if (!isPlainRecord(params)) return false;
      const blobId = prop(params, "blobId");
      const documentId = prop(params, "documentId");
      const localId = prop(params, "localId");
      const hasTarget =
        isNonEmptyString(blobId) ||
        isNonEmptyString(documentId) ||
        isNonEmptyString(localId);
      return (
        hasTarget &&
        isOptStr(blobId) &&
        isOptStr(documentId) &&
        isOptStr(localId)
      );
    },
  ],
  [
    "listContainerAttribution",
    (obj) => {
      const params = prop(obj, "params");
      return (
        isPlainRecord(params) && isNonEmptyString(prop(params, "containerId"))
      );
    },
  ],
  [
    "listDocumentAttribution",
    (obj) => {
      const params = prop(obj, "params");
      return (
        isPlainRecord(params) &&
        isNonEmptyString(prop(params, "localId")) &&
        isOptStr(prop(params, "appKind"))
      );
    },
  ],
  [
    "inspectDocumentBlame",
    (obj) => isOplogInspectionParams(obj, { allowMaxCharacters: true }),
  ],
  [
    "inspectFieldHistory",
    (obj) => isOplogInspectionParams(obj, { requiredKey: "fieldKey" }),
  ],
  [
    "inspectRowHistory",
    (obj) => isOplogInspectionParams(obj, { requiredKey: "rowId" }),
  ],
  ["inspectDeletedRegions", (obj) => isOplogInspectionParams(obj)],
  ["inspectDeletedRows", (obj) => isOplogInspectionParams(obj)],
  [
    "measureOrgDeviceDataUsage",
    (obj) => isNonEmptyString(prop(obj, "organizationId")),
  ],
  [
    "clearRemoteSyncState",
    (obj) => {
      const params = prop(obj, "params");
      if (
        !isPlainRecord(params) ||
        !isNonEmptyString(prop(params, "organizationId")) ||
        !isOptStr(prop(params, "nowIso"))
      ) {
        return false;
      }
      const rep = prop(params, "replacement");
      if (rep === undefined) return true;
      return (
        isPlainRecord(rep) &&
        isNonEmptyString(prop(rep, "organizationId")) &&
        isNonEmptyString(prop(rep, "rootContainerId")) &&
        isNonEmptyString(prop(rep, "userId")) &&
        isOptStr(prop(rep, "identityTrustDomain"))
      );
    },
  ],
  [
    "getPolicyJournalStatus",
    (obj) =>
      isValidJournalScope(prop(obj, "scope")) &&
      isNonEmptyString(prop(obj, "signingPublicKeyBase64")),
  ],
  [
    "abandonPolicyJournal",
    (obj) => {
      const params = prop(obj, "params");
      return (
        isPlainRecord(params) &&
        isValidJournalScope(prop(params, "scope")) &&
        isNonEmptyString(prop(params, "signingPublicKeyBase64")) &&
        isPlainRecord(prop(params, "expectedMutation")) &&
        typeof prop(params, "acknowledgeUnknownOutcome") === "boolean"
      );
    },
  ],
  [
    "discardUnreadablePolicyJournal",
    (obj) => {
      const params = prop(obj, "params");
      return (
        isPlainRecord(params) &&
        isValidJournalScope(prop(params, "scope")) &&
        isNonEmptyString(prop(params, "signingPublicKeyBase64")) &&
        isNonEmptyString(prop(params, "expectedRecordId")) &&
        typeof prop(params, "acknowledgeUnknownOutcome") === "boolean"
      );
    },
  ],
  [
    "remoteContainerMutation",
    (obj) => validateRemoteOpInput(obj, REMOTE_CONTAINER_OPS),
  ],
  [
    "remoteAuthWorkflow",
    (obj) => validateRemoteOpInput(obj, REMOTE_AUTH_OPS, SECRET_AUTH_OPS),
  ],
  ["remoteOrgWorkflow", (obj) => validateRemoteOpInput(obj, REMOTE_ORG_OPS)],
  ["remoteRootAdmin", (obj) => validateRootAdminInput(obj, REMOTE_ROOT_OPS)],
  [
    "remoteBillingWorkflow",
    (obj) => {
      const input = prop(obj, "input");
      if (!isPlainRecord(input)) return false;
      if (!isNonEmptyString(prop(input, "organizationId"))) return false;
      const action = prop(input, "action");
      if (!isKnownOperation(action, REMOTE_BILLING_ACTIONS)) return false;
      const token = prop(input, "claimToken");
      return action === "createStripeCheckout"
        ? isValidClaimToken(token)
        : isOptClaimToken(token);
    },
  ],
  [
    "remoteRootBillingAdmin",
    (obj) => validateRootAdminInput(obj, REMOTE_ROOT_BILLING_OPS),
  ],
  [
    "takeRemoteWorkflowResult",
    (obj) =>
      isPosInt(prop(obj, "workflowId")) &&
      isValidClaimToken(prop(obj, "claimToken")),
  ],
]);

export function hasValidWorkflowMethodPayload(
  obj: Record<string, unknown>,
  method: string,
): boolean {
  const validator = WORKFLOW_METHOD_VALIDATORS.get(method);
  return validator ? validator(obj) === true : false;
}
