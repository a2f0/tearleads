/**
 * Shape checks for the messages the engine worker accepts as structured
 * values: database lifecycle and sync control. The checks for every other
 * command stay out of the worker bundle, in `coLocatedRustEngineValidators`.
 */

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function prop(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isOptionalNonEmptyString(value: unknown): boolean {
  return value === undefined || isNonEmptyString(value);
}

export function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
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

function isValidSyncAuthor(author: unknown): boolean {
  if (
    !isPlainRecord(author) ||
    !isNonEmptyString(prop(author, "organizationId")) ||
    !isNonEmptyString(prop(author, "signerUserId"))
  ) {
    return false;
  }
  const useEnrolledDeviceSigner = prop(author, "useEnrolledDeviceSigner");
  const useOpenRootIdentity = prop(author, "useOpenRootIdentity");
  if (useEnrolledDeviceSigner === true) {
    return (
      useOpenRootIdentity !== true &&
      isOptionalNonEmptyString(prop(author, "signerDeviceId"))
    );
  }
  if (useOpenRootIdentity === true) {
    return (
      isNonEmptyString(prop(author, "signerDeviceId")) &&
      isNonEmptyString(prop(author, "rootSigningKeyFingerprint")) &&
      prop(author, "signerSecretKeyBase64") === undefined
    );
  }
  return (
    isNonEmptyString(prop(author, "signerDeviceId")) &&
    isNonEmptyString(prop(author, "signerPublicKeyBase64")) &&
    isNonEmptyString(prop(author, "signerSecretKeyBase64"))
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
  if (!isValidSyncAuthor(prop(credentials, "author"))) {
    return false;
  }
  const callerKeys = prop(credentials, "callerKeys");
  const validCallerKeys =
    callerKeys === undefined ||
    (isPlainRecord(callerKeys) &&
      (prop(callerKeys, "useOpenRootIdentity") !== true ||
        isNonEmptyString(prop(callerKeys, "rootSigningKeyFingerprint"))));
  const knownKeks = prop(credentials, "knownKeks");
  const userTargets = prop(credentials, "userTargets");
  const groupPolicies = prop(credentials, "groupPolicies");
  const signerPublicKeys = prop(credentials, "signerPublicKeys");
  return (
    isOptionalBoolean(prop(credentials, "onlyIfMissing")) &&
    validCallerKeys &&
    (knownKeks === undefined || isPlainRecord(knownKeks)) &&
    (userTargets === undefined || Array.isArray(userTargets)) &&
    (groupPolicies === undefined || Array.isArray(groupPolicies)) &&
    (signerPublicKeys === undefined || Array.isArray(signerPublicKeys))
  );
}

function isNonEmptyStringArray(value: unknown): boolean {
  return (
    Array.isArray(value) && value.every((entry) => isNonEmptyString(entry))
  );
}

function isValidSyncLoroLifetimeConfig(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (!isPlainRecord(value)) {
    return false;
  }
  const policy = prop(value, "policy");
  if (
    policy !== "disabled" &&
    policy !== "isolateOnly" &&
    policy !== "countVisibleDeaths"
  ) {
    return false;
  }
  const lifetimeId = prop(value, "lifetimeId");
  if (policy === "countVisibleDeaths" && !isNonEmptyString(lifetimeId)) {
    return false;
  }
  if (!isOptionalNonEmptyString(lifetimeId)) {
    return false;
  }
  const hidden = prop(value, "endedHiddenLifetimes");
  const failed = prop(value, "endedFailedLifetimes");
  return (
    (hidden === undefined || isNonEmptyStringArray(hidden)) &&
    (failed === undefined || isNonEmptyStringArray(failed))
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
    !isValidSyncLoroLifetimeConfig(prop(config, "loroLifetime")) ||
    !isOptionalBoolean(prop(obj, "initialCrawl")) ||
    !isOptionalBoolean(prop(obj, "online"))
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

/**
 * Checks the payload of a lifecycle or sync control method. Returns
 * `undefined` for any other method.
 */
export function validateLifecycleOrSyncPayload(
  obj: Record<string, unknown>,
  method: string,
): boolean | undefined {
  switch (method) {
    case "open":
      return isValidOpenOptions(prop(obj, "options"));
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
      const retryItemId = prop(obj, "retryItemId");
      return (
        !(parentId !== undefined && containerId !== undefined) &&
        isOptionalNonEmptyString(parentId) &&
        isOptionalNonEmptyString(containerId) &&
        isOptionalNonEmptyString(retryItemId) &&
        (resetBackoff === undefined || typeof resetBackoff === "boolean")
      );
    }
    case "delete": {
      const opts = prop(obj, "options");
      return opts === undefined || isValidOpenOptions(opts);
    }
    default:
      return undefined;
  }
}
