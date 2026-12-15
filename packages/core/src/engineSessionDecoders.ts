import type {
  EngineCloseDocumentSessionResult,
  EngineDocumentBlameReport,
  EngineDocumentFieldBlame,
  EngineDocumentFoundingUpdate,
  EngineDocumentHistoryChange,
  EngineDocumentHistoryStop,
  EngineDocumentHistoryView,
  EngineDocumentSessionAttachment,
  EngineDocumentSessionRow,
  EngineDocumentSessionSnapshot,
  EngineDocumentSessionWriteAccess,
  EngineDocumentValidationIssue,
  EngineIndexBackfillBatchResult,
  EngineInspectDocumentHistoryResult,
  EnginePeerWriterAttribution,
} from "./engineSessionTypes";
import {
  asArray,
  asRecord,
  decodeStringArray,
  optStringOrNull,
  prop,
  reqBoolean,
  reqNumber,
  reqString,
} from "./engineWasmDecoders";

function decodeStringMap(
  value: unknown,
  label: string,
): Readonly<Record<string, string>> {
  const obj = asRecord(value, label);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== "string") {
      throw new Error(`Invalid engine ${label}: '${k}' must be string`);
    }
    out[k] = v;
  }
  return out;
}

function optNumberOrNull(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): number | null {
  const value = prop(obj, key);
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid engine ${label}: '${key}' must be number or null`);
  }
  return value;
}

function decodeRows(
  value: unknown,
  label: string,
): ReadonlyArray<EngineDocumentSessionRow> {
  return asArray(value, label).map((entry) => {
    const r = asRecord(entry, `${label}[]`);
    return {
      createdAt: optStringOrNull(r, "createdAt", label),
      createdBy: optStringOrNull(r, "createdBy", label),
      fields: decodeStringMap(prop(r, "fields"), `${label}.fields`),
      id: reqString(r, "id", label),
      updatedAt: optStringOrNull(r, "updatedAt", label),
      updatedBy: optStringOrNull(r, "updatedBy", label),
    };
  });
}

function decodeAttachments(
  value: unknown,
  label: string,
): ReadonlyArray<EngineDocumentSessionAttachment> {
  return asArray(value, label).map((entry) => {
    const a = asRecord(entry, `${label}[]`);
    const storageKey = optStringOrNull(a, "storageKey", label);
    return {
      byteLength: reqNumber(a, "byteLength", label),
      contentSha256: reqString(a, "contentSha256", label),
      mimeType: optStringOrNull(a, "mimeType", label),
      name: reqString(a, "name", label),
      slotId: reqString(a, "slotId", label),
      ...(storageKey !== null ? { storageKey } : {}),
    };
  });
}

function decodeIssues(
  value: unknown,
  label: string,
): ReadonlyArray<EngineDocumentValidationIssue> {
  return asArray(value, label).map((entry) => {
    const i = asRecord(entry, `${label}[]`);
    return {
      field: reqString(i, "field", label),
      isNonStringValue: reqBoolean(i, "isNonStringValue", label),
      message: reqString(i, "message", label),
      value: reqString(i, "value", label),
    };
  });
}

function decodeWriteAccess(
  obj: Record<string, unknown>,
): EngineDocumentSessionWriteAccess {
  const raw = reqString(obj, "writeAccess", "sessionSnapshot");
  if (
    raw === "writable" ||
    raw === "read_only" ||
    raw === "relinked_elsewhere" ||
    raw === "remotely_purged"
  ) {
    return raw;
  }
  throw new Error(`Invalid engine sessionSnapshot.writeAccess: '${raw}'`);
}

function optBoolean(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): boolean | undefined {
  const value = prop(obj, key);
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`Invalid engine ${label}: '${key}' must be boolean`);
  }
  return value;
}

export function decodeSessionSnapshot(
  res: Record<string, unknown>,
): EngineDocumentSessionSnapshot {
  const label = "sessionSnapshot";
  const created = optBoolean(res, "created", label);
  const persisted = optBoolean(res, "persisted", label);
  return {
    attachments: decodeAttachments(prop(res, "attachments"), `${label}.att`),
    calendarChanged: reqBoolean(res, "calendarChanged", label),
    canWrite: reqBoolean(res, "canWrite", label),
    contactChanged: reqBoolean(res, "contactChanged", label),
    containerId: optStringOrNull(res, "containerId", label),
    ...(created !== undefined ? { created } : {}),
    deferInitialUpdate: reqBoolean(res, "deferInitialUpdate", label),
    documentId: optStringOrNull(res, "documentId", label),
    documentKind: reqString(res, "documentKind", label),
    effectiveAccessLevel: reqString(res, "effectiveAccessLevel", label),
    fieldValidationIssues: decodeIssues(
      prop(res, "fieldValidationIssues"),
      `${label}.issues`,
    ),
    hasPendingLocalWrites: reqBoolean(res, "hasPendingLocalWrites", label),
    icon: optStringOrNull(res, "icon", label),
    localId: reqString(res, "localId", label),
    pendingBaseVersion: reqString(res, "pendingBaseVersion", label),
    ...(persisted !== undefined ? { persisted } : {}),
    queuedUpdateId: optStringOrNull(res, "queuedUpdateId", label),
    relinkedElsewhere: reqBoolean(res, "relinkedElsewhere", label),
    rows: decodeRows(prop(res, "rows"), `${label}.rows`),
    seedTag: optStringOrNull(res, "seedTag", label),
    structuredFields: decodeStringMap(
      prop(res, "structuredFields"),
      `${label}.fields`,
    ),
    text: reqString(res, "text", label),
    title: reqString(res, "title", label),
    unsavedLocalEdits: reqBoolean(res, "unsavedLocalEdits", label),
    versionVector: reqString(res, "versionVector", label),
    writeAccess: decodeWriteAccess(res),
  };
}

function decodeHistoryView(value: unknown): EngineDocumentHistoryView {
  const v = asRecord(value, "historyView");
  return {
    attachments: decodeAttachments(prop(v, "attachments"), "historyView.att"),
    documentKind: reqString(v, "documentKind", "historyView"),
    fieldValidationIssues: decodeIssues(
      prop(v, "fieldValidationIssues"),
      "historyView.issues",
    ),
    icon: optStringOrNull(v, "icon", "historyView"),
    rows: decodeRows(prop(v, "rows"), "historyView.rows"),
    seedTag: optStringOrNull(v, "seedTag", "historyView"),
    structuredFields: decodeStringMap(
      prop(v, "structuredFields"),
      "historyView.fields",
    ),
    text: reqString(v, "text", "historyView"),
    title: reqString(v, "title", "historyView"),
  };
}

function decodeHistoryChange(value: unknown): EngineDocumentHistoryChange {
  const d = asRecord(value, "historyChange");
  const rows = asRecord(prop(d, "rows"), "historyChange.rows");
  const att = asRecord(prop(d, "attachments"), "historyChange.attachments");
  const rawText = prop(d, "text");
  const text =
    rawText === null || rawText === undefined
      ? null
      : (() => {
          const t = asRecord(rawText, "historyChange.text");
          return {
            insertedLength: reqNumber(t, "insertedLength", "historyChange"),
            removedLength: reqNumber(t, "removedLength", "historyChange"),
            start: reqNumber(t, "start", "historyChange"),
          };
        })();
  return {
    attachments: {
      added: decodeStringArray(att, "added", "historyChange.att"),
      removed: decodeStringArray(att, "removed", "historyChange.att"),
      replaced: decodeStringArray(att, "replaced", "historyChange.att"),
    },
    fields: decodeStringArray(d, "fields", "historyChange"),
    kindChanged: reqBoolean(d, "kindChanged", "historyChange"),
    rows: {
      added: decodeStringArray(rows, "added", "historyChange.rows"),
      changed: asArray(prop(rows, "changed"), "historyChange.rows.changed").map(
        (entry) => {
          const c = asRecord(entry, "historyChange.rowChange");
          return {
            fields: decodeStringArray(c, "fields", "historyChange.rowChange"),
            id: reqString(c, "id", "historyChange.rowChange"),
          };
        },
      ),
      removed: decodeStringArray(rows, "removed", "historyChange.rows"),
    },
    text,
  };
}

function decodePeerWriter(value: unknown): EnginePeerWriterAttribution | null {
  if (value === null || value === undefined) return null;
  const w = asRecord(value, "peerWriter");
  return {
    writerKeyFingerprint: reqString(w, "writerKeyFingerprint", "peerWriter"),
    writerUserId: reqString(w, "writerUserId", "peerWriter"),
  };
}

function decodeFieldBlameList(
  value: unknown,
  label: string,
): ReadonlyArray<EngineDocumentFieldBlame> {
  return asArray(value, label).map((entry) => {
    const f = asRecord(entry, `${label}[]`);
    return {
      fieldKey: reqString(f, "fieldKey", label),
      writerKeyFingerprint: optStringOrNull(f, "writerKeyFingerprint", label),
      writerUserId: optStringOrNull(f, "writerUserId", label),
    };
  });
}

function decodeTextBlame(
  value: unknown,
): EngineDocumentBlameReport["textBlame"] {
  if (value === null || value === undefined) return null;
  const tb = asRecord(value, "textBlame");
  return {
    ranges: asArray(prop(tb, "ranges"), "textBlame.ranges").map((entry) => {
      const r = asRecord(entry, "blameRange");
      return {
        authorityKind: optStringOrNull(r, "authorityKind", "blameRange"),
        endIndex: reqNumber(r, "endIndex", "blameRange"),
        startIndex: reqNumber(r, "startIndex", "blameRange"),
        text: reqString(r, "text", "blameRange"),
        writerKeyFingerprint: optStringOrNull(
          r,
          "writerKeyFingerprint",
          "blameRange",
        ),
        writerUserId: optStringOrNull(r, "writerUserId", "blameRange"),
      };
    }),
    totalCharacterCount: reqNumber(tb, "totalCharacterCount", "textBlame"),
    unattributedCharacterCount: reqNumber(
      tb,
      "unattributedCharacterCount",
      "textBlame",
    ),
    writers: asArray(prop(tb, "writers"), "textBlame.writers").map((entry) => {
      const w = asRecord(entry, "textBlame.writer");
      return {
        characterCount: reqNumber(w, "characterCount", "textBlame.writer"),
        writerKeyFingerprint: reqString(
          w,
          "writerKeyFingerprint",
          "textBlame.writer",
        ),
        writerUserId: reqString(w, "writerUserId", "textBlame.writer"),
      };
    }),
  };
}

export function decodeBlameReport(value: unknown): EngineDocumentBlameReport {
  const b = asRecord(value, "blameReport");
  return {
    contributors: asArray(prop(b, "contributors"), "blame.contributors").map(
      (entry) => {
        const c = asRecord(entry, "blame.contributor");
        return {
          opCount: reqNumber(c, "opCount", "blame.contributor"),
          writerKeyFingerprint: reqString(
            c,
            "writerKeyFingerprint",
            "blame.contributor",
          ),
          writerUserId: reqString(c, "writerUserId", "blame.contributor"),
        };
      },
    ),
    documentKind: reqString(b, "documentKind", "blameReport"),
    fieldBlame: decodeFieldBlameList(prop(b, "fieldBlame"), "blame.fieldBlame"),
    rowBlame: asArray(prop(b, "rowBlame"), "blame.rowBlame").map((entry) => {
      const r = asRecord(entry, "blame.row");
      return {
        createdBy: decodePeerWriter(prop(r, "createdBy")),
        fieldBlame: decodeFieldBlameList(
          prop(r, "fieldBlame"),
          "blame.row.fieldBlame",
        ),
        rowId: reqString(r, "rowId", "blame.row"),
        updatedBy: decodePeerWriter(prop(r, "updatedBy")),
      };
    }),
    textBlame: decodeTextBlame(prop(b, "textBlame")),
  };
}

export function decodeInspectHistoryResult(
  res: Record<string, unknown>,
): EngineInspectDocumentHistoryResult {
  const stops: ReadonlyArray<EngineDocumentHistoryStop> = asArray(
    prop(res, "stops"),
    "inspectDocumentHistory.stops",
  ).map((entry) => {
    const s = asRecord(entry, "historyStop");
    return {
      committedAtMs: optNumberOrNull(s, "committedAtMs", "historyStop"),
      endCounter: reqNumber(s, "endCounter", "historyStop"),
      index: reqNumber(s, "index", "historyStop"),
      lamport: reqNumber(s, "lamport", "historyStop"),
      peerId: reqString(s, "peerId", "historyStop"),
      startCounter: reqNumber(s, "startCounter", "historyStop"),
      timestamp: optNumberOrNull(s, "timestamp", "historyStop"),
    };
  });
  const rawHeadVersion = prop(res, "headVersion");
  const headVersion =
    rawHeadVersion === undefined || rawHeadVersion === null
      ? undefined
      : asArray(rawHeadVersion, "inspectDocumentHistory.headVersion").map(
          (entry) => {
            const v = asRecord(entry, "historyVersionEntry");
            return {
              counter: reqNumber(v, "counter", "historyVersionEntry"),
              peerId: reqString(v, "peerId", "historyVersionEntry"),
            };
          },
        );
  const rawView = prop(res, "view");
  const rawDiff = prop(res, "diff");
  const rawFounding = prop(res, "foundingUpdate");
  const rawBlame = prop(res, "blame");
  const foundingUpdate: EngineDocumentFoundingUpdate | null =
    rawFounding === null || rawFounding === undefined
      ? null
      : (() => {
          const f = asRecord(rawFounding, "foundingUpdate");
          return {
            content: decodeHistoryView(prop(f, "content")),
            seedTag: optStringOrNull(f, "seedTag", "foundingUpdate"),
            writerUserId: optStringOrNull(f, "writerUserId", "foundingUpdate"),
          };
        })();
  return {
    blame:
      rawBlame === null || rawBlame === undefined
        ? null
        : decodeBlameReport(rawBlame),
    diff:
      rawDiff === null || rawDiff === undefined
        ? null
        : decodeHistoryChange(rawDiff),
    foundingUpdate,
    ...(headVersion !== undefined ? { headVersion } : {}),
    localId: reqString(res, "localId", "inspectDocumentHistory"),
    stopCount: reqNumber(res, "stopCount", "inspectDocumentHistory"),
    stops,
    view:
      rawView === null || rawView === undefined
        ? null
        : decodeHistoryView(rawView),
  };
}

export function decodeBackfillResult(
  res: Record<string, unknown>,
): EngineIndexBackfillBatchResult {
  const label = "runIndexBackfillBatch";
  return {
    done: reqBoolean(res, "done", label),
    failedDocuments: reqNumber(res, "failedDocuments", label),
    nextDocumentCursor: optStringOrNull(res, "nextDocumentCursor", label),
    processedContainers: reqNumber(res, "processedContainers", label),
    processedDocuments: reqNumber(res, "processedDocuments", label),
    prunedContainerOrphans: reqNumber(res, "prunedContainerOrphans", label),
    prunedDocumentOrphans: reqNumber(res, "prunedDocumentOrphans", label),
    remainingContainers: reqNumber(res, "remainingContainers", label),
    remainingDocuments: reqNumber(res, "remainingDocuments", label),
  };
}

export function decodeCloseSessionResult(
  res: Record<string, unknown>,
): EngineCloseDocumentSessionResult {
  const label = "closeDocumentSession";
  return {
    closed: reqBoolean(res, "closed", label),
    discardedUnsavedEdits: reqBoolean(res, "discardedUnsavedEdits", label),
    localId: reqString(res, "localId", label),
  };
}
