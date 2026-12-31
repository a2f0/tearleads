import {
  type CalendarEventRecord,
  calendarRepeatLabel,
} from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import type { DocumentRow } from "@tearleads/client-sdk";
import type { RowWriterResolver } from "../../stores/documents/useDocumentRowWriters";
import {
  DocumentRowDetail,
  type RowDetailField,
} from "../shared/DocumentRowDetail";
import {
  resolveTrackerCellWriter,
  resolveTrackerRowWriter,
} from "../shared/tracker/trackerRows";

const CALENDAR_EVENT_DETAIL_FIELDS: ReadonlyArray<{
  readonly format?: (event: CalendarEventRecord) => string;
  readonly key: string;
  readonly label: string;
}> = [
  { key: "title", label: "Title" },
  { key: "startDate", label: "Start Date" },
  { key: "endDate", label: "End Date" },
  { key: "startTime", label: "Start Time" },
  { key: "endTime", label: "End Time" },
  { key: "location", label: "Location" },
  {
    format: (event) =>
      calendarRepeatLabel(event.repeat, event.repeatInterval) ?? "",
    key: "repeat",
    label: "Repeat",
  },
  { key: "notes", label: "Notes" },
];

const REPEAT_INTERVAL_FIELD_KEY = "repeatInterval";

function resolveEventDetailFieldWriter(
  key: string,
  row: DocumentRow,
  event: CalendarEventRecord,
  resolveRowWriter: RowWriterResolver,
): string | null {
  const primary = resolveTrackerCellWriter(
    row.fieldEditors[key] ?? null,
    resolveRowWriter,
  );
  if (key !== "repeat") return primary;
  const intervalEditor = row.fieldEditors[REPEAT_INTERVAL_FIELD_KEY] ?? null;
  if (event.repeatInterval <= 1 && intervalEditor === null) return primary;
  const intervalWriter = resolveTrackerCellWriter(
    intervalEditor,
    resolveRowWriter,
  );
  return primary !== null && primary === intervalWriter ? primary : null;
}

export function CalendarEventRowDetail(params: {
  readonly currentAuthorId: string | null;
  readonly event: CalendarEventRecord;
  readonly resolveRowWriter: RowWriterResolver;
  readonly row: DocumentRow;
}) {
  const { currentAuthorId, event, resolveRowWriter, row } = params;
  const fields: RowDetailField[] = CALENDAR_EVENT_DETAIL_FIELDS.map(
    ({ format, key, label }) => ({
      label,
      value: format ? format(event) : (row.fields[key] ?? ""),
      writerUserId: resolveEventDetailFieldWriter(
        key,
        row,
        event,
        resolveRowWriter,
      ),
    }),
  );

  return (
    <DocumentRowDetail
      createdAt={row.createdAt}
      createdBy={resolveTrackerRowWriter(
        row.createdByPeer,
        row.createdBy,
        resolveRowWriter,
      )}
      currentAuthorId={currentAuthorId}
      fields={fields}
      title={event.title || "Untitled event"}
      updatedAt={row.updatedAt}
      updatedBy={resolveTrackerRowWriter(
        row.updatedByPeer,
        row.updatedBy,
        resolveRowWriter,
      )}
    />
  );
}
