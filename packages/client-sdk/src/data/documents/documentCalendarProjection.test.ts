import { expect, test } from "bun:test";
import { createDocument } from "@tearleads/loro";
import { extractStoredDocumentCalendarProjection } from "./documentCalendarExtractor";
import {
  isValidCalendarClockTime,
  isValidIsoCalendarDate,
  normalizeDocumentCalendarProjection,
  parseCalendarExdates,
  serializeCalendarExdates,
} from "./documentCalendarProjection";
import { ORGANIZATION_PROFILE_DOCUMENT_KIND } from "./documentConstants";
import {
  createDocumentProjectorRegistry,
  initializeStoredDocumentKind,
  writeStoredDocumentFields,
} from "./documentKinds";
import { addDocumentRow } from "./documentRowList";

test("ISO calendar date and clock time validators enforce real Gregorian dates and 24h times", () => {
  expect(isValidIsoCalendarDate("0001-01-01")).toBe(true);
  expect(isValidIsoCalendarDate("2024-02-29")).toBe(true);
  expect(isValidIsoCalendarDate("2026-11-30")).toBe(true);
  expect(isValidIsoCalendarDate("2023-02-29")).toBe(false);
  expect(isValidIsoCalendarDate("2026-04-31")).toBe(false);
  expect(isValidIsoCalendarDate("2026-13-01")).toBe(false);
  expect(isValidIsoCalendarDate("2026-1-5")).toBe(false);

  expect(isValidCalendarClockTime("00:00")).toBe(true);
  expect(isValidCalendarClockTime("23:59")).toBe(true);
  expect(isValidCalendarClockTime("24:00")).toBe(false);
  expect(isValidCalendarClockTime("12:60")).toBe(false);
  expect(isValidCalendarClockTime("9:30")).toBe(false);
});

test("normalizeDocumentCalendarProjection validates dates, times, recurrences, exdates, and bounds", () => {
  const normalized = normalizeDocumentCalendarProjection({
    source: {
      color: "  blue \n ",
      description: "  Family\tschedule ",
      timeZone: " America/New_York ",
    },
    items: [
      {
        itemKey: "   ",
        category: "event",
        title: "Missing key",
        startDate: "2026-05-01",
      },
      {
        itemKey: "bad-date",
        category: "event",
        title: "Bad date",
        startDate: "2026-02-30",
      },
      {
        itemKey: "timed-1",
        category: "event",
        title: "  Dentist\tVisit ",
        allDay: false,
        startDate: "2026-06-10",
        startTime: "14:00",
        endDate: "2026-06-09",
        endTime: "13:00",
        location: "  Main\nClinic ",
        notes: "Line 1\r\nLine 2\u0007",
        repeat: "weekly",
        repeatInterval: 2.9,
        repeatUntil: "2026-09-01",
        exdates: ["2026-06-24", "bad", "2026-06-17", "2026-06-24"],
        rowId: "row-1",
      },
      {
        itemKey: "timed-fallback",
        category: "event",
        title: "No start time becomes all-day",
        allDay: false,
        startDate: "2026-06-11",
        startTime: "invalid",
        endTime: "15:00",
        repeat: "",
        repeatInterval: 5,
        repeatUntil: "2026-12-31",
        exdates: ["2026-06-18"],
      },
      {
        itemKey: "timed-1",
        category: "event",
        title: "Deduplicated override",
        allDay: false,
        startDate: "2026-06-10",
        startTime: "14:00",
        endDate: "2026-06-10",
        endTime: "15:30",
        notes: "Updated\nnotes",
        repeat: "weekly",
        repeatInterval: 2,
        repeatUntil: "2026-09-01",
        exdates: ["2026-06-24", "2026-06-17"],
        rowId: "row-1",
      },
    ],
  });

  expect(normalized.source).toEqual({
    color: "blue",
    description: "Family schedule",
    timeZone: "America/New_York",
  });
  expect(normalized.items).toEqual([
    {
      allDay: false,
      category: "event",
      endDate: "2026-06-10",
      endTime: "15:30",
      exdates: ["2026-06-17", "2026-06-24"],
      itemKey: "timed-1",
      location: "",
      notes: "Updated\nnotes",
      repeat: "weekly",
      repeatInterval: 2,
      repeatUntil: "2026-09-01",
      rowId: "row-1",
      startDate: "2026-06-10",
      startTime: "14:00",
      timeZone: null,
      title: "Deduplicated override",
    },
    {
      allDay: true,
      category: "event",
      endDate: "2026-06-11",
      endTime: null,
      exdates: [],
      itemKey: "timed-fallback",
      location: "",
      notes: "",
      repeat: "",
      repeatInterval: 1,
      repeatUntil: null,
      rowId: null,
      startDate: "2026-06-11",
      startTime: null,
      timeZone: null,
      title: "No start time becomes all-day",
    },
  ]);

  const serialized = serializeCalendarExdates([
    "2026-07-01",
    "2026-06-01",
    "2026-07-01",
  ]);
  expect(serialized).toBe("2026-06-01,2026-07-01");
  expect(parseCalendarExdates(serialized)).toEqual([
    "2026-06-01",
    "2026-07-01",
  ]);
});

test("extractStoredDocumentCalendarProjection extracts calendar documents and skips hidden or unconfigured kinds", async () => {
  const registry = createDocumentProjectorRegistry([
    {
      kind: "calendar",
      extractCalendarItems: ({ rows, structuredFields }) => {
        const { color, description } = structuredFields;
        return {
          source: {
            color: typeof color === "string" ? color : null,
            description: typeof description === "string" ? description : null,
          },
          items: (rows ?? []).map((row) => {
            const { allDay, endDate, endTime, startDate, startTime, title } =
              row.fields;
            return {
              allDay: allDay !== "false",
              category: "event" as const,
              endDate,
              endTime,
              itemKey: `event:${row.id}`,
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
      kind: ORGANIZATION_PROFILE_DOCUMENT_KIND,
      extractCalendarItems: () => ({
        items: [
          {
            category: "event",
            itemKey: "hidden",
            startDate: "2026-06-01",
            title: "Should stay hidden",
          },
        ],
      }),
    },
  ]);

  expect(registry.getCalendarDocumentKinds()).toEqual([
    "calendar",
    ORGANIZATION_PROFILE_DOCUMENT_KIND,
  ]);

  const calDoc = await createDocument("cal-extract");
  initializeStoredDocumentKind(calDoc, "calendar", registry);
  writeStoredDocumentFields(
    calDoc,
    "calendar",
    { color: "teal", description: "Work" },
    registry,
  );
  addDocumentRow(
    calDoc,
    "evt-1",
    {
      allDay: "false",
      endDate: "2026-08-01",
      endTime: "10:30",
      startDate: "2026-08-01",
      startTime: "09:30",
      title: "Standup",
    },
    { at: "2026-08-01T00:00:00.000Z", userId: "user-1" },
  );
  calDoc.commit();

  expect(extractStoredDocumentCalendarProjection(calDoc, registry)).toEqual({
    items: [
      {
        allDay: false,
        category: "event",
        endDate: "2026-08-01",
        endTime: "10:30",
        exdates: [],
        itemKey: "event:evt-1",
        location: "",
        notes: "",
        repeat: "",
        repeatInterval: 1,
        repeatUntil: null,
        rowId: "evt-1",
        startDate: "2026-08-01",
        startTime: "09:30",
        timeZone: null,
        title: "Standup",
      },
    ],
    source: { color: "teal", description: "Work", timeZone: null },
  });

  const noteDoc = await createDocument("note-extract");
  initializeStoredDocumentKind(noteDoc, "note", registry);
  expect(extractStoredDocumentCalendarProjection(noteDoc, registry)).toBeNull();

  const hiddenDoc = await createDocument("hidden-extract");
  initializeStoredDocumentKind(
    hiddenDoc,
    ORGANIZATION_PROFILE_DOCUMENT_KIND,
    registry,
  );
  expect(
    extractStoredDocumentCalendarProjection(hiddenDoc, registry),
  ).toBeNull();
});

test("normalizeDocumentCalendarProjection clamps repeatUntil < startDate and drops over-long itemKey", () => {
  const normalized = normalizeDocumentCalendarProjection({
    items: [
      {
        category: "event",
        itemKey: "k".repeat(257),
        startDate: "2026-06-10",
        title: "Too long key",
      },
      {
        category: "event",
        itemKey: "clamped-until",
        repeat: "weekly",
        repeatUntil: "2026-06-01",
        startDate: "2026-06-10",
        title: "Clamped recurrence",
      },
    ],
  });

  expect(normalized.items).toHaveLength(1);
  expect(normalized.items[0]).toMatchObject({
    itemKey: "clamped-until",
    repeat: "weekly",
    repeatUntil: "2026-06-10",
    startDate: "2026-06-10",
  });
});

test("normalizeDocumentCalendarProjection enforces the 5000-item cap while letting later duplicates override", () => {
  const items = Array.from({ length: 5_001 }, (_, index) => ({
    category: "event" as const,
    itemKey: `k-${index}`,
    startDate: "2026-06-01",
    title: `Event ${index}`,
  }));
  items.push({
    category: "event",
    itemKey: "k-0",
    startDate: "2026-06-02",
    title: "Override Event 0",
  });

  const normalized = normalizeDocumentCalendarProjection({ items });
  expect(normalized.items).toHaveLength(5_000);
  expect(
    normalized.items.find((item) => item.itemKey === "k-5000"),
  ).toBeUndefined();
  expect(normalized.items.find((item) => item.itemKey === "k-0")).toMatchObject(
    {
      startDate: "2026-06-02",
      title: "Override Event 0",
    },
  );
});
