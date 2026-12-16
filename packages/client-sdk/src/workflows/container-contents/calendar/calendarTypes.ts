import type {
  DocumentCalendarCategory,
  DocumentCalendarRecurrence,
} from "../../../data/documents/documentCalendarProjection";
import type {
  DocumentSearchScope,
  DocumentSearchSnippetSegment,
} from "../search/searchTypes";

export type CalendarQueryScope = DocumentSearchScope;

export interface ListCalendarSourcesInput {
  readonly currentOrganizationId?: string | null | undefined;
  /**
   * Optional document-kind filter applied to both source lookup and
   * `unhydratedDocumentCount`. When omitted, `unhydratedDocumentCount` counts
   * every unhydrated visible document in `scope`.
   */
  readonly documentKinds?: ReadonlyArray<string> | undefined;
  readonly scope: CalendarQueryScope;
  readonly visibleForeignSystemContainerNames?:
    | ReadonlyArray<string>
    | undefined;
  readonly visibleSystemSlots?: ReadonlyArray<string> | undefined;
}

export interface CalendarSourceRow {
  readonly canWrite: boolean;
  readonly color: string | null;
  readonly containerId: string;
  readonly containerName: string;
  readonly description: string | null;
  readonly documentId: string | null;
  readonly linkedContainerCount: number;
  readonly localId: string;
  readonly organizationId: string;
  readonly timeZone: string | null;
  readonly title: string;
  readonly updatedAt: string;
}

export interface ListCalendarSourcesResult {
  readonly sources: ReadonlyArray<CalendarSourceRow>;
  readonly unhydratedDocumentCount: number;
}

export interface QueryCalendarItemsInput {
  readonly categories?: ReadonlyArray<DocumentCalendarCategory> | undefined;
  readonly currentOrganizationId?: string | null | undefined;
  /**
   * Optional document-kind filter applied to both item lookup and
   * `unhydratedDocumentCount`. When omitted, `unhydratedDocumentCount` counts
   * every unhydrated visible document in `scope`.
   */
  readonly documentKinds?: ReadonlyArray<string> | undefined;
  readonly rangeEnd: string;
  readonly rangeStart: string;
  readonly scope: CalendarQueryScope;
  readonly sourceLocalIds?: ReadonlyArray<string> | undefined;
  readonly visibleForeignSystemContainerNames?:
    | ReadonlyArray<string>
    | undefined;
  readonly visibleSystemSlots?: ReadonlyArray<string> | undefined;
}

export interface CalendarItemRow {
  readonly allDay: boolean;
  readonly calendarColor: string | null;
  readonly canWrite: boolean;
  readonly category: DocumentCalendarCategory;
  readonly containerId: string;
  readonly documentId: string | null;
  readonly documentKind: string;
  readonly documentTitle: string;
  readonly endDate: string;
  readonly endTime: string | null;
  readonly exdates: ReadonlyArray<string>;
  readonly itemKey: string;
  readonly localId: string;
  readonly location: string;
  readonly notes: string;
  readonly repeat: DocumentCalendarRecurrence;
  readonly repeatInterval: number;
  readonly repeatUntil: string | null;
  readonly rowId: string | null;
  readonly startDate: string;
  readonly startTime: string | null;
  readonly timeZone: string | null;
  readonly title: string;
  readonly updatedAt: string;
}

export interface QueryCalendarItemsResult {
  readonly items: ReadonlyArray<CalendarItemRow>;
  readonly unhydratedDocumentCount: number;
}

export interface SearchCalendarItemsInput {
  readonly categories?: ReadonlyArray<DocumentCalendarCategory> | undefined;
  readonly currentOrganizationId?: string | null | undefined;
  /**
   * Optional document-kind filter applied to both item lookup and
   * `unhydratedDocumentCount`. When omitted, `unhydratedDocumentCount` counts
   * every unhydrated visible document in `scope`.
   */
  readonly documentKinds?: ReadonlyArray<string> | undefined;
  /**
   * Calendar document `localId`s whose `event` items are excluded in SQL
   * without dropping enabled vault overlay categories (`expiration`,
   * `birthday`, `todo_due`).
   */
  readonly excludedSourceLocalIds?: ReadonlyArray<string> | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
  readonly query: string;
  readonly scope: CalendarQueryScope;
  readonly sourceLocalIds?: ReadonlyArray<string> | undefined;
  readonly visibleForeignSystemContainerNames?:
    | ReadonlyArray<string>
    | undefined;
  readonly visibleSystemSlots?: ReadonlyArray<string> | undefined;
}

export interface CalendarSearchResultRow extends CalendarItemRow {
  readonly locationSegments: ReadonlyArray<DocumentSearchSnippetSegment>;
  readonly matchSource: "word" | "trigram";
  readonly notesSnippet: ReadonlyArray<DocumentSearchSnippetSegment> | null;
  readonly titleSegments: ReadonlyArray<DocumentSearchSnippetSegment>;
}

export interface SearchCalendarItemsResult {
  readonly items: ReadonlyArray<CalendarSearchResultRow>;
  readonly totalCount: number;
  readonly unhydratedDocumentCount: number;
}
