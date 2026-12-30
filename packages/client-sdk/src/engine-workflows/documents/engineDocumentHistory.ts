import type {
  EngineDocumentHistoryChange,
  EngineDocumentHistoryStop,
  EngineDocumentHistoryVersionEntry,
  EngineDocumentHistoryView,
} from "@tearleads/core/engine-wasm";
import { compareCanonicalStrings } from "@tearleads/crypto";
import type {
  DocumentHistory,
  DocumentHistoryChange,
  DocumentHistoryStop,
  DocumentHistoryVerifiedRange,
  DocumentHistoryVersion,
  DocumentHistoryView,
} from "../../client";
import type { EngineClient } from "../../engine";
import { isPlainRecord, readRecordField } from "../engineRemoteWorkflowMatch";
import { mapEngineDocumentRow } from "./engineDocumentRow";

const EMPTY_HISTORY_CHANGE: DocumentHistoryChange = {
  attachments: { added: [], removed: [], replaced: [] },
  fields: [],
  kindChanged: false,
  rows: { added: [], changed: [], removed: [] },
  text: null,
};

const EMPTY_HISTORY_VIEW: DocumentHistoryView = {
  attachments: [],
  documentKind: "document",
  fieldValidationIssues: [],
  rows: [],
  structuredFields: {},
  text: "",
  title: "",
};

function mapHistoryStop(stop: EngineDocumentHistoryStop): DocumentHistoryStop {
  return {
    committedAt:
      stop.committedAtMs ??
      (stop.timestamp !== null ? stop.timestamp * 1000 : null),
    endCounter: stop.endCounter,
    index: stop.index,
    peerId: stop.peerId,
    startCounter: stop.startCounter,
  };
}

function mapHistoryView(view: EngineDocumentHistoryView): DocumentHistoryView {
  return {
    attachments: view.attachments.map((att) => ({
      byteLength: att.byteLength,
      contentSha256: att.contentSha256,
      mimeType: att.mimeType,
      name: att.name,
      slotId: att.slotId,
    })),
    documentKind: view.documentKind,
    fieldValidationIssues: view.fieldValidationIssues.map((issue) => ({
      field: issue.field,
      isNonStringValue: issue.isNonStringValue,
      message: issue.message,
      value: issue.value,
    })),
    rows: view.rows.map(mapEngineDocumentRow),
    structuredFields: view.structuredFields,
    text: view.text,
    title: view.title,
  };
}

function mapHistoryChange(
  diff: EngineDocumentHistoryChange | null,
): DocumentHistoryChange {
  if (!diff) return EMPTY_HISTORY_CHANGE;
  return {
    attachments: {
      added: diff.attachments.added,
      removed: diff.attachments.removed,
      replaced: diff.attachments.replaced,
    },
    fields: diff.fields,
    kindChanged: diff.kindChanged,
    rows: {
      added: diff.rows.added,
      changed: diff.rows.changed,
      removed: diff.rows.removed,
    },
    text: diff.text
      ? {
          insertedLength: diff.text.insertedLength,
          removedLength: diff.text.removedLength,
          start: diff.text.start,
        }
      : null,
  };
}

export interface AsyncLoadableDocumentHistory extends DocumentHistory {
  ensureStopLoaded?(index: number): Promise<void>;
}

class EngineDocumentHistory implements AsyncLoadableDocumentHistory {
  readonly stops: ReadonlyArray<DocumentHistoryStop>;
  private closed = false;
  // Retained for lazy stop inspection of detached verification replays and
  // cleared in close() so the base64 payload can be garbage-collected.
  private snapshotBase64: string | undefined;
  private readonly headVersion: DocumentHistoryVersion | undefined;
  private readonly views = new Map<number, DocumentHistoryView>();
  private readonly changes = new Map<number, DocumentHistoryChange>();

  constructor(
    private readonly client: EngineClient,
    private readonly localId: string,
    stops: ReadonlyArray<DocumentHistoryStop>,
    initial?: {
      readonly change: DocumentHistoryChange;
      readonly index: number;
      readonly view: DocumentHistoryView;
    },
    headVersion?: ReadonlyArray<EngineDocumentHistoryVersionEntry>,
    snapshotBase64?: string,
  ) {
    this.stops = stops;
    this.headVersion = headVersion;
    this.snapshotBase64 = snapshotBase64;
    if (initial) {
      this.views.set(initial.index, initial.view);
      this.changes.set(initial.index, initial.change);
    }
  }

  async ensureStopLoaded(index: number): Promise<void> {
    if (this.closed || index < 0 || index >= this.stops.length) return;
    if (this.views.has(index) && this.changes.has(index)) return;
    const response = await this.client.dispatch({
      method: "inspectDocumentHistory",
      params: {
        includeDiff: true,
        localId: this.localId,
        ...(this.snapshotBase64 !== undefined
          ? { snapshotBase64: this.snapshotBase64 }
          : {}),
        stopIndex: index,
      },
    });
    if (this.closed || response.kind !== "documentHistoryInspected") return;
    if (response.result.view) {
      this.views.set(index, mapHistoryView(response.result.view));
    }
    this.changes.set(index, mapHistoryChange(response.result.diff));
  }

  changeAt(index: number): DocumentHistoryChange {
    if (this.closed) throw new Error("Document history has been closed.");
    if (index < 0 || index >= this.stops.length) {
      throw new RangeError(`History stop index ${index} out of range.`);
    }
    return this.changes.get(index) ?? EMPTY_HISTORY_CHANGE;
  }

  close(): void {
    this.closed = true;
    this.snapshotBase64 = undefined;
    this.views.clear();
    this.changes.clear();
  }

  versionAt(index: number): DocumentHistoryVersion {
    if (this.closed) throw new Error("Document history has been closed.");
    if (index < -1 || index >= this.stops.length) {
      throw new RangeError(`History stop index ${index} out of range.`);
    }
    if (index === this.stops.length - 1 && this.headVersion !== undefined) {
      return this.headVersion;
    }
    const maxByPeer = new Map<string, number>();
    for (let i = 0; i <= index; i += 1) {
      const stop = this.stops[i];
      if (!stop) continue;
      const counter = stop.endCounter - 1;
      const existing = maxByPeer.get(stop.peerId);
      if (existing === undefined || counter > existing) {
        maxByPeer.set(stop.peerId, counter);
      }
    }
    return Array.from(maxByPeer.entries())
      .sort(([left], [right]) => compareCanonicalStrings(left, right))
      .map(([peerId, counter]) => ({ counter, peerId }));
  }

  viewAt(index: number): DocumentHistoryView {
    if (this.closed) throw new Error("Document history has been closed.");
    if (index === -1) return EMPTY_HISTORY_VIEW;
    if (index < 0 || index >= this.stops.length) {
      throw new RangeError(`History stop index ${index} out of range.`);
    }
    return this.views.get(index) ?? EMPTY_HISTORY_VIEW;
  }
}

export async function openEngineDocumentHistory(
  client: EngineClient,
  localId: string,
): Promise<{
  readonly history: AsyncLoadableDocumentHistory | null;
  readonly supported: boolean;
}> {
  const response = await client.dispatch({
    method: "inspectDocumentHistory",
    params: {
      includeDiff: true,
      localId,
    },
  });
  if (response.kind !== "documentHistoryInspected") {
    return { history: null, supported: false };
  }
  const { result: history } = response;
  if (history.stops.length === 0) {
    return { history: null, supported: true };
  }
  const stops = history.stops.map(mapHistoryStop);
  const lastIndex = stops.length - 1;
  const initial = history.view
    ? {
        change: mapHistoryChange(history.diff),
        index: lastIndex,
        view: mapHistoryView(history.view),
      }
    : undefined;
  return {
    history: new EngineDocumentHistory(
      client,
      localId,
      stops,
      initial,
      history.headVersion,
    ),
    supported: true,
  };
}

export async function openEngineDocumentHistoryFromSnapshot(
  client: EngineClient,
  localId: string,
  snapshotBase64: string,
): Promise<AsyncLoadableDocumentHistory | null> {
  const response = await client.dispatch({
    method: "inspectDocumentHistory",
    params: {
      includeDiff: true,
      localId,
      snapshotBase64,
    },
  });
  if (response.kind !== "documentHistoryInspected") {
    return null;
  }
  const { result: history } = response;
  const stops = history.stops.map(mapHistoryStop);
  const lastIndex = stops.length - 1;
  const initial =
    history.view && lastIndex >= 0
      ? {
          change: mapHistoryChange(history.diff),
          index: lastIndex,
          view: mapHistoryView(history.view),
        }
      : undefined;
  return new EngineDocumentHistory(
    client,
    localId,
    stops,
    initial,
    history.headVersion,
    snapshotBase64,
  );
}

export async function listEngineDocumentFinalVoidUpdateIds(
  client: EngineClient,
  documentId: string,
): Promise<ReadonlyArray<string>> {
  const response = await client.dispatch({
    documentId,
    method: "listDocumentFinalVoidUpdateIds",
  });
  if (response.kind !== "documentFinalVoidUpdateIds") {
    throw new Error(
      `Unexpected engine response kind for listDocumentFinalVoidUpdateIds: ${response.kind}`,
    );
  }
  return response.updateIds;
}

export function parseEngineHistoryVersion(
  value: unknown,
): DocumentHistoryVersion | null {
  if (!Array.isArray(value)) return null;
  const entries: Array<{ readonly counter: number; readonly peerId: string }> =
    [];
  for (const item of value) {
    if (!isPlainRecord(item)) return null;
    const peerId = readRecordField(item, "peerId");
    const counter = readRecordField(item, "counter");
    if (typeof peerId !== "string" || typeof counter !== "number") return null;
    entries.push({ counter, peerId });
  }
  return entries;
}

function optionalStringField(
  item: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = readRecordField(item, key);
  return typeof value === "string" ? value : undefined;
}

function parseVerifiedRangeItem(
  item: unknown,
): DocumentHistoryVerifiedRange | null {
  if (!isPlainRecord(item)) return null;
  const authorityKind = readRecordField(item, "authorityKind");
  const createdAt = readRecordField(item, "createdAt");
  const endCounter = readRecordField(item, "endCounter");
  const peerId = readRecordField(item, "peerId");
  const signedAt = readRecordField(item, "signedAt");
  const startCounter = readRecordField(item, "startCounter");
  const updateId = readRecordField(item, "updateId");
  const writerKeyFingerprint = readRecordField(item, "writerKeyFingerprint");
  const writerUserId = readRecordField(item, "writerUserId");
  if (
    (authorityKind !== "authored" &&
      authorityKind !== "relayed" &&
      authorityKind !== "direct") ||
    typeof createdAt !== "string" ||
    typeof endCounter !== "number" ||
    typeof peerId !== "string" ||
    typeof signedAt !== "string" ||
    typeof startCounter !== "number" ||
    typeof updateId !== "string" ||
    typeof writerKeyFingerprint !== "string" ||
    typeof writerUserId !== "string"
  ) {
    return null;
  }
  const authorDeviceId = optionalStringField(item, "authorDeviceId");
  const authorKeyFingerprint = optionalStringField(
    item,
    "authorKeyFingerprint",
  );
  const authorUserId = optionalStringField(item, "authorUserId");
  const writerDeviceId = optionalStringField(item, "writerDeviceId");
  return {
    authorityKind,
    ...(authorDeviceId !== undefined ? { authorDeviceId } : {}),
    ...(authorKeyFingerprint !== undefined ? { authorKeyFingerprint } : {}),
    ...(authorUserId !== undefined ? { authorUserId } : {}),
    createdAt,
    endCounter,
    peerId,
    signedAt,
    startCounter,
    updateId,
    ...(writerDeviceId !== undefined ? { writerDeviceId } : {}),
    writerKeyFingerprint,
    writerUserId,
  };
}

export function parseEngineDocumentHistoryVerifiedRanges(
  value: unknown,
): ReadonlyArray<DocumentHistoryVerifiedRange> | null {
  if (!Array.isArray(value)) return null;
  const ranges: DocumentHistoryVerifiedRange[] = [];
  for (const item of value) {
    const parsed = parseVerifiedRangeItem(item);
    if (parsed === null) return null;
    ranges.push(parsed);
  }
  return ranges;
}
