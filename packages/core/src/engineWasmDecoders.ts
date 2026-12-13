import { isRecord, prop } from "./engineWasmCodec";
import type {
  EngineWasmBackupExportResult,
  EngineWasmBackupInspectResult,
  EngineWasmBackupRestoreResult,
  EngineWasmCalendarItem,
  EngineWasmContainerSummary,
  EngineWasmContainerSyncState,
  EngineWasmDocumentAvatar,
  EngineWasmDocumentSummary,
  EngineWasmMigrateResult,
  EngineWasmReadDocumentResult,
  EngineWasmSaveDocumentResult,
  EngineWasmVersionInfo,
} from "./engineWasmTypes";

export { prop };

export function asRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Invalid engine-wasm ${label}: expected JSON object`);
  }
  return value;
}

export function asArray(value: unknown, label: string): ReadonlyArray<unknown> {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid engine-wasm ${label}: expected array`);
  }
  return value;
}

export function reqString(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = obj[key];
  if (typeof value !== "string") {
    throw new Error(`Invalid engine-wasm ${label}: '${key}' must be string`);
  }
  return value;
}

export function optStringOrNull(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): string | null {
  const value = obj[key];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(
      `Invalid engine-wasm ${label}: '${key}' must be string or null`,
    );
  }
  return value;
}

export function reqNumber(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): number {
  const value = obj[key];
  if (typeof value !== "number") {
    throw new Error(`Invalid engine-wasm ${label}: '${key}' must be number`);
  }
  return value;
}

export function reqBoolean(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): boolean {
  const value = obj[key];
  if (typeof value !== "boolean") {
    throw new Error(`Invalid engine-wasm ${label}: '${key}' must be boolean`);
  }
  return value;
}

function reqStringRecord(
  value: unknown,
  label: string,
): Readonly<Record<string, string>> {
  const obj = asRecord(value, label);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== "string") {
      throw new Error(`Invalid engine-wasm ${label}: '${k}' must be string`);
    }
    out[k] = v;
  }
  return out;
}

export function unwrapEnvelope(raw: unknown): Record<string, unknown> {
  const obj = asRecord(raw, "response envelope");
  if (prop(obj, "ok") === true) {
    return asRecord(prop(obj, "result"), "response result");
  }
  const rawCode = prop(obj, "code");
  const rawMessage = prop(obj, "message");
  const code = typeof rawCode === "string" ? rawCode : "engine_error";
  const message =
    typeof rawMessage === "string" ? rawMessage : "engine command failed";
  throw new Error(`[${code}] ${message}`);
}

export function decodeVersionInfo(
  obj: Record<string, unknown>,
): EngineWasmVersionInfo {
  const kinds = asArray(
    prop(obj, "registeredKinds"),
    "version.registeredKinds",
  ).map((entry) => {
    if (typeof entry !== "string") {
      throw new Error("Invalid engine-wasm version.registeredKinds entry");
    }
    return entry;
  });
  return {
    registeredKinds: kinds,
    schemaVersion: reqNumber(obj, "schemaVersion", "version"),
    tableCount: reqNumber(obj, "tableCount", "version"),
    version: reqString(obj, "version", "version"),
  };
}

export function decodeMigrateResult(
  obj: Record<string, unknown>,
): EngineWasmMigrateResult {
  return {
    schemaVersion: reqNumber(obj, "schemaVersion", "migrateSchema"),
    tableCount: reqNumber(obj, "tableCount", "migrateSchema"),
  };
}

function optContainerSyncState(
  c: Record<string, unknown>,
): EngineWasmContainerSyncState | undefined {
  const raw = prop(c, "syncState");
  if (raw === undefined || raw === null) return undefined;
  if (
    raw === "local-only" ||
    raw === "pending" ||
    raw === "synced" ||
    raw === "blocked"
  ) {
    return raw;
  }
  throw new Error(`Invalid engine-wasm container syncState: ${String(raw)}`);
}

export function decodeContainerSummary(
  raw: unknown,
): EngineWasmContainerSummary {
  const c = asRecord(raw, "container");
  const localCreatedAt = optStringOrNull(c, "localCreatedAt", "container");
  const primaryDocumentId =
    "primaryDocumentId" in c
      ? optStringOrNull(c, "primaryDocumentId", "container")
      : undefined;
  const syncState = optContainerSyncState(c);
  return {
    displayName: optStringOrNull(c, "displayName", "container"),
    effectiveAccessLevel: reqString(c, "effectiveAccessLevel", "container"),
    icon: optStringOrNull(c, "icon", "container"),
    id: reqString(c, "id", "container"),
    ...(localCreatedAt !== null ? { localCreatedAt } : {}),
    localUpdatedAt: reqString(c, "localUpdatedAt", "container"),
    metadataDocumentId: optStringOrNull(c, "metadataDocumentId", "container"),
    organizationId: reqString(c, "organizationId", "container"),
    parentId: optStringOrNull(c, "parentId", "container"),
    ...(primaryDocumentId !== undefined ? { primaryDocumentId } : {}),
    rootLaneMember: reqBoolean(c, "rootLaneMember", "container"),
    serverCreatedAt: optStringOrNull(c, "serverCreatedAt", "container"),
    serverUpdatedAt: optStringOrNull(c, "serverUpdatedAt", "container"),
    ...(syncState !== undefined ? { syncState } : {}),
    systemSlot: optStringOrNull(c, "systemSlot", "container"),
  };
}

export function decodeContainers(
  obj: Record<string, unknown>,
): ReadonlyArray<EngineWasmContainerSummary> {
  return asArray(prop(obj, "containers"), "listContainers").map(
    decodeContainerSummary,
  );
}

export function decodeSaveDocumentResult(
  obj: Record<string, unknown>,
): EngineWasmSaveDocumentResult {
  return {
    calendarChanged: reqBoolean(obj, "calendarChanged", "saveDocument"),
    calendarItemCount: reqNumber(obj, "calendarItemCount", "saveDocument"),
    contactChanged: reqBoolean(obj, "contactChanged", "saveDocument"),
    contactProjected: reqBoolean(obj, "contactProjected", "saveDocument"),
    documentKind: reqString(obj, "documentKind", "saveDocument"),
    localId: reqString(obj, "localId", "saveDocument"),
    queuedUpdateId: reqString(obj, "queuedUpdateId", "saveDocument"),
    searchIndexed: reqBoolean(obj, "searchIndexed", "saveDocument"),
    snapshotEndVersion: reqString(obj, "snapshotEndVersion", "saveDocument"),
    title: reqString(obj, "title", "saveDocument"),
  };
}

export function decodeReadDocumentResult(
  obj: Record<string, unknown>,
): EngineWasmReadDocumentResult {
  const rows = asArray(prop(obj, "rows"), "readDocument.rows").map((raw) => {
    const r = asRecord(raw, "readDocument.row");
    return {
      fields: reqStringRecord(prop(r, "fields"), "readDocument.row.fields"),
      id: reqString(r, "id", "readDocument.row"),
    };
  });
  const attachments = asArray(
    prop(obj, "attachments"),
    "readDocument.attachments",
  ).map((raw) => {
    const a = asRecord(raw, "readDocument.attachment");
    return {
      byteLength: reqNumber(a, "byteLength", "readDocument.attachment"),
      contentSha256: reqString(a, "contentSha256", "readDocument.attachment"),
      mimeType: optStringOrNull(a, "mimeType", "readDocument.attachment"),
      name: reqString(a, "name", "readDocument.attachment"),
      slotId: reqString(a, "slotId", "readDocument.attachment"),
    };
  });
  return {
    attachments,
    documentKind: reqString(obj, "documentKind", "readDocument"),
    fields: asRecord(prop(obj, "fields"), "readDocument.fields"),
    localId: reqString(obj, "localId", "readDocument"),
    rows,
    text: reqString(obj, "text", "readDocument"),
    versionVector: reqString(obj, "versionVector", "readDocument"),
  };
}

function decodeOptionalAvatar(raw: unknown): EngineWasmDocumentAvatar | null {
  if (raw === null || raw === undefined) return null;
  const a = asRecord(raw, "document.avatar");
  return {
    blobId: optStringOrNull(a, "blobId", "document.avatar"),
    byteLength: reqNumber(a, "byteLength", "document.avatar"),
    mimeType: optStringOrNull(a, "mimeType", "document.avatar"),
    storageKey: reqString(a, "storageKey", "document.avatar"),
  };
}

export function decodeDocumentSummary(raw: unknown): EngineWasmDocumentSummary {
  const d = asRecord(raw, "document");
  return {
    ...("accessStateHash" in d
      ? { accessStateHash: optStringOrNull(d, "accessStateHash", "document") }
      : {}),
    ...("avatar" in d
      ? { avatar: decodeOptionalAvatar(prop(d, "avatar")) }
      : {}),
    ...("containerId" in d
      ? { containerId: optStringOrNull(d, "containerId", "document") }
      : {}),
    ...("createdAt" in d
      ? { createdAt: optStringOrNull(d, "createdAt", "document") }
      : {}),
    documentId: optStringOrNull(d, "documentId", "document"),
    documentKind: reqString(d, "documentKind", "document"),
    ...("effectiveAccessLevel" in d
      ? {
          effectiveAccessLevel: optStringOrNull(
            d,
            "effectiveAccessLevel",
            "document",
          ),
        }
      : {}),
    ...("icon" in d ? { icon: optStringOrNull(d, "icon", "document") } : {}),
    localId: reqString(d, "localId", "document"),
    title: reqString(d, "title", "document"),
    updatedAt: reqString(d, "updatedAt", "document"),
  };
}

export function decodeDocuments(
  obj: Record<string, unknown>,
): ReadonlyArray<EngineWasmDocumentSummary> {
  return asArray(prop(obj, "documents"), "listDocuments").map(
    decodeDocumentSummary,
  );
}

export function decodeStringArray(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): ReadonlyArray<string> {
  return asArray(obj[key], label).map((entry) => {
    if (typeof entry !== "string") {
      throw new Error(`Invalid engine-wasm ${label}: entry must be string`);
    }
    return entry;
  });
}

function decodeCalendarItemMeta(
  item: Record<string, unknown>,
): Partial<EngineWasmCalendarItem> {
  const out: {
    calendarColor?: string | null;
    canWrite?: boolean;
    containerId?: string | null;
    documentId?: string | null;
    documentKind?: string | null;
    documentTitle?: string | null;
    notes?: string;
    rowId?: string | null;
    timeZone?: string | null;
    updatedAt?: string | null;
  } = {};
  const rawCanWrite = prop(item, "canWrite");
  if (typeof rawCanWrite === "boolean") out.canWrite = rawCanWrite;
  const rawNotes = prop(item, "notes");
  if (typeof rawNotes === "string") out.notes = rawNotes;
  if ("calendarColor" in item)
    out.calendarColor = optStringOrNull(item, "calendarColor", "calendarItem");
  if ("containerId" in item)
    out.containerId = optStringOrNull(item, "containerId", "calendarItem");
  if ("documentId" in item)
    out.documentId = optStringOrNull(item, "documentId", "calendarItem");
  if ("documentKind" in item)
    out.documentKind = optStringOrNull(item, "documentKind", "calendarItem");
  if ("documentTitle" in item)
    out.documentTitle = optStringOrNull(item, "documentTitle", "calendarItem");
  if ("rowId" in item)
    out.rowId = optStringOrNull(item, "rowId", "calendarItem");
  if ("timeZone" in item)
    out.timeZone = optStringOrNull(item, "timeZone", "calendarItem");
  if ("updatedAt" in item)
    out.updatedAt = optStringOrNull(item, "updatedAt", "calendarItem");
  return out;
}

function decodeCalendarItemRecurrence(
  item: Record<string, unknown>,
): Partial<EngineWasmCalendarItem> {
  const out: {
    exdates?: ReadonlyArray<string>;
    repeat?: string;
    repeatInterval?: number;
    repeatRule?: string | null;
    repeatUntil?: string | null;
  } = {};
  const rawRepeat = prop(item, "repeat");
  if (typeof rawRepeat === "string") out.repeat = rawRepeat;
  const rawRepeatInterval = prop(item, "repeatInterval");
  if (typeof rawRepeatInterval === "number")
    out.repeatInterval = rawRepeatInterval;
  if (Array.isArray(prop(item, "exdates"))) {
    out.exdates = decodeStringArray(item, "exdates", "calendarItem.exdates");
  }
  if ("repeatRule" in item)
    out.repeatRule = optStringOrNull(item, "repeatRule", "calendarItem");
  if ("repeatUntil" in item)
    out.repeatUntil = optStringOrNull(item, "repeatUntil", "calendarItem");
  return out;
}

function decodeCalendarItem(raw: unknown): EngineWasmCalendarItem {
  const item = asRecord(raw, "calendarItem");
  return {
    allDay: reqBoolean(item, "allDay", "calendarItem"),
    category: reqString(item, "category", "calendarItem"),
    endDate: reqString(item, "endDate", "calendarItem"),
    endTime: optStringOrNull(item, "endTime", "calendarItem"),
    itemKey: reqString(item, "itemKey", "calendarItem"),
    localId: reqString(item, "localId", "calendarItem"),
    location: reqString(item, "location", "calendarItem"),
    startDate: reqString(item, "startDate", "calendarItem"),
    startTime: optStringOrNull(item, "startTime", "calendarItem"),
    title: reqString(item, "title", "calendarItem"),
    ...decodeCalendarItemMeta(item),
    ...decodeCalendarItemRecurrence(item),
  };
}

export function decodeCalendarItems(
  obj: Record<string, unknown>,
): ReadonlyArray<EngineWasmCalendarItem> {
  return asArray(prop(obj, "items"), "queryCalendar").map(decodeCalendarItem);
}

export function decodeBackupExportResult(
  obj: Record<string, unknown>,
  decodeBase64: (b64: string) => Uint8Array,
): EngineWasmBackupExportResult {
  return {
    blobBytes: reqNumber(obj, "blobBytes", "exportBackup"),
    blobCount: reqNumber(obj, "blobCount", "exportBackup"),
    bytes: decodeBase64(reqString(obj, "archiveBase64", "exportBackup")),
    fileName: reqString(obj, "fileName", "exportBackup"),
    rowCount: reqNumber(obj, "rowCount", "exportBackup"),
    tableCount: reqNumber(obj, "tableCount", "exportBackup"),
  };
}

export function decodeBackupInspectResult(
  obj: Record<string, unknown>,
): EngineWasmBackupInspectResult {
  return {
    blobBytes: reqNumber(obj, "blobBytes", "inspectBackup"),
    blobCount: reqNumber(obj, "blobCount", "inspectBackup"),
    createdAt: reqString(obj, "createdAt", "inspectBackup"),
    encrypted: reqBoolean(obj, "encrypted", "inspectBackup"),
    format: reqString(obj, "format", "inspectBackup"),
    rowCount: reqNumber(obj, "rowCount", "inspectBackup"),
    signingFingerprint: optStringOrNull(
      obj,
      "signingFingerprint",
      "inspectBackup",
    ),
    tableCount: reqNumber(obj, "tableCount", "inspectBackup"),
    version: reqNumber(obj, "version", "inspectBackup"),
  };
}

export function decodeBackupRestoreResult(
  obj: Record<string, unknown>,
): EngineWasmBackupRestoreResult {
  return {
    rebuiltFtsTables: reqNumber(obj, "rebuiltFtsTables", "restoreBackup"),
    restoredBlobCount: reqNumber(obj, "restoredBlobCount", "restoreBackup"),
    rowCount: reqNumber(obj, "rowCount", "restoreBackup"),
    signingFingerprint: optStringOrNull(
      obj,
      "signingFingerprint",
      "restoreBackup",
    ),
    tableCount: reqNumber(obj, "tableCount", "restoreBackup"),
  };
}
