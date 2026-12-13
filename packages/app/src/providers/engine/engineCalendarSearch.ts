import type {
  CalendarItemRow,
  CalendarQueryScope,
  CalendarSearchResultRow,
  DocumentCalendarCategory,
  EngineClient,
} from "@tearleads/client-sdk";
import {
  mapEngineCalendarItemFull,
  mapEngineQueryScopeInput,
} from "./engineSearchAndCalendar";
import {
  buildHighlightSegments,
  buildWindowedNotesSegments,
  extractFoldedWords,
  foldSearchText,
  tokenizeSearchQuery,
} from "./engineSearchText";

const DEFAULT_CALENDAR_SEARCH_LIMIT = 100;
const MAX_CALENDAR_SEARCH_LIMIT = 500;

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function clampInt(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(0, Math.floor(value)));
}

function calendarItemIdentityKey(item: CalendarItemRow): string {
  const baseKey = item.rowId ?? item.itemKey.split("#")[0] ?? item.itemKey;
  return `${item.localId}\0${baseKey}`;
}

function isEarlierOccurrence(a: CalendarItemRow, b: CalendarItemRow): boolean {
  const dateDiff = compareAscii(a.startDate, b.startDate);
  if (dateDiff !== 0) return dateDiff < 0;
  const timeDiff = compareAscii(a.startTime ?? "", b.startTime ?? "");
  if (timeDiff !== 0) return timeDiff < 0;
  return compareAscii(a.itemKey, b.itemKey) < 0;
}

interface RankedCalendarSearchHit {
  readonly matchTier: 0 | 1;
  readonly rankScore: number;
  readonly row: CalendarSearchResultRow;
}

function scoreField(
  foldedField: string,
  words: ReadonlyArray<string>,
  tokens: ReadonlyArray<string>,
  wordWeight: number,
  substringWeight: number,
): number {
  let score = 0;
  for (const token of tokens) {
    if (words.some((word) => word.startsWith(token))) {
      score += wordWeight;
    } else if (foldedField.includes(token)) {
      score += substringWeight;
    }
  }
  return score;
}

function rankCalendarItem(
  item: CalendarItemRow,
  tokens: ReadonlyArray<string>,
): RankedCalendarSearchHit | null {
  const foldedTitle = foldSearchText(item.title);
  const foldedLocation = foldSearchText(item.location);
  const inlineNotes = item.notes.replaceAll(/\s+/gu, " ").trim();
  const foldedNotes = foldSearchText(inlineNotes);
  const combined = `${foldedTitle}\n${foldedLocation}\n${foldedNotes}`;

  if (!tokens.every((token) => combined.includes(token))) {
    return null;
  }

  const titleWords = extractFoldedWords(foldedTitle);
  const locationWords = extractFoldedWords(foldedLocation);
  const notesWords = extractFoldedWords(foldedNotes);
  const allWordPrefix = tokens.every(
    (token) =>
      titleWords.some((word) => word.startsWith(token)) ||
      locationWords.some((word) => word.startsWith(token)) ||
      notesWords.some((word) => word.startsWith(token)),
  );
  const matchTier: 0 | 1 = allWordPrefix ? 0 : 1;
  const weightedScore =
    scoreField(foldedTitle, titleWords, tokens, 10, 6) +
    scoreField(foldedLocation, locationWords, tokens, 5, 3) +
    scoreField(foldedNotes, notesWords, tokens, 2, 1);

  return {
    matchTier,
    rankScore: -weightedScore,
    row: {
      ...item,
      locationSegments: buildHighlightSegments(item.location, tokens),
      matchSource: matchTier === 0 ? "word" : "trigram",
      notesSnippet: buildWindowedNotesSegments(item.notes, tokens),
      titleSegments: buildHighlightSegments(item.title, tokens),
    },
  };
}

function compareRankedHits(
  a: RankedCalendarSearchHit,
  b: RankedCalendarSearchHit,
): number {
  return (
    a.matchTier - b.matchTier ||
    a.rankScore - b.rankScore ||
    compareAscii(a.row.startDate, b.row.startDate) ||
    compareAscii(a.row.title.toLowerCase(), b.row.title.toLowerCase()) ||
    compareAscii(a.row.localId, b.row.localId) ||
    compareAscii(a.row.itemKey, b.row.itemKey)
  );
}

export async function searchEngineCalendarItems(
  client: EngineClient,
  input: {
    readonly categories: ReadonlyArray<DocumentCalendarCategory>;
    readonly currentOrganizationId: string | null;
    readonly documentKinds: ReadonlyArray<string>;
    readonly excludedSourceLocalIds: ReadonlyArray<string>;
    readonly limit?: number | undefined;
    readonly offset?: number | undefined;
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
  const tokens = tokenizeSearchQuery(input.query);
  if (tokens.length === 0) {
    return { items: [], totalCount: 0, unhydratedDocumentCount: 0 };
  }
  const scopeInput = await mapEngineQueryScopeInput(client, input);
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
  const uniqueItems = new Map<string, CalendarItemRow>();
  for (const raw of response.result.items) {
    const mapped = mapEngineCalendarItemFull(raw);
    if (!mapped || !allowedCategories.has(mapped.category)) continue;
    const identityKey = calendarItemIdentityKey(mapped);
    const existing = uniqueItems.get(identityKey);
    if (!existing || isEarlierOccurrence(mapped, existing)) {
      uniqueItems.set(identityKey, mapped);
    }
  }

  const hits: RankedCalendarSearchHit[] = [];
  for (const item of uniqueItems.values()) {
    const hit = rankCalendarItem(item, tokens);
    if (hit) hits.push(hit);
  }
  hits.sort(compareRankedHits);

  const offset = clampInt(input.offset, 0, Number.MAX_SAFE_INTEGER);
  const limit = clampInt(
    input.limit,
    DEFAULT_CALENDAR_SEARCH_LIMIT,
    MAX_CALENDAR_SEARCH_LIMIT,
  );
  return {
    items: hits.slice(offset, offset + limit).map((hit) => hit.row),
    totalCount: hits.length,
    unhydratedDocumentCount: response.result.unhydratedDocumentCount,
  };
}
