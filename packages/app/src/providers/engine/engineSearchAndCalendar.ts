import {
  type CalendarItemRow,
  type CalendarQueryScope,
  type CalendarSearchResultRow,
  type CalendarSourceRow,
  DOCUMENT_CALENDAR_CATEGORIES,
  type DocumentCalendarCategory,
  type DocumentCalendarRecurrence,
  type DocumentSearchInput,
  type DocumentSearchResult,
  type DocumentSearchResultRow,
  type DocumentSearchSnippetSegment,
  type EngineClient,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import type {
  EngineCalendarSourceSummary,
  EngineQueryScopeInput,
  EngineSearchResultItem,
  EngineWasmCalendarItem,
} from "@tearleads/core/engine-wasm";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";

const CALENDAR_CATEGORY_BY_NAME: ReadonlyMap<string, DocumentCalendarCategory> =
  new Map(DOCUMENT_CALENDAR_CATEGORIES.map((category) => [category, category]));

const RECURRENCE_MAP: ReadonlyMap<string, DocumentCalendarRecurrence> = new Map(
  [
    ["", ""],
    ["daily", "daily"],
    ["weekly", "weekly"],
    ["monthly", "monthly"],
    ["yearly", "yearly"],
  ],
);

export function parseEngineCalendarCategory(
  value: string,
): DocumentCalendarCategory | undefined {
  return CALENDAR_CATEGORY_BY_NAME.get(value);
}

function parseRecurrence(
  value: string | undefined,
): DocumentCalendarRecurrence {
  return value ? (RECURRENCE_MAP.get(value) ?? "") : "";
}

function collectHighlightSpans(
  lower: string,
  tokens: ReadonlyArray<string>,
): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const token of tokens) {
    if (token.length === 0) continue;
    let index = lower.indexOf(token);
    while (index >= 0) {
      spans.push([index, index + token.length]);
      index = lower.indexOf(token, index + token.length);
    }
  }
  return spans;
}

function mergeHighlightSpans(
  spans: Array<[number, number]>,
): Array<[number, number]> {
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) {
      last[1] = Math.max(last[1], span[1]);
    } else {
      merged.push([span[0], span[1]]);
    }
  }
  return merged;
}

function buildHighlightSegments(
  text: string,
  tokens: ReadonlyArray<string>,
): ReadonlyArray<DocumentSearchSnippetSegment> {
  if (text.length === 0 || tokens.length === 0) {
    return text.length > 0 ? [{ highlighted: false, text }] : [];
  }
  const spans = collectHighlightSpans(text.toLowerCase(), tokens);
  if (spans.length === 0) {
    return [{ highlighted: false, text }];
  }
  const segments: DocumentSearchSnippetSegment[] = [];
  let cursor = 0;
  for (const [start, end] of mergeHighlightSpans(spans)) {
    if (start > cursor) {
      segments.push({ highlighted: false, text: text.slice(cursor, start) });
    }
    segments.push({ highlighted: true, text: text.slice(start, end) });
    cursor = end;
  }
  if (cursor < text.length) {
    segments.push({ highlighted: false, text: text.slice(cursor) });
  }
  return segments;
}

function tokenizeQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

async function resolveVisibleSystemSlots(
  client: EngineClient,
  input: {
    readonly currentOrganizationId?: string | null | undefined;
    readonly visibleForeignSystemContainerNames?:
      | ReadonlyArray<string>
      | undefined;
    readonly visibleSystemSlots?: ReadonlyArray<string> | undefined;
  },
): Promise<ReadonlyArray<string> | undefined> {
  const foreignNames = new Set(input.visibleForeignSystemContainerNames ?? []);
  const currentOrgId = input.currentOrganizationId ?? null;
  if (foreignNames.size === 0 || !currentOrgId) {
    return input.visibleSystemSlots;
  }
  const listed = await client.dispatch({ method: "listContainers" });
  if (listed.kind !== "containers") {
    return input.visibleSystemSlots;
  }
  const viewerTrashSlot = deriveOrganizationTrashSystemSlot(currentOrgId);
  const merged = new Set(input.visibleSystemSlots ?? []);
  for (const container of listed.containers) {
    if (
      container.organizationId.length > 0 &&
      container.organizationId !== currentOrgId &&
      container.systemSlot !== null &&
      container.systemSlot !== viewerTrashSlot &&
      container.displayName !== null &&
      foreignNames.has(container.displayName)
    ) {
      merged.add(container.systemSlot);
    }
  }
  return Array.from(merged);
}

async function mapScopeInput(
  client: EngineClient,
  input: {
    readonly currentOrganizationId?: string | null | undefined;
    readonly scope: CalendarQueryScope;
    readonly visibleForeignSystemContainerNames?:
      | ReadonlyArray<string>
      | undefined;
    readonly visibleSystemSlots?: ReadonlyArray<string> | undefined;
  },
): Promise<EngineQueryScopeInput> {
  const { currentOrganizationId, scope } = input;
  const visibleSystemSlots = await resolveVisibleSystemSlots(client, input);
  return {
    ...(currentOrganizationId ? { currentOrganizationId } : {}),
    scope:
      scope.kind === "folder"
        ? {
            containerId: scope.containerId,
            ...(scope.includeSubfolders !== undefined
              ? { includeSubfolders: scope.includeSubfolders }
              : {}),
            kind: "folder",
            ...(scope.trashContainerIds
              ? { trashContainerIds: scope.trashContainerIds }
              : {}),
          }
        : {
            ...(scope.includeTrash !== undefined
              ? { includeTrash: scope.includeTrash }
              : {}),
            kind: "global",
            ...(scope.organizationId !== undefined
              ? { organizationId: scope.organizationId }
              : {}),
            ...(scope.trashContainerIds
              ? { trashContainerIds: scope.trashContainerIds }
              : {}),
          },
    ...(visibleSystemSlots ? { visibleSystemSlots } : {}),
  };
}

function mapSearchItemToRow(
  item: EngineSearchResultItem,
  tokens: ReadonlyArray<string>,
): DocumentSearchResultRow {
  if (item.itemKind === "container") {
    return {
      icon: item.icon,
      id: item.id,
      itemKind: "container",
      matchSource: "word",
      parentId: item.parentId,
      syncState: syncedContainerDocumentObjectSyncState,
      title: item.title,
      titleSegments: buildHighlightSegments(item.title, tokens),
      updatedAt: item.updatedAt,
    };
  }
  return {
    ...(item.avatar
      ? {
          avatar: {
            byteLength: item.avatar.byteLength,
            mimeType: item.avatar.mimeType,
            storageKey: item.avatar.storageKey,
          },
        }
      : {}),
    containerId: item.containerId ?? "",
    documentId: item.documentId,
    documentKind: item.documentKind,
    icon: item.icon ?? null,
    itemKind: "document",
    linkedContainerCount: 1,
    localId: item.localId,
    matchSource: "word",
    snippet: null,
    syncState: syncedContainerDocumentObjectSyncState,
    title: item.title,
    titleSegments: buildHighlightSegments(item.title, tokens),
    updatedAt: item.updatedAt,
  };
}

export async function searchEngineDocuments(
  client: EngineClient,
  input: DocumentSearchInput,
): Promise<DocumentSearchResult> {
  const scopeInput = await mapScopeInput(client, input);
  const response = await client.dispatch({
    method: "searchDocumentsDetailed",
    options: {
      ...scopeInput,
      ...(input.allowEmptyQuery ? { allowEmptyQuery: true } : {}),
      ...(input.documentKinds ? { documentKinds: input.documentKinds } : {}),
      ...(input.itemKinds ? { itemKinds: input.itemKinds } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.offset !== undefined ? { offset: input.offset } : {}),
      query: input.query,
      ...(input.sort ? { sort: input.sort } : {}),
    },
  });
  if (response.kind !== "searchDocumentsDetailed") {
    return { rows: [], totalCount: 0, unhydratedDocumentCount: 0 };
  }
  const tokens = tokenizeQuery(input.query);
  return {
    rows: response.result.items.map((item) => mapSearchItemToRow(item, tokens)),
    totalCount: response.result.totalCount,
    unhydratedDocumentCount: response.result.unhydratedDocumentCount,
  };
}

function mapCalendarRecurrenceFields(item: EngineWasmCalendarItem) {
  return {
    exdates: item.exdates ?? [],
    repeat: parseRecurrence(item.repeat ?? item.repeatRule ?? undefined),
    repeatInterval: item.repeatInterval ?? 1,
    repeatUntil: item.repeatUntil ?? null,
    timeZone: item.timeZone ?? null,
  };
}

function mapCalendarIdentityFields(
  item: EngineWasmCalendarItem,
  category: DocumentCalendarCategory,
) {
  return {
    calendarColor: item.calendarColor ?? null,
    canWrite: item.canWrite ?? false,
    category,
    containerId: item.containerId ?? "",
    documentId: item.documentId ?? null,
    documentKind:
      item.documentKind ?? (category === "event" ? "calendar" : "document"),
    documentTitle: item.documentTitle ?? item.title,
    rowId: item.rowId ?? null,
    updatedAt: item.updatedAt ?? "",
  };
}

export function mapEngineCalendarItemFull(
  item: EngineWasmCalendarItem,
  categoryOverride?: DocumentCalendarCategory,
): CalendarItemRow | null {
  const category =
    categoryOverride ?? parseEngineCalendarCategory(item.category);
  if (!category) return null;
  return {
    allDay: item.allDay,
    endDate: item.endDate,
    endTime: item.endTime,
    itemKey: item.itemKey,
    localId: item.localId,
    location: item.location,
    notes: item.notes ?? "",
    startDate: item.startDate,
    startTime: item.startTime,
    title: item.title,
    ...mapCalendarIdentityFields(item, category),
    ...mapCalendarRecurrenceFields(item),
  };
}

function mapEngineCalendarSource(
  source: EngineCalendarSourceSummary,
): CalendarSourceRow {
  return {
    canWrite: source.canWrite,
    color: source.color,
    containerId: source.containerId ?? "",
    containerName: source.containerName,
    description: source.description,
    documentId: source.documentId,
    linkedContainerCount: source.linkedContainerCount,
    localId: source.localId,
    organizationId: source.organizationId,
    timeZone: source.timeZone,
    title: source.title,
    updatedAt: source.updatedAt,
  };
}

export async function queryEngineCalendarData(
  client: EngineClient,
  input: {
    readonly categories: ReadonlyArray<DocumentCalendarCategory>;
    readonly currentOrganizationId: string | null;
    readonly documentKinds: ReadonlyArray<string>;
    readonly rangeEnd: string;
    readonly rangeStart: string;
    readonly scope: CalendarQueryScope;
    readonly visibleForeignSystemContainerNames?:
      | ReadonlyArray<string>
      | undefined;
    readonly visibleSystemSlots: ReadonlyArray<string>;
  },
): Promise<{
  readonly items: ReadonlyArray<CalendarItemRow>;
  readonly sources: ReadonlyArray<CalendarSourceRow>;
  readonly unhydratedDocumentCount: number;
} | null> {
  const scopeInput = await mapScopeInput(client, input);
  const [detailedRes, sourcesRes] = await Promise.all([
    client.dispatch({
      method: "queryCalendarDetailed",
      options: {
        ...scopeInput,
        categories: input.categories,
        documentKinds: input.documentKinds,
        endDate: input.rangeEnd,
        startDate: input.rangeStart,
      },
    }),
    client.dispatch({
      method: "listCalendarSources",
      options: {
        ...scopeInput,
        documentKinds: input.documentKinds,
      },
    }),
  ]);
  if (detailedRes.kind !== "calendarDetailed") {
    return null;
  }
  const allowedCategories = new Set(input.categories);
  const items: CalendarItemRow[] = [];
  for (const raw of detailedRes.result.items) {
    const mapped = mapEngineCalendarItemFull(raw);
    if (mapped && allowedCategories.has(mapped.category)) {
      items.push(mapped);
    }
  }
  const rawSources =
    sourcesRes.kind === "calendarSources"
      ? sourcesRes.result.sources
      : detailedRes.result.sources;
  const sources = rawSources.map(mapEngineCalendarSource);
  const unhydratedDocumentCount = Math.max(
    detailedRes.result.unhydratedDocumentCount,
    sourcesRes.kind === "calendarSources"
      ? sourcesRes.result.unhydratedDocumentCount
      : 0,
  );
  return { items, sources, unhydratedDocumentCount };
}

export async function searchEngineCalendarItems(
  client: EngineClient,
  input: {
    readonly categories: ReadonlyArray<DocumentCalendarCategory>;
    readonly currentOrganizationId: string | null;
    readonly documentKinds: ReadonlyArray<string>;
    readonly excludedSourceLocalIds: ReadonlyArray<string>;
    readonly limit: number;
    readonly query: string;
    readonly scope: CalendarQueryScope;
    readonly visibleForeignSystemContainerNames?:
      | ReadonlyArray<string>
      | undefined;
    readonly visibleSystemSlots: ReadonlyArray<string>;
  },
): Promise<{
  readonly items: ReadonlyArray<CalendarSearchResultRow>;
  readonly totalCount: number;
  readonly unhydratedDocumentCount: number;
}> {
  const tokens = tokenizeQuery(input.query);
  if (tokens.length === 0) {
    return { items: [], totalCount: 0, unhydratedDocumentCount: 0 };
  }
  const scopeInput = await mapScopeInput(client, input);
  const response = await client.dispatch({
    method: "queryCalendarDetailed",
    options: {
      ...scopeInput,
      categories: input.categories,
      documentKinds: input.documentKinds,
      endDate: "9999-12-31",
      excludedSourceLocalIds: input.excludedSourceLocalIds,
      startDate: "0001-01-01",
    },
  });
  if (response.kind !== "calendarDetailed") {
    return { items: [], totalCount: 0, unhydratedDocumentCount: 0 };
  }
  const allowedCategories = new Set(input.categories);
  const matches: CalendarSearchResultRow[] = [];
  for (const raw of response.result.items) {
    const mapped = mapEngineCalendarItemFull(raw);
    if (!mapped || !allowedCategories.has(mapped.category)) continue;
    const haystack =
      `${mapped.title}\n${mapped.location}\n${mapped.notes}`.toLowerCase();
    if (!tokens.every((token) => haystack.includes(token))) continue;
    const notesHasMatch =
      mapped.notes.length > 0 &&
      tokens.some((token) => mapped.notes.toLowerCase().includes(token));
    matches.push({
      ...mapped,
      locationSegments: buildHighlightSegments(mapped.location, tokens),
      matchSource: "word",
      notesSnippet: notesHasMatch
        ? buildHighlightSegments(mapped.notes, tokens)
        : null,
      titleSegments: buildHighlightSegments(mapped.title, tokens),
    });
  }
  return {
    items: matches.slice(0, input.limit),
    totalCount: matches.length,
    unhydratedDocumentCount: response.result.unhydratedDocumentCount,
  };
}
