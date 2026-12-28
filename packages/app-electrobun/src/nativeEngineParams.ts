function readOptionalStringParam(
  obj: object,
  field: string,
): string | undefined {
  const value = Reflect.get(obj, field);
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`Engine open ${field} must be a string.`);
  }
  return value;
}

function parsePersistenceMode(value: unknown): "memory" | "opfs-sahpool" {
  if (value === undefined) {
    return "memory";
  }
  if (value === "memory" || value === "opfs-sahpool") {
    return value;
  }
  throw new Error("Engine open received an invalid persistence mode.");
}

export function parseOpenParams(value: unknown): {
  readonly blobKeyBase64: string | undefined;
  readonly blobNamespace: string | undefined;
  readonly cipher: string;
  readonly dbName: string;
  readonly key: string;
  readonly persistence: "memory" | "opfs-sahpool";
  readonly runtimePeerSeed: string | undefined;
} {
  if (typeof value !== "object" || value === null) {
    throw new Error("Engine open params must be an object.");
  }
  const dbName = Reflect.get(value, "dbName");
  const cipher = Reflect.get(value, "cipher");
  const key = Reflect.get(value, "key");
  if (typeof dbName !== "string" || dbName.trim().length === 0) {
    throw new Error("Engine open requires a non-empty dbName.");
  }
  if (typeof cipher !== "string" || cipher.length === 0) {
    throw new Error("Engine open requires a cipher.");
  }
  if (typeof key !== "string") {
    throw new Error("Engine open requires a string key.");
  }
  return {
    blobKeyBase64: readOptionalStringParam(value, "blobKeyBase64"),
    blobNamespace: readOptionalStringParam(value, "blobNamespace"),
    cipher,
    dbName,
    key,
    persistence: parsePersistenceMode(Reflect.get(value, "persistence")),
    runtimePeerSeed: readOptionalStringParam(value, "runtimePeerSeed"),
  };
}

export function parseDeleteDbName(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) {
    throw new Error("Engine delete params must be an object.");
  }
  const dbName = Reflect.get(value, "dbName");
  if (dbName === undefined) return undefined;
  if (typeof dbName !== "string" || dbName.trim().length === 0) {
    throw new Error("Engine delete dbName must be a non-empty string.");
  }
  return dbName;
}

function readOptionalPositiveInt(
  obj: object,
  field: string,
): number | undefined {
  const value = Reflect.get(obj, field);
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      `Engine enableNativeSync ${field} must be a positive integer.`,
    );
  }
  return value;
}

export function parseEnableNativeSyncParams(value: unknown): {
  readonly apiOrigin?: string | undefined;
  readonly enabled: boolean;
  readonly httpTimeoutMs?: number | undefined;
  readonly wsConnectTimeoutMs?: number | undefined;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Engine enableNativeSync params must be an object.");
  }
  const enabled = Reflect.get(value, "enabled");
  if (typeof enabled !== "boolean") {
    throw new Error("Engine enableNativeSync requires a boolean enabled flag.");
  }
  const apiOrigin = readOptionalStringParam(value, "apiOrigin");
  const httpTimeoutMs = readOptionalPositiveInt(value, "httpTimeoutMs");
  const wsConnectTimeoutMs = readOptionalPositiveInt(
    value,
    "wsConnectTimeoutMs",
  );
  return {
    ...(apiOrigin !== undefined ? { apiOrigin } : {}),
    enabled,
    ...(httpTimeoutMs !== undefined ? { httpTimeoutMs } : {}),
    ...(wsConnectTimeoutMs !== undefined ? { wsConnectTimeoutMs } : {}),
  };
}

export const MAX_ENGINE_EVENTS_POLL_TIMEOUT_MS = 15_000;

export function parseEngineEventsPollParams(value: object): {
  readonly epoch: number;
  readonly timeoutMs: number;
} | null {
  const epoch = Reflect.get(value, "epoch");
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) {
    return null;
  }
  const rawTimeout = Reflect.get(value, "timeoutMs");
  if (rawTimeout === undefined) {
    return { epoch, timeoutMs: MAX_ENGINE_EVENTS_POLL_TIMEOUT_MS };
  }
  if (
    typeof rawTimeout !== "number" ||
    !Number.isFinite(rawTimeout) ||
    rawTimeout < 0
  ) {
    return null;
  }
  return {
    epoch,
    timeoutMs: Math.min(
      MAX_ENGINE_EVENTS_POLL_TIMEOUT_MS,
      Math.trunc(rawTimeout),
    ),
  };
}
