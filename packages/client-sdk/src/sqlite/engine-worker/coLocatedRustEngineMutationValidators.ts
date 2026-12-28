import type { CoLocatedRustEngineMutationCommand } from "./coLocatedRustEngineMutationProtocol";

const MAX_RELINK_CONTAINER_IDS = 1_000;
const MAX_RESTORE_ROWS = 10_000;
const MAX_RESTORE_ATTACHMENTS = 512;
const MAX_SEED_ASSETS = 256;

export const DEVICE_FIRST_ENGINE_METHODS = new Set<string>([
  "createChildContainer",
  "ensureSystemContainer",
  "renameContainer",
  "setContainerIcon",
  "moveContainer",
  "cancelContainerMove",
  "discardBlockedContainerCreate",
  "deleteContainer",
  "purgeContainer",
  "emptyTrash",
  "purgeDocument",
  "copyDocument",
  "relinkDocument",
  "restoreDocumentContent",
  "syncRefreshRootLane",
  "seedLocalContinuity",
  "seedLocalSyncRefusals",
  "seedVerifyLocal",
]);

export function isMutationEngineCommand<T extends { readonly method: string }>(
  command: T,
): command is Extract<T, CoLocatedRustEngineMutationCommand> {
  return DEVICE_FIRST_ENGINE_METHODS.has(command.method);
}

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

/** A permanent deletion of the folder in `idField`, or its next run. */
const isPurgeOf = (idField: string) => (obj: Record<string, unknown>) =>
  isNonEmptyString(prop(obj, idField)) && isOptStr(prop(obj, "continuation"));

function isOptNullableStr(value: unknown): boolean {
  return value === undefined || value === null || isNonEmptyString(value);
}

function isOptBool(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isOptStringList(value: unknown, maxLen: number): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length <= maxLen &&
      value.every(isNonEmptyString))
  );
}

function isStringMap(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.values(value).every((v) => typeof v === "string")
  );
}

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

function isValidRestoreRows(rows: unknown): boolean {
  if (rows === undefined) return true;
  if (!Array.isArray(rows) || rows.length > MAX_RESTORE_ROWS) return false;
  return rows.every(
    (r) =>
      isPlainRecord(r) &&
      isNonEmptyString(prop(r, "id")) &&
      isStringMap(prop(r, "fields")),
  );
}

function isValidRestoreAttachments(attachments: unknown): boolean {
  if (attachments === undefined) return true;
  if (
    !Array.isArray(attachments) ||
    attachments.length > MAX_RESTORE_ATTACHMENTS
  ) {
    return false;
  }
  return attachments.every((a) => {
    if (!isPlainRecord(a)) return false;
    const byteLength = prop(a, "byteLength");
    return (
      isNonEmptyString(prop(a, "slotId")) &&
      isNonEmptyString(prop(a, "contentSha256")) &&
      isNonEmptyString(prop(a, "name")) &&
      typeof byteLength === "number" &&
      Number.isSafeInteger(byteLength) &&
      byteLength >= 0 &&
      isOptNullableStr(prop(a, "mimeType"))
    );
  });
}

function isValidRestoreContent(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (typeof prop(value, "text") !== "string") return false;
  const fields = prop(value, "structuredFields");
  const icon = prop(value, "icon");
  return (
    (fields === undefined || isStringMap(fields)) &&
    isValidRestoreRows(prop(value, "rows")) &&
    isValidRestoreAttachments(prop(value, "attachments")) &&
    (icon === undefined || icon === null || typeof icon === "string")
  );
}

function isValidCreateChildParams(params: unknown): boolean {
  if (!isPlainRecord(params)) return false;
  if (prop(params, "runtimePeerSeed") !== undefined) return false;
  return (
    isNonEmptyString(prop(params, "parentId")) &&
    isOptStr(prop(params, "organizationId")) &&
    isNonEmptyString(prop(params, "name")) &&
    isOptNullableStr(prop(params, "icon")) &&
    isOptNullableStr(prop(params, "systemSlot")) &&
    isOptStr(prop(params, "containerId")) &&
    isOptBool(prop(params, "deferRemoteSync")) &&
    isOptBool(prop(params, "awaitParentListing")) &&
    isOptStr(prop(params, "userId"))
  );
}

function isValidEnsureSystemParams(params: unknown): boolean {
  if (!isPlainRecord(params)) return false;
  if (prop(params, "runtimePeerSeed") !== undefined) return false;
  const organizationId = prop(params, "organizationId");
  return (
    isNonEmptyString(prop(params, "parentId")) &&
    (organizationId === undefined || typeof organizationId === "string") &&
    isNonEmptyString(prop(params, "systemSlot")) &&
    isOptStr(prop(params, "localCopyId")) &&
    isNonEmptyString(prop(params, "name")) &&
    isOptNullableStr(prop(params, "icon")) &&
    isOptBool(prop(params, "deferRemoteSync")) &&
    isOptBool(prop(params, "promoteLocalOnly")) &&
    isOptBool(prop(params, "awaitParentListing")) &&
    isOptStr(prop(params, "userId"))
  );
}

function isValidRelinkParams(params: unknown): boolean {
  if (!isPlainRecord(params)) return false;
  const localId = prop(params, "localId");
  const documentId = prop(params, "documentId");
  if (!isNonEmptyString(localId) && !isNonEmptyString(documentId)) return false;
  return (
    isOptStr(localId) &&
    isOptStr(documentId) &&
    isOptStr(prop(params, "targetContainerId")) &&
    isOptStr(prop(params, "sourceContainerId")) &&
    isOptStringList(
      prop(params, "addContainerIds"),
      MAX_RELINK_CONTAINER_IDS,
    ) &&
    isOptStringList(
      prop(params, "removeContainerIds"),
      MAX_RELINK_CONTAINER_IDS,
    ) &&
    isOptBool(prop(params, "replaceLinkedContainers"))
  );
}

function isValidRestoreParams(params: unknown): boolean {
  if (!isPlainRecord(params)) return false;
  if (prop(params, "runtimePeerSeed") !== undefined) return false;
  if (!isNonEmptyString(prop(params, "localId"))) return false;
  const stopIndex = prop(params, "stopIndex");
  const content = prop(params, "content");
  const hasStop = stopIndex !== undefined;
  const hasContent = content !== undefined;
  if (hasStop === hasContent) return false;
  if (
    hasStop &&
    (typeof stopIndex !== "number" ||
      !Number.isSafeInteger(stopIndex) ||
      stopIndex < -1)
  ) {
    return false;
  }
  if (hasContent && !isValidRestoreContent(content)) return false;
  return (
    isOptStr(prop(params, "userId")) && isOptStr(prop(params, "authorUserId"))
  );
}

const MUTATION_METHOD_VALIDATORS: ReadonlyMap<
  string,
  (obj: Record<string, unknown>) => boolean
> = new Map<string, (obj: Record<string, unknown>) => boolean>([
  [
    "createChildContainer",
    (obj) => isValidCreateChildParams(prop(obj, "params")),
  ],
  [
    "ensureSystemContainer",
    (obj) => isValidEnsureSystemParams(prop(obj, "params")),
  ],
  [
    "renameContainer",
    (obj) => {
      const p = prop(obj, "params");
      return (
        isPlainRecord(p) &&
        prop(p, "runtimePeerSeed") === undefined &&
        isNonEmptyString(prop(p, "containerId")) &&
        isNonEmptyString(prop(p, "name")) &&
        isOptStr(prop(p, "userId"))
      );
    },
  ],
  [
    "setContainerIcon",
    (obj) => {
      const p = prop(obj, "params");
      return (
        isPlainRecord(p) &&
        prop(p, "runtimePeerSeed") === undefined &&
        isNonEmptyString(prop(p, "containerId")) &&
        isOptNullableStr(prop(p, "icon")) &&
        isOptStr(prop(p, "userId"))
      );
    },
  ],
  [
    "moveContainer",
    (obj) =>
      isNonEmptyString(prop(obj, "containerId")) &&
      isNonEmptyString(prop(obj, "targetParentId")),
  ],
  ["cancelContainerMove", (obj) => isNonEmptyString(prop(obj, "containerId"))],
  [
    "discardBlockedContainerCreate",
    (obj) => isNonEmptyString(prop(obj, "containerId")),
  ],
  [
    "deleteContainer",
    (obj) =>
      isNonEmptyString(prop(obj, "containerId")) &&
      isOptStr(prop(obj, "requiredAncestorId")),
  ],
  ["purgeContainer", isPurgeOf("containerId")],
  ["emptyTrash", isPurgeOf("trashContainerId")],
  [
    "purgeDocument",
    (obj) =>
      isNonEmptyString(prop(obj, "localId")) &&
      isOptStr(prop(obj, "documentId")) &&
      isOptStr(prop(obj, "expectedContainerId")) &&
      isOptStr(prop(obj, "expectedTrashId")),
  ],
  [
    "copyDocument",
    (obj) => {
      const p = prop(obj, "params");
      return (
        isPlainRecord(p) &&
        isNonEmptyString(prop(p, "sourceLocalId")) &&
        isNonEmptyString(prop(p, "containerId")) &&
        isOptStr(prop(p, "userId"))
      );
    },
  ],
  ["relinkDocument", (obj) => isValidRelinkParams(prop(obj, "params"))],
  [
    "restoreDocumentContent",
    (obj) => isValidRestoreParams(prop(obj, "params")),
  ],
  [
    "syncRefreshRootLane",
    (obj) => {
      const opts = prop(obj, "options");
      if (opts === undefined) return true;
      return (
        isPlainRecord(opts) &&
        [
          "clearPrincipalPolicyCaches",
          "confirmRootChildListing",
          "includeActiveRootChildLane",
        ].every((field) => isOptBool(prop(opts, field))) &&
        isOptStr(prop(opts, "organizationId"))
      );
    },
  ],
  [
    "seedLocalContinuity",
    (obj) => {
      const p = prop(obj, "params");
      return (
        isPlainRecord(p) &&
        isNonEmptyString(prop(p, "organizationId")) &&
        isNonEmptyString(prop(p, "rootId")) &&
        isNonEmptyString(prop(p, "writerUserId")) &&
        isNonEmptyString(prop(p, "signingPrivateKeyBase64")) &&
        isOptNullableStr(prop(p, "epoch1UserEncryptionSecretKeyBase64")) &&
        isOptNullableStr(prop(p, "identityTrustDomain")) &&
        isOptStr(prop(p, "referenceDate")) &&
        isOptBool(prop(p, "applyMemberAdditions")) &&
        isValidSeedAssets(prop(p, "assets")) &&
        isOptStr(prop(p, "blobKeyBase64")) &&
        isOptStr(prop(p, "blobNamespace"))
      );
    },
  ],
  [
    "seedLocalSyncRefusals",
    (obj) => {
      const p = prop(obj, "params");
      return (
        isPlainRecord(p) &&
        isNonEmptyString(prop(p, "organizationId")) &&
        isNonEmptyString(prop(p, "rootId")) &&
        isOptStr(prop(p, "targetFolderId")) &&
        isNonEmptyString(prop(p, "signingPrivateKeyBase64")) &&
        isOptBool(prop(p, "includeLocalSyncNotice"))
      );
    },
  ],
  [
    "seedVerifyLocal",
    (obj) => {
      const p = prop(obj, "params");
      return (
        isPlainRecord(p) &&
        isNonEmptyString(prop(p, "rootId")) &&
        isNonEmptyString(prop(p, "writerUserId")) &&
        isNonEmptyString(prop(p, "signingPrivateKeyBase64")) &&
        isOptNullableStr(prop(p, "epoch1UserEncryptionSecretKeyBase64")) &&
        isOptNullableStr(prop(p, "identityTrustDomain")) &&
        isOptStr(prop(p, "verifyFoldersReferenceDate")) &&
        isOptBool(prop(p, "expectMemberAdditions")) &&
        isValidSeedAssets(prop(p, "assets")) &&
        isOptStr(prop(p, "blobKeyBase64")) &&
        isOptStr(prop(p, "blobNamespace"))
      );
    },
  ],
]);

export function hasValidMutationMethodPayload(
  obj: Record<string, unknown>,
  method: string,
): boolean {
  const validator = MUTATION_METHOD_VALIDATORS.get(method);
  return validator ? validator(obj) === true : false;
}
