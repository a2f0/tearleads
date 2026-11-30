import { describe, expect, test } from "bun:test";
import { createDocument } from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  initializeStoredDocumentKind,
  writeStoredDocumentFields,
} from "../../../data/documents/documentKinds";
import { backfillDocumentCalendarIndex } from "../../documents/calendar/documentCalendarBackfill";
import { saveTestContainer } from "../documentQueries/documentQueries.testFixtures";
import {
  createNoteDoc,
  createPersistedDocument,
  ensureSearchTestSchemas,
} from "../search/searchDocuments.testFixtures";
import {
  listLocalCalendarSources,
  queryLocalCalendarItems,
} from "./queryCalendar";
import {
  CALENDAR_TEST_PROJECTORS,
  createCalendarTestDoc,
} from "./queryCalendar.testFixtures";

describe("local calendar sources and range queries", () => {
  test("backfills calendar sources and virtual dates, queries ranges/recurrences, and respects scopes", async () => {
    const { close, execSql } = await createTestExecSql(
      "calendar-query-and-sources",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "root-personal",
        name: "Personal Root",
        organizationId: "org-personal",
        parentId: null,
        timestamp: "2026-06-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "shared-family",
        name: "Family",
        organizationId: "org-family",
        parentId: null,
        timestamp: "2026-06-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "trash-personal",
        name: "Trash",
        organizationId: "org-personal",
        parentId: null,
        timestamp: "2026-06-01T00:00:00.000Z",
      });

      const personalCal = await createCalendarTestDoc({
        calendarName: "Personal",
        color: "blue",
        description: "My schedule",
        events: [
          {
            id: "evt-timed",
            fields: {
              allDay: "false",
              endDate: "2026-06-15",
              endTime: "10:00",
              location: "Room A",
              startDate: "2026-06-15",
              startTime: "09:00",
              title: "Planning",
            },
          },
          {
            id: "evt-multiday-repeat",
            fields: {
              allDay: "true",
              endDate: "2026-05-03",
              repeat: "weekly",
              repeatInterval: "1",
              repeatUntil: "2026-06-01",
              startDate: "2026-05-01",
              title: "Three-day sprint",
            },
          },
          {
            id: "evt-ended",
            fields: {
              allDay: "true",
              endDate: "2026-04-01",
              repeat: "daily",
              repeatUntil: "2026-04-15",
              startDate: "2026-04-01",
              title: "Finished series",
            },
          },
        ],
      });
      const emptyFamilyCal = await createCalendarTestDoc({
        calendarName: "Family Empty",
        color: "green",
      });
      const trashedCal = await createCalendarTestDoc({
        calendarName: "Old Trash Calendar",
        color: "red",
        events: [
          {
            id: "evt-trash",
            fields: {
              allDay: "true",
              startDate: "2026-06-15",
              title: "Trashed event",
            },
          },
        ],
      });

      const passportDoc = await createDocument("passport-1");
      initializeStoredDocumentKind(
        passportDoc,
        "passport",
        CALENDAR_TEST_PROJECTORS,
      );
      writeStoredDocumentFields(
        passportDoc,
        "passport",
        { expirationDate: "2026-06-20", issuingCountry: "US" },
        CALENDAR_TEST_PROJECTORS,
      );
      passportDoc.commit();

      const contactDoc = await createDocument("contact-1");
      initializeStoredDocumentKind(
        contactDoc,
        "contact",
        CALENDAR_TEST_PROJECTORS,
      );
      writeStoredDocumentFields(
        contactDoc,
        "contact",
        { birthday: "1990-06-18" },
        CALENDAR_TEST_PROJECTORS,
      );
      contactDoc.commit();

      const emptyContactDoc = await createDocument("contact-empty");
      initializeStoredDocumentKind(
        emptyContactDoc,
        "contact",
        CALENDAR_TEST_PROJECTORS,
      );
      emptyContactDoc.commit();

      const noteDoc = await createNoteDoc({
        body: "Not calendar indexed",
        title: "Random Note",
      });

      await createPersistedDocument({
        containerId: "root-personal",
        doc: personalCal,
        documentKind: "calendar",
        execSql,
        localId: "cal-personal",
        projectSearch: false,
        title: "Personal",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });
      await execSql(
        `UPDATE documents SET effective_access_level = 'admin' WHERE local_id = 'cal-personal'`,
      );
      await createPersistedDocument({
        containerId: "shared-family",
        doc: emptyFamilyCal,
        documentKind: "calendar",
        execSql,
        localId: "cal-family",
        projectSearch: false,
        title: "Family Empty",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });
      await createPersistedDocument({
        containerId: "trash-personal",
        doc: trashedCal,
        documentKind: "calendar",
        execSql,
        localId: "cal-trash",
        projectSearch: false,
        title: "Old Trash Calendar",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });
      await createPersistedDocument({
        containerId: "root-personal",
        doc: passportDoc,
        documentKind: "passport",
        execSql,
        localId: "doc-passport",
        projectSearch: false,
        title: "US Passport",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });
      await createPersistedDocument({
        containerId: "root-personal",
        doc: contactDoc,
        documentKind: "contact",
        execSql,
        localId: "doc-contact",
        projectSearch: false,
        title: "Ada Lovelace",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });
      await createPersistedDocument({
        containerId: "root-personal",
        doc: emptyContactDoc,
        documentKind: "contact",
        execSql,
        localId: "doc-contact-empty",
        projectSearch: false,
        title: "Grace Hopper",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });
      await createPersistedDocument({
        containerId: "root-personal",
        doc: noteDoc,
        documentKind: "note",
        execSql,
        localId: "doc-note",
        projectSearch: false,
        title: "Random Note",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });

      const firstRun = await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: CALENDAR_TEST_PROJECTORS,
      });
      expect(firstRun).toEqual({
        aborted: false,
        indexedCount: 6,
        indexedThisRun: 6,
        totalCount: 6,
      });

      const secondRun = await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: CALENDAR_TEST_PROJECTORS,
      });
      expect(secondRun).toEqual({
        aborted: false,
        indexedCount: 6,
        indexedThisRun: 0,
        totalCount: 6,
      });

      const scope = {
        kind: "global" as const,
        trashContainerIds: ["trash-personal"],
      };

      const sources = await listLocalCalendarSources({ execSql, scope });
      expect(sources.sources.map((s) => s.localId)).toEqual([
        "cal-family",
        "cal-personal",
      ]);
      expect(sources.sources[0]).toMatchObject({
        canWrite: false,
        color: "green",
        containerName: "Family",
        organizationId: "org-family",
        title: "Family Empty",
      });
      expect(sources.sources[1]).toMatchObject({
        canWrite: true,
        color: "blue",
        containerName: "Personal Root",
        organizationId: "org-personal",
        title: "Personal",
      });

      // Multi-day repeat spillover: starts 2026-05-01..03, repeatUntil 2026-06-01,
      // so the final occurrence spans 2026-06-01..03 and overlaps 2026-06-02..30.
      const juneItems = await queryLocalCalendarItems({
        execSql,
        rangeEnd: "2026-06-30",
        rangeStart: "2026-06-02",
        scope,
      });
      expect(juneItems.items.map((item) => item.itemKey)).toEqual([
        "field:birthday",
        "event:evt-multiday-repeat",
        "event:evt-timed",
        "field:expirationDate",
      ]);

      const expirationsOnly = await queryLocalCalendarItems({
        categories: ["expiration"],
        execSql,
        rangeEnd: "2026-06-30",
        rangeStart: "2026-06-01",
        scope,
      });
      expect(expirationsOnly.items).toHaveLength(1);
      expect(expirationsOnly.items[0]?.title).toBe("US Passport expires");

      const emptyCategoryResult = await queryLocalCalendarItems({
        categories: [],
        execSql,
        rangeEnd: "2026-06-30",
        rangeStart: "2026-06-01",
        scope,
      });
      expect(emptyCategoryResult.items).toEqual([]);

      const invalidRange = await queryLocalCalendarItems({
        execSql,
        rangeEnd: "2026-05-01",
        rangeStart: "2026-06-01",
        scope,
      });
      expect(invalidRange.items).toEqual([]);

      const withTrash = await listLocalCalendarSources({
        execSql,
        scope: { ...scope, includeTrash: true },
      });
      expect(withTrash.sources.map((s) => s.localId)).toContain("cal-trash");
    } finally {
      close();
    }
  });
});
