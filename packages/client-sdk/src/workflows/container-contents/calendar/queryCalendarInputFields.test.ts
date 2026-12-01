import { describe, expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { backfillDocumentCalendarIndex } from "../../documents/calendar/documentCalendarBackfill";
import { saveTestContainer } from "../documentQueries/documentQueries.testFixtures";
import {
  createPersistedDocument,
  ensureSearchTestSchemas,
} from "../search/searchDocuments.testFixtures";
import { queryLocalCalendarItems } from "./queryCalendar";
import {
  CALENDAR_TEST_PROJECTORS,
  createCalendarTestDoc,
} from "./queryCalendar.testFixtures";

describe("queryLocalCalendarItems input fields", () => {
  test("ignores the search-only excludedSourceLocalIds on a range query", async () => {
    const { close, execSql } = await createTestExecSql(
      "calendar-query-ignores-search-fields",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "root",
        name: "Root",
        parentId: null,
        timestamp: "2026-06-01T00:00:00.000Z",
      });
      await createPersistedDocument({
        containerId: "root",
        doc: await createCalendarTestDoc({
          calendarName: "Hidden In Search",
          events: [
            {
              id: "evt-root",
              fields: {
                allDay: "true",
                startDate: "2026-06-10",
                title: "Root Event",
              },
            },
          ],
        }),
        documentKind: "calendar",
        execSql,
        localId: "cal-root",
        projectSearch: false,
        title: "Hidden In Search",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });
      await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: CALENDAR_TEST_PROJECTORS,
      });

      // A caller may reuse one object for search and range queries; the range
      // query reads only its own filters.
      const searchShapedInput = {
        excludedSourceLocalIds: ["cal-root"],
        execSql,
        rangeEnd: "2026-06-30",
        rangeStart: "2026-06-01",
        scope: { kind: "global" as const, trashContainerIds: [] },
      };
      const result = await queryLocalCalendarItems(searchShapedInput);
      expect(result.items.map((item) => item.title)).toEqual(["Root Event"]);
    } finally {
      close();
    }
  });
});
