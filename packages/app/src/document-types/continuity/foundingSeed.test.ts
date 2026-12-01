import { expect, test } from "bun:test";
import type { DocumentFoundingUpdate, Tearleads } from "@tearleads/client-sdk";
import { requireFoundingSeed } from "./foundingSeed";
import { resolveSeedCalendarDocument } from "./seedCalendar";
import type { SeedCalendar } from "./seedTypes";
import { continuitySeedTag } from "./writeContinuityDocument";

const CALENDAR: SeedCalendar = {
  color: "teal",
  description: "Family schedule",
  events: [
    {
      allDay: false,
      endTime: "20:00",
      location: "88 Juniper Lane",
      notes: "Arroz con pollo",
      repeat: "weekly",
      start: { kind: "firstWeekdayOfMonth", monthOffset: -1, weekday: 0 },
      startTime: "17:30",
      title: "Sunday dinner",
    },
    {
      allDay: false,
      endTime: "19:30",
      start: { days: 0, kind: "offsetDays" },
      startTime: "19:00",
      title: "Family call",
    },
  ],
  name: "Family",
  timeZone: "America/Los_Angeles",
};

function foundingSdk(founding: DocumentFoundingUpdate | null): Tearleads {
  return {
    documents: {
      readFoundingUpdate: async () => founding,
    },
  } as unknown as Tearleads;
}

function makeFounding(
  referenceDate: string,
  overrides?: Partial<DocumentFoundingUpdate>,
): DocumentFoundingUpdate {
  const created = resolveSeedCalendarDocument(CALENDAR, "folder/0/calendar/0", {
    referenceDate,
  });
  return {
    content: {
      attachments: [],
      documentKind: created.kind,
      fieldValidationIssues: [],
      rows: (created.rows ?? []).map((fields, index) => ({
        createdAt: "2026-12-01T00:00:00.000Z",
        createdBy: "owner-user",
        createdByPeer: null,
        fieldEditors: {},
        fields: { ...fields },
        id: `row-${index}`,
        updatedAt: "2026-12-01T00:00:00.000Z",
        updatedBy: "owner-user",
        updatedByPeer: null,
      })),
      structuredFields: created.fields ?? {},
      text: "",
      title: CALENDAR.name,
    },
    seedTag: continuitySeedTag(created, []),
    writerUserId: "owner-user",
    ...overrides,
  };
}

test("requireFoundingSeed accepts a relative-date calendar founded on a different valid date", async () => {
  const rerun = resolveSeedCalendarDocument(CALENDAR, "folder/0/calendar/0", {
    referenceDate: "2027-02-14",
  });
  await expect(
    requireFoundingSeed({
      document: rerun,
      intents: [],
      localId: "cal-local",
      sdk: foundingSdk(makeFounding("2026-12-01")),
      seedTag: continuitySeedTag(rerun, []),
      stillCurrent: () => true,
      writerUserId: "owner-user",
    }),
  ).resolves.toBeUndefined();
});

test("requireFoundingSeed rejects malformed dynamic dates, altered static row fields, and wrong tags", async () => {
  const rerun = resolveSeedCalendarDocument(CALENDAR, "folder/0/calendar/0", {
    referenceDate: "2027-02-14",
  });
  const base = makeFounding("2026-12-01");
  const withRowField = (
    rowIndex: number,
    key: string,
    value: string,
  ): DocumentFoundingUpdate => ({
    ...base,
    content: {
      ...base.content,
      rows: base.content.rows.map((row, index) =>
        index === rowIndex
          ? { ...row, fields: { ...row.fields, [key]: value } }
          : row,
      ),
    },
  });

  const rejectedCases: ReadonlyArray<[string, DocumentFoundingUpdate]> = [
    ["malformed startDate", withRowField(1, "startDate", "2026-13-45")],
    ["empty endDate", withRowField(1, "endDate", "not-a-date")],
    ["altered static title", withRowField(1, "title", "Tampered event")],
    ["altered static startTime", withRowField(1, "startTime", "21:00")],
    ["wrong writerUserId", { ...base, writerUserId: "attacker-user" }],
    ["wrong seedTag", { ...base, seedTag: "different-tag" }],
  ];

  for (const [label, founding] of rejectedCases) {
    await expect(
      requireFoundingSeed({
        document: rerun,
        intents: [],
        localId: "cal-local",
        sdk: foundingSdk(founding),
        seedTag: continuitySeedTag(rerun, []),
        stillCurrent: () => true,
        writerUserId: "owner-user",
      }),
      label,
    ).rejects.toThrow("cannot confirm it created that document");
  }
});
