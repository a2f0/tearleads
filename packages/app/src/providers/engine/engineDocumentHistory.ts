import type {
  DocumentHistory,
  DocumentHistoryChange,
  DocumentHistoryStop,
  DocumentHistoryVersion,
  DocumentHistoryView,
  EngineClient,
} from "@tearleads/client-sdk";
import type {
  EngineDocumentBlameReport,
  EngineDocumentHistoryChange,
  EngineDocumentHistoryItem,
  EngineDocumentHistoryStop,
  EngineDocumentHistoryView,
  EngineInspectDocumentBlameInput,
  EngineWasmDocumentPullResponse,
  EngineWasmPullDocumentPageInput,
} from "@tearleads/core/engine-wasm";
import { compareCanonicalStrings } from "@tearleads/crypto";
import {
  type EngineRemoteWorkflowOptions,
  runEngineSyncPullDocumentPage,
} from "./engineRemoteWorkflow";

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
    rows: view.rows.map((row) => ({
      createdAt: row.createdAt ?? "",
      createdBy: row.createdBy ?? "",
      createdByPeer: null,
      fieldEditors: {},
      fields: { ...row.fields },
      id: row.id,
      updatedAt: row.updatedAt ?? "",
      updatedBy: row.updatedBy ?? "",
      updatedByPeer: null,
    })),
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
  ) {
    this.stops = stops;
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
    this.views.clear();
    this.changes.clear();
  }

  versionAt(index: number): DocumentHistoryVersion {
    if (this.closed) throw new Error("Document history has been closed.");
    if (index < -1 || index >= this.stops.length) {
      throw new RangeError(`History stop index ${index} out of range.`);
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
    history: new EngineDocumentHistory(client, localId, stops, initial),
    supported: true,
  };
}

export async function inspectEngineDocumentBlame(
  client: EngineClient,
  params: EngineInspectDocumentBlameInput,
): Promise<{
  readonly blame: EngineDocumentBlameReport;
  readonly localId: string;
  readonly stopCount: number;
  readonly stopIndex: number;
} | null> {
  const response = await client.dispatch({
    method: "inspectDocumentBlame",
    params,
  });
  return response.kind === "documentBlame" ? response.result : null;
}

export async function listEngineDocumentHistoryEntries(
  client: EngineClient,
  localId: string,
  options?: { readonly includePayloads?: boolean; readonly limit?: number },
): Promise<ReadonlyArray<EngineDocumentHistoryItem>> {
  const response = await client.dispatch({
    ...(options?.includePayloads !== undefined
      ? { includePayloads: options.includePayloads }
      : {}),
    ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    localId,
    method: "listDocumentHistory",
  });
  return response.kind === "documentHistory" ? response.updates : [];
}

export function pullEngineDocumentHistoryPage(
  client: EngineClient,
  frontier: EngineWasmPullDocumentPageInput,
  options?: EngineRemoteWorkflowOptions,
): Promise<EngineWasmDocumentPullResponse> {
  return runEngineSyncPullDocumentPage(client, frontier, options);
}
