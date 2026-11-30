import { createDocument } from "@tearleads/loro";
import { isDocumentCalendarRecurrence } from "../../../data/documents";
import {
  type DocumentProjectorDefinition,
  initializeStoredDocumentKind,
  writeStoredDocumentFields,
} from "../../../data/documents/documentKinds";
import { addDocumentRow } from "../../../data/documents/documentRowList";

export const CALENDAR_TEST_PROJECTORS: ReadonlyArray<DocumentProjectorDefinition> =
  [
    {
      kind: "calendar",
      project: ({ structuredFields }) => {
        const { calendarName, color, description, timeZone } = structuredFields;
        const name =
          typeof calendarName === "string" ? calendarName.trim() : "";
        return {
          fieldValidationIssues: [],
          structuredFields: {
            calendarName: name,
            color: typeof color === "string" ? color : "",
            description: typeof description === "string" ? description : "",
            timeZone: typeof timeZone === "string" ? timeZone : "",
          },
          title: name || "Untitled calendar",
        };
      },
      extractCalendarItems: ({ rows, structuredFields }) => {
        const { color, description, timeZone } = structuredFields;
        return {
          source: {
            color: typeof color === "string" ? color : null,
            description: typeof description === "string" ? description : null,
            timeZone: typeof timeZone === "string" ? timeZone : null,
          },
          items: (rows ?? []).map((row) => {
            const {
              allDay,
              endDate,
              endTime,
              exdates,
              location,
              notes,
              repeat,
              repeatInterval,
              repeatUntil,
              startDate,
              startTime,
              title,
            } = row.fields;
            const normalizedRepeat =
              repeat && isDocumentCalendarRecurrence(repeat) ? repeat : "";
            return {
              allDay: allDay !== "false",
              category: "event" as const,
              endDate,
              endTime,
              exdates: exdates ? exdates.split(",") : [],
              itemKey: `event:${row.id}`,
              location,
              notes,
              repeat: normalizedRepeat,
              repeatInterval: repeatInterval ? Number(repeatInterval) : 1,
              repeatUntil,
              rowId: row.id,
              startDate: startDate ?? "",
              startTime,
              title: title ?? "",
            };
          }),
        };
      },
    },
    {
      kind: "passport",
      project: ({ structuredFields }) => {
        const { expirationDate, issuingCountry } = structuredFields;
        const country =
          typeof issuingCountry === "string" ? issuingCountry.trim() : "";
        return {
          fieldValidationIssues: [],
          structuredFields: {
            expirationDate:
              typeof expirationDate === "string" ? expirationDate : "",
            issuingCountry: country,
          },
          title: country ? `${country} Passport` : "Untitled passport",
        };
      },
      extractCalendarItems: ({ structuredFields, title }) => {
        const { expirationDate } = structuredFields;
        const date = typeof expirationDate === "string" ? expirationDate : "";
        return {
          items: date
            ? [
                {
                  allDay: true,
                  category: "expiration",
                  itemKey: "field:expirationDate",
                  startDate: date,
                  title: `${title} expires`,
                },
              ]
            : [],
        };
      },
    },
    {
      kind: "contact",
      extractCalendarItems: ({ structuredFields, title }) => {
        const { birthday } = structuredFields;
        const date = typeof birthday === "string" ? birthday : "";
        return {
          items: date
            ? [
                {
                  allDay: true,
                  category: "birthday",
                  itemKey: "field:birthday",
                  repeat: "yearly",
                  startDate: date,
                  title: `${title}'s Birthday`,
                },
              ]
            : [],
        };
      },
    },
  ];

export async function createCalendarTestDoc(input: {
  readonly calendarName: string;
  readonly color?: string;
  readonly description?: string;
  readonly events?: ReadonlyArray<{
    readonly id: string;
    readonly fields: Record<string, string>;
  }>;
}) {
  const doc = await createDocument(`cal-${input.calendarName}`);
  initializeStoredDocumentKind(doc, "calendar", CALENDAR_TEST_PROJECTORS);
  writeStoredDocumentFields(
    doc,
    "calendar",
    {
      calendarName: input.calendarName,
      color: input.color ?? "blue",
      description: input.description ?? "",
    },
    CALENDAR_TEST_PROJECTORS,
  );
  for (const event of input.events ?? []) {
    addDocumentRow(doc, event.id, event.fields, {
      at: "2026-06-01T00:00:00.000Z",
      userId: "user-1",
    });
  }
  doc.commit();
  return doc;
}
