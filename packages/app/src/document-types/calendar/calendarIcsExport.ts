import type { CalendarEventRecord } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import {
  buildCalendarIcsFilename,
  ICS_MIME_TYPE,
  serializeCalendarToIcsWithWarnings,
} from "@tearleads/app-domain/document-types/calendar/calendarIcs";
import type { FileSaver } from "@tearleads/client-sdk";
import { downloadBytesAsFile } from "../../utils/downloadFile";

const MAX_ICS_IMPORT_BYTES = 10 * 1024 * 1024;

const UTF8_ENCODER = new TextEncoder();

export async function exportCalendarToIcsFile(
  fileSaver: FileSaver,
  input: {
    readonly calendarName: string;
    readonly description: string;
    readonly events: ReadonlyArray<CalendarEventRecord>;
    readonly timeZone: string;
  },
): Promise<{ readonly warnings: ReadonlyArray<string> }> {
  const { icsText, warnings } = serializeCalendarToIcsWithWarnings({
    calendarName: input.calendarName,
    description: input.description,
    events: input.events,
    timeZone: input.timeZone,
  });
  await downloadBytesAsFile(fileSaver, {
    bytes: UTF8_ENCODER.encode(icsText),
    fileName: buildCalendarIcsFilename(input.calendarName),
    mimeType: ICS_MIME_TYPE,
  });
  return { warnings };
}

export async function readIcsFileText(file: File): Promise<string> {
  if (file.size > MAX_ICS_IMPORT_BYTES) {
    throw new Error("Calendar file is too large (maximum 10 MB).");
  }
  return await file.text();
}
