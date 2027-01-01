import { ENGINE_WORKFLOW_POLICIES } from "../coLocatedRustEngineWorkflowPolicies";
import type { CoLocatedRustEngineWorkflowRequest } from "../coLocatedRustEngineWorkflowProtocol";
import {
  each,
  type FieldsCheck,
  isAbsent,
  isBoolean,
  isListOf,
  isNonEmptyString,
  isNullable,
  isOneOf,
  isOptional,
  isOptionalBoolean,
  isOptionalNonEmptyString,
  isOptionalNullableNonEmptyString,
  isOptionalPositiveInt,
  isPlainRecord,
  isPositiveInt,
  isRecord,
  isSafeIntFrom,
  isString,
  passesPayloadChecks,
  payloadChecks,
  prop,
  type ValueCheck,
  within,
  withinOptional,
} from "./payloadChecks";

const MAX_STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_IDENTITY_KEY_BYTES = 8 * 1024;
const MAX_ORG_IDS = 1_000;

// Wider than `isSafeIntFrom(0)`, which the queries use.
const isOptionalCount = isOptional(
  (value) => typeof value === "number" && Number.isInteger(value) && value >= 0,
);

const CLAIM_TOKEN_ASCII_PATTERN = /^[!-~]{16,256}$/;

/** Operations whose result holds a secret, so that only its claimant may take it. */
const SECRET_AUTH_OPS = new Set<unknown>([
  "login",
  "startDevicePairing",
  "exportPairingSession",
  "finishDevicePairing",
  "recoverWithSeedPhrase",
  "twoFactorSetup",
  "twoFactorEnable",
  "twoFactorRegenerateRecoveryCodes",
]);

function isClaimToken(value: unknown): boolean {
  return isString(value) && CLAIM_TOKEN_ASCII_PATTERN.test(value);
}

const isOptionalClaimToken = isOptional(isClaimToken);

/** `key` names an operation that the engine has for `method`. */
function namesOperationOf(
  method: keyof typeof ENGINE_WORKFLOW_POLICIES,
  key = "operation",
): FieldsCheck {
  return each(isOneOf(...Object.keys(ENGINE_WORKFLOW_POLICIES[method])), key);
}

/** A claim token, which may be left out unless `key` names one of `secretOps`. */
function hasClaimToken(
  secretOps: ReadonlySet<unknown> = new Set(),
  key = "operation",
): FieldsCheck {
  return (input) =>
    (secretOps.has(prop(input, key)) ? isClaimToken : isOptionalClaimToken)(
      prop(input, "claimToken"),
    );
}

function isBytesUpTo(maxBytes: number): ValueCheck {
  return (value) =>
    value instanceof Uint8Array &&
    value.byteLength > 0 &&
    value.byteLength <= maxBytes;
}

const isJournalScope = isRecord(
  each(
    isOptional(
      isNullable(isRecord(each(isNonEmptyString, "deviceId", "fingerprint"))),
    ),
    "deviceSigner",
  ),
  each(
    isNonEmptyString,
    "identityTrustDomain",
    "organizationId",
    "userId",
    "signingFingerprint",
  ),
);

const NAMES_JOURNAL = [
  each(isJournalScope, "scope"),
  each(isNonEmptyString, "signingPublicKeyBase64"),
];

const NAMES_BACKUP_SESSION = [each(isNonEmptyString, "sessionId")];

/** A place in the history of a document, as the inspections take it. */
function inspects(...checks: ReadonlyArray<FieldsCheck>): FieldsCheck[] {
  return [
    within(
      "params",
      each(isNonEmptyString, "localId"),
      each(isOptionalNonEmptyString, "appKind"),
      each(isOptional(isSafeIntFrom(-1)), "stopIndex"),
      ...checks,
    ),
  ];
}

/** A backup has a password, or says in so many words that it has none. */
export function hasBackupProtection(options: Record<string, unknown>): boolean {
  const password = prop(options, "password");
  const allowUnencrypted = prop(options, "allowUnencrypted");
  return password !== undefined
    ? isNonEmptyString(password) && allowUnencrypted !== true
    : allowUnencrypted === true;
}

const WORKFLOW_PAYLOAD_CHECKS = payloadChecks<
  CoLocatedRustEngineWorkflowRequest["method"]
>({
  openIdentity: [
    within(
      "keyPairs",
      each(
        isBytesUpTo(MAX_IDENTITY_KEY_BYTES),
        "signingPublicKey",
        "signingSecretKey",
        "encapsulationPublicKey",
        "encapsulationSecretKey",
      ),
    ),
  ],
  closeIdentity: [],
  beginBackupExport: [
    within(
      "options",
      hasBackupProtection,
      each(isOptionalPositiveInt, "chunkSizeBytes"),
      each(isOptionalBoolean, "allowUnencrypted", "includeBlobs"),
    ),
  ],
  readBackupExportChunk: [
    ...NAMES_BACKUP_SESSION,
    each(isOptionalCount, "chunkIndex"),
  ],
  finishBackupExport: NAMES_BACKUP_SESSION,
  beginBackupRestore: [
    withinOptional(
      "options",
      each(isOptionalNonEmptyString, "password", "trustDomain"),
      each(isOptionalBoolean, "allowUnencrypted"),
      each(isOptionalPositiveInt, "totalBytes"),
    ),
  ],
  appendBackupRestoreChunk: [
    ...NAMES_BACKUP_SESSION,
    each(isBytesUpTo(MAX_STREAM_CHUNK_BYTES), "bytes"),
    each(isOptionalCount, "chunkIndex"),
  ],
  finishBackupRestore: NAMES_BACKUP_SESSION,
  abortBackupSession: NAMES_BACKUP_SESSION,
  setContainerPrimaryDocument: [
    within(
      "params",
      each(isAbsent, "runtimePeerSeed"),
      each(isNonEmptyString, "containerId"),
      each(isOptionalNullableNonEmptyString, "documentId"),
      each(isOptionalNonEmptyString, "userId"),
    ),
  ],
  listRecoveryFolders: [
    each(isOptionalNonEmptyString, "currentOrganizationId"),
    each(
      isOptional(isListOf(isNonEmptyString, MAX_ORG_IDS)),
      "accessibleOrganizationIds",
    ),
  ],
  discardRecoveryFolder: [
    each(isNonEmptyString, "containerId", "organizationId", "expectedRevision"),
  ],
  listPendingDownloads: [],
  listDownloadHistory: [],
  clearDownloadHistory: [],
  listBlobInfo: [
    withinOptional(
      "input",
      each(isOptional(isString), "query"),
      withinOptional(
        "sort",
        each(isOneOf("asc", "desc"), "direction"),
        each(isOneOf("byteLength", "mimeType", "updated"), "key"),
      ),
      each(isOptionalCount, "limit", "offset"),
    ),
  ],
  listBlobAttribution: [
    within(
      "params",
      (params) =>
        ["blobId", "documentId", "localId"].some((key) =>
          isNonEmptyString(prop(params, key)),
        ),
      each(isOptionalNonEmptyString, "blobId", "documentId", "localId"),
    ),
  ],
  listContainerAttribution: [
    within("params", each(isNonEmptyString, "containerId")),
  ],
  listDocumentAttribution: [
    within(
      "params",
      each(isNonEmptyString, "localId"),
      each(isOptionalNonEmptyString, "appKind"),
    ),
  ],
  inspectDocumentBlame: inspects(each(isOptionalPositiveInt, "maxCharacters")),
  inspectFieldHistory: inspects(each(isNonEmptyString, "fieldKey")),
  inspectRowHistory: inspects(each(isNonEmptyString, "rowId")),
  inspectDeletedRegions: inspects(),
  inspectDeletedRows: inspects(),
  verifyProvenanceBundle: [
    within(
      "params",
      each(isNonEmptyString, "bundleJson"),
      each(isOptionalNonEmptyString, "trustManifestJson"),
      each(isOptionalCount, "nowUnixSeconds"),
      each(isOptionalBoolean, "allowExpiredFreshness"),
    ),
  ],
  measureOrgDeviceDataUsage: [each(isNonEmptyString, "organizationId")],
  clearRemoteSyncState: [
    within(
      "params",
      each(isNonEmptyString, "organizationId"),
      each(isOptionalNonEmptyString, "nowIso"),
      withinOptional(
        "replacement",
        each(isNonEmptyString, "organizationId", "rootContainerId", "userId"),
        each(isOptionalNonEmptyString, "identityTrustDomain"),
      ),
    ),
  ],
  getPolicyJournalStatus: NAMES_JOURNAL,
  abandonPolicyJournal: [
    within(
      "params",
      ...NAMES_JOURNAL,
      each(isPlainRecord, "expectedMutation"),
      each(isBoolean, "acknowledgeUnknownOutcome"),
    ),
  ],
  discardUnreadablePolicyJournal: [
    within(
      "params",
      ...NAMES_JOURNAL,
      each(isNonEmptyString, "expectedRecordId"),
      each(isBoolean, "acknowledgeUnknownOutcome"),
    ),
  ],
  remoteContainerMutation: [
    within(
      "input",
      namesOperationOf("remoteContainerMutation"),
      hasClaimToken(),
    ),
  ],
  remoteAuthWorkflow: [
    within(
      "input",
      namesOperationOf("remoteAuthWorkflow"),
      hasClaimToken(SECRET_AUTH_OPS),
    ),
  ],
  remoteOrgWorkflow: [
    within("input", namesOperationOf("remoteOrgWorkflow"), hasClaimToken()),
  ],
  remoteRootAdmin: [
    within(
      "input",
      each(isBoolean, "isRoot"),
      namesOperationOf("remoteRootAdmin"),
      hasClaimToken(),
    ),
  ],
  remoteBillingWorkflow: [
    within(
      "input",
      each(isNonEmptyString, "organizationId"),
      namesOperationOf("remoteBillingWorkflow", "action"),
      hasClaimToken(new Set(["createStripeCheckout"]), "action"),
    ),
  ],
  remoteRootBillingAdmin: [
    within(
      "input",
      each(isBoolean, "isRoot"),
      namesOperationOf("remoteRootBillingAdmin"),
      hasClaimToken(),
    ),
  ],
  takeRemoteWorkflowResult: [
    each(isPositiveInt, "workflowId"),
    each(isClaimToken, "claimToken"),
  ],
});

export const WORKFLOW_ENGINE_METHODS: ReadonlySet<string> = new Set(
  WORKFLOW_PAYLOAD_CHECKS.keys(),
);

export function hasValidWorkflowMethodPayload(
  obj: Record<string, unknown>,
  method: string,
): boolean {
  return passesPayloadChecks(WORKFLOW_PAYLOAD_CHECKS, obj, method);
}
