import type {
  CoLocatedRustEngineMutationCommand,
  CoLocatedRustEngineMutationRequest,
} from "./coLocatedRustEngineMutationProtocol";
import {
  each,
  isAbsent,
  isListOf,
  isMapOf,
  isNonEmptyString,
  isNullable,
  isOptional,
  isOptionalBoolean,
  isOptionalNullableString,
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

const MAX_RELINK_CONTAINER_IDS = 1_000;
const MAX_RESTORE_ROWS = 10_000;
const MAX_RESTORE_ATTACHMENTS = 512;
const MAX_SEED_ASSETS = 256;

function isValidSeedAssets(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > MAX_SEED_ASSETS) return false;
  return entries.every(
    ([path, b64]) =>
      path.length > 0 &&
      !path.includes("..") &&
      !path.startsWith("/") &&
      typeof b64 === "string",
  );
}

const isStringMap = isMapOf(isString);

const isRestoreRow = isRecord(
  each(isNonEmptyString, "id"),
  each(isStringMap, "fields"),
);

const isRestoreAttachment = isRecord(
  each(isNonEmptyString, "slotId", "contentSha256", "name"),
  each(isSafeIntFrom(0), "byteLength"),
  each(isOptionalNullableString, "mimeType"),
);

const isRestoreContent = isRecord(
  each(isString, "text"),
  each(isOptional(isStringMap), "structuredFields"),
  each(isOptional(isListOf(isRestoreRow, MAX_RESTORE_ROWS)), "rows"),
  each(
    isOptional(isListOf(isRestoreAttachment, MAX_RESTORE_ATTACHMENTS)),
    "attachments",
  ),
  each(isOptional(isNullable(isString)), "icon"),
);

// The worker gives the engine its own seed, so no caller may send one.
const hasNoPeerSeed = each(isAbsent, "runtimePeerSeed");

const isRelinkedContainers = isOptional(
  isListOf(isNonEmptyString, MAX_RELINK_CONTAINER_IDS),
);

/** What both seed commands read from the seed itself. */
const SEED_SOURCE = [
  each(isNonEmptyString, "rootId", "writerUserId", "signingPrivateKeyBase64"),
  each(
    isOptionalNullableString,
    "epoch1UserEncryptionSecretKeyBase64",
    "identityTrustDomain",
  ),
  each(isValidSeedAssets, "assets"),
  each(isOptionalString, "blobKeyBase64", "blobNamespace"),
];

const MUTATION_PAYLOAD_CHECKS = payloadChecks<
  CoLocatedRustEngineMutationRequest["method"]
>({
  createChildContainer: [
    within(
      "params",
      hasNoPeerSeed,
      each(isNonEmptyString, "parentId", "name"),
      each(isOptionalString, "organizationId", "containerId", "userId"),
      each(isOptionalNullableString, "icon", "systemSlot"),
      each(isOptionalBoolean, "deferRemoteSync", "awaitParentListing"),
    ),
  ],
  ensureSystemContainer: [
    within(
      "params",
      hasNoPeerSeed,
      each(isNonEmptyString, "parentId", "systemSlot", "name"),
      each(isOptional(isString), "organizationId"),
      each(isOptionalString, "localCopyId", "userId"),
      each(isOptionalNullableString, "icon"),
      each(
        isOptionalBoolean,
        "deferRemoteSync",
        "promoteLocalOnly",
        "awaitParentListing",
      ),
    ),
  ],
  renameContainer: [
    within(
      "params",
      hasNoPeerSeed,
      each(isNonEmptyString, "containerId", "name"),
      each(isOptionalString, "userId"),
    ),
  ],
  setContainerIcon: [
    within(
      "params",
      hasNoPeerSeed,
      each(isNonEmptyString, "containerId"),
      each(isOptionalNullableString, "icon"),
      each(isOptionalString, "userId"),
    ),
  ],
  moveContainer: [each(isNonEmptyString, "containerId", "targetParentId")],
  cancelContainerMove: [each(isNonEmptyString, "containerId")],
  discardBlockedContainerCreate: [each(isNonEmptyString, "containerId")],
  deleteContainer: [
    each(isNonEmptyString, "containerId"),
    each(isOptionalString, "requiredAncestorId"),
  ],
  // A permanent deletion of a folder, or with a continuation its next run.
  purgeContainer: [
    each(isNonEmptyString, "containerId"),
    each(isOptionalString, "continuation"),
  ],
  emptyTrash: [
    each(isNonEmptyString, "trashContainerId"),
    each(isOptionalString, "continuation"),
  ],
  purgeDocument: [
    each(isNonEmptyString, "localId"),
    each(
      isOptionalString,
      "documentId",
      "expectedContainerId",
      "expectedTrashId",
    ),
  ],
  copyDocument: [
    within(
      "params",
      each(isNonEmptyString, "sourceLocalId", "containerId"),
      each(isOptionalString, "userId"),
    ),
  ],
  relinkDocument: [
    within(
      "params",
      (params) =>
        isNonEmptyString(prop(params, "localId")) ||
        isNonEmptyString(prop(params, "documentId")),
      each(
        isOptionalString,
        "localId",
        "documentId",
        "targetContainerId",
        "sourceContainerId",
      ),
      each(isRelinkedContainers, "addContainerIds", "removeContainerIds"),
      each(isOptionalBoolean, "replaceLinkedContainers"),
    ),
  ],
  restoreDocumentContent: [
    within(
      "params",
      hasNoPeerSeed,
      each(isNonEmptyString, "localId"),
      // Either a place in the history or the content itself.
      (params) =>
        (prop(params, "stopIndex") === undefined) !==
        (prop(params, "content") === undefined),
      each(isOptional(isSafeIntFrom(-1)), "stopIndex"),
      each(isOptional(isRestoreContent), "content"),
      each(isOptionalString, "userId", "authorUserId"),
    ),
  ],
  syncRefreshRootLane: [
    withinOptional(
      "options",
      each(
        isOptionalBoolean,
        "clearPrincipalPolicyCaches",
        "confirmRootChildListing",
        "includeActiveRootChildLane",
      ),
      each(isOptionalString, "organizationId"),
    ),
  ],
  seedLocalContinuity: [
    within(
      "params",
      ...SEED_SOURCE,
      each(isNonEmptyString, "organizationId"),
      each(isOptionalString, "referenceDate"),
      each(isOptionalBoolean, "applyMemberAdditions"),
    ),
  ],
  seedLocalSyncRefusals: [
    within(
      "params",
      each(
        isNonEmptyString,
        "organizationId",
        "rootId",
        "signingPrivateKeyBase64",
      ),
      each(isOptionalString, "targetFolderId"),
      each(isOptionalBoolean, "includeLocalSyncNotice"),
    ),
  ],
  seedVerifyLocal: [
    within(
      "params",
      ...SEED_SOURCE,
      each(isOptionalString, "verifyFoldersReferenceDate"),
      each(isOptionalBoolean, "expectMemberAdditions"),
    ),
  ],
});

export const DEVICE_FIRST_ENGINE_METHODS: ReadonlySet<string> = new Set(
  MUTATION_PAYLOAD_CHECKS.keys(),
);

export function isMutationEngineCommand<T extends { readonly method: string }>(
  command: T,
): command is Extract<T, CoLocatedRustEngineMutationCommand> {
  return DEVICE_FIRST_ENGINE_METHODS.has(command.method);
}

export function hasValidMutationMethodPayload(
  obj: Record<string, unknown>,
  method: string,
): boolean {
  return passesPayloadChecks(MUTATION_PAYLOAD_CHECKS, obj, method);
}
