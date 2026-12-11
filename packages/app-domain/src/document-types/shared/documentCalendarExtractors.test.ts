import { describe, expect, test } from "bun:test";
import {
  backfillDocumentCalendarIndex,
  type DocumentCalendarCategory,
  type DocumentCalendarRecurrence,
  defaultContainerContentsPersistence,
  defaultDocumentsPersistence,
  ensureDocumentCalendarSchema,
  initializeStoredDocumentKind,
  listLocalCalendarSources,
  queryLocalCalendarItems,
} from "@tearleads/client-sdk";
import { DocumentValueKind } from "@tearleads/core";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
  LoroMap,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "../../document-projectors/appDocumentProjectors";
import { validateDocumentValueWithRust } from "../../utils/rustDocumentProjector";

function findProjector(kind: string) {
  const projector = APP_DOCUMENT_PROJECTOR_DEFINITIONS.find(
    (entry) => entry.kind === kind,
  );
  if (!projector?.extractCalendarItems) {
    throw new Error(`Missing extractCalendarItems for ${kind}`);
  }
  return projector;
}

async function seedDocument(
  execSql: Awaited<ReturnType<typeof createTestExecSql>>["execSql"],
  input: {
    readonly kind: string;
    readonly localId: string;
    readonly rows?: ReadonlyArray<{
      readonly fields: Readonly<Record<string, string>>;
      readonly id: string;
    }>;
    readonly structuredFields: Readonly<Record<string, string>>;
    readonly title: string;
  },
) {
  const doc = await createDocument(`peer-${input.localId}`);
  try {
    initializeStoredDocumentKind(
      doc,
      input.kind,
      APP_DOCUMENT_PROJECTOR_DEFINITIONS,
    );
    const fieldsMap = doc.getMap("fields");
    for (const [key, value] of Object.entries(input.structuredFields)) {
      fieldsMap.set(key, value);
    }
    if (input.rows && input.rows.length > 0) {
      const rowsList = doc.getList("rows");
      for (const row of input.rows) {
        const rowMap = rowsList.pushContainer(new LoroMap());
        rowMap.set("@id", row.id);
        for (const [key, value] of Object.entries(row.fields)) {
          rowMap.set(key, value);
        }
      }
    }
    doc.commit();
    await defaultDocumentsPersistence.createDocumentWithHistoryCheckpoint(
      execSql,
      {
        accessEpoch: 1,
        containerId: "folder-1",
        documentId: null,
        documentKind: input.kind,
        effectiveAccessLevel: "write",
        id: input.localId,
        snapshotEndVersion: encodeVersionVector(doc),
        text: "",
        title: input.title,
      },
      {
        endVersionVector: encodeVersionVector(doc),
        snapshot: bytesToBase64(exportFullHistorySnapshot(doc)),
      },
      { updatedAt: "2026-11-30T12:00:00.000Z" },
      async () => undefined,
    );
  } finally {
    doc.free();
  }
}

describe("documentCalendarExtractors", () => {
  test("converts YYYY-MM values to last day of month including leap years", () => {
    const toLastDay = (value: string) =>
      validateDocumentValueWithRust(
        DocumentValueKind.YEAR_MONTH_TO_LAST_DAY_ISO,
        value,
      ).normalizedValue;
    expect(toLastDay("2028-02")).toBe("2028-02-29");
    expect(toLastDay("2026-02")).toBe("2026-02-28");
    expect(toLastDay("2026-04")).toBe("2026-04-30");
    expect(toLastDay("2026-13")).toBeNull();
    expect(toLastDay("2026-02-15")).toBeNull();
  });

  test("extracts calendar items across all 12 dated document kinds and todo lists", () => {
    const cases: ReadonlyArray<{
      readonly category: DocumentCalendarCategory;
      readonly expectedDate: string;
      readonly expectedRepeat?: DocumentCalendarRecurrence;
      readonly expectedTitle: string;
      readonly kind: string;
      readonly rows?: ReadonlyArray<{
        readonly fields: Readonly<Record<string, string>>;
        readonly id: string;
      }>;
      readonly structuredFields: Readonly<Record<string, unknown>>;
      readonly title: string;
    }> = [
      {
        category: "expiration",
        expectedDate: "2031-08-15",
        expectedTitle: "US Passport expires",
        kind: "passport",
        structuredFields: { expirationDate: "2031-08-15" },
        title: "US Passport",
      },
      {
        category: "expiration",
        expectedDate: "2029-05-01",
        expectedTitle: "CA License expires",
        kind: "drivers_license",
        structuredFields: { expirationDate: "2029-05-01" },
        title: "CA License",
      },
      {
        category: "expiration",
        expectedDate: "2027-01-15",
        expectedTitle: "Home Policy expires",
        kind: "insurance_policy",
        structuredFields: { expirationDate: "2027-01-15" },
        title: "Home Policy",
      },
      {
        category: "expiration",
        expectedDate: "2028-06-30",
        expectedTitle: "Ham Radio License expires",
        kind: "license",
        structuredFields: { expirationDate: "2028-06-30" },
        title: "Ham Radio License",
      },
      {
        category: "expiration",
        expectedDate: "2027-10-01",
        expectedTitle: "Glasses Rx expires",
        kind: "eyeglass_prescription",
        structuredFields: { expirationDate: "2027-10-01" },
        title: "Glasses Rx",
      },
      {
        category: "expiration",
        expectedDate: "2027-03-10",
        expectedTitle: "Building Code expires",
        kind: "passcode",
        structuredFields: { expirationDate: "2027-03-10" },
        title: "Building Code",
      },
      {
        category: "expiration",
        expectedDate: "2028-02-29",
        expectedTitle: "Sapphire Card expires",
        kind: "credit_card",
        structuredFields: { expirationDate: "2028-02" },
        title: "Sapphire Card",
      },
      {
        category: "expiration",
        expectedDate: "2027-09-30",
        expectedTitle: "2024 Subaru Outback registration expires",
        kind: "vehicle",
        structuredFields: { expirationDate: "2027-09-30" },
        title: "2024 Subaru Outback",
      },
      {
        category: "expiration",
        expectedDate: "2028-11-20",
        expectedTitle: "Kitchen Fridge warranty expires",
        kind: "appliance",
        structuredFields: { warrantyExpirationDate: "2028-11-20" },
        title: "Kitchen Fridge",
      },
      {
        category: "expiration",
        expectedDate: "2027-12-01",
        expectedTitle: "Cordless Drill warranty expires",
        kind: "tool",
        structuredFields: { warrantyExpirationDate: "2027-12-01" },
        title: "Cordless Drill",
      },
      {
        category: "birthday",
        expectedDate: "1991-03-14",
        expectedRepeat: "yearly",
        expectedTitle: "Maya Reyes's Birthday",
        kind: "birth_certificate",
        structuredFields: {
          dateOfBirth: "1991-03-14",
          fullName: "Maya Reyes",
        },
        title: "Birth Certificate",
      },
      {
        category: "birthday",
        expectedDate: "1988-09-02",
        expectedRepeat: "yearly",
        expectedTitle: "Jordan Park's Birthday",
        kind: "contact",
        structuredFields: {
          birthday: "1988-09-02",
          firstName: "Jordan",
          lastName: "Park",
        },
        title: "Jordan Park",
      },
      {
        category: "birthday",
        expectedDate: "1990-01-12",
        expectedRepeat: "yearly",
        expectedTitle: "Jo's Birthday",
        kind: "contact",
        structuredFields: {
          birthday: "1990-01-12",
          firstName: "Jordan",
          lastName: "Park",
          nickname: "Jo",
        },
        title: "Jo",
      },
      {
        category: "birthday",
        expectedDate: "1995-04-20",
        expectedRepeat: "yearly",
        expectedTitle: "Birthday",
        kind: "contact",
        structuredFields: { birthday: "1995-04-20" },
        title: "Untitled contact",
      },
      {
        category: "birthday",
        expectedDate: "1998-07-04",
        expectedRepeat: "yearly",
        expectedTitle: "Birthday",
        kind: "birth_certificate",
        structuredFields: {
          certificateNumber: "12345",
          dateOfBirth: "1998-07-04",
        },
        title: "Birth Certificate 12345",
      },
      {
        category: "todo_due",
        expectedDate: "2026-12-15",
        expectedRepeat: "monthly",
        expectedTitle: "Pay HOA dues",
        kind: "todo_list",
        rows: [
          {
            fields: {
              completedAt: "",
              dueDate: "2026-12-15",
              notes: "Portal login",
              repeat: "monthly",
              text: "Pay HOA dues",
            },
            id: "open-1",
          },
          {
            fields: {
              completedAt: "2026-12-01T12:00:00.000Z",
              dueDate: "2026-12-01",
              text: "Completed errand",
            },
            id: "done-1",
          },
        ],
        structuredFields: { listName: "Household" },
        title: "Household",
      },
    ];

    for (const entry of cases) {
      const projector = findProjector(entry.kind);
      const projected = projector.extractCalendarItems?.({
        documentKind: entry.kind,
        rows: entry.rows,
        structuredFields: entry.structuredFields,
        title: entry.title,
      });
      expect(projected?.items).toHaveLength(1);
      expect(projected?.items[0]?.category).toBe(entry.category);
      expect(projected?.items[0]?.startDate).toBe(entry.expectedDate);
      expect(projected?.items[0]?.title).toBe(entry.expectedTitle);
      if (entry.expectedRepeat !== undefined) {
        expect(projected?.items[0]?.repeat).toBe(entry.expectedRepeat);
      }
    }
  });

  test("indexes app calendar and dated vault documents end-to-end in local SQLite", async () => {
    const db = await createTestExecSql("app-calendar-extractors-e2e");
    try {
      const { execSql } = db;
      await defaultContainerContentsPersistence.ensureSchema(execSql);
      await defaultDocumentsPersistence.ensureSchema(execSql);
      await ensureDocumentCalendarSchema(execSql);
      await defaultContainerContentsPersistence.saveContainer(
        execSql,
        {
          effectiveAccessLevel: "admin",
          icon: null,
          id: "folder-1",
          metadataDocumentId: null,
          name: "Personal",
          organizationId: "org-1",
          parentId: null,
          systemSlot: null,
        },
        null,
        { localUpdatedAt: "2026-11-30T00:00:00.000Z" },
      );

      await seedDocument(execSql, {
        kind: "calendar",
        localId: "cal-1",
        rows: [
          {
            fields: {
              allDay: "false",
              endDate: "2027-02-14",
              endTime: "21:00",
              startDate: "2027-02-14",
              startTime: "19:00",
              title: "Dinner",
            },
            id: "ev-1",
          },
        ],
        structuredFields: {
          calendarName: "Personal",
          color: "teal",
        },
        title: "Personal",
      });
      await seedDocument(execSql, {
        kind: "credit_card",
        localId: "cc-1",
        structuredFields: {
          expirationDate: "2027-02",
          issuer: "Travel Card",
        },
        title: "Travel Card",
      });
      await seedDocument(execSql, {
        kind: "contact",
        localId: "contact-1",
        structuredFields: {
          birthday: "1990-02-10",
          firstName: "Alex",
          lastName: "Rivera",
        },
        title: "Alex Rivera",
      });

      const status = await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      });
      expect(status.indexedCount).toBe(3);

      const sourceResult = await listLocalCalendarSources({
        execSql,
        scope: { kind: "global" },
      });
      expect(sourceResult.sources).toEqual([
        expect.objectContaining({
          canWrite: true,
          color: "teal",
          localId: "cal-1",
          title: "Personal",
        }),
      ]);

      const itemResult = await queryLocalCalendarItems({
        execSql,
        rangeEnd: "2027-02-28",
        rangeStart: "2027-02-01",
        scope: { kind: "global" },
      });
      expect(
        itemResult.items.map((item) => [item.category, item.title]),
      ).toEqual([
        ["birthday", "Alex Rivera's Birthday"],
        ["event", "Dinner"],
        ["expiration", "Travel Card expires"],
      ]);
    } finally {
      db.close();
    }
  });
});
